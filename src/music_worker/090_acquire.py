# Acquisition (plan section 11): song card -> identity check -> YouTube Music
# match -> audio-only download -> verification gates -> art, lyrics, genres ->
# publish. A song is published only after every gate passes. User requests
# (bucket 0) publish with the Deezer cover and get the other extras after.

from concurrent.futures import ThreadPoolExecutor

ALBUM_MATCH_MIN = 0.85
ALBUM_MATCH_LEAD = 0.10
ALBUM_MATCH_RETRY = timedelta(days=7)
ATV, OMV = 'MUSIC_VIDEO_TYPE_ATV', 'MUSIC_VIDEO_TYPE_OMV'
# A user request (bucket 0) matches its album on YouTube Music while the
# preview is fetched and fingerprinted: other sources, other limiters.
ALIGN_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix='align')


def build_card(payload):
    """Deezer track + album, the song's version and identity key."""
    track = dz_track(payload['track_id'])
    if not track or not track.get('id'):
        raise AcquireError('no_card', 'track is no longer on Deezer')
    if not track.get('isrc'):
        raise AcquireError('no_card', 'track has no ISRC')
    album = dz_album(track['album']['id'])
    if not album:
        raise AcquireError('no_card', 'album is no longer on Deezer')
    main = track['artist']
    artists = [(int(main['id']), main['name'], 'primary')]
    for contributor in track.get('contributors') or []:
        if int(contributor['id']) != int(main['id']):
            role = 'primary' if contributor.get('role') == 'Main' else 'featured'
            artists.append((int(contributor['id']), contributor['name'], role))
    card = dict(track, title=recording_title(track))
    card['isrc'] = track['isrc'].upper()
    card['version'] = classify(track['title'], track.get('title_version', ''), album.get('title', ''))
    card['norm_key'] = song_norm_key(main['id'], card['title'], card['version'])
    card['artists'] = artists
    return card, album


def _matches_track(title, card):
    return classify(title) == card['version'] and identity_tags(title) == identity_tags(recording_title(card))


def _score_album(hit, full, album):
    """Album alignment score (plan 11.2)."""
    dz_tracks = (album.get('tracks') or {}).get('data') or []
    yt_tracks = full.get('tracks') or []
    artist = fold((album.get('artist') or {}).get('name'))
    # Full titles, edition words included: "(Drumless Edition)" must not tie with the original.
    score = 0.30 * SequenceMatcher(None, fold(hit.get('title') or full.get('title', '')), fold(album['title'])).ratio()
    if any(fold(a.get('name')) == artist for a in (full.get('artists') or hit.get('artists') or [])):
        score += 0.20
    if dz_tracks and len(yt_tracks) == len(dz_tracks):
        score += 0.15
    if dz_tracks:
        close = sum(1 for d, y in zip(dz_tracks, yt_tracks)
                    if abs((y.get('duration_seconds') or 0) - (d.get('duration') or 0)) <= DURATION_TOLERANCE_S)
        score += 0.25 * close / len(dz_tracks)
    try:
        if abs(int(full.get('year') or hit.get('year')) - int((album.get('release_date') or '')[:4])) <= 1:
            score += 0.10
    except (TypeError, ValueError):
        pass
    return score


def album_alignment(album):
    """[{videoId, videoType, title, duration}] by Deezer track position, and the
    alignment score; cached per album. Empty list when no album matched."""
    with app.app_context():
        cached = db.session.get(MusicAlbumMatch, int(album['id']))
        if cached and (cached.ytm_browse_id or (now() - cached.matched_at.replace(tzinfo=timezone.utc)) < ALBUM_MATCH_RETRY):
            return json.loads(cached.tracks_json or '[]'), cached.score
    artist = (album.get('artist') or {}).get('name', '')
    hits = [h for h in ytm_search_albums(f'{artist} {split_title(album["title"])[0]}') if h.get('browseId')]
    hits.sort(key=lambda h: similarity(h.get('title', ''), album['title']), reverse=True)
    scored = []
    for hit in hits[:3]:
        full = ytm_get_album(hit['browseId'])
        scored.append((_score_album(hit, full, album), hit['browseId'], full))
    scored.sort(key=lambda s: s[0], reverse=True)
    mapping, best_score, browse_id = [], 0.0, None
    if scored:
        lead = scored[0][0] - (scored[1][0] if len(scored) > 1 else 0.0)
        if scored[0][0] >= ALBUM_MATCH_MIN and lead >= ALBUM_MATCH_LEAD:
            best_score, browse_id, full = scored[0]
            mapping = [{'videoId': t.get('videoId'), 'videoType': t.get('videoType'), 'title': t.get('title'),
                        'duration': t.get('duration_seconds') or 0} for t in full.get('tracks') or []]
    with app.app_context():
        row = db.session.get(MusicAlbumMatch, int(album['id'])) or MusicAlbumMatch(deezer_album_id=int(album['id']))
        row.ytm_browse_id, row.score, row.tracks_json, row.matched_at = browse_id, best_score, json.dumps(mapping), now()
        db.session.merge(row)
        db.session.commit()
    return mapping, best_score


def find_candidate(card, album, deny, alignment=None):
    """(video_id, confidence, strict) for the card's audio, else AcquireError.
    strict: a music-video stream, which must match the duration within 1 s.
    alignment: album_alignment(album) when the caller already has it."""
    duration = card['duration']
    mapping, album_score = alignment if alignment is not None else album_alignment(album)
    positions = [t.get('id') for t in (album.get('tracks') or {}).get('data') or []]
    fallback = None
    if mapping and card['id'] in positions:
        pos = positions.index(card['id'])
        if pos < len(mapping):
            hit = mapping[pos]
            if hit['videoId'] and similarity(hit['title'], card['title']) >= 0.85 \
                    and abs(hit['duration'] - duration) <= DURATION_TOLERANCE_S \
                    and _matches_track(hit['title'], card):
                if hit['videoType'] == ATV and hit['videoId'] not in deny:
                    return hit['videoId'], album_score, False
                if hit['videoType'] == OMV:
                    twin = ytm_counterpart(hit['videoId'])
                    if twin and twin['videoId'] not in deny \
                            and (not twin.get('title') or _matches_track(twin['title'], card)) \
                            and abs((twin.get('duration_seconds') or duration) - duration) <= DURATION_TOLERANCE_S:
                        return twin['videoId'], album_score, False
                    if hit['videoId'] not in deny and abs(hit['duration'] - duration) <= 1:
                        fallback = hit['videoId']
    main_artist = fold(card['artist']['name'])
    for hit in ytm_search_songs(f'{card["artist"]["name"]} {card.get("title_short") or card["title"]}'):
        if hit.get('videoType') != ATV or not hit.get('videoId') or hit['videoId'] in deny:
            continue
        if not any(fold(a.get('name')) == main_artist for a in hit.get('artists') or []):
            continue
        if similarity(hit.get('title', ''), card['title']) < 0.9 \
                or abs((hit.get('duration_seconds') or 0) - duration) > DURATION_TOLERANCE_S \
                or not _matches_track(hit.get('title', ''), card):
            continue
        if 'isExplicit' in hit and bool(hit['isExplicit']) != bool(card.get('explicit_lyrics')):
            continue
        return hit['videoId'], 0.9, False
    # Last resort: the album's music-video stream, held to a 1 s duration match.
    if fallback:
        return fallback, album_score, True
    raise AcquireError('no_ytm_track', f'{card["artist"]["name"]} - {card["title"]}')


def _probe(path):
    result = subprocess.run(['ffprobe', '-v', 'error', '-show_entries',
                             'stream=codec_type,codec_name:format=duration,bit_rate', '-of', 'json', path],
                            capture_output=True, text=True, timeout=120)
    if result.returncode:
        raise AcquireError('decode_failed', result.stderr[-300:])
    return json.loads(result.stdout)


def download_and_verify(card, video_id, preview_fp, confidence, strict, priority=False):
    """Download one audio-only stream and run the gates (plan 11.5). Returns the
    audio dict for lib_publish; the file sits in a private folder under tmp/.
    priority: a user request (next download slot)."""
    work = tempfile.mkdtemp(dir=TMP_DIR)
    try:
        path = ytdlp_download(video_id, work, priority)
        probe = _probe(path)
        streams = probe.get('streams') or []
        audio_streams = [s for s in streams if s.get('codec_type') == 'audio']
        if len(audio_streams) != 1 or any(s.get('codec_type') == 'video' for s in streams):
            raise AcquireError('upload_rejected', f'streams: {[s.get("codec_type") for s in streams]}')
        codec = audio_streams[0].get('codec_name')
        if codec not in ('opus', 'aac'):
            raise AcquireError('upload_rejected', f'codec {codec}')
        duration = float((probe.get('format') or {}).get('duration') or 0)
        # +1 s: Deezer rounds durations down to whole seconds, the file is exact.
        if abs(duration - card['duration']) > (1 if strict else DURATION_TOLERANCE_S) + 1:
            raise AcquireError('duration_mismatch', f'{duration:.1f}s vs {card["duration"]}s')
        full_fp = fingerprint(path)
        ber = offset = None
        if preview_fp is not None:
            ber, offset = best_match(preview_fp, full_fp)
            if FP_MATCH_BER <= ber <= FP_REJECT_BER:
                second = preview_fingerprint(itunes_preview_url(card['artist']['name'], card['title'], card['duration']))
                if second is not None:
                    second_ber = best_ber(second, full_fp)
                    if second_ber < ber:
                        # The offset found is the iTunes preview's; the app plays Deezer's.
                        ber, offset = second_ber, None
            if ber >= FP_MATCH_BER:
                raise AcquireError('fp_mismatch', f'{video_id} BER {ber:.3f}')
        elif confidence < 0.9:
            raise AcquireError('no_preview', 'no store preview and no strong album match')
        ext = 'opus' if codec == 'opus' else 'm4a'
        out = os.path.join(work, f'audio.{ext}')
        remux = ['ffmpeg', '-v', 'error', '-y', '-i', path, '-map', '0:a:0', '-c', 'copy', '-map_metadata', '-1']
        if ext == 'm4a':
            remux += ['-movflags', '+faststart']
        result = subprocess.run(remux + [out], capture_output=True, text=True, timeout=300)
        if result.returncode:
            raise AcquireError('decode_failed', result.stderr[-300:])
        digest = hashlib.sha256()
        with open(out, 'rb') as fp:
            for chunk in iter(lambda: fp.read(1 << 20), b''):
                digest.update(chunk)
        size = os.path.getsize(out)
        return {'path': out, 'work': work, 'ext': ext, 'codec': codec, 'size': size,
                'bitrate': int(float((probe.get('format') or {}).get('bit_rate') or 0)) or int(size * 8 / max(duration, 1)),
                'duration_ms': int(duration * 1000), 'sha256': digest.hexdigest(), 'video_id': video_id,
                'fp_ber': ber, 'confidence': round(confidence * (1 - (ber or 0)), 3),
                'preview_offset_ms': frames_ms(offset) if offset is not None else None}
    except BaseException:
        shutil.rmtree(work, ignore_errors=True)
        raise


def _jpeg(data, size):
    """Re-encode an image as a JPEG no larger than size x size."""
    from io import BytesIO
    from PIL import Image
    with Image.open(BytesIO(data)) as img:
        img = img.convert('RGB')
        img.thumbnail((size, size))
        out = BytesIO()
        img.save(out, 'JPEG', quality=90)
        return out.getvalue()


def _image(urls):
    for source, url in urls:
        if not url:
            continue
        try:
            return _jpeg(fetch_bytes(source, url), 1200)
        except Exception as e:
            log(f'image from {source} skipped: {str(e)[:200]}')
            continue
    return None


def _itunes_cover_url(album):
    try:
        return itunes_cover_url(album.get('upc'))
    except (SourceError, SourcePaused) as e:
        log(f'iTunes cover lookup skipped: {str(e)[:200]}')
        return None


def gather_extras(card, album, cover=True):
    """Album art, artist images, lyrics and genres (plan section 12). cover:
    look up album art when the album has none.

    Runs after the audio is verified, so every extra is best effort: a failed
    or rate-limited lookup only drops that extra. A SourcePaused is not lost:
    the source's limiter already holds the pause for later calls."""
    cover_image = None
    if cover and not lib_has_cover(album['id']):
        cover_image = _image([('itunes', _itunes_cover_url(album)), ('deezer', album.get('cover_xl'))])
    artist_images = {}
    for dz_id, _name, _role in card['artists']:
        if not lib_has_artist_image(dz_id):
            try:
                info = dz_artist(dz_id) or {}
            except (SourceError, SourcePaused) as e:
                log(f'artist {dz_id} image lookup skipped: {str(e)[:200]}')
                continue
            image = _image([('deezer', info.get('picture_xl'))])
            if image:
                artist_images[dz_id] = image
    lyrics = None
    try:
        found = lrclib_lyrics(card['artist']['name'], card.get('title_short') or card['title'],
                              album.get('title', ''), card['duration'])
        if found and not found[2] and (found[0] or found[1]):
            lyrics = (found[0], found[1])
    except (SourceError, SourcePaused) as e:
        log(f'lyrics lookup skipped: {str(e)[:200]}')
    genres = [g['name'] for g in (album.get('genres') or {}).get('data') or []]
    return {'cover': cover_image, 'artist_images': artist_images, 'lyrics': lyrics, 'genres': genres}


def _extras_after_publish(song_id, card, album, had_cover):
    """A request was published with the Deezer cover only: add the iTunes cover
    (when the album had none before), artist images and lyrics. Never fails
    the job, which is already done."""
    try:
        extras = gather_extras(card, album, cover=False)
        if not had_cover:
            extras['cover'] = _image([('itunes', _itunes_cover_url(album))])
        lib_add_extras(song_id, card, album, extras)
    except Exception as e:
        log(f'song {song_id}: extras after publish skipped: {str(e)[:200]}')


def _finish_published(job_id, song_id):
    """Mark a published song's job done. Retried, and never routed into
    job_retry: the song is in the library, a retry would only end as duplicate."""
    for attempt in range(3):
        try:
            job_finish(job_id, 'done', song_id=song_id)
            return
        except Exception as e:
            log(f'job {job_id}: could not mark done (try {attempt + 1}): {str(e)[:200]}')
            STOP.wait(2 ** attempt)


def acquire(job):
    """Keep the lease alive even during a single long download or decode."""
    finished = threading.Event()

    def renew():
        while not finished.wait(LEASE_SECONDS / 3):
            try:
                if not job_renew(job['id']):
                    return
            except Exception as e:
                log(f'job {job["id"]}: renewal failed: {e}')

    if not job_renew(job['id']):
        return
    heartbeat_thread = threading.Thread(target=renew, daemon=True)
    heartbeat_thread.start()
    try:
        _acquire_leased(job)
    finally:
        finished.set()


def _acquire_leased(job):
    """Run one leased acquire job to an end state, a retry or a park."""
    payload = job['payload']
    deny = set(payload.get('deny') or [])
    video_id = None
    audio = None
    try:
        set_activity('Preparing the next song')
        card, album = build_card(payload)
        set_activity(f'Downloading {card["artist"]["name"]} – {card["title"]}')
        if payload.get('version') in ORIGINAL_VERSIONS and card['version'] not in ORIGINAL_VERSIONS:
            job_finish(job['id'], 'skipped', code='version_mismatch', detail=f'card says {card["version"]}')
            return
        request = job['bucket'] == 0
        alignment = ALIGN_POOL.submit(album_alignment, album) if request else None
        preview_fp = preview_fingerprint(card.get('preview'))
        state, song_id = resolve(card, preview_fp)
        if state != 'new':
            job_finish(job['id'], 'duplicate', song_id=song_id, code=state)
            return
        # Leases are renewed before each long step; a lost one (reaped) ends the job here.
        if not job_renew(job['id']):
            return
        video_id, confidence, strict = find_candidate(card, album, deny, alignment.result() if alignment else None)
        if not job_renew(job['id']):
            return
        audio = download_and_verify(card, video_id, preview_fp, confidence, strict, request)
        if not job_renew(job['id']):
            return
        if request:
            # A user is waiting: publish with the Deezer cover, the rest follows.
            had_cover = lib_has_cover(album['id'])
            extras = {'cover': None if had_cover else _image([('deezer', album.get('cover_xl'))]),
                      'artist_images': {}, 'lyrics': None,
                      'genres': [g['name'] for g in (album.get('genres') or {}).get('data') or []]}
        else:
            extras = gather_extras(card, album)
        if not job_renew(job['id']):
            return
        song_id = lib_publish(card, album, audio, extras)
        _finish_published(job['id'], song_id)
        ber = f'{audio["fp_ber"]:.3f}' if audio['fp_ber'] is not None else 'n/a'
        log(f'added {card["artist"]["name"]} - {card["title"]} (P{job["bucket"]}, {audio["codec"]} '
            f'{audio["bitrate"] // 1000} kbps, BER {ber})')
        if request:
            _extras_after_publish(song_id, card, album, had_cover)
    except SourcePaused as e:
        job_park(job['id'], resume_at(e))
    except Duplicate as e:
        job_finish(job['id'], 'duplicate', song_id=e.song_id, code='have')
    except AcquireError as e:
        if e.code in ('fp_mismatch', 'duration_mismatch', 'upload_rejected') and video_id:
            payload['deny'] = sorted(deny | {video_id})
        job_retry(job['id'], job['attempts'], e.code, e.detail, payload)
    except SourceError as e:
        job_retry(job['id'], job['attempts'], 'source_error', str(e))
    except Exception as e:
        import traceback
        log(f'job {job["id"]} crashed: {traceback.format_exc(limit=5)}')
        job_retry(job['id'], job['attempts'], 'internal', repr(e))
    finally:
        if audio:
            shutil.rmtree(audio['work'], ignore_errors=True)
