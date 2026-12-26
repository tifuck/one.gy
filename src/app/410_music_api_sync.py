@app.route('/music/api/likes')
@limiter.limit(music_detail_rate_limit)
@_music_required
def music_api_likes():
    """Return all liked song IDs for the current user."""
    user_id = session['logged_in_user_id']
    likes = MusicLike.query.filter_by(user_id=user_id).all()
    return jsonify([l.song_id for l in likes])


@app.route('/music/api/likes/<song_id>', methods=['POST'])
@limiter.limit(music_stream_rate_limit)
@_music_required
def music_api_toggle_like(song_id):
    """Set or toggle a like. Body {liked: true|false} sets it explicitly (a
    stale client cannot flip it the wrong way); no body toggles (older clients).
    Returns {liked: bool}."""
    from sqlalchemy.exc import IntegrityError as _IntegrityError
    user_id = session['logged_in_user_id']
    # AUDIT FIX L9: bound song_id length so a pathological client cannot
    # persist arbitrary multi-KB junk into the likes table.
    if not _music_valid_song_id(song_id):
        return jsonify({'error': 'INVALID SONG ID'}), 400
    # A catalog song ('dz:<id>') is requested first and stays 'dz:' until published.
    dz_id = _music_dz_id(song_id)
    if dz_id is None and song_id.startswith('dz:'):
        return jsonify({'error': 'INVALID SONG ID'}), 400
    liked = _json_object_body().get('liked')
    if liked is not None and not isinstance(liked, bool):
        return jsonify({'error': 'LIKED MUST BE TRUE OR FALSE'}), 400
    # A stale tab may still hold dz:<id> after promotion rewrote the like.
    canonical = None
    if dz_id is not None:
        if dz_id > 2**63 - 1:
            return jsonify({'error': 'INVALID SONG ID'}), 400
        canonical = _music_resolved([dz_id], strict=True).get(dz_id)
    ids = [song_id, canonical] if canonical else [song_id]
    matches = MusicLike.query.filter(MusicLike.user_id == user_id, MusicLike.song_id.in_(ids))
    existing = {row.song_id for row in matches.all()}
    if liked is None:
        liked = not existing
    if not liked:
        if existing and matches.delete(synchronize_session=False):
            db.session.commit()
            removed = canonical if canonical in existing else song_id
            print(f'[MUSIC] User {user_id} unliked song {_log_safe(removed)}')
            _music_taste_signal(user_id, removed, 'unlike')
        return jsonify({'liked': False})
    if not existing:
        if dz_id is not None:
            refused = _music_save_request(user_id, dz_id, 'like')
            if refused:
                return refused
        db.session.add(MusicLike(user_id=user_id, song_id=song_id, liked_at=datetime.now(timezone.utc)))
        try:
            db.session.commit()
            print(f'[MUSIC] User {user_id} liked song {_log_safe(song_id)}')
            _music_taste_signal(user_id, song_id, 'like')
        except _IntegrityError:
            # A concurrent request inserted the same like first.
            db.session.rollback()
    return jsonify({'liked': True})


def _music_song_list_etag(prefix, song_ids, extra):
    """Weak ETag of a song list: the ordered ids, the library snapshot, the
    placeholders of catalog ('dz:') songs (their state moves without either) and extra."""
    dz = _music_dz_placeholders(song_ids) if any(s.startswith('dz:') for s in song_ids) else {}
    body = json.dumps([song_ids, extra, dz], sort_keys=True, separators=(',', ':'), default=str)
    digest = hashlib.sha256(body.encode('utf-8')).hexdigest()[:32]
    return f'{prefix}-{_MUSIC_CATALOG_KEY}-{_MUSIC_CATALOG_BOOT}-{digest}'


@app.route('/music/api/liked-songs')
@limiter.limit(music_api_rate_limit, deduct_when=_count_uncached_thumbnail)  # a 304 revalidation is free
@_music_required
def music_api_liked_songs():
    """Full liked songs list with metadata, ordered by liked_at DESC. ETag -> 304."""
    user_id = session['logged_in_user_id']
    song_ids = [song_id for (song_id,) in db.session.query(MusicLike.song_id).filter_by(user_id=user_id)
                .order_by(MusicLike.liked_at.desc())]
    return _music_etag_response(_music_song_list_etag('ml', song_ids, None),
                                lambda: jsonify(_enrich_songs_from_library(song_ids)), weak=True)


# ─── Music Playlists API ────────────────────────────────────────────────────

@app.route('/music/api/playlists')
@limiter.limit(music_detail_rate_limit)
@_music_required
def music_api_playlists():
    """List current user's playlists with song count."""
    return jsonify(_music_playlists_payload(session['logged_in_user_id']))


def _music_playlists_payload(user_id):
    """The user's playlists with song count and cover (also inlined in /music).

    AUDIT Tier 1: previously this issued 2 SQL queries + 1 SQLite library
    lookup per playlist (COUNT, first song, enrich). 30 playlists = 90
    round-trips. We now compute counts and first-song-id via a single
    GROUP BY on MusicPlaylistSong and enrich all first songs in one batch.
    """
    playlists = MusicPlaylist.query.filter_by(user_id=user_id).order_by(MusicPlaylist.updated_at.desc()).all()
    if not playlists:
        return []

    playlist_ids = [p.id for p in playlists]

    # Single query: song count per playlist
    count_rows = db.session.query(
        MusicPlaylistSong.playlist_id, db.func.count(MusicPlaylistSong.song_id)
    ).filter(
        MusicPlaylistSong.playlist_id.in_(playlist_ids)
    ).group_by(MusicPlaylistSong.playlist_id).all()
    counts_by_playlist = {pid: int(cnt) for pid, cnt in count_rows}

    # Single query: the lowest-position song per playlist (the "cover" song),
    # joined on each playlist's MIN(position) so only those rows are read.
    min_pos = db.session.query(
        MusicPlaylistSong.playlist_id.label('playlist_id'), db.func.min(MusicPlaylistSong.position).label('position')
    ).filter(
        MusicPlaylistSong.playlist_id.in_(playlist_ids)
    ).group_by(MusicPlaylistSong.playlist_id).subquery()
    first_song_by_playlist = {}
    for pid, sid in db.session.query(MusicPlaylistSong.playlist_id, MusicPlaylistSong.song_id).join(
            min_pos, db.and_(MusicPlaylistSong.playlist_id == min_pos.c.playlist_id,
                             MusicPlaylistSong.position == min_pos.c.position)):
        first_song_by_playlist.setdefault(pid, sid)

    # Single enrich call with all first-song ids
    all_first_song_ids = list(first_song_by_playlist.values())
    cover_path_by_song_id = {}
    if all_first_song_ids:
        enriched = _enrich_songs_from_library(all_first_song_ids)
        for entry in enriched:
            sid = entry.get('id') or entry.get('song_id')
            if sid is not None:
                cover_path_by_song_id[sid] = entry.get('cover_path')

    result = []
    for p in playlists:
        first_song_id = first_song_by_playlist.get(p.id)
        cover_path = cover_path_by_song_id.get(first_song_id) if first_song_id is not None else None
        result.append({
            'id': p.id, 'name': p.name, 'description': p.description,
            'song_count': counts_by_playlist.get(p.id, 0),
            'cover_path': cover_path,
            'exclude_taste': bool(p.exclude_taste),
            'created_at': p.created_at.isoformat() if p.created_at else None,
            'updated_at': p.updated_at.isoformat() if p.updated_at else None,
        })
    return result


@app.route('/music/api/playlists', methods=['POST'])
@limiter.limit(music_api_rate_limit)
@_music_required
def music_api_create_playlist():
    """Create a new playlist."""
    data = _json_object_body()
    # AUDIT FIX A17: {"name": null} used to reach None.strip() -> 500.
    name = _music_json_str(data.get('name'), truncate_to=200)
    if not name:
        return jsonify({'error': 'PLAYLIST NAME IS REQUIRED'}), 400
    user_id = session['logged_in_user_id']
    description = _music_json_str(data.get('description'), truncate_to=500) or None
    playlist = MusicPlaylist(
        user_id=user_id, name=name, description=description,
        created_at=datetime.now(timezone.utc), updated_at=datetime.now(timezone.utc)
    )
    db.session.add(playlist)
    db.session.commit()
    print(f'[MUSIC] User {user_id} created playlist "{_log_safe(name)}" (id={playlist.id})')
    return jsonify({
        'id': playlist.id, 'name': playlist.name, 'description': playlist.description,
        'song_count': 0, 'cover_path': None, 'exclude_taste': False,
        'created_at': playlist.created_at.isoformat(),
        'updated_at': playlist.updated_at.isoformat(),
    }), 201


@app.route('/music/api/playlist/<int:playlist_id>')
@limiter.limit(music_detail_rate_limit, deduct_when=_count_uncached_thumbnail)  # a 304 revalidation is free
@_music_required
def music_api_playlist_detail(playlist_id):
    """Get playlist with enriched songs. ETag -> 304."""
    user_id = session['logged_in_user_id']
    playlist = MusicPlaylist.query.filter_by(id=playlist_id, user_id=user_id).first()
    if not playlist:
        return jsonify({'error': 'PLAYLIST NOT FOUND'}), 404
    song_ids = [song_id for (song_id,) in db.session.query(MusicPlaylistSong.song_id)
                .filter_by(playlist_id=playlist_id).order_by(MusicPlaylistSong.position)]
    playlist_data = {
        'id': playlist.id, 'name': playlist.name, 'description': playlist.description,
        'exclude_taste': bool(playlist.exclude_taste),
        'created_at': playlist.created_at.isoformat() if playlist.created_at else None,
        'updated_at': playlist.updated_at.isoformat() if playlist.updated_at else None,
    }

    def build():
        songs = _enrich_songs_from_library(song_ids)
        return jsonify(dict(playlist_data, song_count=len(songs),
                            total_duration_ms=sum(s.get('duration_ms') or 0 for s in songs), songs=songs))
    return _music_etag_response(_music_song_list_etag('mp', song_ids, playlist_data), build, weak=True)


@app.route('/music/api/playlist/<int:playlist_id>', methods=['PUT'])
@limiter.limit(music_api_rate_limit)
@_music_required
def music_api_update_playlist(playlist_id):
    """Update playlist name/description, and exclude_taste (its plays stay out of the taste profile)."""
    user_id = session['logged_in_user_id']
    playlist = MusicPlaylist.query.filter_by(id=playlist_id, user_id=user_id).first()
    if not playlist:
        return jsonify({'error': 'PLAYLIST NOT FOUND'}), 404
    data = _json_object_body()
    if not data:
        return jsonify({'error': 'INVALID REQUEST'}), 400
    # AUDIT FIX A17: {"name": null} used to reach None.strip() -> 500.
    if 'name' in data:
        new_name = _music_json_str(data.get('name'), truncate_to=200)
        if new_name:
            playlist.name = new_name
    if 'description' in data:
        playlist.description = _music_json_str(data.get('description'), truncate_to=500) or None
    if 'exclude_taste' in data:
        if not isinstance(data['exclude_taste'], bool):
            return jsonify({'error': 'EXCLUDE_TASTE MUST BE TRUE OR FALSE'}), 400
        playlist.exclude_taste = data['exclude_taste']
    playlist.updated_at = datetime.now(timezone.utc)
    db.session.commit()
    print(f'[MUSIC] User {user_id} updated playlist {playlist_id}')
    return jsonify({'success': True})


@app.route('/music/api/playlist/<int:playlist_id>', methods=['DELETE'])
@limiter.limit(music_api_rate_limit)
@_music_required
def music_api_delete_playlist(playlist_id):
    """Delete a playlist."""
    user_id = session['logged_in_user_id']
    playlist = MusicPlaylist.query.filter_by(id=playlist_id, user_id=user_id).first()
    if not playlist:
        return jsonify({'error': 'PLAYLIST NOT FOUND'}), 404
    db.session.delete(playlist)
    db.session.commit()
    print(f'[MUSIC] User {user_id} deleted playlist {playlist_id}')
    return jsonify({'success': True})


@app.route('/music/api/playlist/<int:playlist_id>/songs', methods=['POST'])
@limiter.limit(music_stream_rate_limit)
@_music_required
def music_api_playlist_songs(playlist_id):
    """Add, remove, or reorder songs in a playlist.
    Actions: {action: 'add', song_id}, {action: 'remove', song_id}, {action: 'reorder', song_ids: [...]}"""
    from sqlalchemy.exc import IntegrityError as _IntegrityError
    user_id = session['logged_in_user_id']
    playlist = MusicPlaylist.query.filter_by(id=playlist_id, user_id=user_id).first()
    if not playlist:
        return jsonify({'error': 'PLAYLIST NOT FOUND'}), 404
    data = _json_object_body()
    if 'action' not in data:
        return jsonify({'error': 'INVALID REQUEST'}), 400
    action = data['action']
    if action == 'add':
        song_id = data.get('song_id')
        if not song_id:
            return jsonify({'error': 'SONG ID REQUIRED'}), 400
        # AUDIT FIX L9: bound song_id length.
        if not _music_valid_song_id(song_id):
            return jsonify({'error': 'INVALID SONG ID'}), 400
        # Check if already in playlist
        existing = MusicPlaylistSong.query.filter_by(playlist_id=playlist_id, song_id=song_id).first()
        if existing:
            return jsonify({'error': 'SONG ALREADY IN PLAYLIST'}), 409
        # A catalog song ('dz:<id>') is requested first and stays 'dz:' until published.
        dz_id = _music_dz_id(song_id)
        if dz_id is None and song_id.startswith('dz:'):
            return jsonify({'error': 'INVALID SONG ID'}), 400
        if dz_id is not None:
            refused = _music_save_request(user_id, dz_id, 'playlist')
            if refused:
                return refused
        # Get next position
        max_pos = db.session.query(db.func.max(MusicPlaylistSong.position)).filter_by(playlist_id=playlist_id).scalar() or 0
        entry = MusicPlaylistSong(
            playlist_id=playlist_id, song_id=song_id,
            position=max_pos + 1, added_at=datetime.now(timezone.utc)
        )
        db.session.add(entry)
        playlist.updated_at = datetime.now(timezone.utc)
        excluded = playlist.exclude_taste
        try:
            db.session.commit()
        except _IntegrityError:
            # A concurrent add of the same song won uq_playlist_song.
            db.session.rollback()
            return jsonify({'error': 'SONG ALREADY IN PLAYLIST'}), 409
        print(f'[MUSIC] Added song {_log_safe(song_id)} to playlist {playlist_id}')
        if not excluded:
            _music_taste_signal(user_id, song_id, 'playlist_add')
        return jsonify({'success': True, 'position': entry.position})
    elif action == 'remove':
        song_id = data.get('song_id')
        if not song_id:
            return jsonify({'error': 'SONG ID REQUIRED'}), 400
        if not _music_valid_song_id(song_id):
            return jsonify({'error': 'INVALID SONG ID'}), 400
        entry = MusicPlaylistSong.query.filter_by(playlist_id=playlist_id, song_id=song_id).first()
        if not entry:
            return jsonify({'error': 'SONG NOT IN PLAYLIST'}), 404
        db.session.delete(entry)
        playlist.updated_at = datetime.now(timezone.utc)
        excluded = playlist.exclude_taste
        db.session.commit()
        print(f'[MUSIC] Removed song {_log_safe(song_id)} from playlist {playlist_id}')
        if not excluded:
            _music_taste_signal(user_id, song_id, 'playlist_remove')
        return jsonify({'success': True})
    elif action == 'reorder':
        song_ids = data.get('song_ids', [])
        if not song_ids:
            return jsonify({'error': 'SONG IDS REQUIRED'}), 400
        # AUDIT FIX M5: cap list length + batch via single IN-query lookup.
        if not isinstance(song_ids, list) or len(song_ids) > 5000:
            return jsonify({'error': 'TOO MANY SONG IDS (MAX 5000)'}), 413
        desired_positions = {}
        for i, sid in enumerate(song_ids):
            if isinstance(sid, str) and sid:
                desired_positions.setdefault(sid, i + 1)
        if not desired_positions:
            return jsonify({'success': True})
        if len(song_ids) != len(desired_positions):
            return jsonify({'error': 'SONG IDS MUST BE A COMPLETE PLAYLIST PERMUTATION'}), 400
        entries = MusicPlaylistSong.query.filter_by(playlist_id=playlist_id).all()
        existing_ids = {entry.song_id for entry in entries}
        if set(desired_positions.keys()) != existing_ids:
            return jsonify({'error': 'SONG IDS MUST BE A COMPLETE PLAYLIST PERMUTATION'}), 400
        for entry in entries:
            entry.position = desired_positions[entry.song_id]
        playlist.updated_at = datetime.now(timezone.utc)
        db.session.commit()
        return jsonify({'success': True})
    else:
        return jsonify({'error': 'UNKNOWN ACTION'}), 400


# ─── Music Cross-Device Sync (Spotify Connect-style) ───────────────────────

@app.route('/music/api/sync', methods=['POST'])
@limiter.limit(music_stream_rate_limit)
@_music_required
def music_api_sync_push():
    """Push playback state from the active device. Also upserts device record.
    {register_only: true} only records the device: polls (GET) never create rows."""
    user_id = session['logged_in_user_id']
    data = _json_object_body()
    # AUDIT FIX A17: null / non-string values used to raise AttributeError -> 500.
    device_id = _music_json_str(data.get('device_id'))
    device_name = _music_json_str(data.get('device_name'), default='Unknown Device',
                                  truncate_to=_MUSIC_DEVICE_NAME_MAX) or 'Unknown Device'
    if _LOG_UNSAFE_RE.search(device_name):
        device_name = 'Unknown Device'  # AUDIT FIX (M1): never store control characters
    state = data.get('state')

    if not _music_valid_device_id(device_id):
        return jsonify({'error': 'DEVICE ID REQUIRED'}), 400
    if state is not None and not isinstance(state, dict):
        return jsonify({'error': 'STATE MUST BE AN OBJECT'}), 400
    accept = data.get('accept_transfer') is True
    if accept and not (state and state.get('playlist') and state.get('isPlaying') is True):
        return jsonify({'error': 'PLAYING STATE REQUIRED FOR TRANSFER'}), 400
    if state:
        if 'playlist' in state and not isinstance(state['playlist'], list):
            return jsonify({'error': 'STATE PLAYLIST MUST BE A LIST'}), 400
        if 'listenContext' in state:
            state['listenContext'] = _music_listen_context(state['listenContext']) or 'queue'
        try:
            # allow_nan=False: a stored NaN would be served as invalid JSON to every other device.
            state_size = len(json.dumps(state, separators=(',', ':'), allow_nan=False).encode('utf-8'))
        except ValueError:
            return jsonify({'error': 'INVALID STATE'}), 400
        if state_size > _MUSIC_SYNC_STATE_MAX:
            return jsonify({'error': 'SYNC STATE TOO LARGE'}), 413

    now = datetime.now(timezone.utc)

    _music_upsert_device(user_id, device_id, device_name, now)
    if data.get('register_only') is True:
        db.session.commit()
        return jsonify({'ok': True})
    if data.get('claim_only') is True:
        # A device that is not the active one (idle, or mirroring another)
        # claims the commands addressed to it here; its GET poll says when.
        mailbox_lock = _music_mailbox_lock(user_id)
        try:
            db.session.flush()
            _music_expire_sync_commands_throttled(user_id, now)
            acknowledged = _music_store_command_result(user_id, device_id, data.get('command_result'), now)
            pending_command = _music_claim_next_command(user_id, device_id, now)
            db.session.commit()
        finally:
            _music_mailbox_unlock(mailbox_lock)
        return jsonify({'ok': True, 'pending_command': pending_command,
                        'command_result_acknowledged': acknowledged})

    import json as _json
    is_accepted_active = False
    queue_key = None
    need_playlist = False

    # Store a command result durably, then claim at most one FIFO command for
    # this active target. The per-user lock also gives SQLite test databases the
    # serialization that MariaDB's row lock provides in production.
    command_result_acknowledged = None
    pending_command = None
    mailbox_lock = _music_mailbox_lock(user_id)
    try:
        db.session.flush()
        # Upsert sync state -- only claim active if no other device holds it
        # recently. Decided on the locked, current row: deciding on an earlier
        # plain read let two devices both claim a stale session.
        sync = MusicSyncState.query.filter_by(user_id=user_id).populate_existing().with_for_update().first()
        if sync:
            current_active = sync.active_device_id
            updated = sync.updated_at.replace(tzinfo=timezone.utc) if sync.updated_at and sync.updated_at.tzinfo is None else sync.updated_at
            if sync.transfer_to and sync.transfer_to != device_id:
                target = MusicDevice.query.filter_by(user_id=user_id, device_id=sync.transfer_to).first()
                if not _music_device_online(target, now):
                    sync.transfer_to = None
            fresh = _music_state_fresh_seconds(sync.state_playing, 15, sync.transfer_to)
            is_stale = not updated or (now - updated).total_seconds() > fresh
            # A delayed handoff must not override a cancelled or superseded one.
            can_take = sync.transfer_to == device_id if accept else (is_stale or data.get('force_active'))
            if current_active == device_id or can_take:
                if current_active != device_id or sync.transfer_to == device_id:
                    sync.transfer_to = None
                sync.active_device_id = device_id
                state_json, queue_key, need_playlist = _music_prepare_sync_state(state, sync.state_json)
                _music_set_sync_state(sync, state_json, state)
                sync.updated_at = now
                is_accepted_active = True
            # If another device is active and not stale, just update last_seen (don't overwrite)
        else:
            state_json, queue_key, need_playlist = _music_prepare_sync_state(state, None)
            sync = MusicSyncState(user_id=user_id, active_device_id=device_id, updated_at=now)
            _music_set_sync_state(sync, state_json, state)
            db.session.add(sync)
            db.session.flush()
            is_accepted_active = True
        _music_expire_sync_commands_throttled(user_id, now)
        command_result = data.get('command_result')
        if command_result and isinstance(command_result, dict):
            command_result_acknowledged = _music_store_command_result(
                user_id, device_id, command_result, now)
        if is_accepted_active and sync.active_device_id == device_id:
            pending_command = _music_claim_next_command(user_id, device_id, now)
        db.session.commit()
    finally:
        _music_mailbox_unlock(mailbox_lock)

    # Check for transfer request.
    transfer_to = sync.transfer_to

    # Build device list (only devices seen in the online window are "online")
    online_cutoff = now - _MUSIC_ONLINE_WINDOW
    all_devices = MusicDevice.query.filter_by(user_id=user_id).filter(MusicDevice.last_seen >= online_cutoff).all()

    # If the active device hasn't been seen in 30s, clear it from sync state
    if sync.active_device_id:
        active_still_online = any(d.device_id == sync.active_device_id for d in all_devices)
        if not active_still_online and sync.active_device_id != device_id:
            sync = _music_clear_stale_active_device(user_id, online_cutoff) or sync
            db.session.commit()

    device_list = []
    for d in all_devices:
        device_list.append({
            'device_id': d.device_id,
            'device_name': d.device_name,
            'is_self': d.device_id == device_id,
            'is_active': d.device_id == sync.active_device_id,
            'last_seen': d.last_seen.isoformat() if d.last_seen else None,
        })

    # Return active_device_id so client knows if it was accepted
    result = {
        'ok': True,
        'is_active': is_accepted_active,
        'active_device_id': sync.active_device_id,
        'transfer_to': transfer_to,
        'pending_command': pending_command,
        'command_result_acknowledged': command_result_acknowledged,
        'devices': device_list,
        'queue_key': queue_key,
        'need_playlist': need_playlist,
    }
    # If this device was NOT accepted as active, also return the current state so it can enter phantom
    if not is_accepted_active and sync.state_json:
        try:
            result['state'] = _json.loads(sync.state_json)
        except Exception:
            pass
        # Find active device name
        for d in all_devices:
            if d.device_id == sync.active_device_id:
                result['active_device_name'] = d.device_name
                break

    return jsonify(result)


@app.route('/music/api/sync', methods=['GET'])
@limiter.limit(music_stream_rate_limit)
@_music_required
def music_api_sync_poll():
    """Poll for current playback state and device list. Used by all devices.

    Open pages poll every few seconds while another device is online, so an
    answer with nothing new costs three reads (devices, the sync row without
    its state, the mailbox) and no write: last_seen is rewritten at most every
    _MUSIC_LAST_SEEN_WRITE_INTERVAL, and the state is read only when the
    poll's state_key differs from the stored one. A poll that sends the
    queue_key of the queue it holds gets the state without its playlist
    (playlist_unchanged) while the queue is the same."""
    user_id = session['logged_in_user_id']
    device_id = (request.args.get('device_id') or '').strip()

    # AUDIT FIX A17: reject an over-long id here instead of at the String(36)
    # column as a DataError 500.
    if not _music_valid_device_id(device_id):
        return jsonify({'error': 'DEVICE ID REQUIRED'}), 400

    now = datetime.now(timezone.utc)
    online_cutoff = now - _MUSIC_ONLINE_WINDOW
    wrote = False

    # Helper to make naive datetimes comparable with aware ones
    def _aware(dt):
        if dt and dt.tzinfo is None:
            return dt.replace(tzinfo=timezone.utc)
        return dt

    # One read: the account's online devices and this one, online or not.
    # A GET must not create rows (cross-site requests can trigger it): devices
    # register via POST. last_seen writes are throttled so polls rarely write.
    devices = MusicDevice.query.filter(
        MusicDevice.user_id == user_id,
        db.or_(MusicDevice.last_seen >= online_cutoff, MusicDevice.device_id == device_id),
    ).all()
    device = next((d for d in devices if d.device_id == device_id), None)
    if device and (not device.last_seen or now - _aware(device.last_seen) >= _MUSIC_LAST_SEEN_WRITE_INTERVAL):
        device.last_seen = now
        wrote = True
    # Only devices seen in the online window are "online"
    all_devices = [d for d in devices if d.last_seen and _aware(d.last_seen) >= online_cutoff]

    # The sync row without its state (up to a 201-track queue)
    import json as _json
    sync = db.session.query(
        MusicSyncState.active_device_id, MusicSyncState.updated_at, MusicSyncState.transfer_to,
        MusicSyncState.state_key, MusicSyncState.state_playing,
        MusicSyncState.state_json.isnot(None).label('has_state'),
    ).filter(MusicSyncState.user_id == user_id).first()

    # If the active device hasn't been seen in 30s, clear it from sync state
    if sync and sync.active_device_id:
        active_still_online = any(d.device_id == sync.active_device_id for d in all_devices)
        if not active_still_online:
            from types import SimpleNamespace
            cleared = _music_clear_stale_active_device(user_id, online_cutoff)
            wrote = True
            sync = cleared and SimpleNamespace(
                active_device_id=cleared.active_device_id, updated_at=cleared.updated_at,
                transfer_to=cleared.transfer_to, state_key=cleared.state_key,
                state_playing=cleared.state_playing, has_state=cleared.state_json is not None)

    device_list = []
    for d in all_devices:
        device_list.append({
            'device_id': d.device_id,
            'device_name': d.device_name,
            'is_self': d.device_id == device_id,
            'is_active': sync and sync.active_device_id == d.device_id and sync.updated_at and (now - _aware(sync.updated_at)).total_seconds() < 30,
            'last_seen': d.last_seen.isoformat() if d.last_seen else None,
        })

    # Build state response
    state_data = None
    active_device_name = None
    state_updated_at = None
    state_age_ms = None
    state_key = None
    state_unchanged = False
    playlist_unchanged = False
    is_stale = True
    if sync and sync.has_state and sync.updated_at:
        staleness = (now - _aware(sync.updated_at)).total_seconds()
        is_stale = staleness > _music_state_fresh_seconds(sync.state_playing, 10, sync.transfer_to)
        state_updated_at = _aware(sync.updated_at).isoformat()
        # Server-measured, so mirrors place the playhead without trusting their clock.
        state_age_ms = max(0, int(staleness * 1000))
        if not is_stale:
            # Opt-in: a poll that sends the state_key it already holds gets
            # state_unchanged instead of the same state again.
            state_key = sync.state_key
            if not (state_key and request.args.get('state_key') == state_key):
                state_json = db.session.query(MusicSyncState.state_json).filter(
                    MusicSyncState.user_id == user_id).scalar()
                # Rows written before state_key existed are hashed here
                state_key = state_key or _music_state_key(state_json)
            if state_key and request.args.get('state_key') == state_key:
                state_unchanged = True
            else:
                try:
                    state_data = _json.loads(state_json)
                except Exception:
                    state_data = None
                    state_key = None
                # Opt-in: the up to 201-track queue is left out while it is the one the poll holds.
                queue_key = request.args.get('queue_key')
                if queue_key and isinstance(state_data, dict) and state_data.get('queueKey') == queue_key \
                        and 'playlist' in state_data:
                    del state_data['playlist']
                    playlist_unchanged = True
            # Find active device name
            for d in all_devices:
                if d.device_id == sync.active_device_id:
                    active_device_name = d.device_name
                    break

    # Results are requester-addressed and remain durable until an explicit ack.
    pending_result, has_command = _music_poll_mailbox(user_id, device_id, now)

    if wrote or db.session.dirty:
        db.session.commit()

    return jsonify({
        'active': not is_stale and (state_unchanged or state_data is not None),
        'active_device_id': sync.active_device_id if sync and not is_stale else None,
        'active_device_name': active_device_name,
        'state': state_data,
        'state_key': state_key,
        'state_unchanged': state_unchanged,
        'playlist_unchanged': playlist_unchanged,
        'state_updated_at': state_updated_at,
        'state_age_ms': state_age_ms,
        'devices': device_list,
        'transfer_to': sync.transfer_to if sync else None,
        'pending_result': pending_result,
        'has_command': has_command,
        'registered': device is not None,
    })


@app.route('/music/api/sync/transfer', methods=['POST'])
@limiter.limit(music_detail_rate_limit)
@_music_required
def music_api_sync_transfer():
    """Request playback transfer to a target device. Empty target_device_id clears the transfer."""
    user_id = session['logged_in_user_id']
    data = _json_object_body()
    # AUDIT FIX A17: null / non-string values used to raise AttributeError -> 500.
    target_device_id = _music_json_str(data.get('target_device_id'))
    if target_device_id and not _music_valid_device_id(target_device_id):
        return jsonify({'error': 'INVALID TARGET DEVICE ID'}), 400

    sync = MusicSyncState.query.filter_by(user_id=user_id).with_for_update().first()
    if not sync:
        return jsonify({'error': 'NO ACTIVE SYNC SESSION'}), 404

    if target_device_id:
        # AUDIT FIX A17: the caller-supplied target used to be written straight
        # into sync.transfer_to / sync.active_device_id with NO ownership or
        # existence check, so any string wedged playback for the account by
        # pointing it at a device that does not exist.
        target_device = MusicDevice.query.filter_by(
            user_id=user_id, device_id=target_device_id).first()
        if not target_device:
            return jsonify({'error': 'DEVICE NOT FOUND'}), 404
        now = datetime.now(timezone.utc)
        if not _music_device_online(target_device, now):
            return jsonify({'error': 'DEVICE IS OFFLINE'}), 409
        # Handing over nothing would leave the account pointed at an idle device.
        updated = sync.updated_at.replace(tzinfo=timezone.utc) if sync.updated_at and sync.updated_at.tzinfo is None else sync.updated_at
        if not sync.state_json or not updated or (now - updated) > _MUSIC_ONLINE_WINDOW:
            return jsonify({'error': 'NOTHING IS PLAYING'}), 409
        # The source keeps playing and updating the queue until the target's
        # first successful playback push takes ownership and clears this request.
        sync.transfer_to = target_device_id
        sync.updated_at = now
        print(f'[MUSIC] User {user_id} requested transfer to device {_log_safe(target_device_id[:8])}')
    else:
        # A failed target may cancel only its own outstanding transfer.
        if data.get('device_id') and data['device_id'] != sync.transfer_to:
            return jsonify({'error': 'TRANSFER NO LONGER PENDING'}), 409
        sync.transfer_to = None

    db.session.commit()
    return jsonify({'ok': True})


@app.route('/music/api/sync/command', methods=['POST'])
@limiter.limit(music_stream_rate_limit)
@_music_required
def music_api_sync_command():
    """Send a remote command to the active device (from phantom device)."""
    user_id = session['logged_in_user_id']
    data = _json_object_body()
    command = data.get('command')

    if not command or not isinstance(command, dict):
        return jsonify({'error': 'COMMAND REQUIRED'}), 400

    # Only what the player actually sends is relayed; any other key is dropped.
    action = command.get('action')
    if action not in _MUSIC_COMMAND_ACTIONS:
        return jsonify({'error': 'UNKNOWN COMMAND'}), 400
    clean_command = {'action': action}
    if action == 'seek':
        import math
        seek_time = command.get('seekTime')
        if isinstance(seek_time, bool) or not isinstance(seek_time, (int, float)) \
                or not math.isfinite(seek_time) or not 0 <= seek_time <= _MUSIC_SEEK_MAX_SECONDS:
            return jsonify({'error': 'INVALID SEEK TIME'}), 400
        clean_command['seekTime'] = seek_time
    elif action == 'play_tracks':
        tracks = _music_command_tracks(command.get('tracks'))
        index = command.get('index')
        if tracks is None or isinstance(index, bool) or not isinstance(index, int) or not 0 <= index < len(tracks):
            return jsonify({'error': 'INVALID TRACKS'}), 400
        clean_command['tracks'] = tracks
        clean_command['index'] = index
        clean_command['listenContext'] = _music_listen_context(command.get('listenContext')) or 'queue'
    elif action == 'shuffle':
        if not isinstance(command.get('on'), bool):
            return jsonify({'error': 'INVALID SHUFFLE'}), 400
        clean_command['on'] = command['on']
    elif action == 'repeat':
        if command.get('mode') not in ('none', 'all', 'one'):
            return jsonify({'error': 'INVALID REPEAT MODE'}), 400
        clean_command['mode'] = command['mode']

    requester_device_id = _music_json_str(data.get('requester_device_id'))
    if not _music_valid_device_id(requester_device_id):
        return jsonify({'error': 'REQUESTER DEVICE ID REQUIRED'}), 400
    # Optional: address one online device (idle ones too) instead of the active one.
    explicit_target_id = _music_json_str(data.get('target_device_id'))
    if explicit_target_id and not _music_valid_device_id(explicit_target_id):
        return jsonify({'error': 'INVALID TARGET DEVICE ID'}), 400
    payload_json = _music_command_payload(clean_command)
    if payload_json is None:
        return jsonify({'error': 'COMMAND PAYLOAD TOO LARGE OR INVALID'}), 413

    now = datetime.now(timezone.utc)
    mailbox_lock = _music_mailbox_lock(user_id)
    try:
        requester_device = MusicDevice.query.filter_by(
            user_id=user_id, device_id=requester_device_id).first()
        if not requester_device:
            return jsonify({'error': 'REQUESTER DEVICE NOT FOUND'}), 404
        if explicit_target_id:
            target_device_id = explicit_target_id
            target_device = MusicDevice.query.filter_by(
                user_id=user_id, device_id=target_device_id).first()
            if not target_device or not _music_device_online(target_device, now):
                return jsonify({'error': 'DEVICE IS OFFLINE'}), 404
        else:
            sync = MusicSyncState.query.filter_by(user_id=user_id).with_for_update().first()
            if not sync or not sync.active_device_id:
                return jsonify({'error': 'NO ACTIVE SYNC SESSION'}), 404

            updated = sync.updated_at
            if updated and updated.tzinfo is None:
                updated = updated.replace(tzinfo=timezone.utc)
            target_device_id = sync.active_device_id
            target_device = MusicDevice.query.filter_by(
                user_id=user_id, device_id=target_device_id).first()
            if not target_device or not updated or (now - updated).total_seconds() > 30:
                return jsonify({'error': 'NO ACTIVE SYNC SESSION'}), 404
        if target_device_id == requester_device_id:
            return jsonify({'error': 'COMMAND TARGET MUST BE A REMOTE DEVICE'}), 400

        _expire_music_sync_commands(user_id=user_id, now=now)
        live_count = MusicSyncCommand.query.filter(
            MusicSyncCommand.user_id == user_id,
            MusicSyncCommand.status.in_(('pending', 'claimed', 'completed')),
        ).count()
        if live_count >= _MUSIC_COMMAND_MAX_LIVE_PER_USER:
            db.session.rollback()
            return jsonify({'error': 'MUSIC COMMAND MAILBOX FULL'}), 429

        command_row = MusicSyncCommand(
            command_id=str(uuid.uuid4()),
            user_id=user_id,
            requester_device_id=requester_device_id,
            target_device_id=target_device_id,
            payload_json=payload_json,
            status='pending',
            created_at=now,
            expires_at=now + _MUSIC_COMMAND_TTL,
        )
        db.session.add(command_row)
        db.session.commit()
        return jsonify({
            'ok': True,
            'command_id': command_row.command_id,
            'requester_device_id': requester_device_id,
            'target_device_id': target_device_id,
        })
    finally:
        _music_mailbox_unlock(mailbox_lock)


@app.route('/music/api/sync/command/ack', methods=['POST'])
@limiter.limit(music_stream_rate_limit)
@_music_required
def music_api_sync_command_ack():
    """Acknowledge consumption of one result by its requesting device."""
    user_id = session['logged_in_user_id']
    data = _json_object_body()
    command_id = _music_json_str(data.get('command_id'))
    requester_device_id = _music_json_str(data.get('device_id'))
    if not command_id or not _music_valid_device_id(requester_device_id):
        return jsonify({'error': 'COMMAND ID AND DEVICE ID REQUIRED'}), 400

    mailbox_lock = _music_mailbox_lock(user_id)
    try:
        command = MusicSyncCommand.query.filter_by(
            user_id=user_id,
            command_id=command_id,
            requester_device_id=requester_device_id,
        ).with_for_update().first()
        if not command or command.status not in ('completed', 'acknowledged'):
            return jsonify({'error': 'COMMAND RESULT NOT FOUND'}), 404
        if command.status == 'completed':
            now = datetime.now(timezone.utc)
            command.status = 'acknowledged'
            command.acknowledged_at = now
            command.consumed_at = now
            db.session.commit()
        return jsonify({'ok': True, 'command_id': command.command_id})
    finally:
        _music_mailbox_unlock(mailbox_lock)


@app.route('/music/api/sync/device', methods=['PUT'])
@limiter.limit(music_detail_rate_limit)
@_music_required
def music_api_sync_device_rename():
    """Rename a device."""
    user_id = session['logged_in_user_id']
    data = _json_object_body()
    # AUDIT FIX A17: null / non-string values used to raise AttributeError -> 500.
    device_id = _music_json_str(data.get('device_id'))
    name = _music_json_str(data.get('name'), truncate_to=_MUSIC_DEVICE_NAME_MAX)

    if not _music_valid_device_id(device_id) or not name:
        return jsonify({'error': 'DEVICE ID AND NAME REQUIRED'}), 400
    # AUDIT FIX (M1): stored names are shown and logged; no control characters.
    if _LOG_UNSAFE_RE.search(name):
        return jsonify({'error': 'INVALID DEVICE NAME'}), 400

    device = MusicDevice.query.filter_by(user_id=user_id, device_id=device_id).first()
    if not device:
        return jsonify({'error': 'DEVICE NOT FOUND'}), 404

    device.device_name = name
    db.session.commit()
    print(f'[MUSIC] User {user_id} renamed device {_log_safe(device_id)} to {_log_safe(name)}')

    return jsonify({'ok': True, 'name': name})


@app.route('/music/api/sync/device', methods=['DELETE'])
@limiter.limit(music_detail_rate_limit)
@_music_required
def music_api_sync_device_delete():
    """Delete a device from the user's device list."""
    user_id = session['logged_in_user_id']
    data = _json_object_body()
    # AUDIT FIX A17: null / non-string values used to raise AttributeError -> 500.
    device_id = _music_json_str(data.get('device_id'))

    if not _music_valid_device_id(device_id):
        return jsonify({'error': 'DEVICE ID REQUIRED'}), 400

    device = MusicDevice.query.filter_by(user_id=user_id, device_id=device_id).first()
    if not device:
        return jsonify({'error': 'DEVICE NOT FOUND'}), 404

    db.session.delete(device)

    # If this was the active device, clear sync state
    sync = MusicSyncState.query.filter_by(user_id=user_id).first()
    if sync and sync.active_device_id == device_id:
        sync.active_device_id = None
        _music_set_sync_state(sync, None, None)
        sync.transfer_to = None

    db.session.commit()
    print(f'[MUSIC] User {user_id} deleted device {_log_safe(device_id)}')

    return jsonify({'ok': True})


