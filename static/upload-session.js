/* ============================================================================
   upload-session.js — resumable uploads for the Files page and the quick-share
   uploader (window.OneGyUpload). Talks to /upload/limits and /upload/sessions.

   One session sends one file in 64 MiB parts. Each part is read, encrypted and
   hashed on its own (OneGyCrypto.sealFilePart), so a file of any size needs
   memory for a few parts only and nothing is written to disk first.

   Resume: what an interrupted upload needs is kept in IndexedDB until it ends:
   the create request, the upload token and (quick share) the passphrase, sealed
   with a non-extractable key that never leaves this browser. A Files upload
   keeps its file key and name only wrapped by the master key, as the server
   does. The file itself has to be selected again after the page was closed.

   Nonce safety: a part is always encrypted with the same key and nonce, so that
   must never happen to two different contents. Before a part is encrypted, the
   digest of its plaintext is bound to it on disk; whenever the part is needed
   again its bytes have to match, before they get near the key. On resume every
   bound part is checked first. A file that changed, or an upload that cannot be
   checked, gets a new upload with a new key. When a digest cannot be stored the
   record has to go before the upload continues, so nothing unchecked can ever
   be resumed. What is stored is an HMAC of the digest under a random key inside
   the sealed record: it tells nothing about the file and never leaves here.
   ========================================================================== */
;(function () {
  'use strict'

  const PART = OneGyCrypto.CHUNK_SIZE
  const FRAME = 20                       // length prefix + GCM tag
  const HEADER = 17
  const MAX_THUMB = 512 * 1024
  const MAX_PARALLEL = 3                 // parts in memory, over all uploads of the page
  const GIVE_UP_MS = 30 * 60 * 1000      // no success for this long: stop, resume later
  const STALL_MS = 120 * 1000            // a request without any progress
  const POLL_MS = 3000
  const KEEP_MS = 8 * 24 * 3600 * 1000   // no session lives longer than 7 days
  const SPEED_MS = 15 * 1000

  // ---- Errors ----------------------------------------------------------------
  // code: the server's, or cancelled / changed / unsaved / unreadable / network / busy_tab
  function fail (code, message, extra) {
    return Object.assign(new Error(message), { code: code }, extra || {})
  }
  // The upload cannot go on with this session: its local record is useless.
  const DEAD = ['cancelled', 'changed', 'unsaved', 'expired', 'conflict', 'session_mismatch', 'failed', 'file_gone', 'too_large', 'bad_request']
  // Of those, what an upload resumed with a selected file answers with a new one.
  const RESTART = ['changed', 'conflict', 'session_mismatch', 'failed', 'file_gone', 'bad_request']

  // ---- Local records -----------------------------------------------------------
  // uploads: { id, temp, size, at, iv, sealed }; parts: [id, index] -> binding
  let dbPromise = null
  function openDb () {
    if (!dbPromise) {
      dbPromise = new Promise(function (resolve) {
        try {
          const req = indexedDB.open('onegy_uploads', 1)
          req.onupgradeneeded = function () {
            req.result.createObjectStore('keys')
            req.result.createObjectStore('uploads', { keyPath: 'id' })
            req.result.createObjectStore('parts')
          }
          req.onsuccess = function () { resolve(req.result) }
          req.onerror = function () { resolve(null) }
        } catch (e) { resolve(null) }
      })
    }
    return dbPromise
  }
  // Runs fn(stores...) in one transaction; resolves with its request's result
  // once the transaction is on disk.
  async function inDb (stores, mode, fn) {
    const db = await openDb()
    if (!db) throw new Error('no local storage')
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(stores, mode, { durability: 'strict' })
      const req = fn.apply(null, stores.map(function (s) { return tx.objectStore(s) }))
      tx.oncomplete = function () { resolve(req ? req.result : undefined) }
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error('local storage failed')) }
    })
  }
  function partRange (id) { return IDBKeyRange.bound([id, 0], [id, Infinity]) }

  async function sealKey () {
    const fresh = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    // Another tab may have stored one meanwhile: add only when there is none.
    await inDb(['keys'], 'readwrite', function (keys) {
      const get = keys.get('seal')
      get.onsuccess = function () { if (!get.result) keys.put(fresh, 'seal') }
    })
    return inDb(['keys'], 'readonly', function (keys) { return keys.get('seal') })
  }
  async function saveRecord (rec) {
    const iv = OneGyCrypto.randomBytes(12)
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, await sealKey(), new TextEncoder().encode(JSON.stringify(rec.secret)))
    await inDb(['uploads'], 'readwrite', function (up) {
      up.put({ id: rec.id, temp: rec.temp, size: rec.size, at: Date.now(), iv: iv, sealed: sealed })
    })
  }
  // False when the record may still be there.
  async function dropRecord (id) {
    try {
      await inDb(['uploads', 'parts'], 'readwrite', function (up, parts) { up.delete(id); parts.delete(partRange(id)) })
      return true
    } catch (e) { return false }
  }

  // Uploads some tab of this browser is sending right now.
  const active = new Set()
  function lockName (id) { return 'onegy-upload-' + id }
  async function runningIds () {
    const ids = new Set(active)
    try {
      const q = await navigator.locks.query()
      q.held.forEach(function (l) { if (l.name.indexOf(lockName('')) === 0) ids.add(l.name.slice(lockName('').length)) })
    } catch (e) {}
    return ids
  }
  function withLock (id, fn) {
    if (!navigator.locks) return fn()   // active still covers this page
    return navigator.locks.request(lockName(id), { ifAvailable: true }, function (lock) {
      if (!lock) throw fail('busy_tab', 'This upload is running right now, here or in another tab')
      return fn()
    })
  }

  // Who is signed in on a page: the username, '' for nobody. An upload stays
  // with whoever started it, also when the browser signs in or out meanwhile.
  function ownerOf (doc) {
    const el = doc.querySelector('[data-desktop-sync][data-username]')
    return el ? el.getAttribute('data-username') : ''
  }
  function mine (entry) { return entry.secret.owner === ownerOf(document) }

  async function unwrapKey (body, passphrase, masterKey) {
    if (body.mode !== 'e2ee') return null
    return body.file_key_salt
      ? OneGyCrypto.unwrapFileKeyWithPassphrase(body.encrypted_file_key, body.file_key_nonce, body.file_key_salt, passphrase)
      : OneGyCrypto.unwrapFileKeyWithMasterKey(body.encrypted_file_key, body.file_key_nonce, masterKey)
  }

  // The interrupted uploads kept in this browser: the quick shares (temp), or
  // the Files uploads masterKey opens (another account's are left alone).
  async function loadEntries (temp, masterKey) {
    let rows = [], key = null
    try {
      rows = await inDb(['uploads'], 'readonly', function (up) { return up.getAll() })
      if (rows.length) key = await sealKey()
    } catch (e) { return [] }
    const running = await runningIds()
    const out = []
    for (const row of rows) {
      if (running.has(row.id)) continue
      if (Date.now() - row.at > KEEP_MS) { await dropRecord(row.id); continue }
      if (row.temp !== temp) continue
      let secret
      try {
        secret = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: row.iv }, key, row.sealed)))
      } catch (e) { continue }   // A temporary read failure must not lose the only link secret.
      // Another account's: not shown here. One started signed out needs no sign-in.
      if (secret.owner && secret.owner !== ownerOf(document)) continue
      try {
        const fileKey = await unwrapKey(secret.body, secret.passphrase, masterKey)
        const name = secret.name || await OneGyCrypto.decryptFileName(secret.body.encrypted_name, secret.body.name_nonce, fileKey)
        out.push({
          id: row.id, temp: temp, size: row.size, secret: secret, fileKey: fileKey, name: name,
          kind: secret.kind, mode: secret.body.mode, folderId: secret.body.folder_id
        })
      } catch (e) {}
    }
    return out
  }

  // Whether a selection is what entry was sending: 'same', 'changed' (the same
  // file or files with another size or time) or 'other'. source: { name, stamp,
  // paths (of a ZIP), size (when known) }.
  function compare (entry, source) {
    if (entry.name !== source.name || (entry.secret.paths || '') !== (source.paths || '')) return 'other'
    return entry.secret.stamp === source.stamp && (source.size == null || entry.size === source.size) ? 'same' : 'changed'
  }

  // The interrupted upload of this very file to this place, or null.
  async function find (o) {
    const entries = await loadEntries(!!o.temp, o.masterKey)
    return entries.find(function (e) {
      return mine(e) && e.mode === o.mode && String(e.folderId) === String(o.folderId == null ? null : o.folderId) && compare(e, Object.assign({ size: o.source.blob.size }, o.source)) === 'same'
    }) || null
  }

  // What was interrupted, checked with the server: each entry gets sent (bytes
  // stored) and ready (nothing left to send, finishes without the file).
  // Sessions the server no longer has are dropped.
  async function pending (o) {
    const entries = await loadEntries(!!o.temp, o.masterKey)
    const out = []
    for (const entry of entries) {
      if (!entry.secret.session) { await dropRecord(entry.id); continue }   // closed before it began
      try {
        const s = await request('GET', '/upload/sessions/' + entry.secret.session, entry.secret.token)
        if (s.state === 'failed') { await dropRecord(entry.id); continue }
        const got = s.parts_received || []
        entry.sent = got.reduce(function (n, i) { return n + partSize(entry.size, i) }, 0)
        entry.ready = s.state !== 'open' || got.length === s.chunk_count
      } catch (e) {
        if (e.status === 404 || e.status === 410) {
          // Not found also means that somebody else is signed in by now.
          try {
            if (entry.secret.owner) await renewPage(entry.secret.owner)
            await dropRecord(entry.id)
          } catch (e2) {}
          continue
        }
        entry.sent = null; entry.ready = false
      }
      out.push(entry)
    }
    return out
  }

  // Gives up an interrupted upload: frees its space on the server too.
  // Never one that is being sent.
  async function discard (entry) {
    if (active.has(entry.id)) throw fail('busy_tab', 'This upload is running right now')
    return withLock(entry.id, async function () {
      try { await request('DELETE', '/upload/sessions/' + entry.secret.session, entry.secret.token) } catch (e) {
        if (e.code === 'finalizing') throw e
      }
      await dropRecord(entry.id)
    })
  }

  // ---- HTTP --------------------------------------------------------------------
  function errorFrom (status, text, retryAfter) {
    let d = {}
    try { d = JSON.parse(text) || {} } catch (e) {}
    const err = fail(d.code || (status === 404 ? 'not_found' : 'http_' + status), d.error || 'Upload failed (HTTP ' + status + ')', { status: status, data: d })
    // The rate limiter puts a Retry-After on every answer: it means something on these only.
    const wait = [429, 503, 507].indexOf(status) >= 0 ? parseFloat(retryAfter) : NaN
    if (wait >= 0) err.retryAfter = Math.min(wait, 300)
    err.transient = status >= 500 || status === 408 || (status === 429 && d.code !== 'too_many_uploads')
    return err
  }
  function networkError () { return fail('network', 'Connection lost', { transient: true }) }

  // Both /upload and a committed session return the same file payload.
  function validResult (result) {
    const present = function (v) { return typeof v === 'string' && v.trim().length > 0 }
    return !!result && !result.error && result.success !== false && present(result.file_id) &&
      present(result.management_token) && present(result.download_url) &&
      /^(?:https?:\/\/[^/\s]+)?\/(?:f|s)\/[^\s#]+$/.test(result.download_url) &&
      (!result.needs_link_key || present(result.ancestor_share_token))
  }

  async function request (method, url, token, body, signal, csrf) {
    const headers = { 'X-Requested-With': 'XMLHttpRequest', 'X-Upload-Token': token }
    if (body) headers['Content-Type'] = 'application/json'
    if (csrf) headers['X-CSRFToken'] = csrf
    // A request that hangs counts as a lost connection.
    const ac = new AbortController()
    const stop = function () { ac.abort() }
    const timer = setTimeout(stop, STALL_MS)
    if (signal) { if (signal.aborted) stop(); signal.addEventListener('abort', stop) }
    try {
      let r, text
      try {
        r = await fetch(url, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined, signal: ac.signal, cache: 'no-store', credentials: 'same-origin' })
        text = await r.text()
      } catch (e) { throw networkError() }
      if (!r.ok) throw errorFrom(r.status, text, r.headers.get('Retry-After'))
      if (method === 'DELETE') return null
      let data
      try { data = JSON.parse(text) } catch (e) { throw networkError() }
      if (!data || typeof data.session_id !== 'string' || !data.session_id ||
          (url === '/upload/sessions' ? data.upload_id !== body.upload_id : data.session_id !== url.split('/')[3]) ||
          !['open', 'finalizing', 'committed', 'failed'].includes(data.state) ||
          (data.state === 'committed' && !validResult(data.result))) throw networkError()
      return data
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', stop)
    }
  }

  // GET /upload/limits, with the server's preflight answer for one file of
  // `size` when given.
  async function limits (size, mode) {
    const r = await fetch('/upload/limits' + (size == null ? '' : '?size=' + size + '&mode=' + mode), {
      headers: { 'X-Requested-With': 'XMLHttpRequest' }, cache: 'no-store', credentials: 'same-origin'
    })
    if (!r.ok) throw errorFrom(r.status, await r.text())
    return r.json()
  }

  function csrfToken () {
    const m = document.querySelector('meta[name="csrf-token"]')
    return m ? m.getAttribute('content') : ''
  }
  // The page's CSRF token expires after an hour: take a new one from the page,
  // if it is still the page of `owner`.
  async function renewPage (owner) {
    let page
    try {
      const r = await fetch(location.pathname, { cache: 'no-store', credentials: 'same-origin' })
      if (!r.ok) throw networkError()
      page = new DOMParser().parseFromString(await r.text(), 'text/html')
    } catch (e) { throw networkError() }
    if (ownerOf(page) !== owner) {
      throw fail('other_account', owner ? 'This upload belongs to the account "' + owner + '". Sign in to it again to continue' : 'This upload was started without an account. Sign out to continue')
    }
    const next = page.querySelector('meta[name="csrf-token"]')
    if (!next) return
    document.querySelectorAll('meta[name="csrf-token"]').forEach(function (m) { m.setAttribute('content', next.getAttribute('content')) })
    document.querySelectorAll('input[name="csrf_token"]').forEach(function (i) { i.value = next.getAttribute('content') })
  }

  // ---- Parts -------------------------------------------------------------------
  function partCount (size) { return Math.max(1, Math.ceil(size / PART)) }
  function partSize (size, i) { return Math.min(PART, size - i * PART) }

  // One part is read and encrypted at a time; MAX_PARALLEL are held at once.
  function limiter (max) {
    let used = 0
    const queue = []
    return async function (fn) {
      if (used >= max) await new Promise(function (resolve) { queue.push(resolve) })
      else used++
      try { return await fn() } finally { const next = queue.shift(); if (next) next(); else used-- }
    }
  }
  const lowMemory = navigator.deviceMemory && navigator.deviceMemory < 4
  const inMemory = limiter(lowMemory ? 1 : MAX_PARALLEL)
  const sealing = limiter(1)

  // While anything runs, leaving the page asks first. OneGyUpdate.busy()
  // (core.js) counts this guard, so an update reload waits as well.
  function guard (e) { e.preventDefault(); e.returnValue = '' }

  function start (o) {
    const ac = new AbortController()
    const job = {
      size: o.source ? o.source.blob.size : o.entry.size,
      phase: 'starting', got: new Set(), flight: new Map(), bound: new Map(),
      rec: null, saved: false, unsaving: null, session: null, completing: false, samples: [], sent: 0, lastEmit: 0
    }

    function check () { if (ac.signal.aborted) throw fail('cancelled', 'Upload cancelled') }

    // ---- Progress ----
    function emit (phase, extra) {
      const now = performance.now()
      if (phase === job.phase && !extra && now - job.lastEmit < 250) return
      job.phase = phase; job.lastEmit = now
      let loaded = 0
      job.got.forEach(function (i) { loaded += partSize(job.size, i) })
      job.flight.forEach(function (n) { loaded += n })
      while (job.samples.length > 1 && now - job.samples[0][0] > SPEED_MS) job.samples.shift()
      const first = job.samples[0]
      const secs = first ? (now - first[0]) / 1000 : 0
      const speed = phase === 'uploading' && secs >= 1 ? (job.sent - first[1]) / secs : 0
      if (o.onProgress) {
        o.onProgress(Object.assign({
          phase: phase, loaded: loaded, total: job.size, speed: speed,
          eta: speed > 0 ? (job.size - loaded) / speed : null, canCancel: !job.completing
        }, extra || {}))
      }
    }
    function onSent (index, bytes) {
      const before = job.flight.get(index) || 0
      job.flight.set(index, bytes)
      if (!job.samples.length) job.samples.push([performance.now(), job.sent])
      job.sent += Math.max(0, bytes - before)
      const last = job.samples[job.samples.length - 1]
      if (performance.now() - last[0] >= 500) job.samples.push([performance.now(), job.sent])
      emit('uploading')
    }

    // ---- Retry ----
    // Repeats what failed for a passing reason, waiting longer each time or as
    // long as the server asks, and at once when the connection comes back.
    function sleep (ms) {
      return new Promise(function (resolve) {
        // job.stop: another part failed for good
        const signals = job.stop && !job.stop.signal.aborted ? [ac.signal, job.stop.signal] : [ac.signal]
        const timer = setTimeout(done, ms)
        function done () {
          clearTimeout(timer)
          window.removeEventListener('online', done)
          signals.forEach(function (s) { s.removeEventListener('abort', done) })
          resolve()
        }
        window.addEventListener('online', done)
        signals.forEach(function (s) { s.addEventListener('abort', done) })
      })
    }
    async function retrying (fn, giveUpOn) {
      const since = Date.now()
      let wait = 1000, errors500 = 0
      for (;;) {
        check()
        try { return await fn() } catch (e) {
          check()
          if (!e.transient || (giveUpOn && giveUpOn(e)) || Date.now() - since > GIVE_UP_MS) throw e
          if (e.status === 500 && ++errors500 > 5) throw e
          const ms = e.retryAfter != null ? Math.max(1000, e.retryAfter * 1000) : wait * (0.75 + OneGyCrypto.randomBytes(1)[0] / 512)
          wait = Math.min(wait * 2, 30000)
          job.samples = []
          emit('waiting', { retryIn: Math.ceil(ms / 1000), reason: e.message })
          await sleep(ms)
        }
      }
    }

    // ---- Session ----
    // A Files upload has its key wrapped for the account. A quick share has
    // no other way to recover its secret after an ambiguous commit.
    function requireGuestRecord () {
      if (job.rec.secret.passphrase) throw fail('storage', 'This browser could not save the upload secret. Check site storage and try again')
    }
    async function prepare (noRecord) {
      const src = o.source
      const id = Array.from(OneGyCrypto.randomBytes(32), function (b) { return b.toString(16).padStart(2, '0') }).join('')
      const token = OneGyCrypto.toBase64(OneGyCrypto.randomBytes(32)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
      const count = partCount(job.size)
      const body = {
        upload_id: id, mode: o.mode, is_temp: !!o.temp, folder_id: o.folderId == null ? null : Number(o.folderId),
        plain_size: job.size, chunk_count: count, short_url: !!o.shortUrl
      }
      const secret = { token: token, owner: ownerOf(document), body: body, stamp: src.stamp, paths: src.paths, kind: src.kind || 'file', bind: OneGyCrypto.toBase64(OneGyCrypto.randomBytes(32)) }
      let fileKey = null
      if (o.mode === 'e2ee') {
        fileKey = await OneGyCrypto.generateFileKey()
        const wrapped = o.passphrase
          ? await OneGyCrypto.wrapFileKeyWithPassphrase(fileKey, o.passphrase)
          : await OneGyCrypto.wrapFileKeyWithMasterKey(fileKey, o.masterKey)
        const name = await OneGyCrypto.encryptFileName(src.name, fileKey)
        body.cipher_size = HEADER + job.size + FRAME * count
        body.header_b64 = OneGyCrypto.toBase64(OneGyCrypto.newFileHeader(job.size))
        body.encrypted_file_key = wrapped.encryptedFileKey
        body.file_key_nonce = wrapped.nonce
        if (wrapped.salt) body.file_key_salt = wrapped.salt
        body.encrypted_name = name.encryptedName
        body.name_nonce = name.nameNonce
        body.stored_extension = OneGyCrypto.extractExtension(src.name)
      } else {
        body.cipher_size = job.size
        body.name = src.name
        body.allow_unencrypted = true
      }
      // Files: the name stays readable with the master key only.
      if (o.temp) { secret.name = src.name; secret.passphrase = o.passphrase || null }
      use({ id: id, temp: !!o.temp, size: job.size, secret: secret, fileKey: fileKey })
      if (noRecord) return
      try { await saveRecord(job.rec); job.saved = true } catch (e) {
        requireGuestRecord()
        console.warn('[UPLOAD] This upload cannot be resumed after the page closes:', e.message)
      }
    }
    function use (rec) {
      job.rec = rec
      job.bound = new Map(); job.got = new Set(); job.flight = new Map()
      job.saved = false; job.unsaving = null
      job.session = null; job.completing = false
      job.header = rec.secret.body.header_b64 ? OneGyCrypto.fromBase64(rec.secret.body.header_b64) : null
    }
    // Under the upload's lock: another tab may have gone on with it since it
    // was listed. Without its record nothing sent earlier can be checked.
    async function loadBound () {
      const id = job.rec.id
      let there, keys, values
      try {
        there = await inDb(['uploads'], 'readonly', function (up) { return up.count(id) })
        keys = await inDb(['parts'], 'readonly', function (p) { return p.getAllKeys(partRange(id)) })
        values = await inDb(['parts'], 'readonly', function (p) { return p.getAll(partRange(id)) })
      } catch (e) { requireGuestRecord() }
      if (!there || !values || keys.length !== values.length) throw fail('changed', 'This upload can no longer be checked against the file')
      job.saved = true
      keys.forEach(function (k, i) { job.bound.set(k[1], values[i]) })
    }

    // Creates the session, or gets the one there is (same upload_id).
    // Not aborted by a cancel: the session it makes has to be deleted then.
    // A session there already is stays what it is, whoever is signed in now:
    // it is asked for, not created again. Only one that is gone is, and only
    // for the person who started it.
    async function open () {
      const secret = job.rec.secret
      if (secret.session) {
        try {
          const there = await retrying(function () { return request('GET', '/upload/sessions/' + secret.session, secret.token, null, ac.signal) })
          take(there)
          return there
        } catch (e) { if (e.code !== 'not_found') throw e }
        try { await retrying(function () { return renewPage(secret.owner) }) } catch (e) {
          // Without an account the token alone finds a session: it is gone.
          if (e.code === 'other_account' && !secret.owner) throw fail('expired', 'This upload expired on the server. Select the file again to start a new one')
          throw e
        }
      }
      let renewed = false
      const create = function () { return request('POST', '/upload/sessions', job.rec.secret.token, job.rec.secret.body, null, csrfToken()) }
      const s = await retrying(async function () {
        try {
          return await create()
        } catch (e) {
          if (e.code !== 'csrf' || renewed) throw e
          renewed = true
          await renewPage(secret.owner)
          return create()
        }
      }, function (e) { return e.status === 507 })   // no room: say so now
      if (job.rec.secret.session !== s.session_id) {
        job.rec.secret.session = s.session_id
        if (job.saved) { try { await saveRecord(job.rec) } catch (e) { await stopSaving() } }
      }
      take(s)
      return s
    }
    function take (s) {
      job.session = s
      job.got = new Set(s.parts_received || [])
      job.flight = new Map()
    }
    function url (rest) { return '/upload/sessions/' + job.session.session_id + (rest || '') }
    // Goes on without a record. One that cannot be removed would be missing a
    // part's binding, so then this upload ends and a new one starts.
    function stopSaving () {
      requireGuestRecord()
      if (!job.unsaving) {
        job.unsaving = dropRecord(job.rec.id).then(function (gone) {
          if (!gone) throw fail('unsaved', 'This browser could not store the state of the upload')
          job.saved = false
        })
      }
      return job.unsaving
    }

    // ---- Parts ----
    // The bytes of a part, only if they are the ones it was bound to before.
    async function readPart (index) {
      const at = index * PART
      const blob = o.source.blob.slice(at, at + partSize(job.size, index))
      let part
      try { part = await sealing(function () { check(); return OneGyCrypto.readFilePart(blob) }) } catch (e) {
        if (e.code) throw e
        throw fail('unreadable', 'The file could not be read. It may have been moved or changed. Select it again to continue', { cause: e })
      }
      if (!job.bindKey || job.bindKey.of !== job.rec.id) {
        job.bindKey = { of: job.rec.id, key: await crypto.subtle.importKey('raw', OneGyCrypto.fromBase64(job.rec.secret.bind), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']) }
      }
      const mac = await crypto.subtle.sign('HMAC', job.bindKey.key, new TextEncoder().encode(index + ':' + part.sha256))
      part.binding = OneGyCrypto.toBase64(mac)
      const known = job.bound.get(index)
      if (job.bound.has(index) && known !== part.binding) throw fail('changed', 'The file changed since this upload started')
      return part
    }

    // Binds a part to its content, on disk before the part is encrypted.
    async function bind (index, binding) {
      if (job.bound.has(index)) return
      if (job.unsaving) await job.unsaving
      if (job.saved) {
        let have
        try {
          have = await inDb(['parts'], 'readwrite', function (p) {
            const at = [job.rec.id, index], get = p.get(at)
            get.onsuccess = function () { if (get.result === undefined) p.put(binding, at) }
            return get
          })
        } catch (e) { await stopSaving() }
        if (have !== undefined && have !== binding) throw fail('changed', 'The file changed since this upload started')
      }
      job.bound.set(index, binding)
    }

    // What goes over the wire for a part: { data, sha256 }.
    async function seal (index) {
      const part = await readPart(index)
      await bind(index, part.binding)
      if (!job.rec.fileKey) return part
      check()
      return sealing(function () { return OneGyCrypto.sealFilePart(part.data, index, job.header, job.rec.fileKey) })
    }

    // Everything handled before must still be in the file. Reads only.
    async function verifySource () {
      // Committed sessions no longer list received parts. All of them must be bound.
      if (job.rec.size !== job.size || !job.rec.secret.bind ||
          (job.completing && job.bound.size !== partCount(job.size)) ||
          Array.from(job.bound.keys()).some(function (i) { return !Number.isInteger(i) || i < 0 || i >= partCount(job.size) }) ||
          Array.from(job.got).some(function (i) { return !job.bound.has(i) })) {
        throw fail('changed', 'This upload can no longer be checked against the file')
      }
      let checked = 0
      for (const index of Array.from(job.bound.keys())) {
        check()
        emit('checking', { loaded: checked, total: job.size, eta: null })
        await inMemory(function () { return readPart(index) })
        checked += partSize(job.size, index)
      }
    }

    function put (index, part) {
      return new Promise(function (resolve, reject) {
        const xhr = new XMLHttpRequest()
        let timer = null
        const abort = function () { xhr.abort() }
        const alive = function () { clearTimeout(timer); timer = setTimeout(abort, STALL_MS) }
        const full = part.data.byteLength, plain = partSize(job.size, index)
        xhr.open('PUT', url('/parts/' + index))
        xhr.setRequestHeader('Content-Type', 'application/octet-stream')
        xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest')
        xhr.setRequestHeader('X-Upload-Token', job.rec.secret.token)
        xhr.setRequestHeader('X-Content-SHA256', part.sha256)
        xhr.upload.onprogress = function (e) { alive(); onSent(index, Math.floor(plain * Math.min(1, e.loaded / full))) }
        xhr.onload = function () {
          if (xhr.status === 200) resolve()
          else reject(errorFrom(xhr.status, xhr.responseText, xhr.getResponseHeader('Retry-After')))
        }
        xhr.onerror = xhr.onabort = function () { reject(networkError()) }
        xhr.onloadend = function () {
          clearTimeout(timer)
          job.stop.signal.removeEventListener('abort', abort)
        }
        job.stop.signal.addEventListener('abort', abort)
        alive()
        xhr.send(part.data)
      })
    }

    async function sendPart (index) {
      const part = await seal(index)
      let damaged = 0
      await retrying(async function () {
        if (job.stop.signal.aborted) throw fail('stopped', 'Stopped')
        try { await put(index, part) } catch (e) {
          job.flight.delete(index)
          if (job.stop.signal.aborted) throw fail('stopped', 'Stopped')
          // Damaged on the way (wrong size or hash): the same bytes again.
          if (e.code === 'bad_request' && ++damaged <= 3) e.transient = true
          throw e
        }
      })
      job.flight.delete(index)
      job.got.add(index)
      emit('uploading')
    }

    async function sendMissing (missing) {
      job.completing = false
      job.samples = []
      job.stop = new AbortController()
      const stop = function () { job.stop.abort() }
      ac.signal.addEventListener('abort', stop)
      let next = 0, error = null
      async function worker () {
        while (!error && next < missing.length) {
          await inMemory(async function () {
            if (error || next >= missing.length) return
            const index = missing[next++]
            try { await sendPart(index) } catch (e) { if (!error) { error = e; stop() } }
          })
        }
      }
      const workers = []
      for (let n = 0; n < Math.min(MAX_PARALLEL, missing.length); n++) workers.push(worker())
      await Promise.all(workers)
      ac.signal.removeEventListener('abort', stop)
      check()
      if (error) throw error
    }

    async function thumbnail (fileKey) {
      try {
        const blob = o.thumb && await o.thumb
        if (!blob || !fileKey) return {}
        const t = await OneGyCrypto.encryptThumbnail(await blob.arrayBuffer(), fileKey)
        if (t.data.byteLength > MAX_THUMB) return {}
        return { encrypted_thumbnail_b64: OneGyCrypto.toBase64(t.data), thumbnail_nonce: t.nonce }
      } catch (e) { return {} }   // an upload never fails over its thumbnail
    }

    // Opens the session and sends, completes and polls until it is committed.
    async function run (resumed) {
      emit('starting')
      let s = await open()
      job.completing = s.state === 'committed' || s.state === 'finalizing'
      if (o.source && (resumed || job.got.size || job.completing)) await verifySource()
      let lost = 0, refused = 0, extras = null
      for (;;) {
        check()
        if (s.state === 'committed') return s.result
        if (s.state === 'failed') throw fail('failed', (s.error && s.error.error) || 'The server could not store this upload')
        try {
          if (s.state === 'finalizing') {
            job.completing = true
            emit('finalizing')
            await sleep(POLL_MS)
            s = await retrying(function () { return request('GET', url(), job.rec.secret.token, null, ac.signal) })
            take(s)
            continue
          }
          const missing = []
          for (let i = 0; i < s.chunk_count; i++) if (!job.got.has(i)) missing.push(i)
          if (missing.length) {
            if (!o.source) throw fail('need_file', 'Select the file again to continue')
            const before = job.got.size
            await sendMissing(missing)
            if (job.got.size > before) lost = 0
          }
          if (!extras) extras = await thumbnail(job.rec.fileKey)
          check()
          job.completing = true
          emit('finalizing')
          try {
            s = await retrying(function () { return request('POST', url('/complete'), job.rec.secret.token, extras, ac.signal) })
          } catch (e) {
            job.completing = false
            if (e.code === 'finalizing') { s = Object.assign({}, s, { state: 'finalizing' }); continue }
            if (e.data && e.data.state === 'failed') throw fail('failed', e.message)
            if (e.code !== 'parts_missing') throw e
            // It lost some: ask what it has and send those again.
            if (++refused > 3) throw e
            s = await retrying(function () { return request('GET', url(), job.rec.secret.token, null, ac.signal) })
            take(s)
            const gone = new Set((e.data && e.data.missing) || [])
            gone.forEach(function (i) { job.got.delete(i) })
            s.parts_received = Array.from(job.got)
            continue
          }
          if (s.state === 'open') {
            // The last complete failed, the parts are kept.
            job.completing = false
            if (++refused > 3) throw fail((s.error && s.error.code) || 'failed_complete', (s.error && s.error.error) || 'The server could not finish this upload')
            emit('waiting', { retryIn: 5, reason: (s.error && s.error.error) || 'The server could not finish' })
            await sleep(5000)
            s = await retrying(function () { return request('GET', url(), job.rec.secret.token, null, ac.signal) })
            take(s)
          }
        } catch (e) {
          // The session expired: open it again under the same id. Parts sent
          // again must match their bindings (readPart).
          // (With a state it is the target folder that is gone.)
          if (e.code !== 'not_found' || (e.data && e.data.state) || !o.source || ++lost > 2) throw e
          job.completing = false
          s = await open()
        }
      }
    }

    async function drive (resumed) {
      active.add(job.rec.id)
      if (active.size === 1) window.addEventListener('beforeunload', guard)
      const id = job.rec.id
      try {
        return await withLock(id, async function () {
          if (resumed) await loadBound()
          return run(resumed)
        })
      } catch (e) {
        if (ac.signal.aborted && e.code !== 'cancelled') e = fail('cancelled', 'Upload cancelled')
        // Refused before a session was open: there is nothing to go on with.
        const dead = DEAD.indexOf(e.code) >= 0 || !job.rec.secret.session
        e.resumable = job.saved && !dead && e.code !== 'busy_tab'
        // A different selection starts fresh, but the original committed share
        // still needs its sealed record to recover the link on the next visit.
        if (dead && e.code !== 'busy_tab' && !(job.completing && e.code === 'changed')) {
          const sid = job.rec.secret.session
          if (sid) { try { await request('DELETE', '/upload/sessions/' + sid, job.rec.secret.token) } catch (e2) {} }
          await dropRecord(id)
        }
        throw e
      } finally {
        active.delete(id)
        if (!active.size) window.removeEventListener('beforeunload', guard)
      }
    }

    async function main () {
      let entry = o.entry, noRecord = false
      for (let tries = 0; ; tries++) {
        if (entry) use(entry); else await prepare(noRecord)
        try { return done(await drive(!!entry)) } catch (e) {
          if (e.code === 'unsaved') noRecord = true
          else if (!entry || RESTART.indexOf(e.code) < 0) throw e
          if (!o.source || tries >= 2 || ac.signal.aborted) throw e
          // Never moved to another account on its own.
          if (entry && !mine(entry)) throw e
          // Not to be continued safely: a new upload with a new key.
          entry = null
        }
      }
    }
    function done (result) {
      return { result: result, passphrase: job.rec.secret.passphrase || null }
    }

    const promise = Promise.resolve().then(main)
    return {
      done: promise,
      // False once the server is putting the file together: it is as good as
      // uploaded and can be deleted afterwards.
      cancel: function () {
        if (job.completing) return false
        ac.abort()
        return true
      },
      // Forget the local record: after the caller has kept what it needs.
      forget: function () { return dropRecord(job.rec.id) }
    }
  }

  // ---- Text --------------------------------------------------------------------
  function bytes (n) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let u = 0
    while (n >= 1024 && u < units.length - 1) { n /= 1024; u++ }
    return (u && n < 100 ? parseFloat(n.toFixed(1)) : Math.round(n)) + ' ' + units[u]
  }
  function duration (s) {
    s = Math.max(1, Math.round(s))
    if (s < 60) return s + 's'
    if (s < 3600) return Math.round(s / 60) + ' min'
    return Math.floor(s / 3600) + 'h ' + Math.floor(s % 3600 / 60) + 'min'
  }
  // A progress event in words: { percent, status, speed, detail }.
  function describe (p) {
    const percent = p.total ? Math.floor(p.loaded / p.total * 100) : (p.phase === 'finalizing' ? 100 : 0)
    const size = bytes(p.loaded) + ' of ' + bytes(p.total)
    const d = { percent: percent, status: 'Uploading…', speed: p.speed > 0 ? bytes(p.speed) + '/s' : '–', detail: size }
    if (p.phase === 'starting') d.status = 'Starting…'
    else if (p.phase === 'checking') { d.status = 'Checking file…'; d.detail = 'Making sure it did not change' }
    else if (p.phase === 'waiting') { d.status = 'Retrying…'; d.detail = String(p.reason).replace(/\.$/, '') + '. Next try in ' + duration(p.retryIn) }
    else if (p.phase === 'finalizing') { d.status = 'Saving…'; d.detail = 'The server is checking and storing the file' }
    else if (p.eta != null) d.detail = size + ', ' + duration(p.eta) + ' left'
    return d
  }
  // The warning before a file is uploaded that will not be copied off the server.
  function localOnlyNote (maxBytes) {
    return maxBytes > 0
      ? 'Local only — files over ' + bytes(maxBytes) + ' are not remotely backed up. Keep another copy.'
      : 'Local only — remote backup is turned off. Keep another copy.'
  }

  window.OneGyUpload = {
    limits: limits, mine: mine, start: start, find: find, compare: compare, pending: pending, discard: discard,
    describe: describe, bytes: bytes, localOnlyNote: localOnlyNote, validResult: validResult
  }
})()
