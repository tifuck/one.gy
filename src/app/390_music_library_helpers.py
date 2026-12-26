# Available song IDs cache -- only songs with audio.opus on disk
_AVAILABLE_SONG_IDS = set()
# AUDIT FIX A16: _scan_available_songs() used to run exactly ONCE at import with
# no scheduler job, CLI command or admin route to re-run it, so songs added to
# disk were invisible until `systemctl restart` and deleted songs stayed listed
# and 404'd on stream. The cleanup job now re-scans on this interval.
_AVAILABLE_SONGS_SCAN_LOCK = threading.Lock()
_AVAILABLE_SONGS_SCANNED_AT = 0.0
# Name of the per-connection TEMP table holding the available song ids. Using a
# temp table instead of inlining every id as a bind parameter keeps every music
# query independent of library size.
_MUSIC_AVAILABLE_TABLE = 'available_song_ids'
# library.db (+ -wal) mtime seen by the last scan; a change means the music
# worker published or removed songs.
_AVAILABLE_SONGS_DB_MTIME = None
# Library-wide catalog payloads (the same for every user), rebuilt once per
# library snapshot instead of on every request: name -> (key, value). The key is
# the mtime of the last completed scan, set after its set swap, so a payload
# cached under a key always saw that scan's songs.
_MUSIC_CATALOG_CACHE = {}
_MUSIC_CATALOG_KEY = None
# library.db _meta 'catalog_version' seen by the last scan: the worker bumps it
# (triggers) on every change to the tables catalogs read, so a write that
# leaves them alone (worker bookkeeping) keeps the key, the caches and the ETags.
_MUSIC_CATALOG_VERSION = None
# One catalog build at a time: requests that arrive together after a library
# change wait for the first build instead of each running their own.
_MUSIC_CATALOG_BUILD_LOCK = threading.Lock()
# A catalog build (with its wait for the lock) slower than this is logged.
_MUSIC_CATALOG_SLOW_SECONDS = 0.5
# Part of every catalog ETag: a restart (new code) changes them all.
_MUSIC_CATALOG_BOOT = int(time.time())

def _music_library_mtime():
    db_path = os.path.join(MUSIC_LIBRARY_PATH, 'library.db')
    stamps = []
    for path in (db_path, db_path + '-wal'):
        try:
            st = os.stat(path)
        except OSError:
            continue
        # An empty -wal only means a connection has the database open (it goes
        # when that closes): nothing changed, so it must not count as a change.
        if st.st_size or path == db_path:
            stamps.append(st.st_mtime_ns)
    return max(stamps) if stamps else None

def _published_song_ids():
    """Song ids listed in library.db `files` (libraries written by music_worker.py),
    or None for an older library without that table."""
    import sqlite3
    db_path = os.path.join(MUSIC_LIBRARY_PATH, 'library.db')
    if not os.path.isfile(db_path):
        return None
    conn = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)
    try:
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'").fetchone():
            return None
        return {row[0] for row in conn.execute('SELECT song_id FROM files')}
    finally:
        conn.close()

def _music_catalog_version():
    """library.db's catalog_version, or None (no library, or one from a worker
    without the triggers: then every library.db change counts)."""
    import sqlite3
    db_path = os.path.join(MUSIC_LIBRARY_PATH, 'library.db')
    if not os.path.isfile(db_path):
        return None
    conn = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)
    try:
        row = conn.execute("SELECT value FROM _meta WHERE key = 'catalog_version'").fetchone()
    except sqlite3.Error:
        return None
    finally:
        conn.close()
    return row[0] if row else None

def _scan_available_songs():
    """Refresh the set of playable songs: the worker's `files` table when present,
    else songs with audio on disk."""
    global _AVAILABLE_SONG_IDS, _AVAILABLE_SONGS_SCANNED_AT, _AVAILABLE_SONGS_DB_MTIME, _MUSIC_CATALOG_KEY
    global _MUSIC_CATALOG_VERSION
    # Recorded first so a failing scan is retried on the next change or
    # interval, not on every request.
    mtime = _music_library_mtime()
    _AVAILABLE_SONGS_DB_MTIME = mtime
    try:
        # Read before the songs: a change landing in between moves the mtime
        # again, and the next scan sees the new version.
        version = _music_catalog_version()
        available = _published_song_ids()
    except Exception as e:
        print(f'[MUSIC] Error reading library.db files: {e}')
        return
    if available is None:
        songs_dir = os.path.join(MUSIC_LIBRARY_PATH, 'songs')
        if not os.path.isdir(songs_dir):
            print(f'[MUSIC] Songs directory not found: {songs_dir}')
            return
        available = set()
        try:
            for entry in os.scandir(songs_dir):
                if entry.is_dir():
                    audio_path = os.path.join(entry.path, 'audio.opus')
                    if os.path.isfile(audio_path):
                        available.add(entry.name)
        except Exception as e:
            print(f'[MUSIC] Error scanning songs directory: {e}')
            return
    previous = _AVAILABLE_SONG_IDS
    _AVAILABLE_SONGS_SCANNED_AT = time.monotonic()
    if available != previous:
        # Replaced whole (GIL-atomic) so readers never observe a partial set.
        _AVAILABLE_SONG_IDS = available
        print(f'[MUSIC] Found {len(available)} songs with audio on disk (was {len(previous)})')
    # Metadata may have changed even when the set did not.
    if version is None or version != _MUSIC_CATALOG_VERSION or available != previous or _MUSIC_CATALOG_KEY is None:
        _MUSIC_CATALOG_KEY = mtime
    _MUSIC_CATALOG_VERSION = version

def maybe_rescan_available_songs(force=False):
    """Re-scan the music library at most once per music_rescan_interval_seconds.

    AUDIT FIX A16: called from the 5-minute cleanup job so the library stays in
    sync with the disk without a restart. Never raises -- the cleanup tick must
    not fail because the music share is unavailable."""
    global _AVAILABLE_SONGS_SCANNED_AT
    try:
        interval = get_numeric_setting('music_rescan_interval_seconds')
    except Exception:
        interval = int(_SETTING_DEFAULTS['music_rescan_interval_seconds'])
    if interval <= 0 and not force:
        return False
    if not force and (time.monotonic() - _AVAILABLE_SONGS_SCANNED_AT) < interval:
        return False
    # Non-blocking: if a scan is already in flight, skip this tick.
    if not _AVAILABLE_SONGS_SCAN_LOCK.acquire(blocking=False):
        return False
    try:
        if not force and (time.monotonic() - _AVAILABLE_SONGS_SCANNED_AT) < interval:
            return False
        _scan_available_songs()
        return True
    except Exception as e:
        print(f'[MUSIC] Library re-scan failed: {e}')
        return False
    finally:
        _AVAILABLE_SONGS_SCAN_LOCK.release()

def _maybe_rescan_on_library_change():
    """Re-scan when library.db changed, so songs the worker publishes are
    playable at once instead of after the next interval scan. The scan runs on
    its own thread: the request goes on with the current set."""
    if _music_library_mtime() == _AVAILABLE_SONGS_DB_MTIME:
        return
    if not _AVAILABLE_SONGS_SCAN_LOCK.acquire(blocking=False):
        return
    try:
        threading.Thread(target=_rescan_on_library_change_locked, name='music-rescan', daemon=True).start()
    except Exception as e:
        _AVAILABLE_SONGS_SCAN_LOCK.release()
        print(f'[MUSIC] Library re-scan failed: {e}')

def _rescan_on_library_change_locked():
    try:
        if _music_library_mtime() != _AVAILABLE_SONGS_DB_MTIME:
            _scan_available_songs()
    except Exception as e:
        print(f'[MUSIC] Library re-scan failed: {e}')
    finally:
        _AVAILABLE_SONGS_SCAN_LOCK.release()

def _music_library_available():
    """True when library.db exists; ALLOW_MUSIC without a library must serve empty results, not 500s."""
    return os.path.isfile(os.path.join(MUSIC_LIBRARY_PATH, 'library.db'))

def _get_music_db(with_available=False, available_of=None):
    """Open a read-only connection to the music library database.

    AUDIT FIX A16: pass with_available=True to get a TEMP table named
    _MUSIC_AVAILABLE_TABLE holding the ids of songs that actually exist on disk.
    Every music API used to build `','.join('?' for _ in available_list)` over
    ALL ~8700 ids (four times per request in /music/api/search). SQLite's
    SQLITE_MAX_VARIABLE_NUMBER is 32766, so past ~32k songs EVERY music API
    hard-failed with `too many SQL variables`. A TEMP table has no such limit
    (~5ms to populate 8700 ids) and it lives in the connection's private temp
    database, so it works even though the main database is opened read-only.

    available_of=(sql, params) selects the only songs the request's queries can
    reach (one artist's, one genre's): the table then holds just the available
    ones among them instead of every available id."""
    import sqlite3
    db_path = os.path.join(MUSIC_LIBRARY_PATH, 'library.db')
    conn = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)
    conn.row_factory = sqlite3.Row
    if with_available or available_of:
        try:
            conn.execute(
                f'CREATE TEMP TABLE {_MUSIC_AVAILABLE_TABLE} (id TEXT PRIMARY KEY) WITHOUT ROWID')
            snapshot = _AVAILABLE_SONG_IDS
            if available_of:
                snapshot = [row[0] for row in conn.execute(*available_of) if row[0] in snapshot]
            conn.executemany(
                f'INSERT OR IGNORE INTO {_MUSIC_AVAILABLE_TABLE} (id) VALUES (?)',
                ((song_id,) for song_id in snapshot))
        except Exception:
            conn.close()
            raise
    return conn

# SQL fragment every catalog query uses in place of an inlined IN (...) list.
_MUSIC_AVAILABLE_SUBQUERY = f'(SELECT id FROM {_MUSIC_AVAILABLE_TABLE})'

def _music_catalog(name, build):
    """(key, build(conn)) for the current library snapshot, built at most once
    per snapshot. Callers must not mutate the value."""
    key = _MUSIC_CATALOG_KEY
    entry = _MUSIC_CATALOG_CACHE.get(name)
    if entry is not None and entry[0] == key:
        return entry
    asked = time.monotonic()
    with _MUSIC_CATALOG_BUILD_LOCK:
        entry = _MUSIC_CATALOG_CACHE.get(name)
        if entry is not None and entry[0] == key:
            return entry
        started = time.monotonic()
        conn = _get_music_db(with_available=True)
        try:
            entry = (key, build(conn))
        finally:
            conn.close()
        _MUSIC_CATALOG_CACHE[name] = entry
        # A slow build keeps every other catalog request waiting on the lock.
        if time.monotonic() - asked > _MUSIC_CATALOG_SLOW_SECONDS:
            print(f'[MUSIC] Catalog {name} built in {(time.monotonic() - started) * 1000:.0f} ms '
                  f'(lock wait {(started - asked) * 1000:.0f} ms)')
    return entry

def _music_etag_response(etag, build, weak=False):
    """build() (a response), or a 304 when the browser already holds etag.
    Private and always revalidated."""
    from flask import Response
    # Flask-Compress sends the tag as "<etag>:<algorithm>"; match either form.
    sent = {tag.split(':')[0] for tag in request.if_none_match.as_set(include_weak=True)}
    resp = Response(status=304) if etag in sent else build()
    resp.set_etag(etag, weak=weak)
    resp.cache_control.private = True
    resp.cache_control.no_cache = True
    return resp

def _music_catalog_json(name, build):
    """A cached catalog payload as JSON. The browser keeps it and revalidates
    (ETag -> 304) instead of downloading it again while the library is unchanged.
    The JSON body is cached with the payload, so a 200 does not re-serialize it."""
    from flask import Response
    key, value = _music_catalog(name, build)

    def body():
        cached = _MUSIC_CATALOG_CACHE.get('json:' + name)
        if cached is None or cached[0] != key:
            cached = (key, jsonify(value).get_data())
            _MUSIC_CATALOG_CACHE['json:' + name] = cached
        return Response(cached[1], mimetype=app.json.mimetype)
    return _music_etag_response(f'mu-{name}-{key}-{_MUSIC_CATALOG_BOOT}', body)

def _music_catalog_search(name, build, text):
    """[(item, lowercase text(item))] of a cached catalog, for search: lowered
    once per library snapshot, not on every request."""
    key, items = _music_catalog(name, build)
    cached = _MUSIC_CATALOG_CACHE.get('search:' + name)
    if cached is None or cached[0] != key:
        cached = (key, [(item, text(item).lower()) for item in items])
        _MUSIC_CATALOG_CACHE['search:' + name] = cached
    return cached[1]

# MusicDevice.device_id / MusicSyncState.active_device_id / .transfer_to are all
# String(36); MusicDevice.device_name is String(100).
_MUSIC_DEVICE_ID_MAX = 36
_MUSIC_DEVICE_NAME_MAX = 100
# MusicLike.song_id / MusicPlaylistSong.song_id are String(36).
_MUSIC_SONG_ID_MAX = 36
_MUSIC_SYNC_STATE_MAX = 1024 * 1024
# MusicDevice.last_seen is rewritten at most this often by sync polls; well
# under the 30 s online window.
_MUSIC_LAST_SEEN_WRITE_INTERVAL = timedelta(seconds=10)
_MUSIC_COMMAND_ACTIONS = ('play', 'pause', 'next', 'prev', 'seek', 'play_tracks', 'shuffle', 'repeat')
_MUSIC_COMMAND_TRACKS_MAX = 200  # the player's own queue cap
# A device that polled within this window is online: listed, and a valid command target.
_MUSIC_ONLINE_WINDOW = timedelta(seconds=30)
_MUSIC_SEEK_MAX_SECONDS = 24 * 3600
_MUSIC_SQL_CHUNK = 500
_MUSIC_COMMAND_PAYLOAD_MAX = 1024 * 1024
_MUSIC_COMMAND_RESULT_MAX = 16 * 1024
_MUSIC_COMMAND_MAX_LIVE_PER_USER = 200
_MUSIC_COMMAND_TTL = timedelta(minutes=30)
_MUSIC_COMMAND_RESULT_RETENTION = timedelta(hours=24)
_MUSIC_COMMAND_CONSUMED_RETENTION = timedelta(hours=1)


def _music_json_str(value, default='', truncate_to=None):
    """Coerce a JSON body field to a trimmed string.

    AUDIT FIX A17: `data.get('device_id', '').strip()` returns the PRESENT
    value, so a body of {"device_id": null} produced None.strip() ->
    AttributeError -> HTTP 500. Non-string values (numbers, lists, dicts) fall
    back to the default rather than being coerced."""
    if value is None or not isinstance(value, str):
        return default
    value = value.strip()
    if truncate_to is not None:
        value = value[:truncate_to]
    return value


def _music_valid_device_id(device_id):
    """A device id must be present and fit MusicDevice.device_id (String(36)).

    AUDIT FIX A17: an over-long id used to reach the column as a DataError 500."""
    return bool(device_id) and len(device_id) <= _MUSIC_DEVICE_ID_MAX


def _music_valid_song_id(song_id):
    return isinstance(song_id, str) and 0 < len(song_id) <= _MUSIC_SONG_ID_MAX


def _music_chunks(items, size=_MUSIC_SQL_CHUNK):
    """Split a bind-parameter list so no IN (...) can trip SQLITE_MAX_VARIABLE_NUMBER."""
    for start in range(0, len(items), size):
        yield items[start:start + size]


def _music_upsert_device(user_id, device_id, device_name, now):
    """Create or refresh a device row. A concurrent first push that wins the
    uq_user_device insert is adopted instead of surfacing an IntegrityError 500."""
    from sqlalchemy.exc import IntegrityError as _IntegrityError
    device = MusicDevice.query.filter_by(user_id=user_id, device_id=device_id).first()
    if not device:
        savepoint = db.session.begin_nested()
        try:
            device = MusicDevice(user_id=user_id, device_id=device_id, device_name=device_name,
                                 last_seen=now, created_at=now)
            db.session.add(device)
            db.session.flush()
            savepoint.commit()
            return device
        except _IntegrityError:
            savepoint.rollback()
            # Locking read: a consistent read would reuse this transaction's
            # snapshot, taken before the other request committed its row.
            device = MusicDevice.query.filter_by(
                user_id=user_id, device_id=device_id).with_for_update().populate_existing().first()
            if not device:
                raise
    # The name is only set on creation: a rename (PUT /music/api/sync/device),
    # possibly made from another device, must survive this device's pushes.
    # last_seen is rewritten at most every _MUSIC_LAST_SEEN_WRITE_INTERVAL, as by polls.
    last_seen = device.last_seen
    if last_seen and last_seen.tzinfo is None:
        last_seen = last_seen.replace(tzinfo=timezone.utc)
    if not last_seen or now - last_seen >= _MUSIC_LAST_SEEN_WRITE_INTERVAL:
        device.last_seen = now
    return device


def _music_prepare_sync_state(state, previous_json):
    """Serialize a pushed playback state.

    Clients send their queue window only when it changed and otherwise send the
    server-issued queueKey; the stored window is reused while the key matches.
    Returns (state_json, queue_key, need_playlist)."""
    if not state:
        return None, None, False
    if 'playlist' in state:
        queue_key = hashlib.sha256(json.dumps(
            state['playlist'], sort_keys=True, separators=(',', ':')).encode('utf-8')).hexdigest()[:32]
        state['queueKey'] = queue_key
        return json.dumps(state, separators=(',', ':')), queue_key, False
    queue_key = state.get('queueKey')
    previous = None
    if isinstance(queue_key, str) and previous_json:
        try:
            previous = json.loads(previous_json)
        except ValueError:
            previous = None
    if isinstance(previous, dict) and previous.get('queueKey') == queue_key \
            and isinstance(previous.get('playlist'), list):
        state['playlist'] = previous['playlist']
        return json.dumps(state, separators=(',', ':')), queue_key, False
    state.pop('queueKey', None)
    return json.dumps(state, separators=(',', ':')), None, True


def _music_state_key(state_json):
    """Content hash a poll compares (state_key): not updated_at, which has 1 s precision."""
    return hashlib.sha256(state_json.encode('utf-8')).hexdigest()[:32] if state_json else None


def _music_set_sync_state(sync, state_json, state):
    """Store a pushed state with the fields polls read instead of it."""
    sync.state_json = state_json
    sync.state_key = _music_state_key(state_json)
    sync.state_playing = (state.get('isPlaying') is True) if state_json else None


def _music_state_fresh_seconds(state_playing, playing_seconds, transfer_to=None):
    """Paused devices only heartbeat, and an idle handoff target can take 15 s
    to poll. Keep both snapshots available for the whole online window."""
    if transfer_to or state_playing is False:
        return _MUSIC_ONLINE_WINDOW.total_seconds()
    return playing_seconds


def _music_mailbox_lock(user_id):
    return _acquire_scoped_lock(f'music-sync-mailbox:{int(user_id)}', prefix='music_sync')


def _music_mailbox_unlock(lock_file):
    _release_scoped_lock(lock_file)


def _music_clear_stale_active_device(user_id, online_cutoff):
    """Clear the sync state of an active device not seen since online_cutoff.

    Re-decided under the mailbox lock on locking (current) reads: the caller's
    earlier snapshot may predate a push from a device that just resumed, whose
    fresh state must not be erased. Returns the refreshed row; caller commits."""
    mailbox_lock = _music_mailbox_lock(user_id)
    try:
        db.session.flush()
        sync = MusicSyncState.query.filter_by(user_id=user_id).with_for_update().populate_existing().first()
        stale_id = sync.active_device_id if sync else None
        if sync and sync.transfer_to and sync.updated_at and _utc_aware(sync.updated_at) >= online_cutoff:
            return sync  # the source can go offline just after requesting a handoff
        if stale_id and not MusicDevice.query.filter(
                MusicDevice.user_id == user_id,
                MusicDevice.device_id == stale_id,
                MusicDevice.last_seen >= online_cutoff,
        ).with_for_update().populate_existing().first():
            print(f'[MUSIC] Active device {stale_id[:8]} stale (>30s), clearing sync state for user {user_id}')
            sync.active_device_id = None
            _music_set_sync_state(sync, None, None)
            sync.transfer_to = None
        return sync
    finally:
        _music_mailbox_unlock(mailbox_lock)


def _music_command_tracks(tracks):
    """Validated copy of a play_tracks queue (only the fields the player reads), or None."""
    if not isinstance(tracks, list) or not 0 < len(tracks) <= _MUSIC_COMMAND_TRACKS_MAX:
        return None

    def _ref(value):
        return value if isinstance(value, (str, int)) and not isinstance(value, bool) else None

    clean = []
    for t in tracks:
        if not isinstance(t, dict) or not _music_valid_song_id(t.get('id')):
            return None
        artists = t.get('artists') if isinstance(t.get('artists'), list) else []
        clean.append({
            'id': t['id'],
            'name': _music_json_str(t.get('name'), truncate_to=500) or 'Unknown',
            'coverPath': _music_json_str(t.get('coverPath'), truncate_to=500) or None,
            'artists': [{'id': a['id'], 'name': a['name'][:200]} for a in artists[:20]
                        if isinstance(a, dict) and _ref(a.get('id')) is not None and isinstance(a.get('name'), str)],
            'albumId': _ref(t.get('albumId')),
            'suggested': t.get('suggested') is True,
        })
    return clean


def _music_device_online(device, now):
    last_seen = device.last_seen if device else None
    if last_seen and last_seen.tzinfo is None:
        last_seen = last_seen.replace(tzinfo=timezone.utc)
    return bool(last_seen) and now - last_seen <= _MUSIC_ONLINE_WINDOW


def _music_poll_mailbox(user_id, device_id, now):
    """(the oldest result addressed to device_id or None, whether a command
    waits for it). One round trip unless a result is waiting."""
    has_command = db.session.query(MusicSyncCommand.id).filter(
        MusicSyncCommand.user_id == user_id,
        MusicSyncCommand.target_device_id == device_id,
        MusicSyncCommand.status == 'pending',
        db.or_(MusicSyncCommand.expires_at.is_(None), MusicSyncCommand.expires_at >= now),
    ).exists()
    result_id = db.session.query(db.func.min(MusicSyncCommand.id)).filter(
        MusicSyncCommand.user_id == user_id,
        MusicSyncCommand.requester_device_id == device_id,
        MusicSyncCommand.status == 'completed',
    ).scalar_subquery()
    has_command, result_id = db.session.query(has_command, result_id).one()
    result = _music_pending_result(user_id, device_id, now) if result_id is not None else None
    return result, bool(has_command)


def _music_command_payload(command):
    import json as _json
    try:
        payload_json = _json.dumps(command, separators=(',', ':'))
    except (TypeError, ValueError):
        return None
    if len(payload_json.encode('utf-8')) > _MUSIC_COMMAND_PAYLOAD_MAX:
        return None
    return payload_json


def _expire_music_sync_commands(user_id=None, now=None):
    """Mark pending/claimed commands past their TTL expired (a stale claim blocks
    its target's mailbox). Sync requests run only this; deletes are left to the
    cleanup job."""
    now = now or datetime.now(timezone.utc)
    query = MusicSyncCommand.query
    if user_id is not None:
        query = query.filter(MusicSyncCommand.user_id == user_id)
    return int(query.filter(
        MusicSyncCommand.status.in_(('pending', 'claimed')),
        MusicSyncCommand.expires_at.isnot(None),
        MusicSyncCommand.expires_at < now,
    ).update({
        MusicSyncCommand.status: 'expired',
        MusicSyncCommand.consumed_at: now,
    }, synchronize_session=False) or 0)


# user id -> when sync pushes last expired that user's commands (monotonic).
_MUSIC_EXPIRE_RUN_AT = {}


def _music_expire_sync_commands_throttled(user_id, now):
    """_expire_music_sync_commands for a sync push, at most every
    _MUSIC_LAST_SEEN_WRITE_INTERVAL per user: commands live _MUSIC_COMMAND_TTL
    and pending ones past it are never claimed, so a few seconds late is harmless."""
    ran = _MUSIC_EXPIRE_RUN_AT.get(user_id)
    if ran is not None and time.monotonic() - ran < _MUSIC_LAST_SEEN_WRITE_INTERVAL.total_seconds():
        return 0
    _MUSIC_EXPIRE_RUN_AT[user_id] = time.monotonic()
    return _expire_music_sync_commands(user_id=user_id, now=now)


def _prune_music_sync_commands(user_id=None, now=None):
    """Expire abandoned work and bound retained result/ack records."""
    now = now or datetime.now(timezone.utc)
    expired = _expire_music_sync_commands(user_id=user_id, now=now)

    delete_query = MusicSyncCommand.query
    if user_id is not None:
        delete_query = delete_query.filter(MusicSyncCommand.user_id == user_id)
    deleted = delete_query.filter(
        db.or_(
            db.and_(
                MusicSyncCommand.consumed_at.isnot(None),
                MusicSyncCommand.consumed_at < now - _MUSIC_COMMAND_CONSUMED_RETENTION,
            ),
            db.and_(
                MusicSyncCommand.created_at < now - _MUSIC_COMMAND_RESULT_RETENTION,
                MusicSyncCommand.status.in_(('completed', 'acknowledged', 'expired')),
            ),
        )
    ).delete(synchronize_session=False)
    return expired + int(deleted or 0)


def _music_claim_next_command(user_id, target_device_id, now):
    """Claim one target-specific FIFO command exactly once."""
    outstanding = MusicSyncCommand.query.filter_by(
        user_id=user_id,
        target_device_id=target_device_id,
        status='claimed',
    ).first()
    if outstanding:
        return None

    while True:
        command = MusicSyncCommand.query.filter(
            MusicSyncCommand.user_id == user_id,
            MusicSyncCommand.target_device_id == target_device_id,
            MusicSyncCommand.status == 'pending',
            db.or_(MusicSyncCommand.expires_at.is_(None), MusicSyncCommand.expires_at >= now),
        ).order_by(MusicSyncCommand.id.asc()).first()
        if not command:
            return None
        claimed = MusicSyncCommand.query.filter_by(
            id=command.id,
            status='pending',
        ).update({
            MusicSyncCommand.status: 'claimed',
            MusicSyncCommand.claimed_at: now,
        }, synchronize_session=False)
        if claimed:
            db.session.flush()
            command = MusicSyncCommand.query.populate_existing().filter_by(id=command.id).first()
            try:
                payload = json.loads(command.payload_json)
            except Exception:
                command.status = 'expired'
                command.consumed_at = now
                continue
            payload['command_id'] = command.command_id
            payload['requester_device_id'] = command.requester_device_id
            payload['target_device_id'] = command.target_device_id
            payload['created_at'] = command.created_at.isoformat() if command.created_at else None
            return payload
        db.session.expire_all()


def _music_store_command_result(user_id, target_device_id, result, now):
    """Acknowledge a result once stored, or when its command is permanently gone."""
    if not isinstance(result, dict):
        return None
    command_id = _music_json_str(result.get('command_id'))
    if not command_id:
        return None
    command = MusicSyncCommand.query.filter_by(
        user_id=user_id,
        command_id=command_id,
        target_device_id=target_device_id,
    ).with_for_update().populate_existing().first()
    # An idle target sends claim_only instead of polling until acknowledged.
    # Neither an expired claim nor a pruned row can ever accept a retry.
    if not command or command.status in ('expired', 'completed', 'acknowledged'):
        return command_id
    if command.status != 'claimed':
        return None
    if command.expires_at and _utc_aware(command.expires_at) < now:
        command.status = 'expired'
        command.consumed_at = now
        return command_id

    stored_result = dict(result)
    stored_result['command_id'] = command.command_id
    stored_result['action'] = stored_result.get('action') or json.loads(command.payload_json).get('action')
    try:
        result_json = json.dumps(stored_result, separators=(',', ':'))
    except (TypeError, ValueError):
        return None
    if len(result_json.encode('utf-8')) > _MUSIC_COMMAND_RESULT_MAX:
        return None
    command.result_json = result_json
    command.status = 'completed'
    command.completed_at = now
    return command.command_id


def _music_pending_result(user_id, requester_device_id, now):
    command = MusicSyncCommand.query.filter_by(
        user_id=user_id,
        requester_device_id=requester_device_id,
        status='completed',
    ).order_by(MusicSyncCommand.id.asc()).first()
    if not command:
        return None
    try:
        result = json.loads(command.result_json)
    except Exception:
        command.status = 'expired'
        command.consumed_at = now
        return None
    command.result_delivered_at = now
    result['command_id'] = command.command_id
    result['target_device_id'] = command.target_device_id
    result['completed_at'] = command.completed_at.isoformat() if command.completed_at else None
    return result

def _music_search_tokenize(query):
    """Tokenize and normalize a search query for fuzzy matching.
    Supports formats like 'don toliver - fw', 'fwu', 'ver fw'.
    Splits on spaces and hyphens, lowercases everything."""
    import re
    q = query.lower().strip()
    # Split on whitespace, hyphens, commas
    tokens = re.split(r'[\s\-,]+', q)
    return [t for t in tokens if t]

def _music_search_text(song_title, artist_names, album_name):
    """Lowercase (combined, title, artists, album) of a song, as _music_search_score
    reads them; built once per library snapshot with the search catalog."""
    return (f'{song_title} {artist_names} {album_name}'.lower(), song_title.lower(),
            artist_names.lower(), album_name.lower())

def _music_search_score(tokens, text):
    """Score a search match on _music_search_text. Higher = better match.
    Returns 0 if no match. Supports 'artist - title' format and loose substring
    matching across all fields."""
    combined, title_lower, artist_lower, album_lower = text
    # All tokens must appear somewhere in the combined text
    for token in tokens:
        if token not in combined:
            return 0
    # Scoring: prioritize title matches, then artist, then album
    score = 0
    for token in tokens:
        if token in title_lower:
            score += 10
            if title_lower.startswith(token):
                score += 5
        if token in artist_lower:
            score += 7
            if artist_lower.startswith(token):
                score += 3
        if token in album_lower:
            score += 2
    # Bonus for exact title match
    if title_lower == ' '.join(tokens):
        score += 50
    return score

def _enrich_songs_from_library(song_ids):
    """Given a list of song IDs, return enriched song data from library.db.
    Catalog ids ('dz:<id>', likes and playlist rows of songs not published yet)
    come back as placeholders (_music_dz_placeholders)."""
    if not song_ids:
        return []
    song_ids = list(song_ids)
    catalog = _music_dz_placeholders(song_ids)
    if not _music_library_available():
        return [catalog[sid] for sid in song_ids if sid in catalog]
    conn = _get_music_db()
    try:
        # AUDIT FIX A16: chunk the bind parameters. song_ids comes from playlists
        # and liked-song lists, which are user-controlled and unbounded; a single
        # IN (...) over all of them would eventually trip SQLITE_MAX_VARIABLE_NUMBER.
        chunk_size = 500
        rows = []
        artist_rows = []
        # Query each id once: a repeat in a later chunk appended its artist rows
        # a second time. song_ids (duplicates included) still drives the output.
        unique_ids = list(dict.fromkeys(song_ids))
        for start in range(0, len(unique_ids), chunk_size):
            chunk = unique_ids[start:start + chunk_size]
            placeholders = ','.join('?' for _ in chunk)
            rows.extend(conn.execute(f'''
                SELECT s.id, s.title, s.duration_ms, s.track_number, s.disc_number,
                       s.album_id, a.name as album_name, a.cover_path
                FROM songs s
                LEFT JOIN albums a ON a.id = s.album_id
                WHERE s.id IN ({placeholders})
            ''', chunk).fetchall())
            # Get artists for these songs
            artist_rows.extend(conn.execute(f'''
                SELECT sa.song_id, ar.id as artist_id, ar.name as artist_name, sa.role
                FROM song_artists sa
                JOIN artists ar ON ar.id = sa.artist_id
                WHERE sa.song_id IN ({placeholders})
                ORDER BY sa.role, ar.name
            ''', chunk).fetchall())
        # Group artists by song
        song_artists = {}
        for ar in artist_rows:
            sid = ar['song_id']
            if sid not in song_artists:
                song_artists[sid] = []
            song_artists[sid].append({
                'id': ar['artist_id'],
                'name': ar['artist_name'],
                'role': ar['role']
            })
        # Build result preserving input order
        song_map = {}
        for r in rows:
            artists = song_artists.get(r['id'], [])
            primary = [a for a in artists if a['role'] == 'primary']
            featured = [a for a in artists if a['role'] == 'featured']
            song_map[r['id']] = {
                'id': r['id'],
                'title': r['title'],
                'duration_ms': r['duration_ms'],
                'track_number': r['track_number'],
                'disc_number': r['disc_number'],
                'album_id': r['album_id'],
                'album_name': r['album_name'],
                'cover_path': _resolve_cover_path(r['cover_path'], r['id']),
                'artists': primary,
                'featured_artists': featured,
                'available': r['id'] in _AVAILABLE_SONG_IDS,
            }
        song_map.update(catalog)
        return [song_map[sid] for sid in song_ids if sid in song_map]
    finally:
        conn.close()

def _music_dz_placeholders(song_ids):
    """'dz:<id>' -> placeholder song for the catalog ids among song_ids
    (412_music_requests.py): title, artist and cover from a song request of any
    user, album name from the download job, state from the job (else from the
    request: 'pending' or 'rejected')."""
    ids = {}
    for song_id in song_ids:
        dz_id = _music_dz_id(song_id)
        if dz_id is not None:
            ids[dz_id] = song_id
    if not ids:
        return {}
    reqs = {}
    for chunk in _music_chunks(list(ids)):
        # Approved rows sort first.
        for req in MusicRequest.query.filter(MusicRequest.kind == 'song', MusicRequest.dz_id.in_(chunk)) \
                .order_by(MusicRequest.state, MusicRequest.id):
            reqs.setdefault(req.dz_id, req)
    jobs = _music_jobs(ids)
    result = {}
    for dz_id, song_id in ids.items():
        req, job = reqs.get(dz_id), jobs.get(dz_id)
        if req is None and job is None:
            continue
        try:
            payload = json.loads(job.payload) if job is not None else {}
        except ValueError:
            payload = {}
        mark = req.state if req is not None and req.state in ('pending', 'rejected') else None
        artist_dz = req.artist_dz if req is not None else payload.get('artist_dz')
        result[song_id] = {
            'id': song_id,
            'title': req.title if req is not None else payload.get('title') or '',
            'duration_ms': req.duration_ms if req is not None else int(payload.get('duration') or 0) * 1000,
            'artists': [{'id': f'dz:{artist_dz}', 'name': (req.subtitle if req is not None else payload.get('artist')) or ''}]
            if artist_dz else [],
            'featured_artists': [],
            'album_id': None,
            'album_name': payload.get('album_title'),
            'cover_path': None,
            'cover_url': _music_cover_proxy_url(req.cover_url) if req is not None else None,
            'available': False,
            'state': _music_track_state(job, None, mark)[0],
        }
    return result

def _resolve_cover_path(album_cover_path, song_id):
    """Return the best available cover_path for a song.
    If the album has a cover_path, use it. Otherwise check if the song
    has a per-song cover.jpg and return a synthetic cover_path using the song ID.
    The /music/cover/<id> route resolves it to songs/<id>/cover.jpg."""
    if album_cover_path:
        return album_cover_path
    if song_id:
        song_cover = os.path.join(MUSIC_LIBRARY_PATH, 'songs', song_id, 'cover.jpg')
        if os.path.isfile(song_cover):
            return f'covers/{song_id}.jpg'
    return None

# ((library path, catalog key), {key: cover}): album and artist covers cost a
# query and file checks, so each is resolved once per library snapshot.
# shortcut: a cover file that appears without a library.db change shows after the
# next one (the worker writes covers in the transaction that records them).
_MUSIC_COVER_MEMO = (None, {})

def _music_cover_memo():
    global _MUSIC_COVER_MEMO
    key = (MUSIC_LIBRARY_PATH, _MUSIC_CATALOG_KEY)
    if _MUSIC_COVER_MEMO[0] != key:
        _MUSIC_COVER_MEMO = (key, {})
    return _MUSIC_COVER_MEMO[1]

def _resolve_album_cover(conn, album_id, album_cover_path):
    """For an album with no cover_path, find a per-song cover from its first track."""
    if album_cover_path:
        return album_cover_path
    memo = _music_cover_memo()
    if ('album', album_id) not in memo:
        memo[('album', album_id)] = _find_album_cover(conn, album_id)
    return memo[('album', album_id)]

def _find_album_cover(conn, album_id):
    songs = conn.execute(
        'SELECT id FROM songs WHERE album_id = ? ORDER BY disc_number, track_number LIMIT 10',
        [album_id]
    ).fetchall()
    for s in songs:
        song_cover = os.path.join(MUSIC_LIBRARY_PATH, 'songs', s['id'], 'cover.jpg')
        if os.path.isfile(song_cover):
            return f'covers/{s["id"]}.jpg'
    return None

def _resolve_artist_cover(conn, artist_id, current_cover_path):
    """For an artist, prefer their profile image from artists/ folder,
    then fall back to album cover or per-song cover."""
    memo = _music_cover_memo()
    key = ('artist', artist_id, current_cover_path)
    if key not in memo:
        memo[key] = _find_artist_cover(conn, artist_id, current_cover_path)
    return memo[key]

def _find_artist_cover(conn, artist_id, current_cover_path):
    # Check artist profile picture first
    artist_img = os.path.join(MUSIC_LIBRARY_PATH, 'artists', f'{artist_id}.jpg')
    if os.path.isfile(artist_img):
        return f'artists/{artist_id}.jpg'
    if current_cover_path:
        return current_cover_path
    first_songs = conn.execute('''
        SELECT s.id FROM songs s
        JOIN song_artists sa ON sa.song_id = s.id AND sa.artist_id = ?
        LIMIT 10
    ''', [artist_id]).fetchall()
    for s in first_songs:
        song_cover = os.path.join(MUSIC_LIBRARY_PATH, 'songs', s['id'], 'cover.jpg')
        if os.path.isfile(song_cover):
            return f'covers/{s["id"]}.jpg'
    return None

# Scan available songs on startup
_scan_available_songs()


def _music_required(f):
    """Decorator: login_required + music feature must be enabled.

    AUDIT FIX H1: previously this trusted session['logged_in_user_id'] alone —
    no DB reload and no session_epoch check — so a stale/stolen cookie that the
    victim tried to evict via password change/recovery (which bump
    user.session_epoch) still authenticated to every /music/* endpoint, and a
    deleted user's cookie kept working. Mirror login_required exactly: reload the
    User and enforce session_epoch so the session-eviction guarantee holds here
    too.
    """
    from functools import wraps
    @wraps(f)
    def decorated_function(*args, **kwargs):
        is_ajax = request.headers.get('X-Requested-With') == 'XMLHttpRequest'
        if 'logged_in_user_id' not in session:
            if is_ajax:
                return jsonify({'error': 'LOGIN REQUIRED'}), 401
            return redirect(url_for('login'))
        # AUDIT FIX M14: reject a session that was explicitly revoked by /logout.
        revoked = _is_session_revoked()
        if revoked is _REVOCATION_CHECK_FAILED:
            if is_ajax:
                return jsonify({'error': 'SERVICE TEMPORARILY UNAVAILABLE. PLEASE TRY AGAIN.'}), 503
            return 'SERVICE TEMPORARILY UNAVAILABLE. PLEASE TRY AGAIN.', 503
        if revoked:
            session.clear()
            if is_ajax:
                return jsonify({'error': 'SESSION_EXPIRED', 'redirect': url_for('login')}), 401
            flash('SESSION EXPIRED. PLEASE LOGIN AGAIN.', 'error')
            return redirect(url_for('login'))
        user = db.session.get(User, session['logged_in_user_id'])
        if not user:
            session.clear()
            if is_ajax:
                return jsonify({'error': 'SESSION_EXPIRED', 'redirect': url_for('login')}), 401
            flash('SESSION EXPIRED. PLEASE LOGIN AGAIN.', 'error')
            return redirect(url_for('login'))
        if int(session.get('session_epoch', 0) or 0) != int(user.session_epoch or 0) or not _session_device_ok():
            session.clear()
            if is_ajax:
                return jsonify({'error': 'SESSION_EXPIRED', 'redirect': url_for('login')}), 401
            flash('SESSION EXPIRED. PLEASE LOGIN AGAIN.', 'error')
            return redirect(url_for('login'))
        if not get_setting('allow_music'):
            if is_ajax:
                return jsonify({'error': 'MUSIC LIBRARY IS DISABLED'}), 403
            flash('MUSIC LIBRARY IS CURRENTLY DISABLED', 'error')
            return redirect(url_for('index'))
        session.permanent = True
        _maybe_rescan_on_library_change()
        return f(*args, **kwargs)
    decorated_function._desktop_lock_free = True
    return decorated_function


# ─── Music Page Route ───────────────────────────────────────────────────────

