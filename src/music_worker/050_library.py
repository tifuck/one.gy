# library.db: what the site plays. The worker is its only writer; the app opens
# it read-only. Schema v7 keeps every v6 table and column the app reads and adds
# identity (song_isrcs, song_aliases) and inventory (files) tables. v8 re-keys
# songs.norm_key with the tags that name another track (song_norm_key).

LIB_SCHEMA_VERSION = '9'
LIB_LOCK = threading.Lock()

_LIB_TABLES = '''
CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS artists (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, spotify_id TEXT, spotify_url TEXT,
    image_url TEXT, image_path TEXT);
CREATE TABLE IF NOT EXISTS albums (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, year TEXT, release_date TEXT, album_type TEXT,
    total_tracks INTEGER, spotify_id TEXT, spotify_url TEXT, cover_url TEXT, cover_path TEXT);
CREATE TABLE IF NOT EXISTS songs (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, duration_ms INTEGER, year TEXT, release_date TEXT,
    isrc TEXT, spotify_id TEXT, spotify_url TEXT, youtube_url TEXT, album_id TEXT REFERENCES albums(id),
    track_number INTEGER, disc_number INTEGER, album_type TEXT, folder_path TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS song_artists (
    song_id TEXT NOT NULL REFERENCES songs(id), artist_id TEXT NOT NULL REFERENCES artists(id),
    role TEXT NOT NULL, PRIMARY KEY (song_id, artist_id, role));
CREATE TABLE IF NOT EXISTS album_artists (
    album_id TEXT NOT NULL REFERENCES albums(id), artist_id TEXT NOT NULL REFERENCES artists(id),
    PRIMARY KEY (album_id, artist_id));
CREATE TABLE IF NOT EXISTS song_genres (
    song_id TEXT NOT NULL REFERENCES songs(id), genre TEXT NOT NULL, PRIMARY KEY (song_id, genre));
CREATE TABLE IF NOT EXISTS song_isrcs (isrc TEXT PRIMARY KEY, song_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS song_aliases (
    kind TEXT NOT NULL, value TEXT NOT NULL, song_id TEXT NOT NULL, PRIMARY KEY (kind, value));
CREATE TABLE IF NOT EXISTS files (
    song_id TEXT PRIMARY KEY, path TEXT NOT NULL, codec TEXT, bitrate INTEGER, duration_ms INTEGER,
    size INTEGER, sha256 TEXT UNIQUE, source TEXT, source_ref TEXT, fp_ber REAL, worker TEXT,
    created_at TEXT);
'''
# Columns added to v6 tables (ALTER TABLE ADD COLUMN on older libraries).
_LIB_NEW_COLUMNS = {
    'artists': {'deezer_id': 'INTEGER', 'mbid': 'TEXT'},
    'albums': {'deezer_id': 'INTEGER', 'upc': 'TEXT', 'label': 'TEXT'},
    'songs': {'deezer_id': 'INTEGER', 'recording_mbid': 'TEXT', 'version_type': 'TEXT',
              'explicit': 'INTEGER', 'norm_key': 'TEXT', 'confidence': 'REAL', 'lyrics': 'TEXT'},
    # Where the Deezer 30 s preview starts inside the file (NULL: unknown).
    'files': {'preview_offset_ms': 'INTEGER'},
}
_LIB_INDEXES = '''
CREATE INDEX IF NOT EXISTS idx_song_artists_artist ON song_artists(artist_id);
CREATE INDEX IF NOT EXISTS idx_song_artists_song ON song_artists(song_id);
CREATE INDEX IF NOT EXISTS idx_artists_name ON artists(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_albums_name ON albums(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_songs_album ON songs(album_id);
CREATE INDEX IF NOT EXISTS idx_songs_isrc ON songs(isrc);
CREATE INDEX IF NOT EXISTS idx_songs_title ON songs(title COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_songs_norm ON songs(norm_key);
CREATE UNIQUE INDEX IF NOT EXISTS ux_artists_deezer ON artists(deezer_id) WHERE deezer_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_albums_deezer ON albums(deezer_id) WHERE deezer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_files_source_ref ON files(source_ref);
CREATE INDEX IF NOT EXISTS idx_song_genres_genre ON song_genres(genre);
'''
# Tables the site's catalogs read. Any change to them bumps _meta
# 'catalog_version', so the app keeps its catalog caches across writes that
# leave them alone (meta_set bookkeeping).
_LIB_CATALOG_TABLES = ('artists', 'albums', 'songs', 'song_artists', 'album_artists', 'song_genres', 'files')
_LIB_CATALOG_TRIGGERS = "INSERT OR IGNORE INTO _meta (key, value) VALUES ('catalog_version', '0');\n" + ''.join(
    f'CREATE TRIGGER IF NOT EXISTS trg_catalog_{table}_{op.lower()} AFTER {op} ON {table} BEGIN '
    f"UPDATE _meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'catalog_version'; END;\n"
    for table in _LIB_CATALOG_TABLES for op in ('INSERT', 'UPDATE', 'DELETE'))


class Duplicate(Exception):
    def __init__(self, song_id):
        super().__init__(song_id)
        self.song_id = song_id


def lib_connect():
    conn = sqlite3.connect(LIB_DB, timeout=60)
    conn.row_factory = sqlite3.Row
    conn.execute('PRAGMA journal_mode=WAL')
    conn.execute('PRAGMA synchronous=NORMAL')
    return conn


def lib_init():
    """Create or upgrade library.db and the folders beside it."""
    for path in (LIB_DIR, SONGS_DIR, COVERS_DIR, ARTISTS_DIR, TMP_DIR):
        os.makedirs(path, exist_ok=True)
    with LIB_LOCK:
        conn = lib_connect()
        try:
            # Readers switch from scanning disk to files as soon as that table
            # is visible. Keep its creation and the legacy inventory atomic.
            conn.executescript('BEGIN IMMEDIATE;\n' + _LIB_TABLES)
            for table, columns in _LIB_NEW_COLUMNS.items():
                have = {row['name'] for row in conn.execute(f'PRAGMA table_info({table})')}
                for column, kind in columns.items():
                    if column not in have:
                        conn.execute(f'ALTER TABLE {table} ADD COLUMN {column} {kind}')
            # executescript would first commit the open transaction.
            for statement in (_LIB_INDEXES + _LIB_CATALOG_TRIGGERS).splitlines():
                if statement.strip():
                    conn.execute(statement)
            old = conn.execute("SELECT value FROM _meta WHERE key = 'schema_version'").fetchone()
            if not old or old['value'] != LIB_SCHEMA_VERSION:
                _lib_inventory(conn)
                _lib_rekey(conn)
            conn.execute("INSERT OR REPLACE INTO _meta (key, value) VALUES ('schema_version', ?)", [LIB_SCHEMA_VERSION])
            conn.commit()
        finally:
            conn.close()


def _lib_inventory(conn):
    """Backfill playable legacy songs, including libraries already upgraded empty."""
    import stat
    missing = {r['id']: r['duration_ms'] for r in conn.execute('''
        SELECT id, duration_ms FROM songs WHERE NOT EXISTS
        (SELECT 1 FROM files WHERE files.song_id = songs.id)''')}
    if not missing:
        return
    with os.scandir(SONGS_DIR) as entries:
        for entry in entries:
            if entry.name not in missing or not entry.is_dir(follow_symlinks=False):
                continue
            for ext in ('opus', 'm4a'):
                rel = f'songs/{entry.name}/audio.{ext}'
                try:
                    info = os.stat(os.path.join(LIB_DIR, rel), follow_symlinks=False)
                except FileNotFoundError:
                    continue
                if stat.S_ISREG(info.st_mode) and info.st_size:
                    conn.execute('INSERT INTO files (song_id, path, duration_ms, size, source) VALUES (?, ?, ?, ?, ?)',
                                 [entry.name, rel, missing[entry.name], info.st_size, 'legacy'])
                    break


def _lib_rekey(conn):
    """Recompute every identity key; the artist part is kept."""
    changed = 0
    for row in conn.execute('SELECT id, title, version_type, norm_key FROM songs WHERE norm_key IS NOT NULL').fetchall():
        key = song_norm_key(int(row['norm_key'].split(':', 1)[0]), row['title'], row['version_type'] or 'original')
        if key != row['norm_key']:
            conn.execute('UPDATE songs SET norm_key = ? WHERE id = ?', [key, row['id']])
            changed += 1
    log(f'library: re-keyed {changed} songs')


def meta_get(key, default=None):
    conn = lib_connect()
    try:
        row = conn.execute('SELECT value FROM _meta WHERE key = ?', [key]).fetchone()
        return row['value'] if row else default
    finally:
        conn.close()


def meta_set(key, value):
    with LIB_LOCK:
        conn = lib_connect()
        try:
            conn.execute('INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)', [key, str(value)])
            conn.commit()
        finally:
            conn.close()


def lib_find(isrc=None, deezer_id=None, video_id=None):
    """Song id already held for any of the strong identity keys (plan 6.2, keys 2-4)."""
    conn = lib_connect()
    try:
        if isrc:
            row = conn.execute('SELECT song_id FROM song_isrcs WHERE isrc = ?', [isrc.upper()]).fetchone()
            if row:
                return row['song_id']
        if deezer_id:
            row = conn.execute("SELECT song_id FROM song_aliases WHERE kind = 'dz' AND value = ?",
                               [str(int(deezer_id))]).fetchone()
            if row:
                return row['song_id']
        if video_id:
            row = conn.execute('SELECT song_id FROM files WHERE source_ref = ?', [video_id]).fetchone()
            if row:
                return row['song_id']
        return None
    finally:
        conn.close()


def lib_songs_by_norm(norm_key):
    """[(song_id, duration_ms, audio path)] sharing an identity candidate key."""
    conn = lib_connect()
    try:
        rows = conn.execute('''SELECT s.id, s.duration_ms, f.path FROM songs s JOIN files f ON f.song_id = s.id
                               WHERE s.norm_key = ?''', [norm_key]).fetchall()
        return [(r['id'], r['duration_ms'], os.path.join(LIB_DIR, r['path'])) for r in rows]
    finally:
        conn.close()


def lib_norm_keys(artist_dz):
    """{identity key: [(duration s, ISRC)]} of every song held for one artist."""
    if not os.path.isfile(LIB_DB):
        return {}
    conn = lib_connect()
    try:
        prefix = f'{int(artist_dz)}:'
        held = {}
        for r in conn.execute("SELECT norm_key, duration_ms, isrc FROM songs WHERE norm_key >= ? AND norm_key < ?",
                              [prefix, prefix + '\uffff']):
            held.setdefault(r['norm_key'], []).append(((r['duration_ms'] or 0) / 1000, r['isrc']))
        return held
    finally:
        conn.close()


def lib_add_aliases(song_id, isrc=None, deezer_id=None):
    """Remember another ISRC / Deezer id of a held song, so next time it is a direct hit."""
    with LIB_LOCK:
        conn = lib_connect()
        try:
            if isrc:
                conn.execute('INSERT OR IGNORE INTO song_isrcs (isrc, song_id) VALUES (?, ?)', [isrc.upper(), song_id])
            if deezer_id:
                conn.execute("INSERT OR IGNORE INTO song_aliases (kind, value, song_id) VALUES ('dz', ?, ?)",
                             [str(int(deezer_id)), song_id])
            conn.commit()
        finally:
            conn.close()


# Leftovers younger than this may belong to a publish or download still running
# in another worker process on this library.
SWEEP_MIN_AGE_S = 3600


def lib_sweep():
    """Startup cleanup after a crash or SIGKILL: old work folders and previews in
    tmp/, and song folders that no committed song owns (a publish that never
    committed). The worker is the library's only writer."""
    cutoff = time.time() - SWEEP_MIN_AGE_S
    removed = 0

    def old(path):
        try:
            return os.path.getmtime(path) < cutoff
        except OSError:
            return False

    for name in os.listdir(TMP_DIR):
        path = os.path.join(TMP_DIR, name)
        if name != '.ytdlp-updated' and old(path):
            if os.path.isdir(path) and not os.path.islink(path):
                shutil.rmtree(path, ignore_errors=True)
            else:
                os.unlink(path)
            removed += 1
    conn = lib_connect()
    try:
        owned = {r[0] for r in conn.execute('SELECT id FROM songs')} | {r[0] for r in conn.execute('SELECT song_id FROM files')}
    finally:
        conn.close()
    for name in os.listdir(SONGS_DIR):
        path = os.path.join(SONGS_DIR, name)
        if name not in owned and os.path.isdir(path) and not os.path.islink(path) and old(path):
            shutil.rmtree(path, ignore_errors=True)
            removed += 1
    if removed:
        log(f'library: swept {removed} leftovers from tmp/ and songs/')


def lib_stats():
    conn = lib_connect()
    try:
        row = conn.execute('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM files').fetchone()
        return {'songs': row['n'], 'bytes': row['bytes'],
                'artists': conn.execute('SELECT COUNT(*) FROM artists').fetchone()[0],
                'albums': conn.execute('SELECT COUNT(*) FROM albums').fetchone()[0]}
    finally:
        conn.close()


def _new_id(conn, table):
    while True:
        candidate = secrets.token_hex(6)
        if not conn.execute(f'SELECT 1 FROM {table} WHERE id = ?', [candidate]).fetchone():
            return candidate


def _write_file(path, data):
    tmp = f'{path}.part'
    with open(tmp, 'wb') as fp:
        fp.write(data)
    os.replace(tmp, path)


def _ensure_artist(conn, dz_id, name, image, written):
    row = conn.execute('SELECT id, image_path FROM artists WHERE deezer_id = ?', [int(dz_id)]).fetchone()
    if row:
        artist_id, image_path = row['id'], row['image_path']
    else:
        artist_id, image_path = _new_id(conn, 'artists'), None
        conn.execute('INSERT INTO artists (id, name, deezer_id) VALUES (?, ?, ?)', [artist_id, name, int(dz_id)])
    if image and not image_path:
        written.append(os.path.join(ARTISTS_DIR, f'{artist_id}.jpg'))
        _write_file(written[-1], image)
        conn.execute('UPDATE artists SET image_path = ? WHERE id = ?', [f'artists/{artist_id}.jpg', artist_id])
    return artist_id


def _ensure_album(conn, album, cover, written):
    row = conn.execute('SELECT id, cover_path FROM albums WHERE deezer_id = ?', [int(album['id'])]).fetchone()
    if row:
        album_id, cover_path = row['id'], row['cover_path']
    else:
        album_id, cover_path = _new_id(conn, 'albums'), None
        release_date = album.get('release_date') or ''
        kind = album_kind(album.get('record_type'), album.get('title'))
        conn.execute('''INSERT INTO albums (id, name, year, release_date, album_type, total_tracks, cover_url,
                                            deezer_id, upc, label)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
                     [album_id, album['title'], release_date[:4], release_date, kind, album.get('nb_tracks'),
                      album.get('cover_xl'), int(album['id']), album.get('upc'), album.get('label')])
    if cover and not cover_path:
        written.append(os.path.join(COVERS_DIR, f'{album_id}.jpg'))
        _write_file(written[-1], cover)
        conn.execute('UPDATE albums SET cover_path = ? WHERE id = ?', [f'covers/{album_id}.jpg', album_id])
    return album_id


def lib_has_cover(dz_album_id):
    conn = lib_connect()
    try:
        row = conn.execute('SELECT cover_path FROM albums WHERE deezer_id = ?', [int(dz_album_id)]).fetchone()
        return bool(row and row['cover_path'])
    finally:
        conn.close()


def lib_has_artist_image(dz_artist_id):
    conn = lib_connect()
    try:
        row = conn.execute('SELECT image_path FROM artists WHERE deezer_id = ?', [int(dz_artist_id)]).fetchone()
        return bool(row and row['image_path'])
    finally:
        conn.close()


def lib_publish(card, album, audio, extras):
    """Add one verified song in a single transaction; returns its song id.

    card:   Deezer track + 'version', 'norm_key', 'artists' [(dz_id, name, role)]
    album:  Deezer album
    audio:  {'path', 'ext', 'codec', 'bitrate', 'duration_ms', 'size', 'sha256',
             'video_id', 'fp_ber', 'confidence', 'preview_offset_ms' (optional)}
    extras: {'cover': bytes|None, 'artist_images': {dz_id: bytes}, 'lyrics': (synced, plain)|None,
             'genres': [names]}
    The resolver runs again inside the transaction, so two workers finishing
    the same song can never both publish it."""
    with LIB_LOCK:
        conn = lib_connect()
        song_dir = None
        # Images written inside the transaction; a rollback deletes them too.
        written = []
        try:
            conn.execute('BEGIN IMMEDIATE')
            existing = conn.execute('SELECT song_id FROM song_isrcs WHERE isrc = ?', [card['isrc']]).fetchone() \
                or conn.execute("SELECT song_id FROM song_aliases WHERE kind = 'dz' AND value = ?",
                                [str(card['id'])]).fetchone() \
                or conn.execute('SELECT song_id FROM files WHERE sha256 = ?', [audio['sha256']]).fetchone()
            if existing:
                raise Duplicate(existing['song_id'])
            artist_ids = []
            for dz_id, name, role in card['artists']:
                artist_ids.append((_ensure_artist(conn, dz_id, name, extras['artist_images'].get(dz_id), written), role))
            album_id = _ensure_album(conn, album, extras.get('cover'), written)
            album_artist_dz = (album.get('artist') or {}).get('id') or card['artists'][0][0]
            album_artist = conn.execute('SELECT id FROM artists WHERE deezer_id = ?', [int(album_artist_dz)]).fetchone()
            if album_artist:
                conn.execute('INSERT OR IGNORE INTO album_artists (album_id, artist_id) VALUES (?, ?)',
                             [album_id, album_artist['id']])
            song_id = _new_id(conn, 'songs')
            song_dir = os.path.join(SONGS_DIR, song_id)
            os.makedirs(song_dir)
            audio_rel = f'songs/{song_id}/audio.{audio["ext"]}'
            shutil.move(audio['path'], os.path.join(LIB_DIR, audio_rel))
            lyrics_kind = None
            if extras.get('lyrics'):
                synced, plain = extras['lyrics']
                lyrics_kind = 'lrc' if synced else 'txt'
                with open(os.path.join(song_dir, f'lyrics.{lyrics_kind}'), 'w', encoding='utf-8') as fp:
                    fp.write(synced or plain)
            release_date = album.get('release_date') or card.get('release_date') or ''
            conn.execute('''INSERT INTO songs (id, title, duration_ms, year, release_date, isrc, youtube_url, album_id,
                                               track_number, disc_number, album_type, folder_path, created_at,
                                               deezer_id, version_type, explicit, norm_key, confidence, lyrics)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
                         [song_id, card['title'], card['duration'] * 1000, release_date[:4], release_date,
                          card['isrc'], f'https://music.youtube.com/watch?v={audio["video_id"]}', album_id,
                          card.get('track_position'), card.get('disk_number'),
                          album_kind(album.get('record_type'), album.get('title')),
                          f'songs/{song_id}', now().isoformat(), card['id'], card['version'],
                          int(bool(card.get('explicit_lyrics'))), card['norm_key'], audio['confidence'], lyrics_kind])
            for artist_id, role in artist_ids:
                conn.execute('INSERT OR IGNORE INTO song_artists (song_id, artist_id, role) VALUES (?, ?, ?)',
                             [song_id, artist_id, role])
            for genre in extras.get('genres') or []:
                conn.execute('INSERT OR IGNORE INTO song_genres (song_id, genre) VALUES (?, ?)', [song_id, genre])
            conn.execute('INSERT INTO song_isrcs (isrc, song_id) VALUES (?, ?)', [card['isrc'], song_id])
            conn.execute("INSERT INTO song_aliases (kind, value, song_id) VALUES ('dz', ?, ?)", [str(card['id']), song_id])
            conn.execute('''INSERT INTO files (song_id, path, codec, bitrate, duration_ms, size, sha256, source,
                                               source_ref, fp_ber, worker, created_at, preview_offset_ms)
                            VALUES (?, ?, ?, ?, ?, ?, ?, 'youtube', ?, ?, ?, ?, ?)''',
                         [song_id, audio_rel, audio['codec'], audio['bitrate'], audio['duration_ms'], audio['size'],
                          audio['sha256'], audio['video_id'], audio['fp_ber'], WORKER_NAME, now().isoformat(),
                          audio.get('preview_offset_ms')])
            conn.commit()
            return song_id
        except BaseException:
            conn.rollback()
            if song_dir and os.path.isdir(song_dir):
                shutil.rmtree(song_dir, ignore_errors=True)
            for path in written:
                for leftover in (path, f'{path}.part'):
                    try:
                        os.unlink(leftover)
                    except OSError:
                        pass
            raise
        finally:
            conn.close()


def lib_add_extras(song_id, card, album, extras):
    """Write the art and lyrics found after a song was published (requests
    publish first). extras as for lib_publish: artist images and lyrics only
    where still missing; a cover replaces the album's (the iTunes upgrade of a
    Deezer cover)."""
    with LIB_LOCK:
        conn = lib_connect()
        written = []
        try:
            conn.execute('BEGIN IMMEDIATE')
            for dz_id, name, _role in card['artists']:
                if extras['artist_images'].get(dz_id):
                    _ensure_artist(conn, dz_id, name, extras['artist_images'][dz_id], written)
            album_row = conn.execute('SELECT id FROM albums WHERE deezer_id = ?', [int(album['id'])]).fetchone()
            if extras.get('cover') and album_row:
                _write_file(os.path.join(COVERS_DIR, f'{album_row["id"]}.jpg'), extras['cover'])
                conn.execute('UPDATE albums SET cover_path = ? WHERE id = ?',
                             [f'covers/{album_row["id"]}.jpg', album_row['id']])
            song = conn.execute('SELECT lyrics FROM songs WHERE id = ?', [song_id]).fetchone()
            if extras.get('lyrics') and song and not song['lyrics']:
                synced, plain = extras['lyrics']
                kind = 'lrc' if synced else 'txt'
                written.append(os.path.join(SONGS_DIR, song_id, f'lyrics.{kind}'))
                _write_file(written[-1], (synced or plain).encode('utf-8'))
                conn.execute('UPDATE songs SET lyrics = ? WHERE id = ?', [kind, song_id])
            conn.commit()
        except BaseException:
            conn.rollback()
            for path in written:
                for leftover in (path, f'{path}.part'):
                    try:
                        os.unlink(leftover)
                    except OSError:
                        pass
            raise
        finally:
            conn.close()
