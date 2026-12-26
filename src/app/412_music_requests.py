# ─── Music catalog requests ─────────────────────────────────────────────────
# "Add from the catalog" (docs/music-pipeline-plan.md section 8.4, P0). Search
# also lists songs, albums and artists the library does not hold, from Deezer's
# free public API; one press queues them for the music worker ahead of
# discovery (bucket 0). A user's adds are MusicRequest rows; the downloads are
# MusicJob rows written here ('dz:<track id>'), so progress is read from the
# jobs. Catalog ids are 'dz:<deezer id>' strings. Likes and playlist rows may
# hold a 'dz:' id until the song is published; they are then rewritten to the
# library id (_music_promote_dz_rows).
import http.cookiejar
from concurrent.futures import ThreadPoolExecutor

import requests
from requests.adapters import HTTPAdapter

_MUSIC_DZ_API = 'https://api.deezer.com'
_MUSIC_DZ_TIMEOUT = 8
_MUSIC_DZ_USER_AGENT = f'ONEGY-Music/app ( https://{os.environ.get("DOMAIN", "localhost")} )'
_MUSIC_DZ_JSON_MAX = 2 * 1024 * 1024
# One limiter for every catalog call of this process: about 1 Deezer call a
# second, bursts of 5 (the worker has its own budget on the same IP).
_MUSIC_DZ_RATE = 1.0
_MUSIC_DZ_BURST = 5.0
_MUSIC_DZ_CACHE_TTL = 600
_MUSIC_DZ_CACHE_MAX = 1000
_MUSIC_DZ_SEARCH_LIMIT = 15
_MUSIC_DZ_NOT_FOUND = 800  # Deezer error code: no such item
_MUSIC_CATALOG_SONGS, _MUSIC_CATALOG_ALBUMS, _MUSIC_CATALOG_ARTISTS = 10, 6, 6
_MUSIC_CATALOG_TOP = 10
# The artist page reads more top tracks: copies of one recording collapse into one.
_MUSIC_CATALOG_TOP_FETCH = 25
_MUSIC_CATALOG_ARTIST_ALBUMS = 50
_MUSIC_CATALOG_ALBUM_TRACKS_MAX = 500
# Proxied for the browser (CSP img-src / media-src 'self'). No other host is ever fetched.
_MUSIC_COVER_HOSTS = ('cdn-images.dzcdn.net', 'e-cdns-images.dzcdn.net')
_MUSIC_COVER_TYPES = ('image/jpeg', 'image/png', 'image/webp', 'image/gif')
_MUSIC_PROXY_MAX_BYTES = 2 * 1024 * 1024
_MUSIC_COVER_PROXY_ENTRIES = 300
_MUSIC_PREVIEW_ENTRIES = 30
_MUSIC_PREVIEW_TTL = 600
_MUSIC_REQUEST_LEVELS = ('off', 'request', 'add')
_MUSIC_REQUEST_KINDS = ('song', 'album', 'artist')
_MUSIC_REQUEST_SOURCES = ('search', 'play', 'artist', 'album', 'like', 'playlist')
# Request job score (bucket 0): base + 1e9 x other users who asked for the same
# track (at most 5) - 1e8 x this user's open request jobs + the Deezer rank.
# Discovery scores stay under ~1e9, so requests always lead.
_MUSIC_REQUEST_BASE_PLAY = 5e12
_MUSIC_REQUEST_BASE_SONG = 4e12
_MUSIC_REQUEST_BASE_BULK = 3e12  # album tracks and an artist's top 10
_MUSIC_REQUEST_OPEN = ('ready', 'leased')
# A request job that failed more often than this shows as unavailable.
_MUSIC_REQUEST_ATTEMPTS_MAX = 3
_MUSIC_REQUEST_STATUS_SONGS = 200
_MUSIC_REQUEST_STATUS_REQUESTS = 50
_MUSIC_PROMOTE_BATCH = 2000
# A status poll promotes this user's catalog rows when one of its songs is ready
# (the page then reloads its liked / playlist view), else at most this often;
# the cleanup tick promotes every user.
_MUSIC_PROMOTE_POLL_SECONDS = 30
# Catalog calls that run side by side (_music_dz_parallel), and the kept-alive
# connections per Deezer host.
_MUSIC_DZ_WORKERS = 6

_MUSIC_DZ_LOCK = threading.Lock()
_MUSIC_DZ_TOKENS = [_MUSIC_DZ_BURST, time.monotonic()]
_MUSIC_DZ_CACHE = OrderedDict()  # url -> (monotonic expiry, data)
_MUSIC_DZ_POOL = ThreadPoolExecutor(max_workers=_MUSIC_DZ_WORKERS, thread_name_prefix='music-dz')
_MUSIC_PROXY_LOCK = threading.Lock()
_MUSIC_COVER_PROXY_CACHE = OrderedDict()  # url -> (bytes, mimetype)
_MUSIC_PREVIEW_CACHE = OrderedDict()  # deezer track id -> (monotonic expiry, bytes)
# deezer track id -> (identity key, duration s, ISRC) of tracks seen in catalog answers,
# so reads that only have the id (status) still find held copies.
_MUSIC_TRACK_KEYS = OrderedDict()
_MUSIC_TRACK_KEYS_MAX = 20000
# user id -> when a status poll last promoted that user's catalog rows (monotonic).
_MUSIC_PROMOTE_POLL_AT = {}
_MUSIC_PROMOTE_CURSORS = OrderedDict()  # user id (None for cleanup) -> last like and playlist row ids


class _MusicCatalogDown(Exception):
    """Deezer failed or answered a quota error, or the limiter refused the call."""


# One kept-alive connection pool for every Deezer and CDN request: a new
# TCP + TLS handshake per call cost 100-300 ms. No cookies, no compression.
_MUSIC_HTTP = requests.Session()
_MUSIC_HTTP.mount('https://', HTTPAdapter(pool_connections=4, pool_maxsize=_MUSIC_DZ_WORKERS, max_retries=0))
_MUSIC_HTTP.headers.update({'User-Agent': _MUSIC_DZ_USER_AGENT, 'Accept-Encoding': 'identity'})
_MUSIC_HTTP.cookies.set_policy(http.cookiejar.DefaultCookiePolicy(allowed_domains=[]))


def _music_fetch(url, max_bytes):
    """(body, content type) of one GET; redirects are refused and a body over
    max_bytes raises ValueError. Every Deezer and CDN request goes through here."""
    with _MUSIC_HTTP.get(url, timeout=_MUSIC_DZ_TIMEOUT, allow_redirects=False, stream=True) as resp:
        # A redirect could lead anywhere: it fails like any other non-2xx answer.
        if not 200 <= resp.status_code < 300:
            raise requests.HTTPError(f'HTTP {resp.status_code}')
        data = bytearray()
        # Read to the end (the connection then goes back to the pool) or past the cap.
        for chunk in resp.iter_content(64 * 1024):
            data += chunk
            if len(data) > max_bytes:
                raise ValueError('response too large')
        content_type = resp.headers.get('Content-Type') or ''
    return bytes(data), content_type


def _music_dz_take(wait=0.0):
    """Take one token from the Deezer limiter, waiting up to wait seconds."""
    deadline = time.monotonic() + wait
    while True:
        with _MUSIC_DZ_LOCK:
            now = time.monotonic()
            tokens = min(_MUSIC_DZ_BURST, _MUSIC_DZ_TOKENS[0] + (now - _MUSIC_DZ_TOKENS[1]) * _MUSIC_DZ_RATE)
            _MUSIC_DZ_TOKENS[1] = now
            if tokens >= 1:
                _MUSIC_DZ_TOKENS[0] = tokens - 1
                return True
            _MUSIC_DZ_TOKENS[0] = tokens
            delay = (1 - tokens) / _MUSIC_DZ_RATE
        if now + delay > deadline:
            return False
        time.sleep(delay)


def _music_dz(path, cache=True, wait=0.0, **params):
    """Deezer API JSON for path, or None when Deezer has no such item. Raises
    _MusicCatalogDown on errors and quota answers (HTTP 200 with an error code)
    and when the limiter refuses. Answers are cached _MUSIC_DZ_CACHE_TTL seconds."""
    url = f'{_MUSIC_DZ_API}/{path}' + ('?' + urllib.parse.urlencode(params) if params else '')
    if cache:
        with _MUSIC_DZ_LOCK:
            entry = _MUSIC_DZ_CACHE.get(url)
            if entry is not None and entry[0] > time.monotonic():
                return entry[1]
    if not _music_dz_take(wait):
        raise _MusicCatalogDown('rate limited')
    try:
        data = json.loads(_music_fetch(url, _MUSIC_DZ_JSON_MAX)[0])
    except Exception as e:
        print(f'[MUSIC] Deezer {path} failed: {type(e).__name__}: {e}')
        raise _MusicCatalogDown(str(e))
    if not isinstance(data, dict):
        raise _MusicCatalogDown('not an object')
    error = data.get('error')
    if error:
        code = error.get('code') if isinstance(error, dict) else None
        if code != _MUSIC_DZ_NOT_FOUND:
            print(f'[MUSIC] Deezer {path} answered error {code}')
            raise _MusicCatalogDown(f'error {code}')
        data = None
    if cache:
        with _MUSIC_DZ_LOCK:
            _MUSIC_DZ_CACHE[url] = (time.monotonic() + _MUSIC_DZ_CACHE_TTL, data)
            _MUSIC_DZ_CACHE.move_to_end(url)
            while len(_MUSIC_DZ_CACHE) > _MUSIC_DZ_CACHE_MAX:
                _MUSIC_DZ_CACHE.popitem(last=False)
    return data


def _music_dz_parallel(calls):
    """([data or None per (path, params) call], whether any failed), run side by side."""
    def one(call):
        try:
            return _music_dz(call[0], **call[1]), False
        except _MusicCatalogDown:
            return None, True
    results = list(_MUSIC_DZ_POOL.map(one, calls))
    return [r[0] for r in results], any(r[1] for r in results)


def _music_with_album(track, album):
    """A track of an album listing, with the album fields single tracks carry."""
    if track.get('album'):
        return track
    return dict(track, album={'id': album.get('id'), 'title': album.get('title'),
                              'cover_medium': album.get('cover_medium')})


def _music_dz_album(album_id, wait=0.0):
    """Album with its full track list (the embedded list can be truncated), each
    track with its album; None when Deezer has no such album."""
    album = _music_dz(f'album/{int(album_id)}', wait=wait)
    if album is None:
        return None
    tracks = (album.get('tracks') or {}).get('data') or []
    if len(tracks) < (album.get('nb_tracks') or 0):
        tracks, index = [], 0
        while len(tracks) < _MUSIC_CATALOG_ALBUM_TRACKS_MAX:
            page = _music_dz(f'album/{int(album_id)}/tracks', wait=wait, limit=100, index=index)
            data = (page or {}).get('data') or []
            tracks.extend(data)
            if not data or not page.get('next'):
                break
            index += 100
    tracks = [_music_with_album(t, album) for t in tracks[:_MUSIC_CATALOG_ALBUM_TRACKS_MAX] if _music_track_ok(t)]
    return dict(album, tracks={'data': tracks})


def _music_track_ok(track):
    return isinstance(track, dict) and isinstance(track.get('id'), int) \
        and isinstance((track.get('artist') or {}).get('id'), int)


def _music_dz_id(song_id):
    """The Deezer id of a 'dz:<id>' catalog song id, else None."""
    if isinstance(song_id, str) and song_id.startswith('dz:') and song_id[3:].isdigit() \
            and len(song_id) <= _MUSIC_SONG_ID_MAX:
        return int(song_id[3:])
    return None


def _music_json_ids(text):
    """Track ids from a MusicRequest.tracks_json value."""
    try:
        ids = json.loads(text or '[]')
    except ValueError:
        return []
    return [i for i in ids if isinstance(i, int) and not isinstance(i, bool)] if isinstance(ids, list) else []


def _music_cdn_url(url, hosts=None):
    """True for an https URL on Deezer's CDN: one of hosts, else any *.dzcdn.net
    (no port, no user info)."""
    if not isinstance(url, str) or len(url) > 500:
        return False
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    host = parts.netloc
    if parts.scheme != 'https' or host != (parts.hostname or ''):
        return False
    return host in hosts if hosts else host.endswith('.dzcdn.net')


def _music_cover_proxy_url(url):
    return f'/music/catalog/cover?u={urllib.parse.quote(url, safe="")}' if _music_cdn_url(url, _MUSIC_COVER_HOSTS) else None


# ─── Permission and limits ──────────────────────────────────────────────────

def _music_request_level(user_id):
    """Effective catalog level of a user: 'add' for admins, else their override,
    else the music_user_requests setting."""
    user = db.session.get(User, user_id)
    if user is None:
        return 'off'
    if user.is_admin:
        return 'add'
    override = db.session.query(MusicUserPref.request_level).filter(MusicUserPref.user_id == user_id).scalar()
    if override in _MUSIC_REQUEST_LEVELS:
        return override
    level = get_setting_value('music_user_requests')
    return level if level in _MUSIC_REQUEST_LEVELS else 'off'


def _music_over_daily_limit(user_id, kind, lock=False):
    """True when a non-admin user already made today's (UTC) limit of new requests of this kind."""
    user = db.session.get(User, user_id)
    if user is not None and user.is_admin:
        return False
    limit = get_numeric_setting(f'music_request_daily_{kind}s')
    if limit <= 0:
        return False
    day = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    requests_today = db.session.query(MusicRequest.id).filter(
        MusicRequest.user_id == user_id, MusicRequest.kind == kind, MusicRequest.created_at >= day)
    if lock:
        # Current read, not MariaDB's snapshot from before waiting for the user lock.
        return len(requests_today.with_for_update().limit(limit).all()) >= limit
    return requests_today.count() >= limit


def _music_blocked_artists(artist_ids):
    """Deezer artist ids an admin rule blocks."""
    ids = sorted({int(a) for a in artist_ids if a})
    blocked = set()
    for chunk in _music_chunks(ids):
        blocked.update(row[0] for row in db.session.query(MusicArtist.deezer_id).filter(
            MusicArtist.deezer_id.in_(chunk), MusicArtist.rule_mode == 'blocked'))
    return blocked


# ─── What the library holds, what is queued ─────────────────────────────────

def _music_lib_columns(conn, table):
    return {row[1] for row in conn.execute(f'PRAGMA table_info({table})')}


def _music_track_key(track):
    """Identity key (song_norm_key: main artist, base title, version) of a Deezer
    track, or None without artist or title. Remembered in _MUSIC_TRACK_KEYS."""
    if track.get('_key'):
        return track['_key']
    artist_dz = (track.get('artist') or {}).get('id')
    if not artist_dz or not track.get('title'):
        return None
    version = classify(track['title'], track.get('title_version') or '', (track.get('album') or {}).get('title') or '')
    key = song_norm_key(artist_dz, recording_title(track), version)
    with _MUSIC_DZ_LOCK:
        _MUSIC_TRACK_KEYS[track['id']] = (key, track.get('duration') or 0, track.get('isrc'))
        _MUSIC_TRACK_KEYS.move_to_end(track['id'])
        while len(_MUSIC_TRACK_KEYS) > _MUSIC_TRACK_KEYS_MAX:
            _MUSIC_TRACK_KEYS.popitem(last=False)
    return key


def _music_held(tracks, strict=False):
    """{deezer track id: library song id} of the tracks the library plays: same
    Deezer id or ISRC, or the same identity key (artist, base title, version)
    and length. Never override an unmatched ISRC with a title guess. For a
    permanent selection, allow only an exact, unambiguous legacy match when
    neither side has an ISRC."""
    available = _AVAILABLE_SONG_IDS
    tracks = [t for t in tracks if isinstance(t.get('id'), int)]
    if not tracks or not available or not _music_library_available():
        return {}
    held = {}
    conn = _get_music_db()
    try:
        if _music_lib_columns(conn, 'song_aliases'):
            by_value = {str(t['id']): t['id'] for t in tracks}
            for chunk in _music_chunks(list(by_value)):
                for row in conn.execute(f"SELECT value, song_id FROM song_aliases WHERE kind = 'dz' AND value IN "
                                        f"({','.join('?' for _ in chunk)})", chunk):
                    if row['song_id'] in available:
                        held[by_value[row['value']]] = row['song_id']
        isrcs = {}
        for t in tracks:
            if t['id'] not in held and isinstance(t.get('isrc'), str) and t['isrc']:
                isrcs.setdefault(t['isrc'].upper(), []).append(t['id'])
        if isrcs and _music_lib_columns(conn, 'song_isrcs'):
            for chunk in _music_chunks(list(isrcs)):
                for row in conn.execute(f"SELECT isrc, song_id FROM song_isrcs WHERE isrc IN "
                                        f"({','.join('?' for _ in chunk)})", chunk):
                    if row['song_id'] in available:
                        for track_id in isrcs[row['isrc']]:
                            held[track_id] = row['song_id']
        keys = {}
        for t in tracks:
            key = _music_track_key(t)
            if key and t['id'] not in held and not t.get('isrc') and t.get('duration'):
                keys.setdefault(key, []).append(t)
        columns = _music_lib_columns(conn, 'songs')
        if keys and 'norm_key' in columns:
            candidates = {}
            isrc = 'isrc' if 'isrc' in columns else 'NULL'
            for chunk in _music_chunks(list(keys)):
                for row in conn.execute(f"SELECT id, norm_key, duration_ms, {isrc} AS isrc FROM songs WHERE norm_key IN "
                                        f"({','.join('?' for _ in chunk)})", chunk):
                    if row['id'] not in available or not row['duration_ms'] or row['isrc']:
                        continue
                    for t in keys[row['norm_key']]:
                        delta = abs(t['duration'] * 1000 - row['duration_ms'])
                        if delta <= (0 if strict else 3000):
                            candidates.setdefault(t['id'], []).append(row['id'])
            held.update({tid: ids[0] for tid, ids in candidates.items() if len(ids) == 1})
    finally:
        conn.close()
    return held


def _music_library_dz(catalog_albums, artist_ids):
    """Complete albums and artists with at least one playable song."""
    totals = {a['id']: a.get('nb_tracks') for a in catalog_albums}
    album_ids = list(totals)
    albums, artists = set(), {}
    available = _AVAILABLE_SONG_IDS
    if not (album_ids or artist_ids) or not available or not _music_library_available():
        return albums, artists
    # Filtered against the in-memory set: a TEMP table of every available id
    # per catalog request cost more than these few albums' and artists' songs.
    conn = _get_music_db()
    try:
        if album_ids and 'deezer_id' in _music_lib_columns(conn, 'albums'):
            for chunk in _music_chunks(sorted(set(album_ids))):
                counts = {}
                for dz_id, song_id in conn.execute(f'''
                    SELECT a.deezer_id, s.id FROM albums a JOIN songs s ON s.album_id = a.id
                    WHERE a.deezer_id IN ({','.join('?' for _ in chunk)})
                ''', chunk):
                    if song_id in available:
                        counts[dz_id] = counts.get(dz_id, 0) + 1
                albums.update(dz_id for dz_id, count in counts.items() if totals[dz_id] == count)
        if artist_ids and 'deezer_id' in _music_lib_columns(conn, 'artists'):
            for chunk in _music_chunks(sorted(set(artist_ids))):
                for row in conn.execute(f'''
                    SELECT ar.deezer_id, ar.id, sa.song_id FROM artists ar
                    JOIN song_artists sa ON sa.artist_id = ar.id AND sa.role = 'primary'
                    WHERE ar.deezer_id IN ({','.join('?' for _ in chunk)})
                ''', chunk):
                    if row[2] in available:
                        artists[row[0]] = row[1]
    finally:
        conn.close()
    return albums, artists


def _music_jobs(track_ids):
    """{deezer track id: MusicJob} for the tracks that have a job."""
    jobs = {}
    keys = [f'dz:{int(t)}' for t in dict.fromkeys(track_ids)]
    for chunk in _music_chunks(keys):
        for job in MusicJob.query.filter(MusicJob.dedupe_key.in_(chunk)):
            jobs[int(job.dedupe_key[3:])] = job
    return jobs


def _music_resolved(track_ids, jobs=None, strict=False):
    """{deezer track id: library song id} by the track's finished job, else its Deezer id alias."""
    ids = list(dict.fromkeys(int(t) for t in track_ids))
    jobs = _music_jobs(ids) if jobs is None else jobs
    found = {t: jobs[t].song_id for t in ids
             if t in jobs and jobs[t].state in ('done', 'duplicate') and jobs[t].song_id}
    rest = [t for t in ids if t not in found]
    if rest:
        found.update(_music_held(_music_known_tracks(rest, jobs), strict=strict))
    return found


def _music_known_tracks(track_ids, jobs):
    """Track dicts for _music_held from what is known without asking Deezer: the
    job's identity key, else a song request's saved key, else a catalog answer
    or an explicitly versioned legacy title, else the id alone."""
    reqs = {}
    for chunk in _music_chunks(track_ids):
        for row in db.session.query(MusicRequest.dz_id, MusicRequest.title, MusicRequest.artist_dz,
                                    MusicRequest.duration_ms, MusicRequest.norm_key, MusicRequest.state).filter(
                MusicRequest.kind == 'song', MusicRequest.dz_id.in_(chunk)):
            if row.dz_id not in reqs or (row.norm_key and not (reqs[row.dz_id].norm_key or '').startswith('isrc:')):
                reqs[row.dz_id] = row
    tracks = []
    for track_id in track_ids:
        job = jobs.get(track_id)
        row = reqs.get(track_id)
        with _MUSIC_DZ_LOCK:
            seen = _MUSIC_TRACK_KEYS.get(track_id)
        if row and (row.norm_key or '').startswith('isrc:'):
            tracks.append({'id': track_id, 'isrc': row.norm_key[5:]})
        elif job is not None and job.norm_key:
            try:
                payload = json.loads(job.payload)
            except ValueError:
                payload = {}
            tracks.append({'id': track_id, '_key': job.norm_key, 'duration': None,
                           'isrc': payload.get('isrc')})
        elif row and row.norm_key:
            tracks.append({'id': track_id, '_key': row.norm_key, 'duration': (row.duration_ms or 0) // 1000})
        elif seen:
            tracks.append({'id': track_id, '_key': seen[0], 'duration': seen[1], 'isrc': seen[2]})
        # Legacy requests lack album and title_version. Keep explicit approved
        # copies (e.g. remasters), but never infer 'original' from a bare title.
        elif row and row.state == 'approved' and any(tag_version(t) for t in split_title(row.title)[1]):
            tracks.append({'id': track_id, 'title': row.title, 'artist': {'id': row.artist_dz},
                           'duration': (row.duration_ms or 0) // 1000})
        else:
            tracks.append({'id': track_id})
    return tracks


def _music_collapse(tracks, held):
    """One track per recording: Deezer lists a song on its album, deluxe
    editions, remasters and compilations. Tracks with the same identity key
    (main artist, base title, version) and length are one; the highest Deezer
    rank stands for them (ties: the earlier), in the first one's place. Returns
    (tracks, held), held also mapping a kept track to the song of a held copy."""
    groups, by_key = [], {}
    for track in tracks:
        key = _music_track_key(track)
        if key:
            key = (key, (track.get('isrc') or '').upper())
        group = next((g for g in by_key.get(key, ()) if track.get('duration') and g[0].get('duration')
                      and same_length(g[0]['duration'], track['duration'])),
                     None) if key else None
        if group is None:
            group = [track]
            groups.append(group)
            if key:
                by_key.setdefault(key, []).append(group)
        else:
            group.append(track)
    kept, held = [], dict(held)
    for group in groups:
        best = max(group, key=lambda t: t.get('rank') or 0)
        song_id = next((held[t['id']] for t in group if t['id'] in held), None)
        if song_id:
            held[best['id']] = song_id
        kept.append(best)
    return kept, held


def _music_track_state(job, song_id, mine):
    """(state, library song id) of one catalog track: 'ready' when held,
    'adding' while a user asked for it (open job in bucket 0), 'unavailable'
    when its job was skipped as blocked or a request job failed too often, else
    this user's request mark or 'new' (an open discovery job is still 'new':
    adding it raises the job to bucket 0)."""
    if song_id:
        return 'ready', song_id
    if job is not None:
        if job.state in ('done', 'duplicate') and job.song_id:
            return 'ready', job.song_id
        if job.state == 'skipped' and job.error_code == 'blocked':
            return 'unavailable', None
        if job.state in _MUSIC_REQUEST_OPEN and job.bucket == 0:
            return ('unavailable' if (job.attempts or 0) > _MUSIC_REQUEST_ATTEMPTS_MAX else 'adding'), None
    return mine or 'new', None


def _music_user_track_marks(user_id):
    """{deezer track id: 'pending' | 'rejected'} from this user's undecided and turned-down requests."""
    marks = {}
    for state, tracks_json in db.session.query(MusicRequest.state, MusicRequest.tracks_json).filter(
            MusicRequest.user_id == user_id, MusicRequest.state.in_(('pending', 'rejected'))):
        for track_id in _music_json_ids(tracks_json):
            if state == 'pending' or track_id not in marks:
                marks[track_id] = state
    return marks


def _music_requests_progress(reqs):
    """{request id: {state, done, total, song_id, complete}}. done counts the
    tracks the library holds; complete is False while an approved request has a
    track with no open or finished job, or an artist request lost its follow."""
    track_ids = {t for r in reqs for t in _music_json_ids(r.tracks_json)} | {r.dz_id for r in reqs if r.kind == 'song'}
    jobs = _music_jobs(track_ids)
    resolved = _music_resolved(track_ids, jobs)
    follows = set()
    artist_reqs = [r for r in reqs if r.kind == 'artist']
    if artist_reqs:
        follows = {(u, a) for u, a in db.session.query(MusicArtistFollow.user_id, MusicArtistFollow.artist_dz).filter(
            MusicArtistFollow.user_id.in_(sorted({r.user_id for r in artist_reqs})),
            MusicArtistFollow.artist_dz.in_(sorted({r.dz_id for r in artist_reqs})))}
    progress = {}
    for r in reqs:
        tracks = _music_json_ids(r.tracks_json)
        states = [_music_track_state(jobs.get(t), resolved.get(t), None)[0] for t in tracks]
        done = states.count('ready')
        following = (r.user_id, r.dz_id) in follows
        if r.state != 'approved':
            state = r.state
        elif r.kind == 'artist':
            state = 'following' if following else 'new'
        elif done == len(tracks):
            state = 'ready'
        elif all(s in ('ready', 'unavailable') for s in states):
            state = 'unavailable'
        else:
            state = 'adding'
        progress[r.id] = {'state': state, 'done': done, 'total': len(tracks),
                          'song_id': resolved.get(r.dz_id) if r.kind == 'song' else None,
                          'complete': 'new' not in states and (r.kind != 'artist' or following)}
    return progress


def _music_preview_offsets(song_ids):
    """{library song id: preview_offset_ms} where the worker recorded where the
    Deezer preview starts in the track (files.preview_offset_ms, when present)."""
    if not song_ids or not _music_library_available():
        return {}
    conn = _get_music_db()
    try:
        if 'preview_offset_ms' not in _music_lib_columns(conn, 'files'):
            return {}
        offsets = {}
        for chunk in _music_chunks(sorted(set(song_ids))):
            for row in conn.execute(f"SELECT song_id, preview_offset_ms FROM files WHERE preview_offset_ms IS NOT NULL "
                                    f"AND song_id IN ({','.join('?' for _ in chunk)})", chunk):
                offsets[row[0]] = row[1]
        return offsets
    finally:
        conn.close()


# ─── Catalog objects ────────────────────────────────────────────────────────

def _music_song_object(track, state, song_id, library):
    album = track.get('album') or {}
    artist = track.get('artist') or {}
    return {
        'id': f"dz:{track['id']}", 'dz_id': track['id'], 'title': recording_title(track),
        'duration_ms': int(track.get('duration') or 0) * 1000, 'explicit': bool(track.get('explicit_lyrics')),
        'album': {'id': f"dz:{album['id']}", 'name': album.get('title') or ''} if album.get('id') else None,
        'cover_url': _music_cover_proxy_url(album.get('cover_medium')),
        'artists': [{'id': f"dz:{artist['id']}", 'name': artist.get('name') or ''}],
        'state': state, 'song_id': song_id, 'library': library.get(song_id) if song_id else None,
    }


def _music_song_objects(user_id, tracks, held=None):
    """Song objects for Deezer tracks with this user's states; held songs carry their library dict."""
    held = _music_held(tracks) if held is None else held
    jobs = _music_jobs([t['id'] for t in tracks])
    marks = _music_user_track_marks(user_id)
    states = {t['id']: _music_track_state(jobs.get(t['id']), held.get(t['id']), marks.get(t['id'])) for t in tracks}
    library = {s['id']: s for s in _enrich_songs_from_library([sid for _, sid in states.values() if sid])}
    return [_music_song_object(t, *states[t['id']], library) for t in tracks]


def _music_album_objects(user_id, albums, held_albums=(), artist=None):
    """Album objects with this user's state: their request, else 'ready' when the library has the album."""
    ids = [a['id'] for a in albums]
    reqs = {r.dz_id: r for r in MusicRequest.query.filter(
        MusicRequest.user_id == user_id, MusicRequest.kind == 'album', MusicRequest.dz_id.in_(ids))} if ids else {}
    progress = _music_requests_progress([r for r in reqs.values() if r.state == 'approved'])
    result = []
    for album in albums:
        req = reqs.get(album['id'])
        done = progress.get(req.id) if req else None
        if req is not None and req.state == 'pending':
            state = 'pending'
        elif done:
            state = 'ready' if done['state'] == 'ready' else 'adding'
        elif album['id'] in held_albums:
            state = 'ready'
        else:
            state = 'new'
        main = album.get('artist') or artist or {}
        result.append({
            'id': f"dz:{album['id']}", 'dz_id': album['id'], 'name': album.get('title') or '',
            'year': (album.get('release_date') or '')[:4] or None,
            'album_type': album_kind(album.get('record_type'), album.get('title') or ''),
            'cover_url': _music_cover_proxy_url(album.get('cover_medium')),
            'artists': [{'id': f"dz:{main['id']}", 'name': main.get('name') or ''}] if main.get('id') else [],
            'total_tracks': album.get('nb_tracks') or len((album.get('tracks') or {}).get('data') or []),
            'state': state, 'progress': {'done': done['done'], 'total': done['total']} if done else None,
        })
    return result


def _music_artist_objects(user_id, artists, library_ids):
    ids = [a['id'] for a in artists]
    following, pending = set(), set()
    if ids:
        following = {row[0] for row in db.session.query(MusicArtistFollow.artist_dz).filter(
            MusicArtistFollow.user_id == user_id, MusicArtistFollow.artist_dz.in_(ids))}
        pending = {row[0] for row in db.session.query(MusicRequest.dz_id).filter(
            MusicRequest.user_id == user_id, MusicRequest.kind == 'artist', MusicRequest.state == 'pending',
            MusicRequest.dz_id.in_(ids))}
    return [{
        'id': f"dz:{a['id']}", 'dz_id': a['id'], 'name': a.get('name') or '',
        'cover_url': _music_cover_proxy_url(a.get('picture_medium')), 'nb_fan': a.get('nb_fan') or 0,
        'state': 'following' if a['id'] in following else 'pending' if a['id'] in pending else 'new',
        'library_id': library_ids.get(a['id']),
    } for a in artists]


def _music_dz_items(page, ok):
    """Unique items of a Deezer list that pass ok, in order."""
    seen, items = set(), []
    for item in (page or {}).get('data') or []:
        if ok(item) and item['id'] not in seen:
            seen.add(item['id'])
            items.append(item)
    return items


def _music_album_ok(album):
    return isinstance(album, dict) and isinstance(album.get('id'), int)


# ─── Catalog routes ─────────────────────────────────────────────────────────

@app.route('/music/api/catalog/search')
@limiter.limit(music_detail_rate_limit)
@_music_required
def music_api_catalog_search():
    """Songs, albums and artists from Deezer the library does not hold yet."""
    q = (request.args.get('q') or '').strip()
    if not 2 <= len(q) <= 100:
        return jsonify({'error': 'SEARCH MUST BE 2 TO 100 CHARACTERS'}), 400
    user_id = session['logged_in_user_id']
    level = _music_request_level(user_id)
    if level == 'off':
        return jsonify({'level': level, 'songs': [], 'albums': [], 'artists': [], 'degraded': False})
    q = ' '.join(q.lower().split())
    (songs, albums, artists), degraded = _music_dz_parallel([
        (path, {'q': q, 'limit': _MUSIC_DZ_SEARCH_LIMIT}) for path in ('search/track', 'search/album', 'search/artist')])
    tracks = _music_dz_items(songs, _music_track_ok)
    albums = _music_dz_items(albums, _music_album_ok)
    artists = _music_dz_items(artists, _music_album_ok)
    blocked = _music_blocked_artists([t['artist']['id'] for t in tracks] + [a['id'] for a in artists]
                                     + [(a.get('artist') or {}).get('id') for a in albums])
    tracks = [t for t in tracks if t['artist']['id'] not in blocked]
    albums = [a for a in albums if (a.get('artist') or {}).get('id') not in blocked]
    artists = [a for a in artists if a['id'] not in blocked]
    tracks, held = _music_collapse(tracks, _music_held(tracks))
    tracks = [t for t in tracks if t['id'] not in held][:_MUSIC_CATALOG_SONGS]
    held_albums, library_artists = _music_library_dz(albums, [a['id'] for a in artists])
    albums = [a for a in albums if a['id'] not in held_albums][:_MUSIC_CATALOG_ALBUMS]
    artists = [a for a in artists if a['id'] not in library_artists][:_MUSIC_CATALOG_ARTISTS]
    return jsonify({
        'level': level,
        'songs': _music_song_objects(user_id, tracks, held={}),
        'albums': _music_album_objects(user_id, albums),
        'artists': _music_artist_objects(user_id, artists, {}),
        'degraded': degraded,
    })


@app.route('/music/api/catalog/artist/<int:dz_id>')
@limiter.limit(music_detail_rate_limit)
@_music_required
def music_api_catalog_artist(dz_id):
    """A Deezer artist: their top 10 (held songs come back 'ready') and albums."""
    user_id = session['logged_in_user_id']
    level = _music_request_level(user_id)
    if level == 'off':
        return jsonify({'error': 'THE CATALOG IS OFF'}), 403
    (artist, top, albums), degraded = _music_dz_parallel([
        (f'artist/{dz_id}', {}), (f'artist/{dz_id}/top', {'limit': _MUSIC_CATALOG_TOP_FETCH}),
        (f'artist/{dz_id}/albums', {'limit': _MUSIC_CATALOG_ARTIST_ALBUMS})])
    if not _music_album_ok(artist):
        return (jsonify({'error': 'THE CATALOG IS NOT ANSWERING. TRY AGAIN SOON.'}), 503) if degraded \
            else (jsonify({'error': 'ARTIST NOT FOUND'}), 404)
    tracks = _music_dz_items(top, _music_track_ok)
    blocked = _music_blocked_artists([dz_id] + [t['artist']['id'] for t in tracks])
    if dz_id in blocked:
        return jsonify({'error': 'ARTIST NOT FOUND'}), 404
    tracks, held = _music_collapse([t for t in tracks if t['artist']['id'] not in blocked], _music_held(tracks))
    tracks = tracks[:_MUSIC_CATALOG_TOP]
    albums = _music_dz_items(albums, _music_album_ok)
    held_albums, library_artists = _music_library_dz(albums, [dz_id])
    return jsonify({
        'level': level,
        'artist': _music_artist_objects(user_id, [artist], library_artists)[0],
        'top': _music_song_objects(user_id, tracks, held),
        'albums': _music_album_objects(user_id, albums, held_albums, artist=artist),
        'degraded': degraded,
    })


@app.route('/music/api/catalog/album/<int:dz_id>')
@limiter.limit(music_detail_rate_limit)
@_music_required
def music_api_catalog_album(dz_id):
    """A Deezer album with its tracks (held songs come back 'ready')."""
    user_id = session['logged_in_user_id']
    level = _music_request_level(user_id)
    if level == 'off':
        return jsonify({'error': 'THE CATALOG IS OFF'}), 403
    try:
        album = _music_dz_album(dz_id)
    except _MusicCatalogDown:
        return jsonify({'error': 'THE CATALOG IS NOT ANSWERING. TRY AGAIN SOON.'}), 503
    if album is None or (album.get('artist') or {}).get('id') in _music_blocked_artists([(album.get('artist') or {}).get('id')]):
        return jsonify({'error': 'ALBUM NOT FOUND'}), 404
    tracks = album['tracks']['data']
    blocked = _music_blocked_artists(t['artist']['id'] for t in tracks)
    songs = _music_song_objects(user_id, [t for t in tracks if t['artist']['id'] not in blocked])
    item = _music_album_objects(user_id, [album])[0]
    if songs and all(t['state'] == 'ready' for t in songs):
        item['state'] = 'ready'
    elif item['state'] == 'ready':
        item['state'] = 'new'
    return jsonify({'level': level, 'album': item, 'tracks': songs})


# ─── Adding ─────────────────────────────────────────────────────────────────

def _music_request_resolve(kind, dz_id, wait=0.0):
    """(MusicRequest fields, tracks to queue) from Deezer, or None when Deezer has
    no such item. Only each track's main artist is used, never featured ones; an
    artist's top 10 keeps the tracks where they are the main artist. Raises
    _MusicCatalogDown."""
    if kind == 'song':
        track = _music_dz(f'track/{dz_id}', wait=wait)
        if not _music_track_ok(track):
            return None
        artist, album = track['artist'], track.get('album') or {}
        fields = {'title': recording_title(track), 'subtitle': artist.get('name'), 'cover_url': album.get('cover_medium'),
                  'artist_dz': artist['id'], 'duration_ms': int(track.get('duration') or 0) * 1000}
        return fields, [track]
    if kind == 'album':
        album = _music_dz_album(dz_id, wait=wait)
        artist = (album or {}).get('artist') or {}
        if not album or not isinstance(artist.get('id'), int):
            return None
        fields = {'title': album.get('title'), 'subtitle': artist.get('name'), 'cover_url': album.get('cover_medium'),
                  'artist_dz': artist['id'], 'duration_ms': int(album.get('duration') or 0) * 1000}
        return fields, album['tracks']['data']
    artist = _music_dz(f'artist/{dz_id}', wait=wait)
    if not _music_album_ok(artist):
        return None
    top = _music_dz(f'artist/{dz_id}/top', wait=wait, limit=_MUSIC_CATALOG_TOP)
    tracks = _music_collapse([t for t in _music_dz_items(top, _music_track_ok) if t['artist']['id'] == artist['id']], {})[0]
    fields = {'title': artist.get('name'), 'subtitle': None, 'cover_url': artist.get('picture_medium'),
              'artist_dz': artist['id'], 'duration_ms': None}
    return fields, tracks[:_MUSIC_CATALOG_TOP]


def _music_request_fields(req, fields, tracks):
    req.title = (fields['title'] or 'Unknown')[:300]
    req.subtitle = (fields['subtitle'] or '')[:300] or None
    req.cover_url = fields['cover_url'] if _music_cdn_url(fields['cover_url'], _MUSIC_COVER_HOSTS) else None
    req.artist_dz = fields['artist_dz']
    req.duration_ms = fields['duration_ms']
    req.norm_key = _music_track_key(tracks[0]) if req.kind == 'song' else None
    if req.kind == 'song' and tracks[0].get('isrc'):
        # Pending requests have no job payload. Keep their strongest evidence
        # through cache eviction instead of falling back to a title match.
        req.norm_key = 'isrc:' + tracks[0]['isrc'].upper()[:180]
    req.tracks_json = json.dumps([t['id'] for t in tracks])


def _music_open_request_jobs(user_id, exclude):
    """Open bucket-0 jobs of the tracks this user's approved requests asked for."""
    keys = set()
    for (tracks_json,) in db.session.query(MusicRequest.tracks_json).filter(
            MusicRequest.user_id == user_id, MusicRequest.state == 'approved'):
        keys.update(f'dz:{t}' for t in _music_json_ids(tracks_json) if t not in exclude)
    count = 0
    for chunk in _music_chunks(sorted(keys)):
        count += MusicJob.query.filter(MusicJob.dedupe_key.in_(chunk), MusicJob.state.in_(_MUSIC_REQUEST_OPEN),
                                       MusicJob.bucket == 0).count()
    return count


def _music_mark_request_job(job):
    payload = json.loads(job.payload)
    payload.update(reason=0, req=True)
    job.payload = json.dumps(payload)


def _music_insert_job(track, score, now, held_song=None):
    """(job, created) for a track's new request job. When a concurrent request
    inserted the same key first, that job is returned. held_song: the library
    already holds the track (ISRC or identity key); the job is recorded as a
    finished duplicate of it, so later reads by id find it."""
    from sqlalchemy.exc import IntegrityError as _IntegrityError
    artist, album = track['artist'], track.get('album') or {}
    title = recording_title(track)
    version = classify(title, track.get('title_version') or '', album.get('title') or '')
    payload = {'track_id': track['id'], 'title': title, 'artist': artist.get('name'), 'artist_dz': artist['id'],
               'album_id': album.get('id'), 'album_title': album.get('title'), 'duration': track.get('duration') or 0,
               'explicit': bool(track.get('explicit_lyrics')), 'version': version, 'rank': track.get('rank') or 0,
               'reason': 0, 'req': True}
    if track.get('isrc'):
        payload['isrc'] = track['isrc'].upper()
    key = f"dz:{track['id']}"
    savepoint = db.session.begin_nested()
    try:
        job = MusicJob(kind='acquire', dedupe_key=key, norm_key=song_norm_key(artist['id'], title, version),
                       artist_dz=artist['id'], src_dz=artist['id'], payload=json.dumps(payload), bucket=0,
                       priority=score, state='duplicate' if held_song else 'ready', song_id=held_song,
                       error_code='have' if held_song else None, created_at=now, updated_at=now)
        db.session.add(job)
        db.session.flush()
        savepoint.commit()
        return job, True
    except _IntegrityError:
        savepoint.rollback()
        job = MusicJob.query.filter_by(dedupe_key=key).with_for_update().populate_existing().first()
        if job is None:
            raise
        return job, False


def _music_raise_job(job, score, now):
    """Bring an existing job to the front of the queue; returns the track state."""
    if job.state in ('done', 'duplicate'):
        return 'ready' if job.song_id else 'unavailable'
    if job.state in _MUSIC_REQUEST_OPEN:
        job.priority = max(job.priority or 0.0, score) if job.bucket == 0 else score
        job.bucket = 0
        if job.state == 'ready' and (job.attempts or 0) <= _MUSIC_REQUEST_ATTEMPTS_MAX:
            job.run_after = None
    elif job.state == 'skipped' and job.error_code != 'blocked':
        job.state, job.error_code, job.run_after, job.bucket, job.priority = 'ready', None, None, 0, score
    else:
        return 'unavailable'
    _music_mark_request_job(job)
    job.updated_at = now
    return 'unavailable' if (job.attempts or 0) > _MUSIC_REQUEST_ATTEMPTS_MAX else 'adding'


def _music_queue_tracks(user_id, tracks, base):
    """Queue tracks for a user at bucket 0, in order. Returns {track id: (state,
    library song id)}; held tracks are 'ready' and get no job. Caller commits."""
    if not tracks:
        return {}
    ids = [t['id'] for t in tracks]
    held = _music_held(tracks, strict=True)
    blocked = _music_blocked_artists(t['artist']['id'] for t in tracks)
    jobs = _music_jobs(ids)
    others = dict(db.session.query(MusicRequest.dz_id, db.func.count(db.distinct(MusicRequest.user_id))).filter(
        MusicRequest.kind == 'song', MusicRequest.dz_id.in_(ids), MusicRequest.user_id != user_id,
        MusicRequest.state == 'approved').group_by(MusicRequest.dz_id).all())
    open_jobs = _music_open_request_jobs(user_id, set(ids))
    now = datetime.now(timezone.utc)
    states = {}
    for track in tracks:
        track_id = track['id']
        if track_id in held:
            if track_id not in jobs:
                _music_insert_job(track, 0.0, now, held_song=held[track_id])
            states[track_id] = ('ready', held[track_id])
            continue
        if track['artist']['id'] in blocked:
            states[track_id] = ('unavailable', None)
            continue
        score = base + 1e9 * min(others.get(track_id, 0), 5) - 1e8 * min(open_jobs, 9999) + (track.get('rank') or 0)
        job = jobs.get(track_id)
        if job is None:
            job, created = _music_insert_job(track, score, now)
            if created:
                open_jobs += 1
                states[track_id] = ('adding', None)
                continue
        state = _music_raise_job(job, score, now)
        if state == 'adding':
            open_jobs += 1
        states[track_id] = (state, job.song_id if state == 'ready' else None)
    return states


def _music_follow(user_id, artist_dz, name):
    from sqlalchemy.exc import IntegrityError as _IntegrityError
    if MusicArtistFollow.query.filter_by(user_id=user_id, artist_dz=artist_dz).first():
        return
    savepoint = db.session.begin_nested()
    try:
        db.session.add(MusicArtistFollow(user_id=user_id, artist_dz=artist_dz, name=(name or 'Unknown')[:300],
                                         created_at=datetime.now(timezone.utc)))
        db.session.flush()
        savepoint.commit()
    except _IntegrityError:
        savepoint.rollback()  # a concurrent request followed first


def _music_request_queue(req, tracks):
    """The add path of an approved request (the user's own add, or an admin's
    approval): an artist is followed, the tracks are queued. Returns (state,
    library song id) for the reply. Caller commits."""
    if req.kind == 'artist':
        _music_follow(req.user_id, req.artist_dz, req.title)
    if req.kind != 'song':
        base = _MUSIC_REQUEST_BASE_BULK
    else:
        base = _MUSIC_REQUEST_BASE_PLAY if req.source == 'play' else _MUSIC_REQUEST_BASE_SONG
    states = _music_queue_tracks(req.user_id, tracks, base)
    if req.kind == 'artist':
        return 'following', None
    if req.kind == 'song':
        return states.get(req.dz_id, ('unavailable', None))
    return ('ready' if states and all(s == 'ready' for s, _ in states.values()) else 'adding'), None


def _music_request_reply(req, state, song_id=None):
    reply = {'request_id': req.id, 'state': state, 'tracks': _music_json_ids(req.tracks_json)}
    if song_id:
        reply['song_id'] = song_id
    return reply


def _music_request_submit(user_id, kind, dz_id, source, level):
    """Add or request one catalog item for a user at level ('request' | 'add').
    Idempotent. Returns (reply or {'error'}, HTTP status); raises _MusicCatalogDown."""
    from sqlalchemy.exc import IntegrityError as _IntegrityError
    req = MusicRequest.query.filter_by(user_id=user_id, kind=kind, dz_id=dz_id).first()
    if req is not None:
        if (req.state == 'pending' and level == 'request') or (req.state == 'rejected' and level != 'add'):
            return _music_request_reply(req, req.state), 200
        if req.state == 'approved':
            progress = _music_requests_progress([req])[req.id]
            if progress['complete'] and not (kind == 'album' and level == 'add' and progress['state'] == 'ready'):
                return _music_request_reply(req, progress['state'], progress['song_id']), 200
    elif _music_over_daily_limit(user_id, kind):
        return {'error': 'DAILY LIMIT REACHED. TRY AGAIN TOMORROW.'}, 429
    resolved = _music_request_resolve(kind, dz_id)
    if resolved is None:
        return {'error': 'NOT FOUND IN THE CATALOG'}, 404
    fields, tracks = resolved
    blocked_job = kind == 'song' and _music_jobs([dz_id]).get(dz_id)
    if _music_blocked_artists([fields['artist_dz']]) or \
            (blocked_job and blocked_job.state == 'skipped' and blocked_job.error_code == 'blocked'):
        return {'error': 'NOT AVAILABLE'}, 409
    if req is None:
        # Serialize new requests only after catalog I/O; the user row exists
        # even for the first request of the UTC day. Repeats remain free.
        owner = User.query.filter_by(id=user_id)
        if db.engine.dialect.name == 'sqlite':
            owner.update({User.id: User.id}, synchronize_session=False)
        else:
            owner.with_for_update().one()
        concurrent = MusicRequest.query.filter_by(user_id=user_id, kind=kind, dz_id=dz_id).with_for_update().first()
        if concurrent is not None:
            return _music_request_reply(concurrent, concurrent.state), 200
        if _music_over_daily_limit(user_id, kind, lock=True):
            return {'error': 'DAILY LIMIT REACHED. TRY AGAIN TOMORROW.'}, 429
    now = datetime.now(timezone.utc)
    if req is None:
        savepoint = db.session.begin_nested()
        try:
            req = MusicRequest(user_id=user_id, kind=kind, dz_id=dz_id, source=source, created_at=now, title='')
            _music_request_fields(req, fields, tracks)
            req.state = 'pending' if level == 'request' else 'approved'
            db.session.add(req)
            db.session.flush()
            savepoint.commit()
        except _IntegrityError:
            savepoint.rollback()  # the same add arrived twice at once: the first one does the work
            req = MusicRequest.query.filter_by(user_id=user_id, kind=kind, dz_id=dz_id).populate_existing().first()
            if req is None:
                raise
            return _music_request_reply(req, req.state), 200
    else:
        _music_request_fields(req, fields, tracks)
        req.state = 'approved'
    if req.state == 'pending':
        db.session.commit()
        print(f'[MUSIC] User {user_id} requested {kind} dz:{dz_id} ({len(tracks)} tracks), waiting for an admin')
        return _music_request_reply(req, 'pending'), 200
    req.decided_at = req.decided_at or now
    state, song_id = _music_request_queue(req, tracks)
    db.session.commit()
    print(f'[MUSIC] User {user_id} added {kind} dz:{dz_id} ({len(tracks)} tracks, {state})')
    return _music_request_reply(req, state, song_id), 200


def _music_request_approve(req, admin_id, note, wait):
    """Approve a pending request: exactly the add path for its requester. A
    request Deezer no longer has, or of a blocked artist, is turned down
    instead. Caller commits; raises _MusicCatalogDown."""
    now = datetime.now(timezone.utc)
    resolved = _music_request_resolve(req.kind, req.dz_id, wait=wait)
    req.decided_at, req.decided_by = now, admin_id
    if resolved is None or _music_blocked_artists([resolved[0]['artist_dz']]):
        req.state, req.note = 'rejected', 'Not available'
        return 'rejected'
    _music_request_fields(req, *resolved)
    req.state, req.note = 'approved', note
    _music_request_queue(req, resolved[1])
    return 'approved'


def _music_save_request(user_id, dz_id, source):
    """Before a like or playlist add of a catalog song: make sure it is
    requested. Returns an error response, or None to go on."""
    level = _music_request_level(user_id)
    if level == 'off':
        return jsonify({'error': 'ADDING FROM THE CATALOG IS OFF'}), 403
    try:
        reply, status = _music_request_submit(user_id, 'song', dz_id, source, level)
    except _MusicCatalogDown:
        db.session.rollback()
        return jsonify({'error': 'THE CATALOG IS NOT ANSWERING. TRY AGAIN SOON.'}), 503
    return (jsonify(reply), status) if status != 200 else None


@app.route('/music/api/requests', methods=['POST'])
@limiter.limit(music_api_rate_limit)
@_music_required
def music_api_request_add():
    """{kind: song|album|artist, dz_id, source} -> {request_id, state, song_id?, tracks}."""
    data = _json_object_body()
    kind, dz_id, source = data.get('kind'), data.get('dz_id'), data.get('source', 'search')
    if kind not in _MUSIC_REQUEST_KINDS or source not in _MUSIC_REQUEST_SOURCES or isinstance(dz_id, bool) \
            or not isinstance(dz_id, int) or not 0 < dz_id < 2 ** 53:
        return jsonify({'error': 'INVALID REQUEST'}), 400
    user_id = session['logged_in_user_id']
    level = _music_request_level(user_id)
    if level == 'off':
        return jsonify({'error': 'ADDING FROM THE CATALOG IS OFF'}), 403
    try:
        reply, status = _music_request_submit(user_id, kind, dz_id, source, level)
    except _MusicCatalogDown:
        db.session.rollback()
        return jsonify({'error': 'THE CATALOG IS NOT ANSWERING. TRY AGAIN SOON.'}), 503
    return jsonify(reply), status


@app.route('/music/api/requests/status', methods=['POST'])
@limiter.limit(music_api_rate_limit)
@_music_required
def music_api_request_status():
    """{songs: ['dz:N', ...], requests: [ids]} -> states of catalog songs and of
    this user's requests. Also rewrites this user's likes and playlist rows of
    songs that became ready."""
    data = _json_object_body()
    songs, request_ids = data.get('songs', []), data.get('requests', [])
    if not isinstance(songs, list) or not isinstance(request_ids, list) \
            or len(songs) > _MUSIC_REQUEST_STATUS_SONGS or len(request_ids) > _MUSIC_REQUEST_STATUS_REQUESTS:
        return jsonify({'error': 'INVALID REQUEST'}), 400
    user_id = session['logged_in_user_id']
    ids = {}
    for song_id in songs:
        dz_id = _music_dz_id(song_id)
        if dz_id is not None:
            ids[dz_id] = song_id
    jobs = _music_jobs(ids)
    resolved = _music_resolved(ids, jobs)
    marks = _music_user_track_marks(user_id)
    states = {dz_id: _music_track_state(jobs.get(dz_id), resolved.get(dz_id), marks.get(dz_id)) for dz_id in ids}
    # Before answering: a song reported ready makes the page reload its liked /
    # playlist view, which must then show the library id.
    _music_promote_dz_rows_polled(user_id, any(state == 'ready' for state, _ in states.values()))
    held = [sid for _, sid in states.values() if sid]
    library = {s['id']: s for s in _enrich_songs_from_library(held)}
    offsets = _music_preview_offsets(held)
    song_states = {}
    for dz_id, song_id in ids.items():
        state, sid = states[dz_id]
        entry = {'state': state}
        if sid:
            entry.update(song_id=sid, library=library.get(sid))
            if sid in offsets:
                entry['preview_offset_ms'] = offsets[sid]
        song_states[song_id] = entry
    wanted = [i for i in request_ids if isinstance(i, int) and not isinstance(i, bool)]
    reqs = MusicRequest.query.filter(MusicRequest.user_id == user_id, MusicRequest.id.in_(wanted)).all() if wanted else []
    progress = _music_requests_progress(reqs)
    return jsonify({'songs': song_states,
                    'requests': {str(r.id): {k: progress[r.id][k] for k in ('state', 'done', 'total')} for r in reqs}})


@app.route('/music/api/follows')
@limiter.limit(music_api_rate_limit)
@_music_required
def music_api_follows():
    """Artists this user added: [{id, dz_id, name, cover_url}], newest first."""
    return jsonify(_music_follows_payload(session['logged_in_user_id']))


@app.route('/music/api/follows/<int:artist_dz>', methods=['DELETE'])
@limiter.limit(music_api_rate_limit)
@_music_required
def music_api_unfollow(artist_dz):
    """Stop following an artist; their songs stay. The worker drops the artist's
    floor once nobody follows or requested them."""
    user_id = session['logged_in_user_id']
    if MusicArtistFollow.query.filter_by(user_id=user_id, artist_dz=artist_dz).delete(synchronize_session=False):
        db.session.commit()
        print(f'[MUSIC] User {user_id} unfollowed artist dz:{artist_dz}')
    return jsonify({'following': False})


# ─── Cover and preview proxies ──────────────────────────────────────────────

def _music_proxy_cached(cache, key, value=None, limit=0):
    """Read (value None) or store one LRU entry."""
    with _MUSIC_PROXY_LOCK:
        if value is None:
            value = cache.get(key)
            if value is not None:
                cache.move_to_end(key)
            return value
        cache[key] = value
        cache.move_to_end(key)
        while len(cache) > limit:
            cache.popitem(last=False)
        return value


def _music_private(resp):
    resp.cache_control.public = False
    resp.cache_control.private = True
    return resp


@app.route('/music/catalog/cover')
@limiter.limit(music_cover_rate_limit)
@_music_required
def music_catalog_cover():
    """A catalog cover from Deezer's image CDN (?u=), for img-src 'self'. Only
    _MUSIC_COVER_HOSTS are fetched."""
    url = request.args.get('u') or ''
    if not _music_cdn_url(url, _MUSIC_COVER_HOSTS):
        return jsonify({'error': 'INVALID COVER'}), 400
    entry = _music_proxy_cached(_MUSIC_COVER_PROXY_CACHE, url)
    if entry is None:
        try:
            data, content_type = _music_fetch(url, _MUSIC_PROXY_MAX_BYTES)
        except Exception as e:
            print(f'[MUSIC] Catalog cover failed: {type(e).__name__}: {e}')
            return jsonify({'error': 'COVER NOT AVAILABLE'}), 502
        content_type = content_type.split(';')[0].strip().lower()
        if content_type not in _MUSIC_COVER_TYPES:
            return jsonify({'error': 'COVER NOT AVAILABLE'}), 502
        entry = _music_proxy_cached(_MUSIC_COVER_PROXY_CACHE, url, (data, content_type), _MUSIC_COVER_PROXY_ENTRIES)
    return _music_private(send_file(io.BytesIO(entry[0]), mimetype=entry[1], max_age=86400))


@app.route('/music/catalog/preview/<int:dz_id>')
@limiter.limit(music_stream_rate_limit)
@_music_required
def music_catalog_preview(dz_id):
    """The 30 s Deezer preview of a catalog track (media-src 'self'). The
    preview URL expires, so it is read fresh from Deezer; the audio is cached briefly."""
    if _music_request_level(session['logged_in_user_id']) == 'off':
        return jsonify({'error': 'THE CATALOG IS OFF'}), 403
    entry = _music_proxy_cached(_MUSIC_PREVIEW_CACHE, dz_id)
    data = entry[1] if entry is not None and entry[0] > time.monotonic() else None
    if data is None:
        try:
            track = _music_dz(f'track/{dz_id}', cache=False)
        except _MusicCatalogDown:
            return jsonify({'error': 'THE CATALOG IS NOT ANSWERING. TRY AGAIN SOON.'}), 503
        url = (track or {}).get('preview')
        if not _music_cdn_url(url):
            return jsonify({'error': 'NO PREVIEW'}), 404
        try:
            data, content_type = _music_fetch(url, _MUSIC_PROXY_MAX_BYTES)
        except Exception as e:
            print(f'[MUSIC] Catalog preview dz:{dz_id} failed: {type(e).__name__}: {e}')
            return jsonify({'error': 'NO PREVIEW'}), 502
        if not content_type.lower().startswith('audio/'):
            return jsonify({'error': 'NO PREVIEW'}), 502
        _music_proxy_cached(_MUSIC_PREVIEW_CACHE, dz_id, (time.monotonic() + _MUSIC_PREVIEW_TTL, data),
                            _MUSIC_PREVIEW_ENTRIES)
    return _music_private(send_file(io.BytesIO(data), mimetype='audio/mpeg', conditional=True,
                                    max_age=_MUSIC_PREVIEW_TTL))


# ─── Catalog ids in likes and playlists ─────────────────────────────────────

def _music_promote_dz_rows(user_id=None):
    """Rewrite likes and playlist rows holding a 'dz:<id>' catalog id to the
    library id once the song is published, then apply the like / playlist-add
    taste signal. A row whose library id is already there is dropped instead.
    user_id None: every user (the cleanup tick). Returns rows changed."""
    from sqlalchemy.exc import IntegrityError as _IntegrityError
    likes = MusicLike.query.filter(MusicLike.song_id.like('dz:%'))
    entries = db.session.query(MusicPlaylistSong, MusicPlaylist.user_id, MusicPlaylist.exclude_taste).join(
        MusicPlaylist, MusicPlaylist.id == MusicPlaylistSong.playlist_id).filter(MusicPlaylistSong.song_id.like('dz:%'))
    if user_id is not None:
        likes = likes.filter(MusicLike.user_id == user_id)
        entries = entries.filter(MusicPlaylist.user_id == user_id)
    # Independent keyset cursors: a full page of unresolved placeholders
    # must not starve later rows. Wrap each list at its own end.
    with _MUSIC_DZ_LOCK:
        like_id, entry_id = _MUSIC_PROMOTE_CURSORS.get(user_id, (0, 0))
    likes = likes.filter(MusicLike.id > like_id).order_by(MusicLike.id).limit(_MUSIC_PROMOTE_BATCH).all()
    entries = entries.filter(MusicPlaylistSong.id > entry_id).order_by(MusicPlaylistSong.id).limit(_MUSIC_PROMOTE_BATCH).all()
    with _MUSIC_DZ_LOCK:
        _MUSIC_PROMOTE_CURSORS[user_id] = (likes[-1].id if len(likes) == _MUSIC_PROMOTE_BATCH else 0,
                                           entries[-1][0].id if len(entries) == _MUSIC_PROMOTE_BATCH else 0)
        _MUSIC_PROMOTE_CURSORS.move_to_end(user_id)
        if len(_MUSIC_PROMOTE_CURSORS) > _MUSIC_TRACK_KEYS_MAX:
            _MUSIC_PROMOTE_CURSORS.popitem(last=False)
    dz_ids = {_music_dz_id(row.song_id) for row in likes} | {_music_dz_id(e[0].song_id) for e in entries}
    dz_ids.discard(None)
    resolved = _music_resolved(dz_ids, strict=True) if dz_ids else {}
    if not resolved:
        return 0
    targets = sorted(set(resolved.values()))
    liked = {(u, s) for u, s in db.session.query(MusicLike.user_id, MusicLike.song_id).filter(
        MusicLike.user_id.in_(sorted({row.user_id for row in likes}) or [0]), MusicLike.song_id.in_(targets))}
    listed = {(p, s) for p, s in db.session.query(MusicPlaylistSong.playlist_id, MusicPlaylistSong.song_id).filter(
        MusicPlaylistSong.playlist_id.in_(sorted({e[0].playlist_id for e in entries}) or [0]),
        MusicPlaylistSong.song_id.in_(targets))}
    signals, changed = [], 0
    for row in likes:
        song_id = resolved.get(_music_dz_id(row.song_id))
        if not song_id:
            continue
        changed += 1
        if (row.user_id, song_id) in liked:
            db.session.delete(row)
            continue
        row.song_id = song_id
        liked.add((row.user_id, song_id))
        signals.append((row.user_id, song_id, 'like'))
    for row, owner, excluded in entries:
        song_id = resolved.get(_music_dz_id(row.song_id))
        if not song_id:
            continue
        changed += 1
        if (row.playlist_id, song_id) in listed:
            db.session.delete(row)
            continue
        row.song_id = song_id
        listed.add((row.playlist_id, song_id))
        if not excluded:
            signals.append((owner, song_id, 'playlist_add'))
    try:
        db.session.commit()
    except _IntegrityError as e:
        db.session.rollback()  # a concurrent promotion got there first; the next run settles the rest
        print(f'[MUSIC] Catalog rows not promoted: {type(e).__name__}')
        return 0
    by_owner = {}
    for owner, song_id, signal in signals:
        by_owner.setdefault(owner, []).append((song_id, signal))
    for owner, owner_signals in by_owner.items():
        _music_taste_signals(owner, owner_signals)
    print(f'[MUSIC] Promoted {changed} catalog likes and playlist rows to library songs')
    return changed


def _music_promote_dz_rows_polled(user_id, ready):
    """_music_promote_dz_rows for a status poll: when a polled song is ready,
    else at most every _MUSIC_PROMOTE_POLL_SECONDS per user."""
    ran = _MUSIC_PROMOTE_POLL_AT.get(user_id)
    if not ready and ran is not None and time.monotonic() - ran < _MUSIC_PROMOTE_POLL_SECONDS:
        return 0
    _MUSIC_PROMOTE_POLL_AT[user_id] = time.monotonic()
    return _music_promote_dz_rows(user_id)


def _music_taste_signals(user_id, signals):
    """_music_taste_signal for several (song id, signal) of one user: one
    locking read and one commit. Never raises: it runs after the action committed."""
    try:
        if not get_setting('music_taste_enabled'):
            return
        metas = _music_song_meta([song_id for song_id, _ in signals])
        acc = {}
        for song_id, signal in signals:
            if metas.get(song_id):
                _music_add_targets(acc, song_id, metas[song_id], *_MUSIC_TASTE_SIGNALS[signal])
        if acc:
            _music_commit_taste(user_id, acc)
    except Exception as e:
        db.session.rollback()
        print(f'[MUSIC] Taste signals failed for user {user_id}: {type(e).__name__}: {e}')
