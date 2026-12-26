def _upload_fingerprint(*values):
    return hashlib.sha256(json.dumps(values, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def _upload_receipt(file, operation, spec):
    """Bind the original request AND the published generation, not just a mutable File id."""
    return _upload_fingerprint(
        operation, spec, file.registered_user_id, file.user_id, file.upload_idempotency_key,
        file.id, file.folder_id, bool(file.is_temp_upload), bool(file.is_e2e_encrypted),
        file.orig_name, file.encrypted_name, file.name_nonce, file.encrypted_file_key, file.file_key_nonce,
        file.size, file.content_version or 1, file.content_hash, file.payload_checksum)


def _upload_retry_conflict():
    return jsonify({'error': 'UPLOAD RETRY CONFLICT. START A NEW UPLOAD.'}), 409


@app.route('/upload/progress/<file_id>')
@csrf.exempt
@limiter.limit("300 per minute")
def upload_progress(file_id):
    """Poll endpoint for server-side processing progress during upload"""
    progress = get_upload_progress(file_id)
    if progress is None:
        return jsonify({'error': 'NOT FOUND'}), 404
    return jsonify(progress), 200


@app.route('/upload', methods=['POST'])
@csrf.exempt
@limiter.limit(upload_rate_limit)
def upload():
    from werkzeug.exceptions import RequestEntityTooLarge
    upload_start_time = time.time()
    temp_dir = None
    quota_lock = publication_lock = disk_claim = None
    guest_temp_cap_lock = None
    guest_temp_reserved = None  # AUDIT FIX H4: cross-process in-flight reservation token
    upload_idempotency_lock = None
    upload_idempotency_database_lock = None
    registered_user = None
    # Use client-provided file_id for progress tracking only
    # Always generate our own file_id for DB storage to prevent PK collisions
    progress_id = None
    upload_idempotency_key = None
    file_id = str(uuid.uuid4())
    management_token = str(uuid.uuid4())
    
    encrypted_filename = f'{file_id}.enc'
    is_e2e = False
    upload_committed = False
    
    try:
        # AUDIT FIX (upload/download integrity): install the body-byte counter as
        # the innermost wsgi.input wrapper BEFORE the cap and before anything
        # parses the multipart body, so a client that disconnects mid-multipart
        # can be detected instead of silently committing a partial batch.
        _install_request_body_counter()

        # AUDIT FIX: /upload is @csrf.exempt for curl/Go-CLI flows, which also
        # let an ANONYMOUS cross-site browser POST arrive, get processed, and
        # SET fresh session / onegy_manager cookies on the response — clobbering
        # the victim's guest-ownership cookies and enabling CSRF-style abuse of
        # an exempt mutation endpoint. Browser requests must be same-origin;
        # non-browser clients send neither Origin nor Sec-Fetch-Site and stay
        # exempt, so the Go CLI and curl are unaffected. Runs BEFORE any session
        # mutation so a blocked request can never write cookies.
        _admit_error, registered_user, guest_temp_reserved, _upload_cap = _upload_admit_before_body()
        if _admit_error is not None:
            return _admit_error
        _set_request_upload_cap(_upload_cap)
        if registered_user:
            disk_claim, error = _reserve_account_oneshot_disk(_upload_cap)
            if error is not None:
                return error

        # AUDIT FIX M4: /upload is @csrf.exempt to support anonymous curl/CLI
        # temp uploads, but a session-authenticated upload mutates the user's
        # cloud drive + consumes their quota and therefore MUST be CSRF-protected.
        # Enforce CSRF only when a session cookie is presenting authentication
        # (anonymous/token/CLI uploads stay exempt). The per-request size cap is
        # already set above, so the form parse triggered here still honors it.
        # The first-party SPA already appends csrf_token to the upload FormData.
        if 'logged_in_user_id' in session:
            from flask_wtf.csrf import validate_csrf as _validate_csrf
            _csrf_token = (request.form.get('csrf_token')
                           or request.headers.get('X-CSRFToken')
                           or request.headers.get('X-CSRF-Token'))
            try:
                _validate_csrf(_csrf_token)
            except Exception:
                print('[UPLOAD] CSRF validation failed for session-authenticated upload')
                return jsonify({'error': 'CSRF validation failed. Please refresh and try again.'}), 400

        progress_id = request.form.get('file_id') or str(uuid.uuid4())
        # AUDIT FIX (U2): keys longer than the String(64) column are hashed, as on /apiv1/upload.
        header_id = (request.headers.get('X-Upload-Id') or '').strip()
        form_id = (request.form.get('upload_id') or '').strip()
        if header_id and form_id and header_id != form_id:
            return _upload_retry_conflict()
        guest_token = request.headers.get('X-Upload-Token') if not registered_user else None
        client_upload_id = form_id or header_id or request.form.get('file_id') or ('default' if guest_token else progress_id)
        upload_idempotency_key = _bounded_upload_key(client_upload_id)
        if guest_token is not None:
            if not _UPLOAD_TOKEN_RE.fullmatch(guest_token):
                return jsonify({'error': 'X-Upload-Token must be 43-128 URL-safe characters'}), 400
            upload_idempotency_key = _upload_fingerprint('guest-oneshot', guest_token, client_upload_id)

        files, error = _multipart_upload_files()
        if error:
            return error

        _e2e_error, _e2e_fields = _upload_e2e_fields()
        if _e2e_error is not None:
            return _e2e_error
        (is_e2e, e2e_salt, e2e_iv, encrypted_file_key, file_key_nonce, file_key_salt,
         e2e_encrypted_name, e2e_name_nonce, e2e_stored_extension, modern_e2e_complete) = _e2e_fields

        # Handle both guest and registered users
        registered_user_id = None
        if registered_user:
            # AUDIT FIX H4: take the id from the epoch-validated User object, not
            # straight from the cookie.
            registered_user_id = registered_user.id

        # AUDIT FIX (upload/download integrity): `is_temp` used to default to
        # 'true' for EVERYONE. _validate_upload_context() only rejects
        # temp+folder, so a REGISTERED user uploading to their drive ROOT
        # without the flag got is_public=True and a 24h expiry, after which
        # cleanup_expired_files() permanently deleted the file. Only
        # static/files.js sends is_temp=false, so any script,
        # integration or hand-rolled curl silently lost data. An authenticated
        # request with no explicit flag now defaults to a NON-expiring, private
        # drive upload; genuinely anonymous/guest requests keep the old
        # temp-upload default (they have no drive to upload to).
        _raw_is_temp = request.form.get('is_temp')
        if _raw_is_temp is None:
            requested_is_temp = registered_user is None
            if not requested_is_temp:
                print('[UPLOAD] No is_temp flag from an authenticated client; defaulting to a '
                      'permanent cloud-drive upload instead of a 24h temp upload')
        else:
            requested_is_temp = str(_raw_is_temp).strip().lower() == 'true'
        folder_id, is_temp, upload_error = _validate_upload_context(
            registered_user,
            request.form.get('folder_id'),
            requested_is_temp,
            is_e2e
        )
        if upload_error is not None:
            return upload_error
        if _backup_read_only(folder_id):
            return _backup_read_only_error()
        
        g._progress_owner_token = _progress_owner_token()
        g._progress_attempt = f'{time.time_ns():020d}:{file_id}'
        if 'user_id' not in session:
            # AUDIT FIX H5: session['user_id'] is a guest's OWNERSHIP KEY for
            # temp uploads -- /manage/<token>, /manage POST and /delete/<token>
            # all grant access when it equals file.user_id. It must therefore
            # never come from the request: any client able to write it could
            # adopt a victim's UUID (a bearer identifier) and then list, manage
            # or delete the victim's guest files, or replay the victim's
            # upload_id through the idempotent-reuse path to receive the
            # victim's management_token. The old client-supplied fallback served
            # no legitimate flow: no static/ JS or template sends a user_id
            # form field, and the Go CLI sends its 64-hex-char uploadID, which
            # uuid.UUID() always rejected. Idempotent continuity across
            # reloads/retries comes from server-set state: the signed session
            # cookie (user_id survives session.clear() on login/logout) and the
            # onegy_manager cookie. Always mint a fresh server-side id here.
            session['user_id'] = str(uuid.uuid4())

        # Registered rows must never participate in either guest unique scope.
        user_id = str(uuid.uuid4()) if registered_user else session['user_id']
        manager_cookie = None if registered_user else (request.cookies.get('onegy_manager') or secrets.token_hex(32))
        key_scope = {'registered_user_id': registered_user_id} if registered_user else {
            'user_id': user_id, 'manager_cookie': manager_cookie}
        if guest_token:
            upload_scope = f'guest-oneshot:{upload_idempotency_key}'
        else:
            upload_scope = _build_upload_idempotency_scope(
                upload_idempotency_key, registered_user_id=registered_user_id, user_id=user_id,
                manager_cookie=request.cookies.get('onegy_manager') if not registered_user else None)
        # NOTE (audit re-confirm): the multipart body is FULLY parsed above —
        # the first request.form / request.files access triggers Werkzeug's
        # parse — BEFORE any flock is taken below, so no lock here is ever held
        # across the slow body read; the locks cover only the save/encrypt/
        # finalize section, and every wait on them is bounded (fail closed with
        # 503) so a stalled holder cannot pin worker threads indefinitely.
        upload_idempotency_lock, upload_idempotency_database_lock, _locks_busy = \
            _acquire_upload_key_locks(upload_scope)
        if _locks_busy:
            _resp = jsonify({'error': 'UPLOAD BUSY. PLEASE RETRY SHORTLY.'})
            _resp.headers['Retry-After'] = '30'
            return _resp, 503
        registered_user = _refresh_upload_idempotency_snapshot(registered_user_id)
        if registered_user_id is not None and registered_user is None:
            return jsonify({'error': 'User not found'}), 404
        # Rollback above invalidates ORM instances read while parsing and validating
        # the request. Re-run target validation against the new post-lock snapshot.
        folder_id, is_temp, upload_error = _validate_upload_context(
            registered_user,
            request.form.get('folder_id'),
            requested_is_temp,
            is_e2e,
        )
        if upload_error is not None:
            return upload_error

        # The final move (shutil.move → os.rename) must be a same-filesystem
        # atomic rename. Cross-filesystem moves fall back to copy+delete which
        # is non-atomic and can leave partial files on crash. AUDIT FIX P0-2/P3-3.
        # Use the reaped work-dir root (cleanup_temp_dirs) when it shares the
        # upload folder's filesystem, so an abandoned dir holding plaintext parts
        # is removed; otherwise fall back to a dir inside the upload folder.
        try:
            _work_root_same_fs = (os.stat(_ensure_onegy_temp_root()).st_dev
                                  == os.stat(app.config['UPLOAD_FOLDER']).st_dev)
        except OSError:
            _work_root_same_fs = False
        if _work_root_same_fs:
            temp_dir = create_work_dir(f'upload_{file_id}_')
        else:
            temp_dir = tempfile.mkdtemp(prefix=f'upload_{file_id}_', dir=app.config['UPLOAD_FOLDER'])
        
        manifest = []
        saved_file_paths, individual_file_sizes, total_files, total_size, e2e_sha256 = _save_upload_parts(
            files, temp_dir, is_e2e, manifest)

        # AUDIT FIX (upload/download integrity): Werkzeug stops parsing when the
        # stream ends and only appends a FileStorage once its CLOSING boundary
        # has arrived, and it parses with silent=True -- so a multi-file upload
        # truncated at part N had parts 1..N-1 zipped, committed and ACKed with
        # HTTP 200 while the rest were silently absent. Verify the client
        # actually delivered the body length it declared before we commit
        # anything. Runs after the parse (so the parser has consumed the body)
        # and before any storage/DB mutation.
        if _request_body_was_truncated():
            clear_upload_progress(progress_id)
            print('[ERROR] Upload REJECTED: client disconnected mid-multipart; '
                  'refusing to commit a partial batch')
            return jsonify({
                'error': 'UPLOAD WAS CUT SHORT BEFORE ALL FILES ARRIVED. NOTHING WAS SAVED. PLEASE RETRY.'
            }), 400

        if total_files == 0:
            return jsonify({'error': 'No valid files'}), 400
        if is_e2e and total_files != 1:
            return jsonify({'error': 'E2EE UPLOADS REQUIRE EXACTLY ONE ENCRYPTED FILE PART'}), 400
        
        # ZIP timestamps and Fernet salts vary between requests. Compare the
        # ordered input names and digests, not a newly built archive.
        spec = (client_upload_id, folder_id, is_temp, _e2e_fields,
                request.form.get('short_url') == 'true', manifest, bool(guest_token))

        def find_upload():
            if guest_token:
                return File.query.filter_by(registered_user_id=None, is_temp_upload=True, is_trashed=False,
                                            upload_idempotency_key=upload_idempotency_key).populate_existing().first()
            return _find_existing_upload_by_key(upload_idempotency_key, **key_scope)

        def reuse(existing):
            if not _file_not_expired(existing) or existing.registered_user_id != registered_user_id:
                return _upload_retry_conflict()
            if existing.upload_receipt != _upload_receipt(existing, 'web', spec):
                # Pre-receipt registered uploads can still recover their result
                # under the original owner, target and initial content version.
                if (existing.upload_receipt or not registered_user_id or existing.content_version != 1
                        or existing.folder_id != folder_id or bool(existing.is_temp_upload) != is_temp
                        or bool(existing.is_e2e_encrypted) != is_e2e or total_files != 1
                        or existing.size != total_size or existing.content_hash != manifest[0][1]
                        or bool(existing.short_code) != (request.form.get('short_url') == 'true')
                        or (not e2e_encrypted_name and existing.orig_name != sanitize_plaintext_name(manifest[0][0]))
                        or (existing.e2e_salt, existing.e2e_iv, existing.encrypted_file_key, existing.file_key_nonce,
                            existing.file_key_salt, existing.encrypted_name, existing.name_nonce, existing.stored_extension)
                        != _e2e_fields[1:-1]):
                    return _upload_retry_conflict()
            if guest_token and existing.user_id != user_id and existing.manager_cookie_id != manager_cookie:
                # A lost Set-Cookie must not return the old cookie: that could
                # grant access to other guest files. Rebind just this file.
                existing.manager_cookie_id = manager_cookie
                db.session.commit()
            return _upload_idempotent_reuse_response(existing, manager_cookie)

        existing_upload = find_upload()
        if existing_upload:
            return reuse(existing_upload)

        save_elapsed = time.time() - upload_start_time
        print(f'[UPLOAD] Files saved to disk in {save_elapsed:.1f}s')
        set_upload_progress(progress_id, 'saving', 100)
        
        account_limit = _account_oneshot_max_bytes(is_e2e)
        if registered_user and total_size > account_limit:
            clear_upload_progress(progress_id)
            return jsonify({'error': f'File too large. The limit is {account_limit / 1024 ** 3:.1f} GB.'}), 413
        # Check temp upload size limit for guest/temp uploads (configurable via admin)
        if not registered_user:
            temp_limit_gb = _guest_oneshot_max_gb()
            temp_limit_bytes = int(temp_limit_gb * 1024 * 1024 * 1024)
            if total_size > temp_limit_bytes:
                clear_upload_progress(progress_id)
                print(f'[UPLOAD] Temp upload rejected: {total_size} bytes exceeds temp limit of {temp_limit_gb}GB')
                return jsonify({
                    'error': f'File too large. Maximum temp upload size is {temp_limit_gb:.1f}GB.'
                }), 413

        temp_encrypted_path = os.path.join(temp_dir, encrypted_filename)

        upload_content_hash = None  # SHA-256 integrity hash computed during upload
        upload_payload_checksum = None  # SHA-256 of encrypted payload stored on disk/remote

        if is_e2e:
            # E2E: File is already encrypted client-side, just move the temp file
            # IMPORTANT: NO server-side encryption is applied to E2E files
            # The file is stored on disk exactly as received from the client (already encrypted)
            print(f'[UPLOAD] E2E: {total_files} file(s) saved to disk WITHOUT server-side encryption')
            
            # E2E uploads arrive as a single encrypted blob (single files are raw, multi-file are pre-zipped by client)
            src_path = saved_file_paths[0][0]
            shutil.move(src_path, temp_encrypted_path)
            if modern_e2e_complete:
                _container_ok, _container_err = validate_e2ee_container(temp_encrypted_path)
                if not _container_ok:
                    print(f'[UPLOAD] E2E container rejected: {_container_err}')
                    return jsonify({
                        'error': f'UPLOADED DATA IS NOT A VALID ENCRYPTED FILE: {_container_err}'
                    }), 400
            elif os.path.getsize(temp_encrypted_path) < _E2EE_GCM_TAG_SIZE:
                return jsonify({'error': 'LEGACY E2EE PAYLOAD IS TOO SHORT'}), 400
            total_zip_size = os.path.getsize(temp_encrypted_path)
            # Hash of the encrypted blob for at-rest integrity (server cannot access
            # plaintext), taken while the single part was saved
            upload_content_hash = e2e_sha256
            upload_payload_checksum = upload_content_hash
            
            print(f'[UPLOAD] E2E: total_zip_size = {total_zip_size}')
        else:
            total_zip_size, upload_content_hash, upload_payload_checksum = _upload_zip_and_encrypt(
                saved_file_paths, total_files, temp_dir, temp_encrypted_path, progress_id)

        # Compute actual on-disk size (encrypted) before moving to final location
        upload_disk_size = os.path.getsize(temp_encrypted_path)

        # Repeat the authoritative lookup immediately before quota work, payload
        # publication and insertion. This is normally a no-op while the database
        # lock is held, but also closes the race if a prior implementation or a
        # host without the database guard committed while this body was staged.
        registered_user = _refresh_upload_idempotency_snapshot(registered_user_id)
        if registered_user_id is not None and registered_user is None:
            return jsonify({'error': 'User not found'}), 404
        existing_upload = find_upload()
        if existing_upload:
            return reuse(existing_upload)

        # AUDIT FIX (upload/download integrity): take the per-user quota flock
        # HERE, for the short finalize+commit critical section only, mirroring
        # what AUDIT FIX C1 already did for the guest global cap. The slow
        # transfer + encryption above now runs WITHOUT the exclusive lock, so
        # concurrent uploads from one user no longer pin every worker thread,
        # while the authoritative has_storage_available() check below and the
        # db.session.commit() that follows it remain serialized. Released in the
        # finally block.
        publication_lock = _acquire_file_rewrite_lock(file_id, timeout=0)
        if publication_lock is None:
            return _sync_busy()
        if registered_user:
            quota_lock = _acquire_finalize_quota_lock(registered_user.id)
            if quota_lock is None:
                _resp = jsonify({'error': 'UPLOAD BUSY. PLEASE RETRY SHORTLY.'})
                _resp.headers['Retry-After'] = '30'
                return _resp, 503

        if not registered_user:
            _cap_error, guest_temp_cap_lock = _upload_guest_cap_finalize(upload_disk_size, progress_id)
            if _cap_error is not None:
                return _cap_error

        if registered_user and not registered_user.has_storage_available(
                upload_disk_size + _upload_in_flight_bytes(registered_user.id)):
            clear_upload_progress(progress_id)
            return jsonify({
                'error': f'Storage limit exceeded. You have {registered_user.get_storage_remaining_gb():.2f}GB remaining.'
            }), 413

        # Zero-knowledge: never log the multipart names of an E2EE upload.
        if not is_e2e:
            print(f'[UPLOAD] Individual files: {[f"{name} ({size} B)" for name, size in individual_file_sizes]}')
        print(f'[UPLOAD] Total files: {total_files}, Total size: {total_size} B, Total zip size: {total_zip_size} B, Disk size: {upload_disk_size} B')

        # Store file via StorageManager (move semantics for local, put for remote)
        set_upload_progress(progress_id, 'finalizing', 100)

        orig_name = f'files_{total_files}.zip' if total_files > 1 else sanitize_plaintext_name(saved_file_paths[0][2] if saved_file_paths else 'upload.zip')
        
        # For E2EE files with encrypted filenames: use placeholder orig_name so server never stores real name
        if is_e2e and e2e_encrypted_name:
            ext_part = e2e_stored_extension or ''
            orig_name = f'encrypted_{file_id[:8]}{ext_part}'

        # Note: Folder E2E setting is enforced client-side (shouldUseE2E checks folder.is_e2e).
        # Server cannot override E2E flag here because the file data is already client-encrypted
        # before upload — overriding would cause double-encryption and data loss.
        
        # Set defaults based on upload type
        if is_temp:
            # Temporary uploads: public by default, 1 day retention
            is_public = True
            expires_at = datetime.now(timezone.utc) + timedelta(days=1)
        else:
            # Cloud drive uploads: private by default, infinite retention
            is_public = False if registered_user_id else True
            expires_at = None  # Infinite retention for cloud drive
        
        is_short = request.form.get('short_url') == 'true'
        
        # Determine if this upload is legacy (non-E2E server-side Fernet) for backward compat
        is_legacy = (not is_e2e and not encrypted_file_key)
        
        file_record = File(
            id=file_id,
            orig_name=orig_name,
            filename=encrypted_filename,
            size=total_zip_size,
            expires_at=expires_at,
            is_public=is_public,
            management_token=management_token,
            user_id=user_id,
            registered_user_id=registered_user_id,
            folder_id=folder_id,
            is_e2e_encrypted=is_e2e,
            e2e_salt=e2e_salt,
            e2e_iv=e2e_iv,
            encrypted_file_key=encrypted_file_key,
            file_key_nonce=file_key_nonce,
            file_key_salt=file_key_salt,
            encrypted_name=e2e_encrypted_name,
            name_nonce=e2e_name_nonce,
            stored_extension=e2e_stored_extension,
            is_legacy_encrypted=is_legacy,
            short_code=generate_short_code() if is_short else None,
            is_temp_upload=is_temp,
            manager_cookie_id=manager_cookie if is_temp else None,
            upload_idempotency_key=upload_idempotency_key,
            content_hash=upload_content_hash,
            payload_checksum=upload_payload_checksum,
            disk_size=upload_disk_size
        )
        file_record.upload_receipt = _upload_receipt(file_record, 'web', spec)
        commit_outcome, committed_row = _commit_new_upload(
            file_record, temp_encrypted_path,
            registered_user.id if registered_user else None,
            key_scope,
            thumbnail_part=request.files.get('encrypted_thumbnail'),
            thumbnail_nonce=request.form.get('thumbnail_nonce'))
        if commit_outcome == 'db_error':
            return jsonify({'error': 'Upload failed due to a database error. Please try again.'}), 500
        if commit_outcome == 'folder_missing':
            return jsonify({'error': 'FOLDER NOT FOUND'}), 404
        if commit_outcome == 'lock_lost':
            _resp = jsonify({'error': 'UPLOAD BUSY. PLEASE RETRY SHORTLY.'})
            _resp.headers['Retry-After'] = '30'
            return _resp, 503
        if commit_outcome == 'reused':
            return reuse(committed_row)
        upload_committed = True
        print(f'[UPLOAD] DB saved: {file_id} -> {orig_name}, Size: {total_zip_size} bytes, E2E: {is_e2e}, Legacy: {is_legacy}')

        # Generate thumbnail for previewable single files (non-E2E only)
        # Run in background thread to avoid blocking the upload response
        if not is_e2e and total_files == 1:
            _schedule_thumbnail_bg(file_id, log_prefix='UPLOAD')

        check_storage()

        total_elapsed = time.time() - upload_start_time
        print(f'[UPLOAD] Complete: {file_id} ({total_zip_size} bytes) in {total_elapsed:.1f}s')
        set_upload_progress(progress_id, 'complete', 100)
        upload_result = _build_upload_response_payload(file_record)
        
        resp = make_response(jsonify(upload_result))
        # Set manager cookie for temp uploads (enables cross-tab/session file ownership)
        if is_temp and manager_cookie:
            resp.set_cookie(
                'onegy_manager', manager_cookie,
                max_age=7 * 24 * 3600,  # 7 days (matches max temp file lifetime)
                secure=True,
                samesite='Strict',
                httponly=True,  # AUDIT FIX (U5): no JS reads it since the F5 keychain change
                path='/'
            )
        return resp

    except RequestEntityTooLarge:
        # AUDIT FIX (upload/download integrity): _set_request_upload_cap()
        # deliberately raises RequestEntityTooLarge so the global 413 handler can
        # format it, but the broad `except Exception` below used to catch it
        # first and return a generic 500 -- a user over quota got a
        # retryable-looking 500 and retried forever. apiv1_upload and
        # save-content both handle it explicitly; do the same here.
        print('[UPLOAD] Request body exceeded the per-request cap')
        try:
            db.session.rollback()
        except Exception:
            pass
        _global_cap = app.config.get('MAX_CONTENT_LENGTH')
        if _global_cap and (request.content_length or 0) > int(_global_cap):
            return jsonify({'error': f'File too large. Maximum upload size is {max_gb}GB.'}), 413
        if registered_user:
            return jsonify({
                'error': f'Storage limit exceeded. You have {registered_user.get_storage_remaining_gb():.2f}GB remaining.'
            }), 413
        _temp_limit_gb = _guest_oneshot_max_gb()
        return jsonify({
            'error': f'File too large. Maximum temp upload size is {_temp_limit_gb:.1f}GB.'
        }), 413

    except MemoryError as e:
        print(f'[UPLOAD] Memory error: {str(e)}')
        # AUDIT FIX P3-3: explicitly rollback the pending file_record add so
        # cleanup is self-contained and does not rely on teardown rollback.
        # A payload written by _commit_new_upload() is already gone: it cleans
        # up after itself before re-raising.
        try:
            db.session.rollback()
        except Exception:
            pass
        return jsonify({'error': 'Server ran out of memory. The file may be too large to process. Try using end-to-end encryption or a smaller file.'}), 413
    
    except (IOError, OSError) as e:
        # AUDIT FIX M4: only report 507 "disk may be full" for genuine
        # out-of-space errors. In Python 3 IOError is an alias for OSError, so
        # this previously mislabeled permission errors, vanished source files,
        # and interrupted reads as "disk full" with a 507 status, misdirecting
        # users and log monitoring about the true cause.
        import errno as _errno
        print(f'[UPLOAD] IO error: {str(e)}')
        try:
            db.session.rollback()
        except Exception:
            pass
        if upload_committed:
            return _upload_saved_response_failed(file_id)
        if getattr(e, 'errno', None) in (_errno.ENOSPC, getattr(_errno, 'EDQUOT', None)):
            return jsonify({'error': 'Storage error. The disk may be full.'}), 507
        return jsonify({'error': 'Upload could not be stored due to a storage I/O error.'}), 500
    
    except Exception as e:
        print(f'[UPLOAD] Unexpected error: {str(e)}')
        import traceback
        traceback.print_exc()
        try:
            db.session.rollback()
        except Exception:
            pass
        if upload_committed:
            return _upload_saved_response_failed(file_id)
        return jsonify({'error': 'Upload failed. Please try again.'}), 500
    
    finally:
        # Clean up progress tracking (delayed slightly so final poll can see 'complete')
        if progress_id and g.get('_progress_attempt'):
            timer = threading.Timer(10, clear_upload_progress,
                                    args=(progress_id, g._progress_owner_token, g._progress_attempt))
            timer.daemon = True
            timer.start()
        # Clean up temp directory
        if temp_dir and os.path.exists(temp_dir):
            try:
                shutil.rmtree(temp_dir)
                print(f'[UPLOAD] Cleaned up temp directory: {temp_dir}')
            except Exception as e:
                print(f'[UPLOAD] Warning: Failed to cleanup temp directory: {e}')
        _release_upload_idempotency_database_lock(upload_idempotency_database_lock)
        _release_upload_idempotency_lock(upload_idempotency_lock)
        _release_upload_idempotency_lock(guest_temp_cap_lock)
        _release_user_quota_lock(quota_lock)
        _release_file_rewrite_lock(publication_lock)
        _release_oneshot_claim(disk_claim)
        # AUDIT FIX H4: release any in-flight guest-temp reservation held for this
        # request so the budget is freed once the body is committed or aborted.
        _release_guest_temp_inflight(guest_temp_reserved)


def _upload_saved_response_failed(file_id):
    """AUDIT FIX: the upload committed but building its answer failed; a plain
    'Upload failed' would make the user upload it again."""
    print(f'[ERROR] [UPLOAD] {file_id} was saved but building the response failed')
    return jsonify({'error': 'UPLOAD SAVED BUT THE RESPONSE FAILED. RELOAD TO SEE IT.'}), 500


def _upload_admit_before_body():
    """Checks that run before the multipart body is parsed: origin, login/temp policy,
    quota room for a retry by header key, early size rejects and the guest in-flight reservation.
    Returns (error_response, registered_user, guest_temp_reserved, upload_cap_bytes)."""
    registered_user = None
    guest_temp_reserved = None
    if _browser_cross_site_post_blocked():
        print('[UPLOAD] Blocked cross-site browser POST to /upload (origin check)')
        return (jsonify({'error': 'Cross-site request blocked'}), 403), registered_user, guest_temp_reserved, None

    # Reject clearly over-limit requests before Werkzeug parses multipart bodies to temp disk.
    if not get_setting('allow_temp_uploads') and 'logged_in_user_id' not in session:
        return (jsonify({'error': 'Login required to upload files'}), 401), registered_user, guest_temp_reserved, None

    if 'logged_in_user_id' in session:
        registered_user = _current_session_user()
        if not registered_user:
            return (jsonify({'error': 'User not found'}), 404), registered_user, guest_temp_reserved, None
        # AUDIT FIX (upload/download integrity): the per-user quota flock is
        # NO LONGER taken here. _acquire_user_quota_lock() is a BLOCKING
        # fcntl.flock(LOCK_EX) with no timeout, and taking it before the
        # multipart body is parsed held it across the entire transfer +
        # encryption -- budgeted at up to the 2h gunicorn timeout. flock is
        # per open-file-description, so threads in one worker block each
        # other: 9 concurrent uploads from one user pinned all 8 gthreads and
        # the worker stopped serving everyone. This is the same DoS the C1
        # comment below already fixed for the GUEST path. The check below is
        # advisory; the authoritative check-and-commit runs under the lock in
        # the short finalize window further down.
        # A retry of an upload that already committed must get that upload
        # back even when the commit used up the remaining quota. Only a
        # header key can be resolved before the body is parsed against it:
        # it admits the body with room for the committed payload, and the
        # body path returns that upload (409 when folder/temp/E2EE differ).
        _header_upload_id = _bounded_upload_key((request.headers.get('X-Upload-Id') or '').strip() or None)
        _existing_upload = _find_existing_upload_by_key(
            _header_upload_id, registered_user_id=registered_user.id)
        remaining_bytes = max(int(registered_user.storage_limit_gb * 1024 * 1024 * 1024) - registered_user.get_storage_used()
                              - _upload_in_flight_bytes(registered_user.id), 0)
        if _existing_upload:
            print(f'[UPLOAD] Admitting retry of committed upload for idempotency key: {_header_upload_id}')
            remaining_bytes += max(_existing_upload.size or 0, _existing_upload.disk_size or 0)
        account_limit = _account_oneshot_max_bytes(True)
        if _multipart_body_exceeds(account_limit):
            return (jsonify({'error': f'File too large. The limit is {account_limit / 1024 ** 3:.1f} GB.'}), 413), registered_user, guest_temp_reserved, None
        if _multipart_body_exceeds(remaining_bytes):
            return (jsonify({'error': f'Storage limit exceeded. You have {registered_user.get_storage_remaining_gb():.2f}GB remaining.'}), 413), registered_user, guest_temp_reserved, None
        upload_cap_bytes = min(account_limit, remaining_bytes)
    else:
        temp_limit_gb = _guest_oneshot_max_gb()
        temp_limit_bytes = int(temp_limit_gb * 1024 * 1024 * 1024)
        if _multipart_body_exceeds(temp_limit_bytes):
            return (jsonify({'error': f'File too large. Maximum temp upload size is {temp_limit_gb:.1f}GB.'}), 413), registered_user, guest_temp_reserved, None
        # AUDIT FIX C1: advisory early-reject on the global guest cap WITHOUT
        # holding a lock across the (slow) body read + encryption. Previously
        # a single global blocking flock was taken here and held until the
        # finally block, serializing ALL guest uploads system-wide — a slow
        # uploader could stall every request thread (trivial unauthenticated
        # DoS). The authoritative, race-free reservation still happens at
        # finalize time under a briefly-held flock (see below).
        # AUDIT FIX P2-11: global guest storage cap to prevent disk
        # exhaustion via many concurrent guest uploads. Sums disk_size of
        # all non-trashed temp uploads that haven't expired yet.
        # AUDIT FIX H4: additionally take an in-flight, non-blocking
        # reservation (committed + in-flight + this request <= cap) so N
        # concurrent guest uploads can't each pass a committed-only pre-check
        # and then all stream full bodies to disk (a transient K x temp_max_gb
        # spike). The reservation lock is held only for an O(1) counter
        # update — the slow body read runs WITHOUT it, preserving the C1 fix.
        # Open guest upload sessions count in the same budget.
        _stream_cap_bytes = temp_limit_bytes
        try:
            _temp_total_bytes = int(get_float_setting('temp_total_max_gb') * 1024 * 1024 * 1024)
            # Reserve the client-declared size, or the per-file cap when no
            # Content-Length is provided (e.g. chunked bodies).
            _reserve = int(request.content_length or temp_limit_bytes)
            # AUDIT FIX (upload/download integrity): the reservation is
            # now a cross-process ledger entry identified by a token, so
            # extra Gunicorn workers share one budget.
            guest_temp_reserved = _reserve_guest_temp_inflight(
                _reserve, max(_temp_total_bytes, 0), ip_hash=_upload_ip_hash())
            if not guest_temp_reserved:
                return (jsonify({'error': 'Temp upload storage is full. Please try again later.'}), 507), registered_user, guest_temp_reserved, None
            # Spooled body, its saved copy and the at-rest payload can coexist.
            _disk_error = _upload_disk_error(3 * _reserve, guest=True)
            if _disk_error is not None:
                return _disk_error, registered_user, guest_temp_reserved, None
            if _temp_total_bytes > 0:
                # Bound this request's actual on-disk write to whatever budget
                # is left, so even a client that ignores its own Content-Length
                # can't push committed+in-flight past the cap.
                _remaining = _guest_temp_remaining_bytes(_temp_total_bytes) + _reserve
                _stream_cap_bytes = max(min(temp_limit_bytes, _remaining), 0)
        except _TooManyGuestUploads:
            return _guest_uploads_error(), registered_user, guest_temp_reserved, None
        except Exception as _guest_err:
            print(f'[ERROR] [UPLOAD] Guest storage cap check failed; refusing the upload with 503: {_guest_err}')
            _resp = jsonify({'error': 'UPLOAD BUSY. PLEASE RETRY SHORTLY.'})
            _resp.headers['Retry-After'] = '30'
            return (_resp, 503), registered_user, guest_temp_reserved, None
        upload_cap_bytes = _stream_cap_bytes
    return None, registered_user, guest_temp_reserved, upload_cap_bytes


def _upload_e2e_fields():
    """Parse and validate the E2EE form fields of an upload.
    Returns (error_response, (is_e2e, e2e_salt, e2e_iv, encrypted_file_key, file_key_nonce,
    file_key_salt, encrypted_name, name_nonce, stored_extension, modern_e2e_complete))."""
    is_e2e = request.form.get('e2e') == 'true'
    # Logged-in uploads must be E2EE unless the user explicitly opted out
    # (the uploader's "upload anyway" confirm sends allow_unencrypted=true).
    # Guests and the API key route are unaffected.
    if 'logged_in_user_id' in session and not is_e2e and request.form.get('allow_unencrypted') != 'true':
        print('[UPLOAD] Refused unencrypted upload from a logged-in user without explicit opt-in')
        return (jsonify({
            'error': 'UNENCRYPTED UPLOAD NOT CONFIRMED. ENABLE E2E ENCRYPTION OR CONFIRM UPLOADING WITHOUT IT.',
            'encryption_required': True,
        }), 400), None
    e2e_salt = request.form.get('e2e_salt') if is_e2e else None
    e2e_iv = request.form.get('e2e_iv') if is_e2e else None
    # Normalize salt/IV to comma-separated decimal format for consistent storage
    # Accept both base64-encoded and comma-separated byte values
    if e2e_salt and ',' not in e2e_salt:
        try:
            decoded = base64.b64decode(e2e_salt)
            e2e_salt = ','.join(str(b) for b in decoded)
        except Exception:
            pass
    if e2e_iv and ',' not in e2e_iv:
        try:
            decoded = base64.b64decode(e2e_iv)
            e2e_iv = ','.join(str(b) for b in decoded)
        except Exception:
            pass

    # MEGA-style E2EE: per-file wrapped key metadata (new system)
    # These are base64 strings — the server stores them opaquely (never decrypted server-side)
    # AUDIT FIX (finding 17): only read the modern E2EE metadata when the
    # upload actually declares e2e=true. A non-E2EE upload used to accept
    # junk encrypted_file_key / encrypted_name fields and persist them on a
    # plaintext row, which then surfaced as bogus key material in key-info
    # and manage responses (and skewed is_legacy/converted-state detection).
    encrypted_file_key = request.form.get('encrypted_file_key') if is_e2e else None
    file_key_nonce = request.form.get('file_key_nonce') if is_e2e else None
    file_key_salt = request.form.get('file_key_salt') if is_e2e else None  # Only for guest passphrase-wrapped keys
    # E2EE encrypted filename (zero-knowledge: server never sees real filename)
    e2e_encrypted_name = request.form.get('encrypted_name') if is_e2e else None
    e2e_name_nonce = request.form.get('name_nonce') if is_e2e else None
    e2e_stored_extension = normalize_stored_extension(request.form.get('stored_extension')) if is_e2e else None  # Unencrypted extension for MIME detection

    modern_e2e_present = any((
        encrypted_file_key, file_key_nonce, file_key_salt,
        e2e_encrypted_name, e2e_name_nonce,
    ))
    modern_e2e_complete = all((
        encrypted_file_key, file_key_nonce,
        e2e_encrypted_name, e2e_name_nonce,
    ))
    legacy_e2e_present = bool(e2e_salt or e2e_iv)
    legacy_e2e_complete = bool(e2e_salt and e2e_iv)
    if is_e2e:
        if modern_e2e_present and not modern_e2e_complete:
            return (jsonify({'error': 'INCOMPLETE E2EE KEY OR FILENAME METADATA'}), 400), None
        if legacy_e2e_present and not legacy_e2e_complete:
            return (jsonify({'error': 'INCOMPLETE LEGACY E2EE METADATA'}), 400), None
        if not modern_e2e_complete and not legacy_e2e_complete:
            return (jsonify({'error': 'E2EE KEY METADATA REQUIRED'}), 400), None
        if modern_e2e_complete:
            _wrap_err = _e2ee_wrap_field_error((
                ('encrypted_file_key', encrypted_file_key, 48),
                ('file_key_nonce', file_key_nonce, 12),
                ('encrypted_name', e2e_encrypted_name, None),
                ('name_nonce', e2e_name_nonce, 12),
                ('file_key_salt', file_key_salt, 32),
            ))
            if _wrap_err:
                return (_wrap_err), None
        if legacy_e2e_complete:
            try:
                salt_bytes = bytes(int(value) for value in e2e_salt.split(','))
                iv_bytes = bytes(int(value) for value in e2e_iv.split(','))
            except (TypeError, ValueError):
                return (jsonify({'error': 'INVALID LEGACY E2EE METADATA'}), 400), None
            if len(salt_bytes) != 16 or len(iv_bytes) != 12:
                return (jsonify({'error': 'INVALID LEGACY E2EE METADATA'}), 400), None
    return None, (is_e2e, e2e_salt, e2e_iv, encrypted_file_key, file_key_nonce, file_key_salt,
                  e2e_encrypted_name, e2e_name_nonce, e2e_stored_extension, modern_e2e_complete)


def _multipart_upload_files():
    """A single 'file' or a batch of 'files'; never acknowledge a subset."""
    single = request.files.getlist('file')
    batch = request.files.getlist('files')
    if len(single) > 1 or (single and batch):
        return None, (jsonify({'error': 'Use one file field or multiple files fields, not both.'}), 400)
    files = single or batch
    if not files or not all(f.filename for f in files):
        return None, (jsonify({'error': 'No files selected or missing filename'}), 400)
    return files, None


def _save_upload_parts(files, temp_dir, is_e2e, manifest=None):
    """Save every multipart file to temp_dir. Returns (saved_file_paths, individual_file_sizes, total_files,
    total_size, e2e_sha256); e2e_sha256 is the SHA-256 of the last saved part for E2EE uploads (which have
    exactly one), else None."""
    total_files = 0
    individual_file_sizes = []
    total_size = 0
    # Save files to disk first, then get sizes from disk
    # This avoids buffering entire files in memory for size checks
    # Hash each input during the copy, before ZIP timestamps or encryption change it.
    saved_file_paths = []
    e2e_sha256 = None

    for file in files:
        if file and file.filename:
            # AUDIT FIX (upload/download integrity): a name that
            # secure_filename() reduces to '' used to hit `continue`, which
            # DROPPED the file from the batch without incrementing
            # total_files -- and the response was still 200, so the user was
            # told an upload succeeded for a file that was never stored.
            # Never silently drop a member: fall back to a generated name.
            safe_name = secure_filename(file.filename)
            if not safe_name:
                safe_name = f'file_{total_files + 1}'
                print(f'[UPLOAD] Filename sanitized away to empty; using generated name {safe_name}')
            temp_file_path = os.path.join(temp_dir, f'raw_{total_files}')
            # Same copy as file.save(), hashed on the way so the payload is not read again.
            hasher = hashlib.sha256()
            with open(temp_file_path, 'wb') as out:
                while True:
                    chunk = file.stream.read(1024 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    hasher.update(chunk)
            if is_e2e:
                e2e_sha256 = hasher.hexdigest()
            if manifest is not None:
                manifest.append((file.filename, hasher.hexdigest()))

            size = os.path.getsize(temp_file_path)
            individual_file_sizes.append((safe_name, size))
            saved_file_paths.append((temp_file_path, safe_name, file.filename))
            total_files += 1
            total_size += size
            # Zero-knowledge: log generic name for E2EE uploads, never the plaintext filename
            log_filename = 'encrypted.bin' if is_e2e else file.filename
            print(f'[UPLOAD] File: {_log_safe(log_filename)}, Size: {size} bytes (saved to disk)')
    return saved_file_paths, individual_file_sizes, total_files, total_size, e2e_sha256


def _upload_zip_and_encrypt(saved_file_paths, total_files, temp_dir, temp_encrypted_path, progress_id):
    """Server-side (non-E2EE) path: zip the parts and Fernet-encrypt the zip in chunks.
    Returns (total_zip_size, content_hash, payload_checksum)."""
    # Server encryption - need to create zip first, then encrypt in chunks
    # IMPORTANT: Server-side encryption applies Fernet encryption to protect data at rest
    # This is ONLY used for non-E2E files
    print(f'[UPLOAD] Server encryption: processing {total_files} file(s)')
    set_upload_progress(progress_id, 'zipping', 0)

    temp_zip_path = os.path.join(temp_dir, 'temp.zip')
    # Create zip file - streaming approach for multiple files
    if total_files == 1:
        # Single file - already saved to disk, just rename
        src_path = saved_file_paths[0][0]
        shutil.move(src_path, temp_zip_path)
    else:
        # Multiple files - create zip using chunked reads from disk
        # NOTE: Files uploaded with folder structure will already have paths in their filenames
        # from the client-side zip creation. The server just needs to extract and re-zip.
        # Use ZIP_STORED (no compression) - compression is pointless since the zip gets
        # Fernet-encrypted afterward, and it saves significant CPU time on large uploads
        # AUDIT FIX (upload/download integrity): the on-disk staging path
        # was uniquified with `raw_{total_files}` but the ZIP arcname was
        # the BARE safe_name, so two inputs normalising to the same string
        # produced duplicate ZIP entries and most extractors keep only the
        # last one -- silent data loss inside a "successful" upload.
        # De-duplicate arcnames so no member can be shadowed.
        # secure_filename() is only a fallback: it
        # strips non-ASCII ('日本.txt' -> 'txt'), so archive members keep
        # the Unicode-preserving sanitized name instead.
        used_arcnames = set()
        with zipfile.ZipFile(temp_zip_path, 'w', zipfile.ZIP_STORED) as zipf:
            for idx, (file_path, safe_name, orig_filename) in enumerate(saved_file_paths):
                if safe_name:
                    base_arcname = safe_zip_entry_name(sanitize_plaintext_name(orig_filename) or safe_name)
                    zipf.write(file_path, _unique_zip_entry_name(base_arcname, used_arcnames))
                    set_upload_progress(progress_id, 'zipping', (idx + 1) * 100 // total_files)

    total_zip_size = os.path.getsize(temp_zip_path)
    print(f'[UPLOAD] Server encryption: zip size = {total_zip_size}')

    # Encrypt the zip file in chunks. Plaintext + encrypted-payload SHA-256
    # are computed inside the same pass (was 3 full reads, now 1).
    print(f'[UPLOAD] Encrypting {total_zip_size} bytes in chunks...')
    set_upload_progress(progress_id, 'encrypting', 0)
    upload_content_hash, upload_payload_checksum = encrypt_file_chunked(temp_zip_path, temp_encrypted_path, file_id=progress_id)
    print(f'[UPLOAD] Encryption complete')
    return total_zip_size, upload_content_hash, upload_payload_checksum


def _upload_guest_cap_finalize(upload_disk_size, progress_id):
    """Authoritative guest aggregate-cap check at finalize time.
    Returns (error_response, guest_temp_cap_lock); the caller releases the lock."""
    guest_temp_cap_lock = None
    try:
        _temp_total_gb = get_float_setting('temp_total_max_gb')
        if _temp_total_gb > 0:
            # AUDIT FIX C1: acquire the global guest-cap lock ONLY here,
            # for the short finalize+commit critical section, so the
            # used-bytes read and the row commit form an atomic
            # reservation without serializing the slow transfer phase.
            # Released in the finally block. Skipped entirely when the
            # cap is disabled (temp_total_max_gb == 0).
            guest_temp_cap_lock = _acquire_upload_idempotency_lock(
                'guest_temp_cap', timeout=_UPLOAD_QUOTA_FLOCK_WAIT_SECONDS)
            if guest_temp_cap_lock is None:
                # Fail closed: a cap check without the lock would race
                # concurrent guest uploads past the aggregate budget.
                print('[UPLOAD] Timed out waiting for the guest temp cap lock; '
                      'failing closed with 503')
                _resp = jsonify({'error': 'Temp upload storage is busy. Please try again later.'})
                _resp.headers['Retry-After'] = '30'
                return (_resp, 503), guest_temp_cap_lock
            _temp_total_bytes = int(_temp_total_gb * 1024 * 1024 * 1024)
            # Like the registered path: the flock serializes execution, but
            # this request's REPEATABLE READ snapshot predates a concurrent
            # upload's commit unless it is refreshed after acquiring it.
            _refresh_quota_snapshot()
            _guest_used = _guest_temp_storage_used_bytes() + _guest_upload_session_reserved_bytes()
            if int(_guest_used) + int(upload_disk_size) > _temp_total_bytes:
                clear_upload_progress(progress_id)
                print(f'[UPLOAD] Guest temp cap rejected finalized upload: used={_guest_used} new={upload_disk_size} cap={_temp_total_bytes}')
                return (jsonify({'error': 'Temp upload storage is full. Please try again later.'}), 507), guest_temp_cap_lock
    except Exception as _guest_err:
        # Fail closed: an unverified cap must not admit the upload.
        clear_upload_progress(progress_id)
        print(f'[UPLOAD] Guest storage cap finalize check failed; rejecting upload: {_guest_err}')
        _resp = jsonify({'error': 'Temp upload storage is busy. Please try again later.'})
        _resp.headers['Retry-After'] = '30'
        return (_resp, 503), guest_temp_cap_lock
    return None, guest_temp_cap_lock
