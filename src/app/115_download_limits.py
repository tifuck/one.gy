# Download limits: reserve/finalize/rollback per-file download counts and delete files that hit max downloads.

def _file_payload_delete_keys(file):
    """Return logical storage keys that should be removed with a file record."""
    if not file:
        return []
    keys = [f'storage://files/{file.filename}']
    for _ext in ('.jpg', '.e2e'):
        keys.append(f'storage://thumbnails/{file.id}{_ext}')
    return keys

def _note_payload_delete_key(note_id):
    return f'storage://notes/{note_id}'


def _purge_staged_locals_with_note_locks(local_targets):
    """Purge committed deletes, serializing note payload removal with saves."""
    for target in local_targets or []:
        category, object_id = target
        if category != 'notes':
            storage.purge_staged_locals([target])
            continue
        note_lock = _acquire_note_rewrite_lock(object_id)
        try:
            db.session.rollback()
            if db.session.get(Note, object_id) is not None:
                print(f'[STORAGE] Skipping local note purge for {object_id}: Note row still exists')
                continue
            storage.purge_staged_locals([target])
        finally:
            _release_note_rewrite_lock(note_lock)


def _delete_immediately_expired_file(file):
    """Recheck and atomically delete an expired file under its lifecycle lock."""
    lifecycle_lock = _acquire_file_lifecycle_lock(file)
    local_targets = []
    deleted_name = None
    fresh_file = None
    try:
        db.session.rollback()
        fresh_file = db.session.get(File, file.id, populate_existing=True)
        if not fresh_file:
            return None, None
        expires_at = fresh_file.get_expires_at_aware()
        if not expires_at or expires_at >= datetime.now(timezone.utc):
            return fresh_file, None
        if _backup_in_ancestors(fresh_file.folder_id):
            return None, None
        deleted_name = fresh_file.orig_name
        local_targets = storage.stage_payload_deletes(
            _file_payload_delete_keys(fresh_file) + _delete_file_versions_of([fresh_file.id]))
        db.session.delete(fresh_file)
        db.session.commit()
        fresh_file = None
    finally:
        _release_lifecycle_lock(lifecycle_lock)
    storage.purge_staged_locals(local_targets)
    return fresh_file, deleted_name


def _download_cleanup_paths(file):
    """Return logical payload keys that should be removed with a file record."""
    return _file_payload_delete_keys(file)

def _download_generation(file):
    return {'content_version': file.content_version, 'payload_checksum': file.payload_checksum,
            'size': file.size, 'disk_size': file.disk_size}


def _download_headers(generation):
    return {'X-Payload-Checksum': generation['payload_checksum'] or '',
            'X-Content-Version': str(generation['content_version'])}


def _download_replaced(file):
    state = inspect(file).attrs
    # Filling a missing legacy checksum on read is not a replacement.
    if state.content_version.history.has_changes():
        return True
    for attr in (state.payload_checksum, state.content_hash):
        history = attr.history
        # Assignment on an expired ORM row has no old value. Never let an
        # unproven match carry a destructive marker onto the new bytes.
        if history.has_changes() and (not history.deleted or history.deleted[0] is not None):
            return True
    return False


@event.listens_for(File, 'before_update')
def _reset_replaced_downloads(mapper, connection, file):
    """A replacement under the same file id never inherits an earlier burn.

    Force the reset even if this writer loaded zeroes before a concurrent
    reservation. File row locks serialize the UPDATE with slot operations.
    """
    if _download_replaced(file):
        from sqlalchemy.orm.attributes import flag_modified
        file.download_generation = file.content_version
        file.download_checksum = file.payload_checksum
        file.download_count = file.download_reserved = 0
        file.pending_delete_at = None
        for key in ('download_generation', 'download_checksum', 'download_count', 'download_reserved', 'pending_delete_at'):
            flag_modified(file, key)


@event.listens_for(File, 'after_update')
def _invalidate_replaced_downloads(mapper, connection, file):
    if _download_replaced(file):
        connection.execute(DownloadReservation.__table__.delete().where(DownloadReservation.file_id == file.id))


def _download_limit_exhausted():
    # A legacy burn of unknown provenance must not delete a revised file.
    return db.and_(db.func.coalesce(File.download_generation, 1) == File.content_version,
                   db.or_(File.download_generation.is_(None),
                          File.download_checksum.is_not_distinct_from(File.payload_checksum)),
                   File.max_downloads.isnot(None),
                   db.func.coalesce(File.download_count, 0) - File.download_reserved >= File.max_downloads)


def _mark_file_for_download_limit_delete(file):
    if not file:
        return
    File.query.filter_by(id=file.id, pending_delete_at=None, **_download_generation(file)).filter(
        _download_limit_exhausted()).update({'pending_delete_at': datetime.now(timezone.utc)},
                                          synchronize_session=False)
    db.session.commit()


def check_download_allowed(file):
    """Admission includes provisional slots, unlike the deferred burn check."""
    fresh = db.session.get(File, file.id, populate_existing=True)
    if not fresh or (fresh.max_downloads and (fresh.pending_delete_at is not None or
                                             (fresh.download_count or 0) >= fresh.max_downloads)):
        return False, 'limit_reached'
    return True, None


def _hold_download_slot(file_id, count, generation):
    slot_id = str(uuid.uuid4())
    db.session.add(DownloadReservation(id=slot_id, file_id=file_id))
    return {'id': slot_id, 'file_id': file_id, 'count': count, **generation}


def _occupy_download_slots(query):
    return query.update({File.download_count: db.func.coalesce(File.download_count, 0) + 1,
                         File.download_reserved: File.download_reserved + 1,
                         File.download_generation: File.content_version,
                         File.download_checksum: File.payload_checksum}, synchronize_session=False)


def check_and_reserve_download(file, generation=None):
    """Reserve against the DB limit and optional immutable payload snapshot.

    Pass the returned token to _build_streaming_response(reservation=...) or
    rollback_reserved_download(file_id, token) if no response is handed off.
    """
    if not file:
        return False, 'unavailable', None
    file_id = file.id
    if generation is None and isinstance(file, File):
        generation = _download_generation(file)
    try:
        query = File.query.filter_by(id=file_id, **(generation or {})).filter(
            db.or_(File.max_downloads.is_(None),
                   db.and_(File.pending_delete_at.is_(None),
                           db.func.coalesce(File.download_count, 0) < File.max_downloads)))
        if not _occupy_download_slots(query):
            db.session.rollback()
            fresh = db.session.get(File, file_id)
            if not fresh or (generation and generation != _download_generation(fresh)):
                return False, 'unavailable', None
            return False, 'limit_reached', None
        fresh = db.session.get(File, file_id, populate_existing=True)
        reservation = _hold_download_slot(file_id, fresh.download_count, _download_generation(fresh))
        db.session.commit()
        return True, None, reservation
    except Exception:
        db.session.rollback()
        raise


def check_and_increment_download(file):
    """Two-value API: transfer this request's token with _take_download_reservation."""
    success, error, reservation = check_and_reserve_download(file)
    if success:
        g.setdefault('_download_slots', {})[reservation['file_id']] = reservation
    return success, error


def _take_download_reservation(file_id):
    return getattr(g, '_download_slots', {}).pop(file_id, None)


def _settle_download_slots(reservations, action):
    """Atomically take each still-held token once, always locking File first.

    At first yield a limited slot becomes irreversible. Unlimited downloads
    stay provisional until successful EOF. A stale/invalid token cannot start
    a stream, nor can a replay release another holder's slot.
    """
    tokens = {r['id']: r['file_id'] for r in reservations if r and r.get('id')}
    if not tokens:
        return
    try:
        rows = db.session.query(File.id, File.max_downloads, File.content_version,
                                File.payload_checksum, File.size, File.disk_size).filter(
            File.id.in_(tokens.values())).order_by(File.id).with_for_update().all()
        limits = {row.id: row.max_downloads for row in rows}
        held = db.session.query(DownloadReservation.id, DownloadReservation.file_id).filter(
            DownloadReservation.id.in_(tokens)).with_for_update().all()
        owned = {sid: fid for sid, fid in held if tokens[sid] == fid and fid in limits}
        if action == 'start':
            generations = {row.id: _download_generation(row) for row in rows}
            if len(owned) != len(tokens) or any(
                    any(r[k] != v for k, v in generations[r['file_id']].items()) for r in reservations):
                raise RuntimeError('Download reservation expired or content replaced')
            owned = {sid: fid for sid, fid in owned.items() if limits[fid]}
        if owned:
            DownloadReservation.query.filter(DownloadReservation.id.in_(owned)).delete(synchronize_session=False)
            released = 1 if action == 'release' else 0
            # One token per member per batch. Reaper batches may include several
            # concurrent downloads of the same file; settle those independently.
            if len(set(owned.values())) != len(owned):
                raise ValueError('Duplicate file in download settlement batch')
            updated = File.query.filter(File.id.in_(owned.values()), File.download_reserved > 0).update(
                {File.download_reserved: File.download_reserved - 1,
                 File.download_count: File.download_count - released}, synchronize_session=False)
            if updated != len(owned):
                raise RuntimeError('Inconsistent download reservation count')
            if action != 'release' and any(limits.values()):
                File.query.filter(File.id.in_(owned.values()), File.pending_delete_at.is_(None),
                                  _download_limit_exhausted()).update(
                    {File.pending_delete_at: datetime.now(timezone.utc)}, synchronize_session=False)
        db.session.commit()
    except Exception:
        db.session.rollback()
        raise


def rollback_reserved_download(file_id, reservation=None):
    if not reservation or reservation.get('file_id') != file_id or not reservation.get('id'):
        return
    try:
        _settle_download_slots([reservation], 'release')
    except Exception as e:
        print(f'[DOWNLOAD] Failed to release download reservation for {file_id}: {e}')


def finalize_reserved_download(file_id, completed, reservation=None):
    """Close a stream. Limited deliveries already consumed their token at first yield."""
    reservation = reservation or _take_download_reservation(file_id)
    if not reservation or reservation.get('file_id') != file_id:
        return
    _settle_download_slots([reservation], 'complete' if completed else 'release')
    if completed:
        _record_completed_downloads(1)


def _record_completed_downloads(count):
    """Count delivery, not reservations: an aborted stream can cross a snapshot boundary."""
    try:
        updated = DownloadTotal.query.filter_by(id=1).update(
            {DownloadTotal.completed: DownloadTotal.completed + count}, synchronize_session=False)
        if not updated:  # Fresh database created by the DEV purge command.
            db.session.add(DownloadTotal(id=1, completed=count))
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        print(f'[DOWNLOAD] Failed to record {count} completed download(s): {e}')


def increment_folder_download_counts(root_folder_id):
    """
    Increment download_count for a folder and all its non-trashed sub-folders.
    Uses BFS (one IN query per tree level) to collect all folder IDs in the
    tree, then a single bulk UPDATE.
    File download_counts are NOT touched -- those are handled by individual file download routes.
    """
    try:
        # AUDIT FIX D3: visited set + size bound. Without them a parent_id cycle
        # turned this into an unbounded DB-query loop.
        folder_ids = [root_folder_id]
        visited = {root_folder_id}
        frontier = [root_folder_id]
        while frontier and len(folder_ids) <= _MAX_FOLDER_TREE_NODES:
            rows = db.session.query(Folder.id).filter(
                Folder.parent_id.in_(frontier), Folder.is_trashed == False).all()
            frontier = [fid for (fid,) in rows if fid not in visited]
            visited.update(frontier)
            folder_ids.extend(frontier)
        if len(folder_ids) > _MAX_FOLDER_TREE_NODES:
            print(f'[WARNING] Folder download-count walk from {root_folder_id} exceeded {_MAX_FOLDER_TREE_NODES} folders; truncating')
            folder_ids = folder_ids[:_MAX_FOLDER_TREE_NODES + 1]

        Folder.query.filter(Folder.id.in_(folder_ids)).update(
            {Folder.download_count: db.func.coalesce(Folder.download_count, 0) + 1},
            synchronize_session=False
        )
        db.session.commit()
        print(f'[FOLDER DOWNLOAD] Incremented download count for {len(folder_ids)} folder(s) (root: {root_folder_id})')
    except Exception as e:
        db.session.rollback()
        print(f'[FOLDER DOWNLOAD] Warning: Failed to increment folder download counts: {e}')

_DISK_USAGE_LOG_INTERVAL_SECONDS = 3600
_DISK_USAGE_WARN_PERCENT = 90
_DISK_USAGE_WARN_INTERVAL_SECONDS = 300
_last_disk_usage_log = 0.0


def check_storage():
    """Log disk usage at most hourly (it runs on every upload), every 5 minutes
    as a warning once usage reaches _DISK_USAGE_WARN_PERCENT."""
    global _last_disk_usage_log
    try:
        stat = os.statvfs(basedir)
        total = stat.f_frsize * stat.f_blocks
        used = stat.f_frsize * (stat.f_blocks - stat.f_bavail)
        percent = (used / total) * 100
        warn = percent >= _DISK_USAGE_WARN_PERCENT
        interval = _DISK_USAGE_WARN_INTERVAL_SECONDS if warn else _DISK_USAGE_LOG_INTERVAL_SECONDS
        if time.time() - _last_disk_usage_log >= interval:
            _last_disk_usage_log = time.time()
            print(f'[STORAGE] {"[WARNING] " if warn else ""}Disk usage: {percent:.1f}% '
                  f'({used / (1024**3):.2f} GB / {total / (1024**3):.2f} GB)')
    except Exception as e:
        print(f'[STORAGE] Failed to check storage: {e}')
