# Desktop sync API: one-shot uploads, upload sessions and replace (desktop/docs/sync-api.md).
#
# Every upload ends in _sync_commit_upload(): creates go through
# _commit_new_upload() (100, shared with /upload); replaces go through the
# staged-rewrite pipeline (store_file_staged -> commit -> finalize) under the
# file's rewrite lock, so a crash never leaves a half-written payload; the
# previous payload becomes a file version (377_file_versions.py). Session
# parts are staged in <UPLOAD_FOLDER>/.sync-sessions/<session id>/ (never
# replicated) and assembled there, on the payload's filesystem. upload_id is the
# idempotency key (File.upload_idempotency_key, unique per user) and every write
# for one key runs under the upload-key locks. Lock order: upload key -> file
# rewrite -> quota -> lifecycle -> user row -> file row. E2EE names are never logged.
# Part storage, disk admission and the off-request finalizer are shared with the
# website/guest sessions: 275_upload_sessions.py.

_SYNC_SESSIONS_DIRNAME = '.sync-sessions'
_SYNC_UPLOAD_ID_RE = re.compile(r'[\x21-\x7e]{1,64}')
_SYNC_SHA256_RE = re.compile(r'[0-9a-f]{64}')
_SYNC_INT_RE = re.compile(r'[0-9]{1,18}')
# One framed E2EE chunk: len BE32 || ciphertext || tag.
_SYNC_MAX_E2EE_PART = 4 + _E2EE_MAX_CHUNK_RECORD
# Non-final parts carry at least 1 MiB (the floor validate_e2ee_container()
# assumes), which bounds chunk_count and so the number of part files.
_SYNC_MIN_PART_PAYLOAD = 1024 * 1024
# Orphaned staging dirs (no session row) are kept at least this long.
_SYNC_ORPHAN_MIN_AGE_SECONDS = 3600
_SYNC_META_KEYS = ('encrypted_file_key', 'file_key_nonce', 'encrypted_name', 'name_nonce',
                   'stored_extension', 'encrypted_meta', 'meta_nonce', 'name') + _SYNC_FOLDER_LINK_FIELDS
_SYNC_E2EE_KEY_FIELDS = ('encrypted_file_key', 'file_key_nonce', 'encrypted_name', 'name_nonce', 'stored_extension')


def _sync_sessions_root():
    root = os.path.join(app.config['UPLOAD_FOLDER'], _SYNC_SESSIONS_DIRNAME)
    os.makedirs(root, exist_ok=True)
    return root


def _sync_session_dir(session_id):
    return os.path.join(_sync_sessions_root(), session_id)


def _sync_remove_dir(path):
    try:
        shutil.rmtree(path)
    except FileNotFoundError:
        pass
    except OSError as e:
        print(f'[SYNC-UPLOAD] Could not remove staging dir {path}: {e}')


def _sync_aware(dt):
    return dt.replace(tzinfo=timezone.utc) if dt is not None and dt.tzinfo is None else dt


def _sync_busy(message='Server busy, try again later'):
    resp = _sync_error(503, 'busy', message)
    resp.headers['Retry-After'] = '30'
    return resp


def _sync_uploaded_node(file):
    """The node an upload answers with: plus where its remote copy stands."""
    return {**_sync_file_node(file), 'backup_status': _file_backup_status(file)}


def _sync_existing_response(file):
    return jsonify({'existing': True, 'node': _sync_uploaded_node(file)})


def _sync_is_uuid4(value):
    try:
        parsed = uuid.UUID(value)
    except (TypeError, ValueError, AttributeError):
        return False
    return parsed.version == 4 and str(parsed) == value


def _sync_int_field(data, name):
    """Optional non-negative integer from JSON (int) or a form (digit string).
    Returns (value or None, error)."""
    value = data.get(name)
    if value is None or value == '':
        return None, None
    if isinstance(value, str) and _SYNC_INT_RE.fullmatch(value):
        value = int(value)
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None, _sync_error(400, 'bad_request', f'{name} must be a non-negative integer', field=name)
    return value, None


# ─── Upload spec (fields shared by one-shot and session uploads) ─────────────

def _sync_parse_spec(data):
    """Validate the upload fields of a form or JSON body. Returns (spec, error);
    spec is a flat dict that also carries the _SYNC_META_KEYS values."""
    for name in ('upload_id', 'file_id', 'mode', 'replace_file_id') + _SYNC_META_KEYS:
        if data.get(name) is not None and not isinstance(data.get(name), str):
            return None, _sync_error(400, 'bad_request', f'{name} must be a string', field=name)
    upload_id = data.get('upload_id') or ''
    if not _SYNC_UPLOAD_ID_RE.fullmatch(upload_id):
        return None, _sync_error(400, 'bad_request', 'upload_id must be 1-64 printable characters', field='upload_id')
    mode = data.get('mode')
    if mode not in ('e2ee', 'standard'):
        return None, _sync_error(400, 'bad_request', 'mode must be e2ee or standard', field='mode')
    folder_id, error = _sync_int_field(data, 'folder_id')
    if error:
        return None, error
    require_snapshot = 'snapshot_base_content_version' in data
    if require_snapshot and ('base_content_version' in data or not data.get('replace_file_id')):
        return None, _sync_error(400, 'bad_request', 'Expected a guarded replace', field='snapshot_base_content_version')
    base_version, error = _sync_int_field(data, 'snapshot_base_content_version' if require_snapshot else 'base_content_version')
    if error:
        return None, error
    _wrap, error = _sync_folder_link_wrap(data)
    if error:
        return None, error
    spec = {key: data.get(key) or None for key in _SYNC_META_KEYS}
    if require_snapshot:
        spec['require_snapshot'] = True
    spec.update(upload_id=upload_id, mode=mode, folder_id=folder_id or None,
                replace_file_id=data.get('replace_file_id') or None,
                base_content_version=base_version, file_id=data.get('file_id') or None)
    is_e2e = mode == 'e2ee'

    if spec['replace_file_id']:
        if spec['file_id'] and spec['file_id'] != spec['replace_file_id']:
            return None, _sync_error(400, 'bad_request', 'file_id differs from replace_file_id', field='file_id')
        if len(spec['replace_file_id']) > 36:
            return None, _sync_error(400, 'bad_request', 'Invalid replace_file_id', field='replace_file_id')
        if base_version is None:
            return None, _sync_error(400, 'bad_request', 'base_content_version is required', field='base_content_version')
        # The client re-encrypted with the existing key: names, keys and link wraps stay as they are.
        for name in _SYNC_E2EE_KEY_FIELDS + _SYNC_FOLDER_LINK_FIELDS + ('name',):
            if spec[name]:
                return None, _sync_error(400, 'bad_request', f'{name} cannot change on replace', field=name)
        spec['file_id'] = spec['replace_file_id']
    elif spec['file_id'] and not _sync_is_uuid4(spec['file_id']):
        return None, _sync_error(400, 'bad_request', 'file_id must be a UUID v4', field='file_id')

    if is_e2e:
        if bool(spec['encrypted_meta']) != bool(spec['meta_nonce']):
            return None, _sync_error(400, 'bad_request', 'encrypted_meta and meta_nonce go together', field='encrypted_meta')
        if not spec['replace_file_id']:
            for name in ('encrypted_file_key', 'file_key_nonce', 'encrypted_name', 'name_nonce'):
                if not spec[name]:
                    return None, _sync_error(400, 'bad_request', f'{name} is required', field=name)
            spec['stored_extension'] = normalize_stored_extension(spec['stored_extension'])
        error = _sync_wrap_field_error((
            ('encrypted_file_key', spec['encrypted_file_key'], 48),
            ('file_key_nonce', spec['file_key_nonce'], 12),
            ('encrypted_name', spec['encrypted_name'], None),
            ('name_nonce', spec['name_nonce'], 12),
            ('encrypted_meta', spec['encrypted_meta'], None),
            ('meta_nonce', spec['meta_nonce'], 12),
        ))
        if error:
            return None, error
    else:
        for name in _SYNC_E2EE_KEY_FIELDS + _SYNC_FOLDER_LINK_FIELDS + ('encrypted_meta', 'meta_nonce'):
            if spec[name]:
                return None, _sync_error(400, 'bad_request', f'{name} requires mode e2ee', field=name)
        if not spec['replace_file_id']:
            spec['name'] = sanitize_plaintext_name(spec['name'])
            if not spec['name']:
                return None, _sync_error(400, 'bad_request', 'name is required', field='name')
    return spec, None


def _sync_replace_error(file, spec):
    """Why a replace of file may not proceed, or None."""
    if not file or file.is_trashed:
        return _sync_error(404, 'not_found', 'File not found')
    if bool(file.is_e2e_encrypted) != (spec['mode'] == 'e2ee'):
        return _sync_error(400, 'bad_request', 'Replace cannot change the encryption mode', field='mode')
    if _backup_read_only(file.folder_id):
        return _backup_read_only_error()
    if _file_generation_closed(file):
        return _sync_error(410, 'file_gone', 'The file has expired or reached its download limit')
    if int(file.content_version or 1) != spec['base_content_version']:
        return _sync_error(409, 'conflict', 'The file changed on the server', current=_sync_file_node(file))
    return None


def _sync_check_target(spec):
    """Create: folder live and writable, mode allowed there, file_id free.
    Replace: see _sync_replace_error. Returns an error response or None."""
    if spec['replace_file_id']:
        return _sync_replace_error(_sync_load_owned_file(spec['replace_file_id']), spec)
    folder_id = spec['folder_id']
    _, _, error = _validate_upload_context(g.api_user, str(folder_id) if folder_id else None,
                                           False, spec['mode'] == 'e2ee')
    if error:
        resp, status = error
        return _sync_error(status, 'not_found' if status == 404 else 'bad_request', resp.get_json()['error'])
    if _backup_read_only(folder_id):
        return _backup_read_only_error()
    if spec['file_id'] and _sync_file_id_taken(spec['file_id'], spec.get('session_id'), spec.get('disk_size')):
        return _sync_error(409, 'conflict', 'file_id is already taken', field='file_id')
    return None


def _sync_file_id_ever_used(file_id):
    """True when file_id names a File row (live, trashed or a version) or was
    ever used: retired by a hard delete, or still leaving storage traces
    (replica rows, queued remote deletes, a local payload). Reusing it would
    serve new content on the old public link /f/<id> and cancel the old
    payload's remote deletes."""
    storage_keys = (file_id, f'{file_id}.enc', f'{file_id}.jpg', f'{file_id}.e2e')
    return bool(
        db.session.query(File.id).filter(File.id == file_id).first()
        or db.session.query(RetiredFileId.id).filter(RetiredFileId.id == file_id).first()
        or db.session.query(FileReplica.id).filter(FileReplica.file_id == file_id).first()
        or db.session.query(ThumbnailReplica.id).filter(ThumbnailReplica.file_id == file_id).first()
        or db.session.query(PendingRemoteDelete.id).filter(PendingRemoteDelete.file_id.in_(storage_keys)).first()
        or os.path.lexists(_local_payload_path(f'{file_id}.enc')))


def _sync_file_id_taken(file_id, session_id=None, disk_size=None):
    """_sync_file_id_ever_used(), except for what a crashed or failed publish of this
    very session left under the id it had claimed. The claim (file_id_claimed_at) was
    committed under the file's rewrite lock when nothing had used the id, and keeps
    every other upload off it, so a payload of the right size, or a tombstone newer
    than the claim and queued with no live row, can only be its own. Rows, retired
    ids, replicas and anything older stay proof of another file."""
    import stat as stat_mod
    claims = SyncUploadSession.query.filter(
        SyncUploadSession.file_id == file_id, SyncUploadSession.state == 'open',
        SyncUploadSession.file_id_claimed_at.isnot(None)).all()
    if any(claim.id != session_id for claim in claims):
        return True
    if not claims:
        return _sync_file_id_ever_used(file_id)
    if (db.session.query(File.id).filter(File.id == file_id).first()
            or db.session.query(RetiredFileId.id).filter(RetiredFileId.id == file_id).first()
            or db.session.query(FileReplica.id).filter(FileReplica.file_id == file_id).first()
            or db.session.query(ThumbnailReplica.id).filter(ThumbnailReplica.file_id == file_id).first()):
        return True
    claimed_at = _sync_aware(claims[0].file_id_claimed_at)
    for tombstone in PendingRemoteDelete.query.filter(PendingRemoteDelete.file_id.in_(
            (file_id, f'{file_id}.enc', f'{file_id}.jpg', f'{file_id}.e2e'))):
        if tombstone.generation or not tombstone.created_at or _sync_aware(tombstone.created_at) < claimed_at:
            return True
    try:
        payload = os.lstat(_local_payload_path(f'{file_id}.enc'))
    except FileNotFoundError:
        return False
    return not stat_mod.S_ISREG(payload.st_mode) or payload.st_size != disk_size


def _sync_upload_key_file(upload_id):
    """The user's File holding this upload key in any state (trashed and website temp
    files too): the unique index covers them all."""
    return File.query.filter_by(registered_user_id=g.api_user.id, upload_idempotency_key=upload_id).options(
        db.defer(File.thumbnail_data), db.defer(File.encrypted_thumbnail_data)).populate_existing().first()


def _sync_made_file(session, file):
    """A client can propose the same file_id twice. Only the claim recorded
    under the rewrite lock before publishing ties the id to this session."""
    return not file.is_temp_upload and session.file_id_claimed_at is not None and file.id == session.file_id


def _sync_settle_by_key(session):
    """A File already holds a create session's upload key: answer with it when the
    session made it (live or trashed), else give the session up, since its file could
    never be committed. None when the key is free. Replaces never take the key."""
    file = _sync_upload_key_file(session.upload_id) if not session.replace_file_id else None
    if file is None:
        return None
    if session.state == 'aborted':
        return _sync_upload_key_taken()  # abort released any file_id claim
    if _sync_made_file(session, file):
        # Committed before the session row was updated (crash, lost response).
        _sync_mark_session(session, 'committed', file.id)
        return _sync_committed_session_response(session)
    _sync_mark_session(session, 'aborted')
    return _sync_upload_key_taken()


def _sync_upload_key_taken():
    return _sync_error(409, 'conflict', 'upload_id was already used by another upload', field='upload_id')


def _sync_find_existing(upload_id):
    """The live synced file created with this upload_id. AUDIT FIX (U4): only rows
    the sync loader serves (no temp/website-only rows)."""
    return _sync_owned_files_query(g.api_user.id).filter(
        File.upload_idempotency_key == upload_id, File.is_trashed == False,
    ).populate_existing().order_by(File.upload_time.desc()).first()


def _sync_record_oneshot_replace(spec, file):
    """AUDIT FIX (U4): a replace keeps the file's create upload_id, so a repeat of
    a one-shot replace is answered by a committed session row (until it expires,
    like session uploads). Added to the replace's own transaction (no commit), so
    a committed replace always has it; a stale row's parts dir is left to the
    orphan sweep of _cleanup_expired_sync_upload_sessions()."""
    uid = g.api_user.id
    stale = SyncUploadSession.query.filter_by(user_id=uid, upload_id=spec['upload_id']).first()
    if stale is not None:
        db.session.delete(stale)
        db.session.flush()
    db.session.add(SyncUploadSession(
        user_id=uid, device_id=g.device.id, upload_id=spec['upload_id'], file_id=file.id,
        folder_id=file.folder_id, replace_file_id=file.id, base_content_version=spec['base_content_version'],
        mode=spec['mode'], chunk_count=1, cipher_size=file.size,
        cipher_sha256=file.content_hash, parts_received='[]',
        meta_json=json.dumps({'oneshot': _upload_receipt(file, 'sync-replace', spec)}),
        expires_at=_sync_session_expiry(), state='committed', committed_file_id=file.id))


# ─── Commit (create or replace) ──────────────────────────────────────────────

def _sync_commit_upload(spec, staged_path, work_dir, thumbnail_part=None, thumbnail_nonce=None,
                        record_replace=None):
    """Validate and commit a one-shot upload. staged_path is the container (E2EE) or
    the plaintext (standard) and is consumed. See _sync_commit_payload."""
    if spec['mode'] == 'e2ee':
        ok, reason = validate_e2ee_container(staged_path)
        if not ok:
            print(f'[SYNC-UPLOAD] Rejected container for upload {spec["upload_id"]}: {reason}')
            return _sync_error(400, 'bad_request', f'Not a valid encrypted container: {reason}', field='file'), None
        payload_path = staged_path
        size = os.path.getsize(staged_path)
        content_hash = payload_checksum = _sha256_file(staged_path)
    else:
        payload_path = os.path.join(work_dir, 'payload.enc')
        size = os.path.getsize(staged_path)
        content_hash, payload_checksum = encrypt_file_chunked(staged_path, payload_path)
    sums = (size, os.path.getsize(payload_path), content_hash, payload_checksum)
    return _sync_commit_payload(spec, payload_path, sums, thumbnail_part, thumbnail_nonce, record_replace)


def _sync_commit_payload(spec, payload_path, sums, thumbnail_part=None, thumbnail_nonce=None, record_replace=None):
    """Commit a payload ready to store; sums is (size, disk size, content hash,
    payload checksum). The caller holds the upload-key locks and found no existing
    upload for spec['upload_id']. record_replace(file) records a replace inside its
    commit (see _sync_replace_file). Returns (response, committed file id or None)."""
    if spec['replace_file_id']:
        return _sync_replace_file(spec, payload_path, sums, thumbnail_part, thumbnail_nonce, record_replace)
    return _sync_create_file(spec, payload_path, sums, thumbnail_part, thumbnail_nonce)


def _sync_create_file(spec, payload_path, sums, thumbnail_part, thumbnail_nonce):
    size, disk_size, content_hash, payload_checksum = sums
    uid = g.api_user.id
    is_e2e = spec['mode'] == 'e2ee'
    file_id = spec['file_id'] or str(uuid.uuid4())
    session_id = spec.get('session_id')
    # The payload is published as <file_id>.enc before the INSERT commits, so two
    # uploads proposing one file_id must never overlap: the loser would overwrite
    # and then clean up the winner's payload. The rewrite lock serializes them and
    # the re-check below (fresh snapshot) turns the loser into a 409.
    id_lock = _acquire_file_rewrite_lock(file_id)
    quota_lock = None
    try:
        db.session.rollback()
        error = _sync_check_target({**spec, 'disk_size': disk_size})
        if error:
            return error, None
        quota_lock = _acquire_finalize_quota_lock(uid)
        if quota_lock is None:
            return _sync_busy(), None
        if not db.session.get(User, uid).has_storage_available(disk_size):
            return _sync_error(413, 'quota_exceeded', 'Storage limit exceeded'), None
        if session_id:
            # From here a crash can leave traces under file_id; see _sync_file_id_taken().
            SyncUploadSession.query.filter_by(id=session_id, state='open', file_id_claimed_at=None).update(
                {'file_id_claimed_at': datetime.now(timezone.utc)}, synchronize_session=False)
            db.session.commit()
        file_record = File(
            id=file_id,
            orig_name=f'encrypted_{file_id[:8]}{spec["stored_extension"] or ""}' if is_e2e else spec['name'],
            filename=f'{file_id}.enc',
            size=size,
            expires_at=None,
            is_public=False,
            management_token=str(uuid.uuid4()),
            user_id=str(uuid.uuid4()),
            registered_user_id=uid,
            folder_id=spec['folder_id'],
            is_e2e_encrypted=is_e2e,
            encrypted_file_key=spec['encrypted_file_key'],
            file_key_nonce=spec['file_key_nonce'],
            encrypted_name=spec['encrypted_name'],
            name_nonce=spec['name_nonce'],
            stored_extension=spec['stored_extension'],
            is_legacy_encrypted=not is_e2e,
            is_temp_upload=False,
            upload_idempotency_key=spec['upload_id'],
            content_hash=content_hash,
            payload_checksum=payload_checksum,
            disk_size=disk_size,
            content_version=1,
            encrypted_meta=spec['encrypted_meta'],
            meta_nonce=spec['meta_nonce'],
        )
        file_record.upload_receipt = _sync_create_receipt(file_record, spec)
        try:
            outcome, row = _commit_new_upload(file_record, payload_path, uid, {'registered_user_id': uid},
                                              thumbnail_part=thumbnail_part, thumbnail_nonce=thumbnail_nonce,
                                              log_prefix='SYNC-UPLOAD', folder_wrap=_sync_folder_link_wrap(spec)[0])
        except _IdempotencyIntegrityError as e:
            # A concurrent upload took the proposed file_id after the check above.
            if 'primary' not in str(getattr(e, 'orig', e)).lower():
                raise
            return _sync_error(409, 'conflict', 'file_id is already taken', field='file_id'), None
    finally:
        _release_user_quota_lock(quota_lock)
        _release_file_rewrite_lock(id_lock)
    if outcome == 'folder_missing':
        return _sync_error(404, 'not_found', 'Folder not found'), None
    if outcome in ('db_error', 'lock_lost'):
        return _sync_busy(), None
    if outcome == 'reused':
        if (row.is_temp_upload or row.content_hash != content_hash
                or row.upload_receipt != _sync_create_receipt(row, spec)):
            return _sync_upload_key_taken(), None
        return _sync_existing_response(row), row.id
    print(f'[SYNC-UPLOAD] Created file {file_id} ({spec["mode"]}, {disk_size} bytes) in folder '
          f'{spec["folder_id"]} (device {g.device.id})')
    if not is_e2e:
        _schedule_thumbnail_bg(file_id, log_prefix='SYNC-UPLOAD')
    check_storage()
    resp = jsonify(_sync_uploaded_node(row))
    resp.status_code = 201
    return resp, row.id


def _sync_replace_file(spec, payload_path, sums, thumbnail_part, thumbnail_nonce, record_replace=None):
    """Swap the file's payload through the staged-rewrite pipeline. Keys, names
    and link wraps stay (the client re-encrypted under the existing file key)."""
    size, disk_size, content_hash, payload_checksum = sums
    uid = g.api_user.id
    file_id = spec['replace_file_id']
    rewrite_lock = _acquire_file_rewrite_lock(file_id)
    quota_lock = lifecycle_lock = None
    try:
        quota_lock = _acquire_finalize_quota_lock(uid)
        if quota_lock is None:
            return _sync_busy(), None
        lifecycle_lock = _acquire_user_lifecycle_lock(uid)
        _sync_lock_user_row(uid)
        file = _sync_load_owned_file(file_id, for_update=True)
        error = _sync_replace_error(file, spec)
        if error:
            return error, None
        delta = disk_size - _quota_bytes_for_file(file)
        if delta > 0 and not db.session.get(User, uid).has_storage_available(delta):
            return _sync_error(413, 'quota_exceeded', 'Storage limit exceeded'), None
        version = _snapshot_file_version(file, disk_size)
        if version is None and spec.get('require_snapshot'):
            return _sync_error(409, 'snapshot_unavailable', 'Cannot retain the previous version'), None
        filename = file.filename
        try:
            storage.store_file_staged(filename, payload_path)
            file.size = size
            file.disk_size = disk_size
            file.content_hash = content_hash
            file.payload_checksum = payload_checksum
            file.encrypted_meta = spec['encrypted_meta']
            file.meta_nonce = spec['meta_nonce']
            file.content_version = int(file.content_version or 1) + 1
            # The old thumbnail shows old content; a new one is published after the swap.
            file.has_thumbnail = False
            file.encrypted_thumbnail_nonce = None
            prep_error = _prepare_staged_rewrite_commit(file, {
                'file_id': file.id,
                'size': size,
                'disk_size': disk_size,
                'content_hash': content_hash,
                'payload_checksum': payload_checksum,
            })
            if prep_error:
                db.session.rollback()
                _file_version_discard(version)
                return _sync_busy('Could not stage the new content, try again later'), None
            if record_replace:
                # AUDIT FIX: the upload is recorded in the replace's transaction; recorded
                # later, a lost record turned the client's retry of its own write into a 409.
                record_replace(file)
            db.session.commit()
        except BaseException:
            db.session.rollback()
            storage.rollback_staged_file(filename)
            _file_version_discard(version)
            raise
        _finish_committed_rewrite(filename, file_id, version, 'SYNC REPLACE')
        _sync_publish_replaced_thumbnail(file, thumbnail_part, thumbnail_nonce)
    finally:
        _release_lifecycle_lock(lifecycle_lock)
        _release_user_quota_lock(quota_lock)
        _release_file_rewrite_lock(rewrite_lock)
    print(f'[SYNC-UPLOAD] Replaced content of file {file_id} -> version {file.content_version} '
          f'({disk_size} bytes, device {g.device.id})')
    if not file.is_e2e_encrypted:
        _schedule_thumbnail_bg(file_id, log_prefix='SYNC-UPLOAD')
    check_storage()
    return jsonify(_sync_uploaded_node(file)), file_id


def _sync_publish_replaced_thumbnail(file, thumbnail_part, thumbnail_nonce):
    """After a committed replace: publish the new E2EE thumbnail or drop the
    stale one. Best effort; a thumbnail never fails a replace."""
    try:
        data = None
        if file.is_e2e_encrypted and thumbnail_part and thumbnail_nonce and len(thumbnail_nonce) <= 255:
            data, _oversized = read_bounded_upload_part(thumbnail_part, _MAX_ENCRYPTED_THUMBNAIL_BYTES)
        if data and save_thumbnail_to_disk(file.id, data, is_e2e=True):
            file.encrypted_thumbnail_nonce = thumbnail_nonce
            file.has_thumbnail = True
            db.session.commit()
        else:
            delete_thumbnail_from_disk(file.id)
    except Exception as e:
        db.session.rollback()
        print(f'[SYNC-UPLOAD] Thumbnail update for {file.id} failed (non-critical): {e}')


def _sync_with_upload_key(upload_id, work):
    """Run work() under the upload-key locks; 503 when they are busy."""
    return _upload_with_key(_build_upload_idempotency_scope(upload_id, registered_user_id=g.api_user.id), work)


# ─── One-shot upload ─────────────────────────────────────────────────────────

@app.route('/apiv1/sync/files', methods=['POST'])
@csrf.exempt
@limiter.limit(upload_rate_limit)
@device_auth_required
def apiv1_sync_upload_file():
    """Create or replace one file from a single multipart body (<= small_upload_max)."""
    from werkzeug.exceptions import RequestEntityTooLarge
    work_dir = None
    try:
        _install_request_body_counter()
        _set_request_upload_cap(SYNC_SMALL_UPLOAD_MAX + _MAX_ENCRYPTED_THUMBNAIL_BYTES)
        spec, error = _sync_parse_spec(request.form)
        if error:
            return error
        part = request.files.get('file')
        if part is None:
            return _sync_error(400, 'bad_request', 'file part is required', field='file')
        if _request_body_was_truncated():
            return _sync_error(400, 'bad_request', 'Upload was cut short; nothing was saved')
        thumb_part = request.files.get('encrypted_thumbnail')
        thumb_nonce = request.form.get('thumbnail_nonce')

        def work():
            nonlocal work_dir
            work_dir = tempfile.mkdtemp(prefix='oneshot_', dir=_sync_sessions_root())
            staged_path = os.path.join(work_dir, 'upload')
            part.save(staged_path)
            if os.path.getsize(staged_path) > SYNC_SMALL_UPLOAD_MAX:
                return _sync_error(400, 'bad_request', 'File too large for a one-shot upload; use an upload session', field='file')
            existing = _sync_upload_key_file(spec['upload_id'])
            if existing is not None:
                if (spec['replace_file_id'] or existing.is_temp_upload or existing.is_trashed
                        or existing.upload_receipt != _sync_create_receipt(existing, spec)
                        or existing.content_hash != _sha256_file(staged_path)):
                    return _sync_upload_key_taken()
                return _sync_existing_response(existing)
            done = SyncUploadSession.query.filter_by(user_id=g.api_user.id, upload_id=spec['upload_id']).first()
            if done is not None and done.state == 'committed':
                file = _sync_load_owned_file(done.committed_file_id)
                if (not file or not spec['replace_file_id'] or file.is_trashed
                        or json.loads(done.meta_json or '{}').get('oneshot') != _upload_receipt(file, 'sync-replace', spec)
                        or file.content_hash != _sha256_file(staged_path)):
                    return _sync_upload_key_taken()
                return _sync_existing_response(file)
            if spec['replace_file_id'] and _sync_session_open(done):
                return _sync_upload_key_taken()
            error = _sync_check_target(spec)
            if error:
                return error
            resp, _committed_id = _sync_commit_upload(
                spec, staged_path, work_dir, thumb_part, thumb_nonce,
                record_replace=lambda file: _sync_record_oneshot_replace(spec, file))
            return resp

        return _sync_with_upload_key(spec['upload_id'], work)
    except RequestEntityTooLarge:
        return _sync_error(400, 'bad_request', 'File too large for a one-shot upload; use an upload session', field='file')
    finally:
        if work_dir:
            _sync_remove_dir(work_dir)


# ─── Upload sessions ─────────────────────────────────────────────────────────

def _sync_parts(session):
    """{index: (sha256, size)} of the parts received so far, or None when the
    record is unreadable (the session is then treated as gone)."""
    try:
        entries = json.loads(session.parts_received or '[]')
        return {int(i): (sha, int(n)) for i, sha, n in entries}
    except (TypeError, ValueError) as e:
        print(f'[ERROR] [SYNC-UPLOAD] Session {session.id} has an unreadable parts_received; treating it as closed: {e}')
        return None


def _sync_session_json(session):
    return {
        'session_id': session.id,
        'file_id': session.file_id,
        'parts_received': sorted(_sync_parts(session)),
        'expires_at': _sync_iso(session.expires_at),
        'state': session.state,
        'error': json.loads(session.last_error) if session.last_error and session.state == 'open' else None,
    }


def _sync_session_payload_size(session):
    """Bytes the parts must add up to (the container minus its header in E2EE)."""
    return int(session.cipher_size) - (_E2EE_HEADER_SIZE if session.mode == 'e2ee' else 0)


def _sync_create_receipt(file, spec):
    if 'chunk_count' in spec:
        # The server can choose the id and the staging row eventually expires.
        spec = {**spec, 'file_id': spec.get('file_id') or file.id}
        spec.pop('session_id', None)
        return _upload_receipt(file, 'sync-session', spec)
    return _upload_receipt(file, 'sync-create', spec)


def _sync_session_spec(session):
    spec = dict(json.loads(session.meta_json or '{}'))
    spec.update(upload_id=session.upload_id, file_id=session.file_id, folder_id=session.folder_id,
                mode=session.mode, replace_file_id=session.replace_file_id,
                base_content_version=session.base_content_version, session_id=session.id,
                chunk_count=session.chunk_count, cipher_size=session.cipher_size, header_b64=session.header_b64)
    return spec


def _sync_load_session(session_id, for_update=False):
    if not isinstance(session_id, str) or len(session_id) > 36:
        return None
    query = SyncUploadSession.query.filter_by(id=session_id, user_id=g.api_user.id)
    if for_update:
        query = query.populate_existing().with_for_update()
    return query.first()


def _sync_session_open(session):
    return (session is not None and session.state == 'open'
            and _sync_aware(session.expires_at) > datetime.now(timezone.utc)
            and _sync_parts(session) is not None)


def _sync_session_expiry():
    return datetime.now(timezone.utc) + timedelta(seconds=max(60, get_numeric_setting('sync_upload_session_ttl')))


def _sync_committed_session_response(session, digest=None):
    file = _sync_load_owned_file(session.committed_file_id) if session.committed_file_id else None
    if not file:
        return _sync_error(404, 'not_found', 'The uploaded file no longer exists')
    expected_version = session.base_content_version + 1 if session.replace_file_id else 1
    if (file.id != session.file_id or file.content_version != expected_version
            or (not session.replace_file_id and not file.is_trashed and file.upload_receipt
                and file.upload_receipt != _sync_create_receipt(file, _sync_session_spec(session)))
            or (session.cipher_sha256 and file.content_hash != session.cipher_sha256)
            or (digest and file.content_hash != digest)):
        return _sync_upload_key_taken()
    return _sync_existing_response(file)


def _sync_mark_session(session, state, file_id=None, commit=True):
    """Close a session (committed or aborted) and drop its staged parts.
    commit=False only sets the columns for the caller's transaction."""
    if session is None:
        return  # its account was deleted meanwhile
    session.state = state
    session.committed_file_id = file_id
    session.parts_received = '[]'
    session.building = False
    session.updated_at = datetime.now(timezone.utc)
    if not commit:
        return
    db.session.commit()
    _sync_remove_dir(_sync_session_dir(session.id))


def _sync_header_ok(header_b64, chunk_count):
    """True for the base64 17-byte container header of chunk_count chunks."""
    try:
        header = base64.b64decode(header_b64, validate=True) if isinstance(header_b64, str) else b''
    except ValueError:
        return False
    return (len(header) == _E2EE_HEADER_SIZE and header[0] in _E2EE_FILE_FORMAT_VERSIONS
            and int.from_bytes(header[1:5], 'big') == chunk_count)


def _sync_header_error():
    return _sync_error(400, 'bad_request', 'header_b64 must be the 17-byte container header for chunk_count chunks',
                       field='header_b64')


@app.route('/apiv1/sync/uploads', methods=['POST'])
@csrf.exempt
@limiter.limit(upload_rate_limit)
@device_auth_required
def apiv1_sync_upload_session_create():
    body, error = _sync_body_or_error()
    if error:
        return error
    spec, error = _sync_parse_spec(body)
    if error:
        return error
    chunk_count, error = _sync_int_field(body, 'chunk_count')
    if error:
        return error
    if not chunk_count:
        return _sync_error(400, 'bad_request', 'chunk_count must be at least 1', field='chunk_count')
    # Streaming clients do not know the digest yet: they may send it with complete.
    cipher_sha256 = body.get('cipher_sha256')
    if cipher_sha256 is None:
        cipher_sha256 = ''
    elif not isinstance(cipher_sha256, str) or not _SYNC_SHA256_RE.fullmatch(cipher_sha256.lower()):
        return _sync_error(400, 'bad_request', 'cipher_sha256 must be a SHA-256 hex digest', field='cipher_sha256')
    cipher_sha256 = cipher_sha256.lower()
    cipher_size, error = _sync_int_field(body, 'cipher_size')
    if error:
        return error
    header_b64 = None
    if spec['mode'] == 'e2ee':
        header_b64 = body.get('header_b64')
        if not _sync_header_ok(header_b64, chunk_count):
            return _sync_header_error()
        if cipher_size is None:
            return _sync_error(400, 'bad_request', 'cipher_size is required', field='cipher_size')
        low = _E2EE_HEADER_SIZE + chunk_count * (4 + _E2EE_GCM_TAG_SIZE)
        high = _E2EE_HEADER_SIZE + chunk_count * _SYNC_MAX_E2EE_PART
        if not low <= cipher_size <= high:
            return _sync_error(400, 'bad_request', 'cipher_size does not fit chunk_count', field='cipher_size')
    else:
        plain_size, error = _sync_int_field(body, 'plain_size')
        if error:
            return error
        if plain_size is None or (cipher_size is not None and cipher_size != plain_size):
            return _sync_error(400, 'bad_request', 'plain_size is required (and equals cipher_size in standard mode)',
                               field='plain_size')
        cipher_size = plain_size
        if chunk_count < max(1, -(-plain_size // SYNC_CHUNK_SIZE)):
            return _sync_error(400, 'bad_request', 'chunk_count too small for chunk_size', field='chunk_count')
    plain_size = cipher_size - (_e2ee_container_overhead(chunk_count) if spec['mode'] == 'e2ee' else 0)
    if plain_size > _upload_setting_bytes('account_upload_max_gb'):
        return _sync_error(400, 'bad_request', 'File exceeds max_upload', field='cipher_size')
    payload_size = cipher_size - (_E2EE_HEADER_SIZE if spec['mode'] == 'e2ee' else 0)
    if chunk_count > payload_size // _SYNC_MIN_PART_PAYLOAD + 1:
        return _sync_error(400, 'bad_request', 'Too many chunks for this size', field='chunk_count')

    uid = g.api_user.id
    requested = dict(spec, chunk_count=chunk_count, cipher_size=cipher_size, header_b64=header_b64)

    def work():
        session = SyncUploadSession.query.filter_by(user_id=uid, upload_id=spec['upload_id']).first()
        if session is not None:
            if (session.state == 'committed' or _sync_session_open(session)
                    or (session.file_id_claimed_at and _sync_upload_key_file(session.upload_id) is not None)):
                expected = _sync_session_spec(session)
                expected.pop('session_id')
                resumed = {**requested, 'file_id': spec['file_id'] or session.file_id}
                if (resumed != expected or (cipher_sha256 and session.cipher_sha256 != cipher_sha256)):
                    return _sync_upload_key_taken()
            if session.state == 'committed':
                return _sync_committed_session_response(session, cipher_sha256)
            # Check publication identity before returning any live file by key,
            # even on a retry after a conflict aborted this session.
            settled = _sync_settle_by_key(session)
            if settled is not None:
                return settled
            if _sync_session_open(session):
                return jsonify(_sync_session_json(session))
            # Aborted or expired: start over under the same upload_id.
            stale_id = session.id
            db.session.delete(session)
            db.session.commit()
            _sync_remove_dir(_sync_session_dir(stale_id))
        existing = _sync_upload_key_file(spec['upload_id'])
        if existing is not None:
            if (spec['replace_file_id'] or existing.is_temp_upload or existing.is_trashed
                    or existing.upload_receipt != _sync_create_receipt(existing, requested)
                    or (cipher_sha256 and existing.content_hash != cipher_sha256)):
                return _sync_upload_key_taken()
            return _sync_existing_response(existing)
        error = _sync_check_target(spec)
        if error:
            return error

        # Open sessions of this user count as in-flight bytes. Summed and
        # inserted under the quota lock so concurrent opens cannot all pass;
        # the authoritative check runs again at complete.
        quota_lock = _acquire_finalize_quota_lock(uid)
        if quota_lock is None:
            return _sync_busy()
        disk_lock = None
        try:
            user = db.session.get(User, uid)
            needed = _upload_stored_size(spec['mode'], cipher_size)
            if spec['replace_file_id']:
                needed -= _quota_bytes_for_file(_sync_load_owned_file(spec['replace_file_id']))
            in_flight = _upload_in_flight_bytes(uid)
            if needed > 0 and not user.has_storage_available(in_flight + needed):
                return _sync_error(413, 'quota_exceeded', 'Storage limit exceeded')
            disk_lock = _acquire_upload_disk_lock()
            if disk_lock is None:
                return _sync_busy()
            error = _upload_disk_error(cipher_size + _upload_stored_size(spec['mode'], cipher_size))
            if error:
                return error

            session = SyncUploadSession(
                user_id=uid, device_id=g.device.id, upload_id=spec['upload_id'],
                file_id=spec['file_id'] or str(uuid.uuid4()), folder_id=spec['folder_id'],
                replace_file_id=spec['replace_file_id'], base_content_version=spec['base_content_version'],
                mode=spec['mode'], chunk_count=chunk_count, cipher_size=cipher_size, cipher_sha256=cipher_sha256,
                header_b64=header_b64, meta_json=json.dumps({key: spec[key] for key in _SYNC_META_KEYS + ('require_snapshot',) if key in spec}),
                parts_received='[]', expires_at=_sync_session_expiry(), state='open')
            db.session.add(session)
            db.session.commit()
        finally:
            _release_scoped_lock(disk_lock)
            _release_user_quota_lock(quota_lock)
        os.makedirs(_sync_session_dir(session.id), exist_ok=True)
        print(f'[SYNC-UPLOAD] Opened session {session.id} for file {session.file_id} ({spec["mode"]}, '
              f'{chunk_count} part(s), {cipher_size} bytes, replace={bool(spec["replace_file_id"])}, device {g.device.id})')
        resp = jsonify(_sync_session_json(session))
        resp.status_code = 201
        return resp

    return _sync_with_upload_key(spec['upload_id'], work)


@app.route('/apiv1/sync/uploads/<session_id>', methods=['GET'])
@csrf.exempt
@device_auth_required
def apiv1_sync_upload_session_status(session_id):
    session = _sync_load_session(session_id)
    if session is None or session.state == 'aborted' or (session.state == 'open' and not _upload_alive(session)):
        # last_error: why an async complete gave the session up.
        last_error = json.loads(session.last_error) if session is not None and session.last_error else None
        return _sync_error(404, 'not_found', 'Upload session not found',
                           **({'last_error': last_error} if last_error else {}))
    data = _sync_session_json(session)
    if _upload_finalizing(session):
        data.update(state='finalizing', error=None)
    elif session.state == 'committed':
        file = _sync_load_owned_file(session.committed_file_id) if session.committed_file_id else None
        data['node'] = _sync_uploaded_node(file) if file else None
    return jsonify(data)


@app.route('/apiv1/sync/uploads/<session_id>/parts/<int:index>', methods=['PUT'])
@csrf.exempt
@limiter.limit(upload_rate_limit)
@device_auth_required
def apiv1_sync_upload_part(session_id, index):
    return _upload_receive_part(
        _sync_load_session(session_id), index, lambda: _sync_load_session(session_id, for_update=True),
        lambda session: jsonify(_sync_session_json(session)), lambda _session: _sync_session_expiry())


class _SyncPartsReader:
    """A standard-mode session's parts read in order as one stream for
    encrypt_file_chunked: read(n) returns n bytes until the end, so the payload's
    chunking is the same as from one assembled file. Each part is checked against
    its recorded size (with verify_parts also its hash), like _sync_assemble; size
    counts the bytes read."""

    def __init__(self, session, parts, verify_parts=False):
        part_dir = _sync_session_dir(session.id)
        self._session_id = session.id
        self._paths = [os.path.join(part_dir, str(index)) for index in range(session.chunk_count)]
        self._sizes = [parts[index][1] for index in range(session.chunk_count)]
        self._hashes = [parts[index][0] for index in range(session.chunk_count)] if verify_parts else None
        self._hasher = None
        self._index = 0
        self._part = None
        self.size = 0

    def read(self, n):
        out = []
        while n > 0 and self._index < len(self._paths):
            if self._part is None:
                self._part = open(self._paths[self._index], 'rb')
                if os.fstat(self._part.fileno()).st_size != self._sizes[self._index]:
                    raise ValueError(f'part {self._index} of session {self._session_id} changed size on disk')
                self._hasher = hashlib.sha256() if self._hashes else None
            data = self._part.read(n)
            if self._hasher:
                self._hasher.update(data)
            if not data:
                if self._hasher and self._hasher.hexdigest() != self._hashes[self._index]:
                    raise ValueError(f'part {self._index} of session {self._session_id} changed on disk')
                self.close()
                self._index += 1
                continue
            out.append(data)
            n -= len(data)
        data = b''.join(out)
        self.size += len(data)
        return data

    def close(self):
        if self._part is not None:
            self._part.close()
            self._part = None


def _sync_assemble(session, parts, out_path, verify_parts=False):
    """Header (E2EE) + parts in order into out_path, streamed. verify_parts re-hashes
    each part against its receipt. Returns (sha256, size)."""
    part_dir = _sync_session_dir(session.id)
    hasher = hashlib.sha256()
    size = 0
    with open(out_path, 'wb') as out:
        if session.mode == 'e2ee':
            header = base64.b64decode(session.header_b64)
            out.write(header)
            hasher.update(header)
            size += len(header)
        for index in range(session.chunk_count):
            with open(os.path.join(part_dir, str(index)), 'rb') as part:
                if os.fstat(part.fileno()).st_size != parts[index][1]:
                    raise ValueError(f'part {index} of session {session.id} changed size on disk')
                part_hasher = hashlib.sha256() if verify_parts else None
                while True:
                    chunk = part.read(1024 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    hasher.update(chunk)
                    if part_hasher:
                        part_hasher.update(chunk)
                    size += len(chunk)
                if part_hasher and part_hasher.hexdigest() != parts[index][0]:
                    raise ValueError(f'part {index} of session {session.id} changed on disk')
        if session.mode == 'e2ee':
            # The container is the payload that gets stored.
            out.flush()
            os.fsync(out.fileno())
    return hasher.hexdigest(), size


@app.route('/apiv1/sync/uploads/<session_id>/complete', methods=['POST'])
@csrf.exempt
@limiter.limit(upload_rate_limit)
@device_auth_required
def apiv1_sync_upload_complete(session_id):
    body = _sync_json_body()
    if body is None:
        if request.get_data(cache=True):
            return _sync_error(400, 'bad_request', 'JSON object body required')
        body = {}
    thumb_part, thumb_nonce, digest, error = _upload_complete_fields(body)
    if error:
        return error
    session = _sync_load_session(session_id)
    if session is None or session.state == 'aborted':
        return _sync_error(404, 'not_found', 'Upload session not found')

    def work():
        session = _sync_load_session(session_id)
        if session is None or session.state == 'aborted':
            return _sync_error(404, 'not_found', 'Upload session not found')
        if session.state == 'committed':
            return _sync_committed_session_response(session, digest)
        if not _sync_session_open(session):
            return _sync_error(404, 'not_found', 'Upload session not found')
        # AUDIT FIX (U3): push the expiry out under the row lock so cleanup cannot
        # delete the session (and its parts) while it is being assembled.
        session = _sync_load_session(session_id, for_update=True)
        if not _sync_session_open(session):
            return _sync_error(404, 'not_found', 'Upload session not found')
        error = _upload_set_digest(session, digest)
        if error:
            db.session.rollback()
            return error
        session.expires_at = _sync_session_expiry()
        session.last_error = None
        db.session.commit()
        settled = _sync_settle_by_key(session)
        if settled is not None:
            return settled
        parts = _sync_parts(session)
        missing = [i for i in range(session.chunk_count) if i not in parts]
        if missing:
            return _sync_error(400, 'bad_request', 'Parts are missing', missing=missing[:1000])
        # Keeps the reservation when building outlasts expires_at.
        session.building = True
        db.session.commit()
        _upload_detach(session)
        sid = session.id
        try:
            try:
                payload_path, sums = _upload_build_payload(session, parts)
            except _UploadRejected as e:
                _sync_mark_session(_sync_load_session(sid), 'aborted')
                return e.response()
            resp, file_id = _sync_commit_payload(
                _sync_session_spec(session), payload_path, sums, thumb_part, thumb_nonce,
                record_replace=lambda file: _sync_mark_session(_sync_load_session(sid), 'committed', file.id, commit=False))
            if file_id:
                session = _sync_load_session(sid)
                if session is not None:
                    _sync_mark_session(session, 'committed', file_id)
            elif resp.status_code in (400, 404, 409):
                # AUDIT FIX: no retry of this session can succeed; close it so its
                # parts and in-flight quota are released now, not after the TTL.
                session = _sync_load_session(sid)
                if session is not None and session.state == 'open':
                    _sync_mark_session(session, 'aborted')
            return resp
        finally:
            _upload_end_build(SyncUploadSession, sid)

    if body.get('async') is not True:
        return _sync_with_upload_key(session.upload_id, work)
    resp = _upload_run_complete(SyncUploadSession, session.id, _upload_session_scope(session), work,
                                user_id=g.api_user.id, device_id=g.device.id)
    if resp is None:
        session = _sync_load_session(session_id)
        if session is None:
            return _sync_error(404, 'not_found', 'Upload session not found')
        if session.state == 'committed':
            return _sync_committed_session_response(session, digest)
        resp = jsonify({**_sync_session_json(session), 'state': 'finalizing', 'error': None})
        resp.status_code = 202
    return resp


@app.route('/apiv1/sync/uploads/<session_id>', methods=['DELETE'])
@csrf.exempt
@device_auth_required
def apiv1_sync_upload_session_delete(session_id):
    session = _sync_load_session(session_id)
    if session is None:
        return _sync_error(404, 'not_found', 'Upload session not found')

    def work():
        session = _sync_load_session(session_id)
        if session is None:
            return _sync_error(404, 'not_found', 'Upload session not found')
        sid = session.id
        db.session.delete(session)
        db.session.commit()
        _sync_remove_dir(_sync_session_dir(sid))
        print(f'[SYNC-UPLOAD] Deleted session {sid} (device {g.device.id})')
        return '', 204

    return _sync_with_upload_key(session.upload_id, work)


# ─── Cleanup (cleanup_job, 350_scheduler.py) ─────────────────────────────────

def _cleanup_expired_sync_upload_sessions():
    """Delete expired sessions (sync, website and guest) with their parts, then
    staging dirs no session row owns (one-shot work dirs, crash leftovers)."""
    try:
        candidates = [(model, row.id, _upload_session_scope(row)) for model in (SyncUploadSession, UploadSession)
                      for row in model.query.filter(model.expires_at < datetime.now(timezone.utc))]
        db.session.rollback()
    except Exception as e:
        db.session.rollback()
        print(f'[SYNC-UPLOAD] Session cleanup failed: {e}')
        return 0
    root = _sync_sessions_root()
    expired = []
    for model, sid, scope in candidates:
        # AUDIT FIX (U3): a held upload key means /complete (or another write of
        # this upload) is running; skip it, and re-check the expiry under the lock.
        lock = _acquire_upload_idempotency_lock(scope, timeout=0)
        if lock is None:
            continue
        try:
            deleted = model.query.filter(
                model.id == sid,
                model.expires_at < datetime.now(timezone.utc)).delete(synchronize_session=False)
            db.session.commit()
            if deleted:
                _sync_remove_dir(os.path.join(root, sid))
                expired.append(sid)
        except Exception as e:
            db.session.rollback()
            print(f'[SYNC-UPLOAD] Could not remove expired session {sid}: {e}')
        finally:
            _release_upload_idempotency_lock(lock)
    try:
        live = {row[0] for model in (SyncUploadSession, UploadSession) for row in db.session.query(model.id).all()}
        db.session.rollback()
    except Exception as e:
        db.session.rollback()
        print(f'[SYNC-UPLOAD] Session cleanup failed: {e}')
        return len(expired)
    min_idle = max(get_numeric_setting('sync_upload_session_ttl'), _SYNC_ORPHAN_MIN_AGE_SECONDS)
    orphans = 0
    for name in os.listdir(root):
        path = os.path.join(root, name)
        if name in live or not os.path.isdir(path):
            continue
        last_activity = _work_dir_last_activity(path)
        if last_activity is not None and time.time() - last_activity > min_idle:
            _sync_remove_dir(path)
            orphans += 1
    if expired or orphans:
        print(f'[SYNC-UPLOAD] Removed {len(expired)} expired upload session(s) and {orphans} orphaned staging dir(s)')
    return len(expired)
