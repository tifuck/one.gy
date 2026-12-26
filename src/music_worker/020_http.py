# Rate limits, back-off and daily budgets (plan section 4), and the one HTTP
# helper every source client uses.
#
# An egress is one way out to the internet: this server's own connection
# ('direct') or one of the admin's proxies (MusicProxy). YouTube and most APIs
# limit per IP address, so every egress has its own limiter for every source
# (including its own YouTube daily cap), and each request goes to the egress
# that can serve it soonest. A proxy that fails to connect is paused and the
# others carry on.
from email.utils import parsedate_to_datetime

import requests

from app import fernet, MusicProxy

# Longest any rate-limit pause may last, whatever a server's Retry-After says.
MAX_PAUSE_S = 6 * 3600
# Slowest a back-off may make a source: a quarter of its normal rate.
MAX_SLOW = 4.0
# Failures in a row (network, 5xx) after which a source is paused like a rate
# limit: an outage then parks jobs instead of costing each one an attempt.
SOURCE_TRIP_FAILS = 5


class SourcePaused(Exception):
    """No egress can serve the source now; retry after `until` (epoch seconds)."""
    def __init__(self, source, until):
        super().__init__(f'{source} paused until {datetime.fromtimestamp(until, timezone.utc):%H:%M:%S} UTC')
        self.source = source
        self.until = until


class SourceError(Exception):
    """A request failed for a reason other than rate limiting."""


class Source:
    """Token-spacing limiter with adaptive back-off, for one source on one egress.

    Calls are spaced `interval * slow` seconds apart. A priority caller (a user
    request) takes the next slot ahead of the others waiting. A rate-limit answer
    pauses the source (Retry-After, else 60 s doubling up to 6 h) and halves
    its rate, down to 1/MAX_SLOW; each hour without errors doubles it back."""

    def __init__(self, name, per_second, jitter=0.0, daily_setting=None, budget_key=None):
        self.name = name
        self.budget_key = budget_key
        self.interval = 1.0 / per_second
        self.jitter = jitter
        self.daily_setting = daily_setting
        self.lock = threading.Lock()
        self.turn = threading.Condition(self.lock)
        self.priority_waiting = 0
        self.next_at = 0.0
        self.slow = 1.0
        self.strikes = 0
        self.paused_until = 0.0
        self.clean_since = time.time()
        self.day = None
        self.used = 0
        self.errors = 0
        self.last_error = None
        self.dirty = False
        self.fails = 0

    def _roll_day(self):
        today = now().date()
        if self.day != today:
            self.day, self.used, self.errors, self.dirty = today, 0, 0, True

    def _daily_cap(self):
        # Settings may use the database. Never read them while holding the source lock.
        return setting_int(self.daily_setting) if self.daily_setting else None

    def capped(self):
        cap = self._daily_cap()
        with self.lock:
            self._roll_day()
            return cap is not None and self.used >= cap

    def _check_locked(self, cap):
        self._roll_day()
        if time.time() < self.paused_until:
            raise SourcePaused(self.name, self.paused_until)
        if cap is not None and self.used >= cap:
            tomorrow = datetime.combine(self.day + timedelta(days=1), datetime.min.time(), timezone.utc)
            raise SourcePaused(self.name, tomorrow.timestamp())

    def check(self):
        """Raise SourcePaused while paused or over the daily cap."""
        cap = self._daily_cap()
        with self.lock:
            self._check_locked(cap)

    def wait(self, priority=False):
        with self.turn:
            self.priority_waiting += priority
        try:
            while True:
                cap = self._daily_cap()
                with self.turn:
                    self._check_locked(cap)
                    t = time.time()
                    delay = self.next_at - t
                    if STOP.is_set() or (delay <= 0 and (priority or not self.priority_waiting)):
                        spacing = self.interval * self.slow * (1 + random.uniform(-self.jitter, self.jitter))
                        self.next_at = max(t, self.next_at) + spacing
                        if cap is None or not self.budget_key:
                            self.used += 1
                            self.dirty = True
                            return
                        day = self.day
                        break
                    # Short naps: a stop, a priority caller or a moved next_at is seen quickly.
                    self.turn.wait(min(max(delay, 0.05), 1.0))
            # Never hold a source lock while waiting for a DB transaction.
            reserved, used = _reserve_budget(self.budget_key, day, cap)
            with self.turn:
                if day == self.day:
                    self.used = max(self.used, used)
                    self.dirty = True
            if not reserved:
                tomorrow = datetime.combine(day + timedelta(days=1), datetime.min.time(), timezone.utc)
                raise SourcePaused(self.name, tomorrow.timestamp())
        finally:
            with self.turn:
                self.priority_waiting -= priority
                self.turn.notify_all()

    def ok(self):
        with self.lock:
            t = time.time()
            if self.slow > 1.0 and t - self.clean_since >= 3600:
                self.slow = max(1.0, self.slow / 2)
                self.clean_since = t
            if self.slow == 1.0:
                self.strikes = 0
            self.fails = 0

    def penalize(self, reason, retry_after=None, label=''):
        with self.lock:
            t = time.time()
            self.strikes += 1
            pause = min(retry_after, MAX_PAUSE_S) if retry_after else min(60 * 2 ** (self.strikes - 1), MAX_PAUSE_S)
            self.paused_until = max(self.paused_until, t + pause)
            self.slow = min(self.slow * 2, MAX_SLOW)
            self.clean_since = self.paused_until
            self.errors += 1
            self.last_error = str(reason)[:300]
            self.dirty = True
        log(f'{self.name}{" via " + label if label else ""}: rate limited ({reason}); paused {int(pause)} s, rate x{1 / self.slow:.2f}')
        raise SourcePaused(self.name, self.paused_until)

    def note_error(self, reason):
        with self.lock:
            self.errors += 1
            self.last_error = str(reason)[:300]
            self.dirty = True

    def fail(self, reason, label=''):
        """A failure that may be the source's rather than the request's. From
        SOURCE_TRIP_FAILS in a row on, each one pauses the source (SourcePaused)
        until a success resets the count."""
        with self.lock:
            self.fails += 1
            fails = self.fails
        if fails >= SOURCE_TRIP_FAILS:
            self.penalize(f'{fails} failures in a row, last: {str(reason)[:120]}', label=label)
        self.note_error(reason)


# name: (requests per second, jitter, daily cap setting) for each egress.
SOURCE_SPECS = {
    'deezer': (4, 0.0, None),
    'preview': (2, 0.0, None),
    'listenbrainz': (1, 0.0, None),
    'apple_rss': (0.2, 0.0, None),
    'itunes': (0.25, 0.0, None),
    'lrclib': (1, 0.0, None),
    'ytm': (1 / 3, 0.0, None),
    # About 100 downloads an hour: 150 an hour drew bot checks within a day.
    'youtube': (1 / 36, 0.3, 'music_dl_daily_cap'),
}


class Egress:
    """This server's connection or one proxy, with its own limiters."""

    def __init__(self, key, proxy=None, label='This server'):
        self.key = key
        self.proxy = proxy
        self.label = label
        self.sources = {name: Source(name, *spec, budget_key=self.budget_key(name)) for name, spec in SOURCE_SPECS.items()}
        self.session = requests.Session()
        self.session.headers['User-Agent'] = USER_AGENT
        if proxy:
            self.session.proxies = {'http': proxy, 'https': proxy}
        self.lock = threading.Lock()
        self.paused_until = 0.0
        self.strikes = 0
        self.status = 'new' if proxy else 'ok'
        self.last_error = None
        self.last_ok = None
        # Only a change is written back, so an idle copy of a proxy in another
        # process (a CLI run) never overwrites what the service recorded.
        self.dirty = False
        self._ytm = None

    def budget_key(self, source):
        return source if self.key == 'direct' else f'{source}#{self.key[1:]}'

    def broken(self, reason):
        """The proxy itself failed (connect, auth, tunnel): pause it, 2 min doubling to 1 h."""
        with self.lock:
            self.strikes += 1
            pause = min(120 * 2 ** (self.strikes - 1), 3600)
            self.paused_until = time.time() + pause
            self.status, self.last_error, self.dirty = 'failing', str(reason)[:300], True
        log(f'proxy {self.label} failed ({str(reason)[:160]}); paused {pause} s')

    def worked(self):
        with self.lock:
            self.last_ok = now()
            if self.status != 'ok' or self.strikes:
                self.status, self.strikes, self.last_error, self.dirty = 'ok', 0, None, True

    def ytm(self):
        with self.lock:
            if self._ytm is None:
                from ytmusicapi import YTMusic
                self._ytm = YTMusic(proxies=self.session.proxies or None)
            return self._ytm


EGRESSES = {}
EGRESS_LOCK = threading.Lock()


def egress_refresh():
    """Match the pool to the admin's proxy list and the direct-connection switch."""
    wanted = {}
    if setting_on('music_proxy_direct'):
        wanted['direct'] = (None, 'This server')
    with app.app_context():
        for row in MusicProxy.query.filter_by(enabled=True).order_by(MusicProxy.id.asc()).all():
            try:
                wanted[f'p{row.id}'] = (fernet.decrypt(row.url_enc.encode()).decode(), row.label)
            except Exception:
                log(f'proxy {row.label}: stored URL cannot be decrypted; skipped')
    with EGRESS_LOCK:
        for key in list(EGRESSES):
            if key not in wanted or EGRESSES[key].proxy != wanted[key][0]:
                del EGRESSES[key]
        for key, (proxy, label) in wanted.items():
            if key not in EGRESSES:
                egress = Egress(key, proxy, label)
                load_budgets(egress)
                EGRESSES[key] = egress
    return len(wanted)


def egresses():
    with EGRESS_LOCK:
        return list(EGRESSES.values())


def pick(source):
    """The egress that can serve `source` soonest, or SourcePaused until one can."""
    t = time.time()
    best, best_at, soonest = None, None, None
    for egress in egresses():
        if t < egress.paused_until:
            soonest = min(soonest or egress.paused_until, egress.paused_until)
            continue
        try:
            egress.sources[source].check()
        except SourcePaused as e:
            soonest = min(soonest or e.until, e.until)
            continue
        at = egress.sources[source].next_at
        if best is None or at < best_at:
            best, best_at = egress, at
    if best is None:
        raise SourcePaused(source, soonest or t + 60)
    return best


def _reserve_budget(key, day, cap):
    """Commit the slot before network I/O, including the first concurrent use."""
    with app.app_context():
        table = MusicSourceBudget.__table__
        if db.engine.dialect.name == 'sqlite':
            from sqlalchemy.dialects.sqlite import insert
            seed = insert(table).values(source=key, day=day).on_conflict_do_nothing()
        else:
            from sqlalchemy.dialects.mysql import insert
            seed = insert(table).values(source=key, day=day).on_duplicate_key_update(used=table.c.used)
        db.session.execute(seed)
        budget = MusicSourceBudget.query.filter_by(source=key, day=day)
        n = budget.filter(MusicSourceBudget.used < cap).update(
            {MusicSourceBudget.used: MusicSourceBudget.used + 1, MusicSourceBudget.updated_at: now()},
            synchronize_session=False)
        used = budget.with_entities(MusicSourceBudget.used).scalar()
        db.session.commit()
        return bool(n), used


def load_budgets(egress):
    """Restore an egress's counters and pauses for today after a restart."""
    with app.app_context():
        rows = {r.source: r for r in MusicSourceBudget.query.filter_by(day=now().date()).all()}
    for name, src in egress.sources.items():
        row = rows.get(egress.budget_key(name))
        if row is None:
            continue
        src.day, src.used, src.errors = row.day, row.used, row.errors
        src.slow = min(max(1.0, row.slow or 1.0), MAX_SLOW)
        if row.paused_until:
            src.paused_until = min(row.paused_until.replace(tzinfo=timezone.utc).timestamp(),
                                   time.time() + MAX_PAUSE_S)


def flush_budgets():
    """Persist counters and back-off state per source and egress, and each
    proxy's health and usage for the admin Music tab. A failed commit marks
    everything it carried dirty again, so the next flush retries it."""
    pool = egresses()
    flushed = []
    with app.app_context():
        try:
            for egress in pool:
                used_changed = False
                for name, src in egress.sources.items():
                    with src.lock:
                        if not src.dirty or src.day is None:
                            continue
                        used_changed = True
                        state = dict(used=src.used, errors=src.errors, slow=src.slow, last_error=src.last_error,
                                     paused_until=datetime.fromtimestamp(src.paused_until, timezone.utc)
                                     if src.paused_until > time.time() else None)
                        if src.daily_setting:
                            # Only _reserve_budget owns the shared slot count.
                            del state['used']
                        day = src.day
                        src.dirty = False
                        flushed.append(src)
                    key = egress.budget_key(name)
                    row = MusicSourceBudget.query.filter_by(source=key, day=day).first()
                    if not row:
                        row = MusicSourceBudget(source=key, day=day)
                        db.session.add(row)
                    for field, value in state.items():
                        setattr(row, field, value)
                    row.updated_at = now()
                if egress.proxy and (egress.dirty or used_changed):
                    row = db.session.get(MusicProxy, int(egress.key[1:]))
                    if row is None:
                        continue
                    with egress.lock:
                        egress.dirty = False
                        flushed.append(egress)
                        if egress.status != 'new':
                            row.status, row.last_error = egress.status, egress.last_error
                        row.paused_until = datetime.fromtimestamp(egress.paused_until, timezone.utc) \
                            if egress.paused_until > time.time() else None
                        if egress.last_ok:
                            row.last_ok = egress.last_ok
                    row.day = now().date()
                    row.downloads_today = egress.sources['youtube'].used
                    row.requests_today = sum(s.used for n, s in egress.sources.items() if n != 'youtube')
            db.session.commit()
        except Exception:
            db.session.rollback()
            for obj in flushed:
                with obj.lock:
                    obj.dirty = True
            raise


def _retry_after(value):
    """Seconds from a Retry-After style header (delta-seconds or HTTP-date),
    clamped to MAX_PAUSE_S so a bogus value cannot park a source for days."""
    if value is None:
        return None
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        try:
            when = parsedate_to_datetime(str(value))
            if when.tzinfo is None:
                when = when.replace(tzinfo=timezone.utc)
            seconds = (when - datetime.now(timezone.utc)).total_seconds()
        except (TypeError, ValueError, IndexError, OverflowError):
            return None
    return int(min(max(1, seconds), MAX_PAUSE_S))


def _read_capped(resp, source, max_bytes):
    length = resp.headers.get('Content-Length')
    if length and length.isdigit() and int(length) > max_bytes:
        raise SourceError(f'{source}: download too large ({length} bytes)')
    chunks, total = [], 0
    for chunk in resp.iter_content(64 * 1024):
        total += len(chunk)
        if total > max_bytes:
            raise SourceError(f'{source}: download too large (over {max_bytes} bytes)')
        chunks.append(chunk)
    return b''.join(chunks)


def http_get(source, url, params=None, as_json=True, allow_404=False, timeout=30, max_bytes=None):
    """GET through the best egress for `source`. Returns parsed JSON (or bytes,
    streamed and capped at max_bytes), None for a 404 when allow_404; raises
    SourcePaused when every egress is limited, SourceError otherwise. Proxy
    failures move to another egress."""
    for attempt in range(4):
        egress = pick(source)
        src = egress.sources[source]
        src.wait()
        try:
            resp = egress.session.get(url, params=params, timeout=timeout, stream=not as_json,
                                      headers={'Accept': 'application/json' if as_json else '*/*'})
        except requests.RequestException as e:
            if egress.proxy:
                egress.broken(e)
                continue
            if attempt < 2:
                STOP.wait(2 ** attempt)
                continue
            src.fail(e, egress.label)
            raise SourceError(f'{source}: {e}')
        try:
            if egress.proxy:
                egress.worked()
            remaining = resp.headers.get('X-RateLimit-Remaining')
            if remaining == '0':
                with src.lock:
                    src.next_at = max(src.next_at, time.time() + (_retry_after(resp.headers.get('X-RateLimit-Reset-In')) or 10))
            code = resp.status_code
            if code == 404 and allow_404:
                src.ok()
                return None
            if code in (429, 503):
                try:
                    src.penalize(f'HTTP {code}', _retry_after(resp.headers.get('Retry-After')), egress.label)
                except SourcePaused:
                    continue
            if code >= 500 and attempt < 2:
                STOP.wait(2 ** attempt)
                continue
            if code >= 500:
                src.fail(f'HTTP {code}', egress.label)
                raise SourceError(f'{source}: HTTP {code} for {url[:120]}')
            if code >= 400:
                src.note_error(f'HTTP {code}')
                raise SourceError(f'{source}: HTTP {code} for {url[:120]}')
            src.ok()
            if not as_json:
                return _read_capped(resp, source, max_bytes) if max_bytes else resp.content
            try:
                data = resp.json()
            except ValueError:
                src.note_error('invalid JSON')
                raise SourceError(f'{source}: invalid JSON from {url[:120]}')
            if source == 'deezer' and isinstance(data, dict) and isinstance(data.get('error'), dict):
                error_code = data['error'].get('code')
                if error_code == 4:
                    try:
                        src.penalize('quota exceeded', 5, egress.label)
                    except SourcePaused:
                        continue
                if error_code == 800:
                    return None
                src.note_error(data['error'])
                raise SourceError(f'deezer: {data["error"]}')
            return data
        finally:
            resp.close()
    raise SourcePaused(source, time.time() + 30)
