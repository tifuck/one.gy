# Resumable uploads for the website and guests (docs/upload-sessions.md), plus the
# session core shared with the desktop sync uploads (376_apiv1_sync_uploads.py):
# part storage, size/disk accounting and finalizing outside the request.
#
# UploadSession and SyncUploadSession rows share their column names, so the _sync_*
# session helpers in 376 (parts, assembly, staging dirs, cleanup) take either.
# Ownership: every request carries the client's own X-Upload-Token (only its SHA-256
# is stored); a session opened while signed in also needs that account's cookie.
# The token travels in a custom header, so it doubles as CSRF protection once create
# has checked the real CSRF token.
#
# Lock order: upload key -> quota (accounts) or guest cap -> guest ledger -> disk admission.
# "Finalizing" is not stored: a held upload-key lock on a fully received session means
# it, so a killed worker leaves the session simply open and complete can run again.
# The building column only backs that up: it counts while the key is held.
#
# Disk: accounts reserve what they still have to write. Guests are admitted only when
# everything promised fits, but an account counts a guest's claim no higher than the
# bytes that guest has sent, so unsent guest uploads cannot keep accounts out. In
# return guests are checked again before every part and before their file is built.

_UPLOAD_TOKEN_RE = re.compile(r'[A-Za-z0-9_-]{43,128}')
_UPLOAD_MAX_PARALLEL_PARTS = 3
# complete answers 202 when the file is not committed after this long.
_UPLOAD_COMPLETE_WAIT_SECONDS = 10
_UPLOAD_ADMISSION_WAIT_SECONDS = 30
_UPLOAD_PART_RATE = "1200 per minute"
_UPLOAD_STATUS_RATE = "300 per minute"
# An open guest session holds part of the guest storage cap: short until its first
# part, then idle-limited, and never longer than the total.
_GUEST_UPLOAD_FIRST_PART_SECONDS = 30 * 60
_GUEST_UPLOAD_IDLE_SECONDS = 6 * 3600
_GUEST_UPLOAD_MAX_SECONDS = 7 * 86400
_TEMP_FILE_LIFETIME_SECONDS = 86400
_FERNET_CHUNK_BYTES = 8 * 1024 * 1024  # encrypt_file_chunked()
_UPLOAD_META_KEYS = ('encrypted_file_key', 'file_key_nonce', 'file_key_salt', 'encrypted_name', 'name_nonce',
                     'stored_extension', 'name')


# ─── Sizes, reservations and disk (shared with 376) ──────────────────────────

# Ceilings that hold whatever is stored in AppSetting.
_UPLOAD_SETTING_MAX_GB = {'temp_max_gb': 100.0, 'account_upload_max_gb': 100.0, 'remote_backup_max_gb': 5.0}
# One guest /upload body, however high MAX_SIZE_GB is; larger files use sessions.
_GUEST_ONESHOT_MAX_GB = 10.0


def _upload_setting_gb(key):
    return min(max(get_float_setting(key), 0.0), _UPLOAD_SETTING_MAX_GB.get(key, 100000.0))


def _upload_setting_bytes(key):
    return int(_upload_setting_gb(key) * 1024 ** 3)


def _guest_oneshot_max_gb():
    return min(_upload_setting_gb('temp_max_gb'), max_gb, _GUEST_ONESHOT_MAX_GB)


def _account_oneshot_max_bytes(is_e2e):
    """account_upload_max_gb for a one-request body (E2EE bodies carry the container)."""
    return _upload_max_container_bytes() if is_e2e else _upload_setting_bytes('account_upload_max_gb')


def _guest_upload_max_open():
    return min(max(get_numeric_setting('guest_upload_concurrency'), 1), 100)


def _upload_chunk_count(plain_size):
    return max(1, -(-plain_size // SYNC_CHUNK_SIZE))


def _e2ee_container_overhead(chunk_count):
    return _E2EE_HEADER_SIZE + chunk_count * (4 + _E2EE_GCM_TAG_SIZE)


def _upload_max_container_bytes():
    """Container size of the largest account file (sync capability max_upload)."""
    plain = _upload_setting_bytes('account_upload_max_gb')
    return plain + _e2ee_container_overhead(_upload_chunk_count(plain))


def _upload_stored_size(mode, cipher_size):
    """At-rest payload size: the container itself, or the output of
    encrypt_file_chunked() for a standard upload."""
    if mode == 'e2ee':
        return int(cipher_size)

    def record(n):
        # 4-byte length + base64(version, time, IV, padded ciphertext, HMAC).
        return 4 + 4 * -(-(25 + (n // 16 + 1) * 16 + 32) // 3)
    full, rest = divmod(int(cipher_size), _FERNET_CHUNK_BYTES)
    return full * record(_FERNET_CHUNK_BYTES) + (record(rest) if rest else 0)


def _open_upload_sessions(model):
    """Open rows that hold a reservation: not expired, or being built right now."""
    return model.query.filter(model.state == 'open', db.or_(
        model.expires_at > datetime.now(timezone.utc), model.building == True))


def _upload_in_flight_bytes(user_id):
    """At-rest size of the user's open sessions, website and sync."""
    return sum(_upload_stored_size(mode, size) for model in (SyncUploadSession, UploadSession)
               for mode, size in _open_upload_sessions(model).filter(model.user_id == user_id)
               .with_entities(model.mode, model.cipher_size))


def _acquire_upload_disk_lock():
    """Serializes disk admission (check + session insert) on this host and drops the
    old read snapshot. None = busy. The caller has no pending writes."""
    lock = _acquire_scoped_lock('upload_disk_admission', prefix='upload', timeout=_UPLOAD_ADMISSION_WAIT_SECONDS)
    if lock is not None:
        db.session.rollback()
    return lock


def _upload_built_bytes(row):
    """Disk space the row's partly built payload already takes (statvfs has it
    deducted). Allocated blocks, not length: buffered data is not deducted yet."""
    built = 0
    for name in ('assembled', 'payload.enc'):
        try:
            stat = os.stat(os.path.join(_sync_session_dir(row.id), name))
        except OSError:
            continue
        built += min(stat.st_size, stat.st_blocks * 512)
    return min(built, _upload_stored_size(row.mode, row.cipher_size))


def _oneshot_claim_dir():
    path = os.path.join(app.instance_path, 'upload_claims')
    os.makedirs(path, exist_ok=True)
    return path


def _oneshot_disk_claims(reap=False):
    """A worker owns its claim until close, even across a long body read.
    Only reap abandoned claims while holding the disk admission lock."""
    claimed = 0
    with os.scandir(_oneshot_claim_dir()) as entries:
        for entry in entries:
            if not entry.name.endswith('.claim'):
                continue
            try:
                with open(entry.path, 'rb') as claim:
                    fcntl.flock(claim, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    if reap:
                        os.unlink(entry.path)
            except FileNotFoundError:
                continue
            except BlockingIOError:
                claimed += int(entry.name.split('_', 1)[0])
    return claimed


def _reserve_account_oneshot_disk(limit):
    """Budget the spool, saved parts, ZIP and Fernet payload before parsing.
    Keep a conservative peak claim; do not hold admission across the transfer."""
    cap = limit + _UPLOAD_MULTIPART_OVERHEAD_BYTES
    size = request.content_length or min(cap, app.config.get('MAX_CONTENT_LENGTH') or cap)
    needed = 3 * size + _upload_stored_size('standard', size)
    lock = _acquire_upload_disk_lock()
    if lock is None:
        return None, _sync_busy()
    try:
        error = _upload_disk_error(needed, reap=True)
        if error is not None:
            return None, error
        claim = tempfile.NamedTemporaryFile(prefix=f'{needed}_', suffix='.claim', dir=_oneshot_claim_dir(),
                                            delete=False)
        try:
            fcntl.flock(claim, fcntl.LOCK_EX)
        except BaseException:
            claim.close()
            raise
        return claim, None
    finally:
        _release_scoped_lock(lock)


def _release_oneshot_claim(claim):
    if claim is not None:
        # Unlink before unlocking so another admission cannot race this close.
        try:
            os.unlink(claim.name)
        except OSError as error:
            print(f'[UPLOAD] Disk claim left for next admission: {error}')
        finally:
            claim.close()


def _upload_disk_error(needed, guest=False, writing_id=None, reap=False):
    """507 when needed bytes (for a session: its parts plus the finished file built
    next to them) do not fit besides what the open sessions still have to write.
    guest: for a guest. writing_id: a guest session admitted earlier wants to write
    needed bytes now; besides accounts only guest files being built go first.
    shortcut: guest parts in flight (64 MiB per request thread) are not counted;
    upload_min_free_gb covers them, and a full disk answers a retryable 507."""
    claimed = _oneshot_disk_claims(reap)
    for model in (SyncUploadSession, UploadSession):
        for row in _open_upload_sessions(model):
            received = sum(size for _sha, size in (_sync_parts(row) or {}).values())
            claim = (int(row.cipher_size) - received + _upload_stored_size(row.mode, row.cipher_size)
                     - _upload_built_bytes(row))
            if row.user_id is None:
                if writing_id is not None:
                    if row.id == writing_id or not row.building or not _upload_key_held(_upload_session_scope(row)):
                        continue
                elif not guest:
                    claim = min(claim, received)
            claimed += claim
    free = _statvfs_free_bytes(app.config['UPLOAD_FOLDER'])
    if free - claimed - needed >= _upload_setting_bytes('upload_min_free_gb'):
        return None
    print(f'[UPLOAD-SESSION] Refused {needed} bytes: {free} free, {claimed} promised to open uploads')
    return _upload_storage_full()


def _upload_storage_full():
    resp = _sync_error(507, 'storage_full', 'The server is low on storage. Try again later.')
    resp.headers['Retry-After'] = '300'
    return resp


def _is_disk_full(error):
    import errno
    return isinstance(error, OSError) and error.errno in (errno.ENOSPC, errno.EDQUOT)


# ─── Parts and finalizing (shared with 376) ──────────────────────────────────

def _upload_receive_part(session, index, reload, respond, renew, exact_size=None, admit=None):
    """Store one part: written to a temp name, fsynced, hash-verified, renamed.
    reload() returns the row locked FOR UPDATE, respond(row) the success answer and
    renew(row) its new expiry. exact_size: the only accepted length. admit(length):
    a last check before the part is written, returns an error or None."""
    if not _sync_session_open(session):
        return _sync_error(404, 'not_found', 'Upload session not found')
    if not 0 <= index < session.chunk_count:
        return _sync_error(400, 'bad_request', 'Part index out of range', field='index')
    expected = (request.headers.get('X-Content-SHA256') or '').strip().lower()
    if not _SYNC_SHA256_RE.fullmatch(expected):
        return _sync_error(400, 'bad_request', 'X-Content-SHA256 must be a SHA-256 hex digest', field='X-Content-SHA256')
    is_e2e = session.mode == 'e2ee'
    length = request.content_length
    if length is None and 'Transfer-Encoding' not in request.headers:
        length = 0  # HTTP: no body at all (the one part of an empty file)
    max_part = _SYNC_MAX_E2EE_PART if is_e2e else SYNC_CHUNK_SIZE
    min_part = 4 + _E2EE_GCM_TAG_SIZE if is_e2e else 0
    if length is None:
        return _sync_error(400, 'bad_request', 'Content-Length is required')
    if exact_size is not None and length != exact_size:
        return _sync_error(400, 'bad_request', f'Part {index} must be exactly {exact_size} bytes')
    if not min_part <= length <= max_part:
        return _sync_error(400, 'bad_request', f'Part size must be between {min_part} and {max_part} bytes')
    _set_request_upload_cap(max_part)
    parts = _sync_parts(session)
    payload_size = _sync_session_payload_size(session)
    if index in parts or sum(n for _sha, n in parts.values()) + length > payload_size:
        # Read the (size-checked) body first: answering mid-upload resets the
        # client's connection instead of delivering the answer.
        while request.stream.read(1024 * 1024):
            pass
        if index not in parts:
            return _sync_error(400, 'bad_request', 'Parts exceed the declared size')
        if parts[index][0] != expected:
            return _sync_error(409, 'conflict', 'A different part was already stored at this index')
        return respond(session)
    error = admit(length) if admit else None
    if error:
        while request.stream.read(1024 * 1024):
            pass
        return error
    part_dir = _sync_session_dir(session.id)
    os.makedirs(part_dir, exist_ok=True)
    # No transaction or row lock is held across the body read.
    db.session.rollback()
    tmp_path = os.path.join(part_dir, f'{index}.tmp-{secrets.token_hex(4)}')
    try:
        hasher = hashlib.sha256()
        written = 0
        prefix = b''
        with open(tmp_path, 'wb') as out:
            while written < length:
                chunk = request.stream.read(min(1024 * 1024, length - written))
                if not chunk:
                    break
                if len(prefix) < 4:
                    prefix += chunk[:4 - len(prefix)]
                hasher.update(chunk)
                out.write(chunk)
                written += len(chunk)
            out.flush()
            os.fsync(out.fileno())
        if written != length:
            return _sync_error(400, 'bad_request', 'Body shorter than Content-Length')
        if hasher.hexdigest() != expected:
            return _sync_error(400, 'bad_request', 'Part does not match X-Content-SHA256', field='X-Content-SHA256')
        if is_e2e and int.from_bytes(prefix, 'big') != length - 4:
            return _sync_error(400, 'bad_request', 'Chunk length prefix does not match the part size')

        # Publish under the session row lock so concurrent parts never lose an entry.
        session = reload()
        if not _sync_session_open(session):
            return _sync_error(404, 'not_found', 'Upload session not found')
        parts = _sync_parts(session)
        if index in parts:
            if parts[index][0] != expected:
                return _sync_error(409, 'conflict', 'A different part was already stored at this index')
            return respond(session)
        if sum(n for _sha, n in parts.values()) + length > payload_size:
            return _sync_error(400, 'bad_request', 'Parts exceed the declared size')
        os.replace(tmp_path, os.path.join(part_dir, str(index)))
        tmp_path = None
        _fsync_path(part_dir, kind='dir')
        parts[index] = (expected, length)
        session.parts_received = json.dumps(sorted([i, sha, n] for i, (sha, n) in parts.items()))
        session.updated_at = datetime.now(timezone.utc)
        session.expires_at = renew(session)
        db.session.commit()
        return respond(session)
    except OSError as e:
        if not _is_disk_full(e):
            raise
        db.session.rollback()
        print(f'[ERROR] [UPLOAD-SESSION] Disk full while storing part {index}: {e}')
        return _upload_storage_full()
    finally:
        if tmp_path and os.path.exists(tmp_path):
            os.remove(tmp_path)


def _upload_session_scope(session):
    """Upload-key lock scope. Accounts share it with /upload and /apiv1/upload."""
    if session.user_id is not None:
        return _build_upload_idempotency_scope(session.upload_id, registered_user_id=session.user_id)
    return f'guest-upload:{session.owner_key}:{session.upload_id}'


def _upload_key_held(scope):
    lock = _acquire_upload_idempotency_lock(scope, timeout=0.1)
    _release_upload_idempotency_lock(lock)
    return lock is None


def _upload_finalizing(session):
    """True while a finalizer works on this fully received session."""
    return (session.state == 'open' and len(_sync_parts(session) or ()) >= session.chunk_count
            and _upload_key_held(_upload_session_scope(session)))


def _upload_alive(session):
    """Open and not expired, or expired while its file is being built."""
    return _sync_session_open(session) or (
        session is not None and session.state == 'open' and bool(session.building)
        and _upload_key_held(_upload_session_scope(session)))


def _upload_with_key(scope, work):
    """Run work() under the upload-key locks; 503 when they are busy."""
    flock, db_lock, busy = _acquire_upload_key_locks(scope)
    try:
        if busy:
            return _sync_busy()
        db.session.rollback()  # fresh snapshot after the wait
        return work()
    finally:
        _release_upload_idempotency_database_lock(db_lock)
        _release_upload_idempotency_lock(flock)


def _upload_run_complete(model, session_id, scope, work, user_id=None, device_id=None):
    """Run work() (the finalizing step, returns a Response) on its own thread, so no
    client or proxy timeout can end it. Returns its answer, or None when it is still
    running after _UPLOAD_COMPLETE_WAIT_SECONDS. An error answer is kept in
    last_error, written under the key lock so pollers never miss it. user_id and
    device_id restore g.api_user and g.device for the sync helpers."""
    if _upload_key_held(scope):
        return None
    done = threading.Event()
    box = {}

    def recorded():
        try:
            resp = work()
        except Exception as e:
            db.session.rollback()
            print(f'[ERROR] [UPLOAD-SESSION] Finalizing {session_id} failed: {type(e).__name__}: {e}')
            if _is_disk_full(e):
                resp = _upload_storage_full()
            else:
                import traceback
                traceback.print_exc()
                resp = _sync_error(500, 'server_error', 'The upload could not be finished. Try again.')
        if resp.status_code >= 400:
            db.session.rollback()
            row = db.session.get(model, session_id)
            if row is not None:
                row.last_error = json.dumps(resp.get_json())
                db.session.commit()
        return resp

    def run():
        try:
            with app.app_context():
                if device_id is not None:
                    g.api_user = db.session.get(User, user_id)
                    g.device = db.session.get(Device, device_id)
                box['resp'] = _upload_with_key(scope, recorded)
        except Exception as e:
            print(f'[ERROR] [UPLOAD-SESSION] Finalizer of {session_id} died: {type(e).__name__}: {e}')
        finally:
            done.set()

    threading.Thread(target=run, name=f'upload-finalize-{session_id[:8]}', daemon=True).start()
    # The finalizer takes its own connection; do not sit on this one meanwhile.
    db.session.rollback()
    if not done.wait(_UPLOAD_COMPLETE_WAIT_SECONDS):
        return None
    if 'resp' in box:
        return box['resp']
    with app.app_context():
        return _sync_busy()


def _upload_detach(session):
    """Take the loaded row out of the ORM session and end the transaction, so a
    finalizer that runs for many minutes holds no read snapshot."""
    db.session.refresh(session)
    db.session.expunge(session)
    db.session.rollback()


class _UploadRejected(Exception):
    """The received parts can never become a valid file; field names the culprit."""

    def __init__(self, message, field=None):
        super().__init__(message)
        self.field = field

    def response(self):
        extra = {'field': self.field} if self.field else {}
        return _sync_error(400, 'bad_request', str(self), **extra)


def _upload_build_payload(session, parts):
    """Turn a session's parts into the payload to store, in its staging dir.
    Returns (path, (size, disk_size, content_hash, payload_checksum)). Without a
    whole-file cipher_sha256 every part is re-hashed against its receipt instead.
    Raises _UploadRejected."""
    part_dir = _sync_session_dir(session.id)
    is_e2e = session.mode == 'e2ee'
    path = os.path.join(part_dir, 'assembled' if is_e2e else 'payload.enc')
    verify_parts = not session.cipher_sha256
    try:
        if is_e2e:
            digest, size = _sync_assemble(session, parts, path, verify_parts=verify_parts)
            payload_checksum = digest
        else:
            # Encrypt straight from the parts (no assembled plaintext copy); the
            # plaintext sha256 and size checked below come out of the same pass.
            reader = _SyncPartsReader(session, parts, verify_parts=verify_parts)
            try:
                digest, payload_checksum = encrypt_file_chunked(reader, path, input_size=int(session.cipher_size))
            finally:
                reader.close()
            size = reader.size
    except (FileNotFoundError, ValueError) as e:
        # A stored part is gone or damaged: no retry of this session can succeed.
        print(f'[ERROR] [UPLOAD-SESSION] Session {session.id} has unusable stored parts: {e}')
        raise _UploadRejected('Stored parts are unusable; start the upload over') from e
    if size != int(session.cipher_size) or (session.cipher_sha256 and digest != session.cipher_sha256):
        print(f'[UPLOAD-SESSION] Session {session.id} assembled to a different size/sha256')
        raise _UploadRejected('Assembled upload does not match cipher_size/cipher_sha256', 'cipher_sha256')
    if is_e2e:
        ok, reason = validate_e2ee_container(path)
        if not ok:
            print(f'[UPLOAD-SESSION] Session {session.id} is not a valid container: {reason}')
            raise _UploadRejected(f'Not a valid encrypted container: {reason}')
    return path, (size, os.path.getsize(path), digest, payload_checksum)


def _upload_remove_built_payload(session_id):
    for name in ('assembled', 'payload.enc'):
        path = os.path.join(_sync_session_dir(session_id), name)
        if os.path.exists(path):
            os.remove(path)


def _upload_end_build(model, session_id):
    """After a finalizer, whatever its outcome: drop the built payload and the
    building mark (a mark left by a killed worker counts for nothing)."""
    _upload_remove_built_payload(session_id)
    try:
        db.session.rollback()
        model.query.filter_by(id=session_id, building=True).update({'building': False}, synchronize_session=False)
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        print(f'[WARNING] [UPLOAD-SESSION] Could not clear the building mark of {session_id}: {e}')


def _upload_complete_fields(body):
    """Optional thumbnail and digest of a complete request.
    Returns (thumbnail part, nonce, digest, error)."""
    digest = body.get('cipher_sha256')
    if digest is not None and (not isinstance(digest, str) or not _SYNC_SHA256_RE.fullmatch(digest.lower())):
        return None, None, None, _sync_error(400, 'bad_request', 'cipher_sha256 must be a SHA-256 hex digest',
                                             field='cipher_sha256')
    nonce = body.get('thumbnail_nonce')
    data = body.get('encrypted_thumbnail_b64')
    part = None
    if data is not None or nonce is not None:
        if not isinstance(data, str) or not isinstance(nonce, str):
            return None, None, None, _sync_error(
                400, 'bad_request', 'encrypted_thumbnail_b64 and thumbnail_nonce must be strings',
                field='encrypted_thumbnail_b64')
        try:
            part = io.BytesIO(base64.b64decode(data, validate=True))
        except ValueError:
            return None, None, None, _sync_error(400, 'bad_request', 'Invalid encrypted_thumbnail_b64',
                                                 field='encrypted_thumbnail_b64')
    return part, nonce, digest.lower() if digest else None, None


def _upload_set_digest(session, digest):
    """Record the digest sent with complete. Returns an error when it contradicts
    the one from create."""
    if digest and session.cipher_sha256 and session.cipher_sha256 != digest:
        return _sync_error(400, 'bad_request', 'cipher_sha256 differs from the one given at create',
                           field='cipher_sha256')
    if digest:
        session.cipher_sha256 = digest
    return None


# ─── Website and guest sessions ──────────────────────────────────────────────

def _upload_requester():
    """Who is asking. Returns (user or None, token hash, error)."""
    if request.headers.get('Authorization', '').startswith('Bearer '):
        return None, None, _sync_error(401, 'use_sync_api', 'Token clients upload through /apiv1/sync/uploads')
    if _browser_cross_site_post_blocked():
        return None, None, _sync_error(403, 'cross_site', 'Cross-site request blocked')
    token = request.headers.get('X-Upload-Token') or ''
    if not _UPLOAD_TOKEN_RE.fullmatch(token):
        return None, None, _sync_error(400, 'bad_request', 'X-Upload-Token must be 43-128 URL-safe characters',
                                       field='X-Upload-Token')
    user = None
    if 'logged_in_user_id' in session:
        user = _current_session_user()
        if user is None:
            if _session_device_locked():
                return None, None, _sync_error(403, 'app_locked', 'ONE.GY Desktop is locked')
            return None, None, _sync_error(401, 'login_required', 'Your session ended. Sign in again.')
    return user, hashlib.sha256(token.encode('ascii')).hexdigest(), None


def _upload_load(session_id):
    """The caller's session. Returns (row, error)."""
    user, token_hash, error = _upload_requester()
    if error:
        return None, error
    row = UploadSession.query.filter_by(id=session_id[:37], token_hash=token_hash).first()
    if row is None or (row.user_id is not None and user is not None and user.id != row.user_id):
        return None, _sync_error(404, 'not_found', 'Upload session not found')
    if row.user_id is not None and user is None:
        return None, _sync_error(401, 'login_required', 'Your session ended. Sign in again.')
    if row.state == 'open' and not _upload_alive(row):
        return None, _sync_error(404, 'not_found', 'Upload session expired')
    return row, None


def _upload_row(session_id):
    """The row by id, locked and re-read (finalizer and part publishing)."""
    return UploadSession.query.filter_by(id=session_id).populate_existing().with_for_update().first()


def _upload_part_size(row, index):
    """Exact body size of part index: full 64 MiB chunks, the rest last."""
    last = index == row.chunk_count - 1
    plain = int(row.plain_size) - index * SYNC_CHUNK_SIZE if last else SYNC_CHUNK_SIZE
    return plain + (4 + _E2EE_GCM_TAG_SIZE if row.mode == 'e2ee' else 0)


def _upload_expiry(row, now=None):
    now = now or datetime.now(timezone.utc)
    if row.user_id is not None:
        return _sync_session_expiry()
    if row.parts_received == '[]':
        return now + timedelta(seconds=_GUEST_UPLOAD_FIRST_PART_SECONDS)
    return min(now + timedelta(seconds=_GUEST_UPLOAD_IDLE_SECONDS),
               _sync_aware(row.created_at) + timedelta(seconds=_GUEST_UPLOAD_MAX_SECONDS))


def _upload_file_key(row):
    """File.upload_idempotency_key: the client's own id for accounts; for guests one
    derived from the secret token, so no other guest can hit it."""
    if row.user_id is not None:
        return row.upload_id
    return hashlib.sha256(f'{row.owner_key}:{row.upload_id}'.encode('utf-8')).hexdigest()


def _upload_key_file(row):
    """The File holding this upload's key, trashed ones included: the unique index
    covers them too, so nothing else can be committed under the key."""
    return File.query.filter_by(
        upload_idempotency_key=_upload_file_key(row), registered_user_id=row.user_id,
    ).populate_existing().first()


def _upload_session_receipt(row, file):
    spec = (row.owner_key, row.upload_id, row.mode, row.is_temp, row.folder_id, row.plain_size,
            row.chunk_count, row.cipher_size, row.header_b64, row.meta_json)
    return _upload_receipt(file, 'web-session', spec)


def _upload_matches_create(row, file):
    return (file.registered_user_id == row.user_id
            and (not row.cipher_sha256 or row.cipher_sha256 == file.content_hash)
            and file.upload_receipt == _upload_session_receipt(row, file))


def _upload_mark_committed(row, file_id):
    """Close row as committed; it answers polls and repeats for another day."""
    if row is not None:
        row.expires_at = datetime.now(timezone.utc) + timedelta(days=1)
        row.last_error = None
    _sync_mark_session(row, 'committed', file_id)


def _upload_mismatch(**extra):
    return _sync_error(409, 'session_mismatch', 'This upload_id belongs to a different upload', **extra)


def _upload_settle_by_key(row):
    """When a File already holds the upload key (lost response, killed worker, the
    same id used elsewhere): commit the row to it if it is this upload's file, live
    or trashed, else give the row up. Returns None (key free), 'committed' or an error."""
    file = _upload_key_file(row)
    if file is None:
        return None
    # Each attempt records its server-generated id before publishing the File.
    if file.id == row.file_id:
        _upload_mark_committed(row, file.id)
        return 'committed'
    _sync_mark_session(row, 'aborted')
    return _upload_mismatch()


def _upload_ip_hash():
    """Keyed hash of the caller's address for the per-IP limit (IPv6: its /64)."""
    raw = (get_real_ip() or '').strip()
    try:
        address = ipaddress.ip_address(raw)
        address = getattr(address, 'ipv4_mapped', None) or address
        raw = str(address if address.version == 4 else ipaddress.ip_network((address, 64), strict=False))
    except ValueError:
        pass
    secret = app.config.get('SECRET_KEY') or ''
    secret = secret if isinstance(secret, bytes) else secret.encode('utf-8')
    return hmac.new(secret, f'upload-ip:{raw}'.encode('utf-8'), hashlib.sha256).hexdigest()


def _upload_file_gone():
    return _sync_error(410, 'file_gone', 'The uploaded file no longer exists')


def _guest_address_max_bytes():
    """At-rest bytes one address may hold open: one full-size upload in its largest
    (standard) form, so a single address cannot take the whole guest cap."""
    return _upload_stored_size('standard', _upload_setting_bytes('temp_max_gb'))


def _guest_address_full(ip_hash, ledger_entries, needed):
    """True when an address may not open another upload of needed bytes: too many
    open (sessions plus /upload bodies in flight), or too many bytes reserved.
    The caller holds the guest ledger lock."""
    sizes = [int(entry['bytes']) for entry in ledger_entries if entry.get('ip') == ip_hash]
    sizes += [_upload_stored_size(mode, size) for mode, size in _open_upload_sessions(UploadSession).filter(
        UploadSession.user_id.is_(None), UploadSession.ip_hash == ip_hash
    ).with_entities(UploadSession.mode, UploadSession.cipher_size)]
    return len(sizes) >= _guest_upload_max_open() or bool(sizes) and sum(sizes) + needed > _guest_address_max_bytes()


def _guest_uploads_error():
    max_open = _guest_upload_max_open()
    resp = _sync_error(429, 'too_many_uploads', 'Too many or too large uploads open. Finish or cancel one first.',
                       max_open_sessions=max_open, max_open_bytes=_guest_address_max_bytes())
    resp.headers['Retry-After'] = '60'
    return resp


def _upload_session_response(row, status=200, finalizing=None):
    """The session body. finalizing=False: the caller holds the upload key itself."""
    if finalizing is None:
        finalizing = _upload_finalizing(row)
    parts = _sync_parts(row) or {}
    data = {
        'session_id': row.id,
        'upload_id': row.upload_id,
        'state': 'finalizing' if finalizing else {'aborted': 'failed'}.get(row.state, row.state),
        'chunk_size': SYNC_CHUNK_SIZE,
        'chunk_count': row.chunk_count,
        'parts_received': sorted(parts),
        'bytes_received': sum(size for _sha, size in parts.values()),
        'expires_at': _sync_iso(row.expires_at),
        'error': json.loads(row.last_error) if row.last_error and not finalizing and row.state != 'committed' else None,
        'result': None,
    }
    if row.state == 'committed':
        file = db.session.get(File, row.committed_file_id) if row.committed_file_id else None
        if file is None or file.is_trashed:
            return _upload_file_gone()
        if not _upload_matches_create(row, file):
            return _upload_mismatch()
        data['result'] = {**_build_upload_response_payload(file), 'expires_at': _sync_iso(file.expires_at),
                          'backup_status': _file_backup_status(file)}
    resp = jsonify(data)
    resp.status_code = status
    if (row.user_id is None and row.guest_user_id == session.get('user_id')
            and row.is_temp and row.manager_cookie_id and not request.cookies.get('onegy_manager')):
        resp.set_cookie('onegy_manager', row.manager_cookie_id, max_age=7 * 24 * 3600,
                        secure=True, samesite='Strict', httponly=True, path='/')
    return resp


def _upload_parse_spec(body, user):
    """Validate a create body. Returns (column values, error)."""
    for name in ('upload_id', 'mode', 'header_b64', 'cipher_sha256') + _UPLOAD_META_KEYS:
        if body.get(name) is not None and not isinstance(body.get(name), str):
            return None, _sync_error(400, 'bad_request', f'{name} must be a string', field=name)
    if not _SYNC_UPLOAD_ID_RE.fullmatch(body.get('upload_id') or ''):
        return None, _sync_error(400, 'bad_request', 'upload_id must be 1-64 printable characters', field='upload_id')
    mode = body.get('mode')
    if mode not in ('e2ee', 'standard'):
        return None, _sync_error(400, 'bad_request', 'mode must be e2ee or standard', field='mode')
    # Explicit: a Files page whose session ended must never turn into a public guest upload.
    is_temp = body.get('is_temp')
    if not isinstance(is_temp, bool):
        return None, _sync_error(400, 'bad_request', 'is_temp must be true or false', field='is_temp')
    folder_id = body.get('folder_id')
    if folder_id is not None and (isinstance(folder_id, bool) or not isinstance(folder_id, int) or folder_id <= 0):
        return None, _sync_error(400, 'bad_request', 'folder_id must be a folder id or null', field='folder_id')
    if mode == 'standard' and user is not None and body.get('allow_unencrypted') is not True:
        return None, _sync_error(400, 'encryption_required', 'Unencrypted upload not confirmed. Enable '
                                 'end-to-end encryption or confirm uploading without it.')
    sizes = {}
    for name in ('plain_size', 'chunk_count', 'cipher_size'):
        sizes[name], error = _sync_int_field(body, name)
        if error:
            return None, error
    plain_size, chunk_count = sizes['plain_size'], sizes['chunk_count']
    if plain_size is None:
        return None, _sync_error(400, 'bad_request', 'plain_size is required', field='plain_size')
    if chunk_count != _upload_chunk_count(plain_size):
        return None, _sync_error(400, 'bad_request', f'chunk_count must be {_upload_chunk_count(plain_size)} '
                                 'for this size', field='chunk_count')
    cipher_size = plain_size + (_e2ee_container_overhead(chunk_count) if mode == 'e2ee' else 0)
    if sizes['cipher_size'] not in (None, cipher_size):
        return None, _sync_error(400, 'bad_request', f'cipher_size must be {cipher_size}', field='cipher_size')
    digest = (body.get('cipher_sha256') or '').lower() or None
    if body.get('cipher_sha256') is not None and not _SYNC_SHA256_RE.fullmatch(digest or ''):
        return None, _sync_error(400, 'bad_request', 'cipher_sha256 must be a SHA-256 hex digest', field='cipher_sha256')

    meta = {name: body.get(name) or None for name in _UPLOAD_META_KEYS}
    header_b64 = None
    if mode == 'e2ee':
        meta['name'] = None
        for name in ('encrypted_file_key', 'file_key_nonce', 'encrypted_name', 'name_nonce'):
            if not meta[name]:
                return None, _sync_error(400, 'bad_request', f'{name} is required', field=name)
        meta['stored_extension'] = normalize_stored_extension(meta['stored_extension'])
        error = _sync_wrap_field_error((
            ('encrypted_file_key', meta['encrypted_file_key'], 48),
            ('file_key_nonce', meta['file_key_nonce'], 12),
            ('file_key_salt', meta['file_key_salt'], 32),
            ('encrypted_name', meta['encrypted_name'], None),
            ('name_nonce', meta['name_nonce'], 12),
        ))
        if error:
            return None, error
        header_b64 = body.get('header_b64')
        if not _sync_header_ok(header_b64, chunk_count):
            return None, _sync_header_error()
    else:
        meta = dict.fromkeys(_UPLOAD_META_KEYS)
        meta['name'] = sanitize_plaintext_name(body.get('name'))
        if not meta['name']:
            return None, _sync_error(400, 'bad_request', 'name is required', field='name')
    meta['short_url'] = body.get('short_url') is True
    return {
        'upload_id': body['upload_id'], 'mode': mode, 'is_temp': is_temp, 'folder_id': folder_id,
        'plain_size': plain_size, 'chunk_count': chunk_count, 'cipher_size': cipher_size,
        'cipher_sha256': digest, 'header_b64': header_b64, 'meta_json': json.dumps(meta, sort_keys=True),
    }, None


def _upload_target_error(user, folder_id, is_temp, mode):
    """Same target rules as /upload, in the session error shape."""
    _folder, _temp, error = _validate_upload_context(user, str(folder_id) if folder_id else None,
                                                     is_temp, mode == 'e2ee')
    if error:
        resp, status = error
        code = {401: 'login_required', 404: 'not_found'}.get(status, 'bad_request')
        if status == 400 and not is_temp and mode == 'standard':
            code = 'encryption_required'
        return _sync_error(status, code, resp.get_json()['error'])
    if _backup_read_only(folder_id):
        return _backup_read_only_error()
    return None


def _upload_admit(user, mode, plain_size, cipher_size, row=None):
    """Every limit a new session must pass; inserts row (when given) under the same
    locks, so concurrent creates cannot all pass. Returns an error or None."""
    limit = _upload_setting_bytes('temp_max_gb' if user is None else 'account_upload_max_gb')
    if plain_size > limit:
        return _sync_error(413, 'too_large', f'File too large. The limit is {limit / 1024 ** 3:.1f} GB.',
                           max_bytes=limit)
    stored = _upload_stored_size(mode, cipher_size)
    quota_lock = cap_lock = ledger_lock = disk_lock = None
    try:
        if user is not None:
            uid = user.id
            quota_lock = _acquire_finalize_quota_lock(uid)
            if quota_lock is None:
                return _sync_busy()
            user = db.session.get(User, uid)
            in_flight = _upload_in_flight_bytes(uid)
            if not user.has_storage_available(in_flight + stored):
                available = int(user.storage_limit_gb * 1024 ** 3) - user.get_storage_used() - in_flight
                return _sync_error(413, 'quota_exceeded', 'Not enough storage left for this upload.',
                                   available_bytes=max(available, 0))
        else:
            # The cap lock covers one-shot finalizes, the ledger lock one-shot admissions.
            cap_lock = _acquire_upload_idempotency_lock('guest_temp_cap', timeout=_UPLOAD_ADMISSION_WAIT_SECONDS)
            if cap_lock is None:
                return _sync_busy()
            ledger_lock = _acquire_scoped_lock(_GUEST_TEMP_INFLIGHT_SCOPE, prefix='guest',
                                               timeout=_UPLOAD_ADMISSION_WAIT_SECONDS)
            if ledger_lock is None:
                return _sync_busy()
            db.session.rollback()
            entries = _read_guest_temp_inflight_entries()
            if _guest_address_full(_upload_ip_hash(), entries, stored):
                return _guest_uploads_error()
            cap = _upload_setting_bytes('temp_total_max_gb')
            if cap > 0:
                used = (_guest_temp_storage_used_bytes() + _guest_upload_session_reserved_bytes()
                        + _sum_guest_temp_inflight(entries))
                if used + stored > cap:
                    resp = _sync_error(507, 'guest_storage_full', 'Temporary storage is full. Please try again later.')
                    resp.headers['Retry-After'] = '600'
                    return resp
        disk_lock = _acquire_upload_disk_lock()
        if disk_lock is None:
            return _sync_busy()
        error = _upload_disk_error(cipher_size + stored, guest=user is None)
        if error:
            return error
        if row is not None:
            db.session.add(row)
            db.session.commit()
        return None
    finally:
        _release_scoped_lock(disk_lock)
        _release_scoped_lock(ledger_lock)
        _release_upload_idempotency_lock(cap_lock)
        _release_user_quota_lock(quota_lock)


@app.route('/upload/limits', methods=['GET'])
@limiter.limit(_UPLOAD_STATUS_RATE)
def upload_limits():
    """Limits for the caller, plus an advisory preflight when size is given."""
    user = _current_session_user() if 'logged_in_user_id' in session else None
    guest_max = _upload_setting_bytes('temp_max_gb')
    account_max = _upload_setting_bytes('account_upload_max_gb')
    data = {
        'protocol': 1,
        'chunk_size': SYNC_CHUNK_SIZE,
        'max_parallel_parts': _UPLOAD_MAX_PARALLEL_PARTS,
        'modes': ['e2ee', 'standard'],
        'signed_in': user is not None,
        'max_bytes': account_max if user is not None else guest_max,
        'oneshot_max_bytes': (min(app.config['MAX_CONTENT_LENGTH'], account_max) if user is not None
                              else int(_guest_oneshot_max_gb() * 1024 ** 3)),
        'guest': {
            'enabled': get_setting('allow_temp_uploads'),
            'max_bytes': guest_max,
            'max_open_sessions': _guest_upload_max_open(),
            'max_open_bytes': _guest_address_max_bytes(),
            'file_expires_in': _TEMP_FILE_LIFETIME_SECONDS,
        },
        'account': None,
        'remote_backup_max_bytes': _upload_setting_bytes('remote_backup_max_gb'),
    }
    if user is not None:
        used, limit = user.get_storage_used(), int(user.storage_limit_gb * 1024 ** 3)
        data['account'] = {'max_bytes': account_max, 'storage_used': used, 'storage_limit': limit,
                           'available_bytes': max(limit - used - _upload_in_flight_bytes(user.id), 0)}
    if 'size' in request.args:
        size, error = _sync_int_field(request.args, 'size')
        mode = request.args.get('mode', 'e2ee')
        if error or size is None or mode not in ('e2ee', 'standard'):
            return error or _sync_error(400, 'bad_request', 'size and mode (e2ee or standard) are required')
        if user is None and not data['guest']['enabled']:
            error = _sync_error(401, 'login_required', 'Login required to upload files')
        else:
            cipher_size = size + (_e2ee_container_overhead(_upload_chunk_count(size)) if mode == 'e2ee' else 0)
            error = _upload_admit(user, mode, size, cipher_size)
        data['preflight'] = {'ok': error is None, **(error.get_json() if error else {})}
    return jsonify(data)


@app.route('/upload/sessions', methods=['POST'])
@csrf.exempt
@limiter.limit(upload_rate_limit)
def upload_session_create():
    """Open an upload session, or resume the one with the same upload_id."""
    user, token_hash, error = _upload_requester()
    if error:
        return error
    body = _sync_json_body()
    if body is None:
        return _sync_error(400, 'bad_request', 'JSON object body required')
    if user is not None:
        from flask_wtf.csrf import validate_csrf
        try:
            validate_csrf(request.headers.get('X-CSRFToken') or request.headers.get('X-CSRF-Token'))
        except Exception:
            return _sync_error(400, 'csrf', 'CSRF validation failed. Please refresh and try again.')
    elif not get_setting('allow_temp_uploads'):
        return _sync_error(401, 'login_required', 'Login required to upload files')
    spec, error = _upload_parse_spec(body, user)
    if error:
        return error
    user_id = user.id if user is not None else None
    # Guest ownership ids are minted here, never taken from the request (see /upload).
    if 'user_id' not in session:
        session['user_id'] = str(uuid.uuid4())
    row = UploadSession(
        id=str(uuid.uuid4()), user_id=user_id, owner_key=f'user:{user_id}' if user is not None else token_hash,
        token_hash=token_hash, file_id=str(uuid.uuid4()),
        guest_user_id=str(uuid.uuid4()) if user is not None else session['user_id'],
        manager_cookie_id=((request.cookies.get('onegy_manager') or '')[:64] or secrets.token_hex(32)
                           if user is None and spec['is_temp'] else None),
        ip_hash=_upload_ip_hash(), parts_received='[]', state='open',
        created_at=datetime.now(timezone.utc), **spec)
    row.expires_at = _upload_expiry(row)

    def find_open():
        return UploadSession.query.filter_by(owner_key=row.owner_key, upload_id=row.upload_id).first()

    def resume(found):
        for name, value in spec.items():
            if name == 'cipher_sha256' and value is None:
                continue  # The original client may have supplied it only at complete.
            if getattr(found, name) != value:
                return _upload_mismatch(field=name)
        if found.token_hash != token_hash:
            # The signed-in owner lost the token (guests are found by theirs).
            found.token_hash = token_hash
            db.session.commit()
        return None

    found = find_open()
    if found is not None and _upload_finalizing(found):
        return resume(found) or _upload_session_response(found, finalizing=True)

    def work():
        found = find_open()
        if found is not None and (found.state == 'committed' or _sync_session_open(found)):
            error = resume(found)
            if not error and found.state == 'open':
                settled = _upload_settle_by_key(found)
                error = settled if settled != 'committed' else None
            return error or _upload_session_response(found, finalizing=False)
        existing = _upload_key_file(row)
        if found is not None:
            # Don't forget a known conflict and then accept the other file on retry.
            if existing is not None and existing.id != found.file_id:
                return _upload_mismatch()
            # Failed or expired: start over under the same upload_id.
            stale_id = found.id
            db.session.delete(found)
            db.session.commit()
            _sync_remove_dir(_sync_session_dir(stale_id))
        if existing is not None:
            # Only this exact session specification can recover an expired receipt.
            if not _upload_matches_create(row, existing):
                return _upload_mismatch()
            if existing.is_trashed:
                return _upload_file_gone()
            db.session.add(row)
            _upload_mark_committed(row, existing.id)
            return _upload_session_response(row, finalizing=False)
        owner = db.session.get(User, user_id) if user_id is not None else None
        error = (_upload_target_error(owner, row.folder_id, row.is_temp, row.mode)
                 or _upload_admit(owner, row.mode, row.plain_size, row.cipher_size, row=row))
        if error:
            return error
        os.makedirs(_sync_session_dir(row.id), exist_ok=True)
        print(f'[UPLOAD-SESSION] Opened {row.id} ({"guest" if user_id is None else f"user {user_id}"}, {row.mode}, '
              f'{row.chunk_count} part(s), {row.cipher_size} bytes)')
        return _upload_session_response(row, status=201, finalizing=False)

    return _upload_with_key(_upload_session_scope(row), work)


@app.route('/upload/sessions/<session_id>', methods=['GET'])
@limiter.limit(_UPLOAD_STATUS_RATE)
def upload_session_status(session_id):
    row, error = _upload_load(session_id)
    return error or _upload_session_response(row)


@app.route('/upload/sessions/<session_id>/parts/<int:index>', methods=['PUT'])
@csrf.exempt
@limiter.limit(_UPLOAD_PART_RATE)
def upload_session_part(session_id, index):
    row, error = _upload_load(session_id)
    if error:
        return error
    row_id = row.id

    def respond(row):
        parts = _sync_parts(row)
        return jsonify({'session_id': row.id, 'index': index, 'parts_count': len(parts),
                        'bytes_received': sum(size for _sha, size in parts.values()),
                        'expires_at': _sync_iso(row.expires_at)})

    admit = None
    if row.user_id is None:
        def admit(length):
            return _upload_disk_error(length, writing_id=row_id)
    return _upload_receive_part(row, index, lambda: _upload_row(row_id), respond, _upload_expiry,
                                exact_size=_upload_part_size(row, index) if index < row.chunk_count else None,
                                admit=admit)


@app.route('/upload/sessions/<session_id>/complete', methods=['POST'])
@csrf.exempt
@limiter.limit(upload_rate_limit)
def upload_session_complete(session_id):
    row, error = _upload_load(session_id)
    if error:
        return error
    body = _sync_json_body()
    if body is None:
        if request.get_data(cache=True):
            return _sync_error(400, 'bad_request', 'JSON object body required')
        body = {}
    thumb_part, thumb_nonce, digest, error = _upload_complete_fields(body)
    if error:
        return error
    # Re-read after parsing under FOR UPDATE. Concurrent completes must not
    # both see an empty digest and overwrite each other before the worker starts.
    token_hash = row.token_hash
    row = _upload_row(row.id)
    if row is None or row.token_hash != token_hash:
        return _sync_error(404, 'not_found', 'Upload session not found')
    if digest and row.cipher_sha256 and row.cipher_sha256 != digest:
        return _upload_mismatch(field='cipher_sha256')
    if row.state != 'open' or _upload_finalizing(row):
        if digest and row.state == 'open' and not row.cipher_sha256:
            return _upload_mismatch(field='cipher_sha256')
        if digest and row.state == 'committed':
            file = db.session.get(File, row.committed_file_id)
            if file and file.content_hash != digest:
                return _upload_mismatch(field='cipher_sha256')
        return _upload_session_response(row, status=200 if row.state != 'open' else 202)
    parts = _sync_parts(row)
    missing = [i for i in range(row.chunk_count) if i not in parts]
    if missing:
        return _sync_error(400, 'parts_missing', 'Parts are missing', missing=missing[:1000])
    error = _upload_set_digest(row, digest)
    if error:
        return error
    if row.user_id is None and row.is_temp:
        # The upload may have been resumed under newer cookies: this browser manages the file.
        manager_cookie = request.cookies.get('onegy_manager') or ''
        if 0 < len(manager_cookie) <= 64:
            row.manager_cookie_id = manager_cookie
        elif session.get('user_id') != row.guest_user_id:
            # A token holder must never receive another browser's manager cookie.
            row.manager_cookie_id = secrets.token_hex(32)
        if session.get('user_id'):
            row.guest_user_id = session['user_id']
    row_id, scope = row.id, _upload_session_scope(row)
    db.session.commit()
    resp = _upload_run_complete(UploadSession, row_id, scope,
                                lambda: _upload_finalize(row_id, thumb_part, thumb_nonce))
    db.session.rollback()
    row = db.session.get(UploadSession, row_id)
    if row is None:
        return _sync_error(404, 'not_found', 'Upload session not found')
    if resp is None:
        return _upload_session_response(row, status=200 if row.state == 'committed' else 202,
                                        finalizing=row.state == 'open')
    if resp.status_code >= 400:
        resp.set_data(json.dumps({**resp.get_json(), 'state': 'open' if _sync_session_open(row) else 'failed'}))
        return resp
    return _upload_session_response(row)


@app.route('/upload/sessions/<session_id>', methods=['DELETE'])
@csrf.exempt
@limiter.limit(_UPLOAD_STATUS_RATE)
def upload_session_delete(session_id):
    row, error = _upload_load(session_id)
    if error:
        return error
    if _upload_finalizing(row):
        return _sync_error(409, 'finalizing', 'The upload is being finished')
    row_id = row.id

    def work():
        UploadSession.query.filter_by(id=row_id).delete(synchronize_session=False)
        db.session.commit()
        _sync_remove_dir(_sync_session_dir(row_id))
        print(f'[UPLOAD-SESSION] Deleted {row_id}')
        return app.response_class(status=204)

    return _upload_with_key(_upload_session_scope(row), work)


def _upload_finalize(session_id, thumb_part, thumb_nonce):
    """Build and commit a fully received session. Runs on the finalizer thread under
    the upload-key locks. Errors that can heal (quota, disk, folder) keep the parts."""
    row = _upload_row(session_id)
    if row is not None and row.state == 'committed':
        return jsonify({})
    if not _sync_session_open(row):
        db.session.rollback()
        return _sync_error(404, 'not_found', 'Upload session not found')
    settled = _upload_settle_by_key(row)
    if settled is not None:
        return jsonify({}) if settled == 'committed' else settled
    parts = _sync_parts(row)
    if len(parts) != row.chunk_count:
        return _sync_error(400, 'parts_missing', 'Parts are missing',
                           missing=[i for i in range(row.chunk_count) if i not in parts][:1000])
    disk_lock = None
    try:
        if row.user_id is None:
            # Admitted long ago without holding its space against accounts: check again.
            stored = _upload_stored_size(row.mode, row.cipher_size)
            db.session.rollback()  # no row lock while waiting
            disk_lock = _acquire_upload_disk_lock()
            if disk_lock is None:
                return _sync_busy()
            _upload_remove_built_payload(session_id)  # left by a killed worker
            error = _upload_disk_error(stored, writing_id=session_id)
            if error:
                return error
            row = _upload_row(session_id)
        # building keeps the reservation, and polling, alive past expires_at; a guest's
        # total lifetime is never extended for it.
        row.building = True
        row.expires_at = _upload_expiry(row)
        row.last_error = None
        db.session.commit()
    finally:
        _release_scoped_lock(disk_lock)
    _upload_detach(row)
    try:
        try:
            payload_path, sums = _upload_build_payload(row, parts)
        except _UploadRejected as e:
            _sync_mark_session(_upload_row(session_id), 'aborted')
            return e.response()
        error, file_id = _upload_commit_file(row, payload_path, sums, thumb_part, thumb_nonce)
        if error:
            return error
        _upload_mark_committed(_upload_row(session_id), file_id)
        return jsonify({})
    finally:
        _upload_end_build(UploadSession, session_id)


def _upload_commit_file(row, payload_path, sums, thumb_part, thumb_nonce):
    """Commit the File of a session, with the same column rules as /upload.
    Returns (error, file id)."""
    size, disk_size, content_hash, payload_checksum = sums
    meta = json.loads(row.meta_json)
    is_e2e = row.mode == 'e2ee'
    user = db.session.get(User, row.user_id) if row.user_id is not None else None
    if row.user_id is not None and user is None:
        return _sync_error(404, 'not_found', 'User not found'), None
    # Each attempt gets a fresh id. Hold its rewrite lock against orphan cleanup.
    file_id = str(uuid.uuid4())
    publication_lock = _acquire_file_rewrite_lock(file_id, timeout=0)
    if publication_lock is None:
        return _sync_busy(), None
    quota_lock = None
    try:
        if user is not None:
            quota_lock = _acquire_finalize_quota_lock(row.user_id)
            if quota_lock is None:
                return _sync_busy(), None
            user = db.session.get(User, row.user_id)
        error = _upload_target_error(user, row.folder_id, row.is_temp, row.mode)
        if error:
            return error, None
        # A guest session has held its share of the guest cap since create.
        if user is not None and not user.has_storage_available(disk_size):
            return _sync_error(413, 'quota_exceeded', 'Not enough storage left for this upload.'), None
        # Record the id before publication.
        UploadSession.query.filter_by(id=row.id).update({'file_id': file_id}, synchronize_session=False)
        db.session.commit()
        file_record = File(
            id=file_id,
            orig_name=f'encrypted_{file_id[:8]}{meta["stored_extension"] or ""}' if is_e2e else meta['name'],
            filename=f'{file_id}.enc',
            size=size,
            expires_at=(datetime.now(timezone.utc) + timedelta(seconds=_TEMP_FILE_LIFETIME_SECONDS)
                        if row.is_temp else None),
            is_public=bool(row.is_temp),
            management_token=str(uuid.uuid4()),
            user_id=str(uuid.uuid4()) if row.user_id is not None else row.guest_user_id,
            registered_user_id=row.user_id,
            folder_id=row.folder_id,
            is_e2e_encrypted=is_e2e,
            encrypted_file_key=meta['encrypted_file_key'],
            file_key_nonce=meta['file_key_nonce'],
            file_key_salt=meta['file_key_salt'],
            encrypted_name=meta['encrypted_name'],
            name_nonce=meta['name_nonce'],
            stored_extension=meta['stored_extension'],
            is_legacy_encrypted=not is_e2e,
            short_code=generate_short_code() if meta['short_url'] else None,
            is_temp_upload=bool(row.is_temp),
            manager_cookie_id=row.manager_cookie_id if row.user_id is None else None,
            upload_idempotency_key=_upload_file_key(row),
            content_hash=content_hash,
            payload_checksum=payload_checksum,
            disk_size=disk_size,
        )
        file_record.upload_receipt = _upload_session_receipt(row, file_record)
        key_scope = {'registered_user_id': row.user_id} if row.user_id is not None else {
            'user_id': row.guest_user_id, 'manager_cookie': row.manager_cookie_id}
        outcome, committed = _commit_new_upload(
            file_record, payload_path, row.user_id, key_scope,
            thumbnail_part=thumb_part, thumbnail_nonce=thumb_nonce, log_prefix='UPLOAD-SESSION')
    finally:
        _release_user_quota_lock(quota_lock)
        _release_file_rewrite_lock(publication_lock)
    if outcome == 'folder_missing':
        return _sync_error(404, 'not_found', 'Folder not found'), None
    if outcome in ('db_error', 'lock_lost'):
        return _sync_busy(), None
    if outcome == 'reused' and committed.id != file_id:
        _sync_mark_session(_upload_row(row.id), 'aborted')
        return _upload_mismatch(), None
    file_id = committed.id
    print(f'[UPLOAD-SESSION] Committed file {file_id} ({row.mode}, {disk_size} bytes) from session {row.id}')
    if not is_e2e:
        _schedule_thumbnail_bg(file_id, log_prefix='UPLOAD-SESSION')
    check_storage()
    return None, file_id
