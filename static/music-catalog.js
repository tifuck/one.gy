/* ============================================================================
   music-catalog.js — "Add from the catalog" on the music page (UI v2).
   Songs, albums and artists the library does not hold yet (/music/api/catalog/*):
   search results after the library's, catalog artist / album pages, the add or
   request button of each item and its state, status polling, previews of
   missing songs and the rail's Following group. Loaded before music.js, which
   calls window.MuCatalog(api) at boot and renders through the hooks it returns.
   Catalog ids are 'dz:<id>' (rows, likes, playlists); pages and requests use
   the bare number.
   ========================================================================== */
window.MuCatalog = function (M) {
  'use strict'

  // 'add': queued at once · 'request': an admin approves · 'off': no catalog at all
  var level = (window.MU_BOOT && MU_BOOT.request_level) || 'off'
  var songs = new Map()    // 'dz:N' -> { state, song_id, library, preview_offset_ms }
  var groups = new Map()   // 'album:N' | 'artist:N' -> { state, request_id, done, total }
  var objs = new Map()     // same keys -> the album / artist object its cards render from
  var page = null          // the open catalog page: { key, kind, dz, ids: song ids shown }
  var swap = null          // the preview waiting for its full song: { id, ctx }
  var top = null           // the search's shown top result (pick())

  var ICON_PLUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>'
  var SPIN = '<span class="mu-spin" aria-hidden="true"></span>'
  var LABEL = { pending: 'Requested', unavailable: 'Not available', rejected: 'Not added', following: 'Following', ready: 'In your library' }

  function isDz (id) { return String(id || '').indexOf('dz:') === 0 }
  function player () { return typeof MusicPlayer !== 'undefined' ? MusicPlayer : null }
  function send (u, body, method) {
    return fetch(u, { method: method || 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRFToken': M.csrf(), 'X-Requested-With': 'XMLHttpRequest' }, body: body ? JSON.stringify(body) : undefined })
  }
  function stateOf (id, fallback) { var s = songs.get(id); return (s && s.state) || fallback || 'new' }
  function groupOf (kind, o) {
    return groups.get(kind + ':' + o.dz_id) || { state: o.state || 'new', done: o.progress ? o.progress.done : 0, total: o.progress ? o.progress.total : 0 }
  }
  // Server objects are the freshest word on state; a request id known here stays
  function keep (kind, o) {
    var key = kind + ':' + o.dz_id, old = groups.get(key) || {}
    objs.set(key, o)
    groups.set(key, { state: o.state || 'new', request_id: old.request_id, done: o.progress ? o.progress.done : old.done, total: o.progress ? o.progress.total : old.total })
  }
  // A catalog Song as a track row: held songs are their library row
  function row (s) {
    songs.set(s.id, Object.assign(songs.get(s.id) || {}, { state: s.state, song_id: s.song_id, library: s.library }))
    if (s.state === 'ready' && s.library) return s.library
    return {
      id: s.id, dz_id: s.dz_id, title: s.title, duration_ms: s.duration_ms, artists: s.artists || [], featured_artists: [],
      album_id: s.album ? s.album.id : null, album_name: s.album ? s.album.name : '', cover_url: s.cover_url, state: s.state
    }
  }

  // ---- Buttons and states ---------------------------------------------------
  function stateHtml (st, extra) {
    if (st === 'adding') return '<span class="mu-cat-state">' + SPIN + 'Adding…' + (extra || '') + '</span>'
    return LABEL[st] ? '<span class="mu-cat-state">' + LABEL[st] + (extra || '') + '</span>' : ''
  }
  // The one button of a new item: + (level 'add') or Request
  function addButton (kind, dz, big, partial) {
    var label = kind === 'artist' ? 'Add artist' : partial ? 'Add the rest' : 'Add to library'
    if (level === 'add') {
      return big ? '<button type="button" class="mu-cat-btn" data-cat-act="' + kind + '" data-dz="' + dz + '">' + ICON_PLUS + label + '</button>'
        : '<button type="button" class="mu-cat-act" data-cat-act="' + kind + '" data-dz="' + dz + '" aria-label="' + label + '" title="' + label + '">' + ICON_PLUS + '</button>'
    }
    if (level === 'request') return '<button type="button" class="' + (big ? 'mu-cat-btn' : 'mu-cat-act is-text') + '" data-cat-act="' + kind + '" data-dz="' + dz + '">Request</button>'
    return ''
  }
  // Track rows (music.js trackRow): the button or state at the end of the title column
  function rowAction (t) {
    if (!isDz(t.id)) return ''
    var st = stateOf(t.id, t.state)
    // Liked / playlist placeholders show their state only (no playback, no button)
    var h = t.available === false ? stateHtml(st) : st === 'new' ? addButton('song', t.dz_id || t.id.slice(3)) : stateHtml(st)
    return h ? '<span class="mu-cat-slot">' + h + '</span>' : ''
  }
  // Album / artist cards: the button over the cover (where the play button sits), new items only
  function cardAction (o, kind) {
    if (level === 'off' || groupOf(kind, o).state !== 'new') return ''
    return '<span class="mu-card-play mu-cat-card' + (level === 'add' ? '' : ' is-text') + '" data-cat-act="' + kind + '" data-dz="' + o.dz_id + '" aria-hidden="true">' +
      (level === 'add' ? ICON_PLUS : 'Request') + '</span>'
  }
  // Their sub line's state
  function cardNote (o, kind) {
    var g = groupOf(kind, o)
    if (g.state === 'adding') return kind === 'album' && g.total ? g.done + ' of ' + g.total + ' ready' : 'Adding…'
    return LABEL[g.state] || ''
  }

  // ---- Repainting -------------------------------------------------------------
  function optsOf (el) { var l = el.closest('.mu-tracks'); return { art: !!l && l.classList.contains('has-art'), album: !!l && l.classList.contains('has-album') } }
  // Rows of song id follow its state; a ready song becomes its library row (and
  // joins playback). True when a liked / playlist placeholder turned ready.
  function paintSong (id) {
    var s = songs.get(id) || {}, cur = M.cur(), lib = s.state === 'ready' && s.library, placeholder = false
    if (lib && M.S.likes.has(id)) { M.S.likes.delete(id); M.S.likes.add(lib.id) }
    M.view.querySelectorAll('.mu-track[data-song-id="' + id + '"]').forEach(function (el) {
      var i = +el.getAttribute('data-track-index'), t = cur.tracks[i], focused = el.contains(document.activeElement)
      if (!t || (t.id !== id && t !== lib)) return
      if (t.available === false) placeholder = placeholder || !!lib
      else if (lib) cur.tracks[i] = t = lib
      el.insertAdjacentHTML('afterend', M.trackRow(t, i, optsOf(el)))
      var next = el.nextElementSibling
      el.remove()
      if (focused && next && next.tabIndex >= 0) next.focus()
    })
    if (lib) M.syncHearts()
    if (page && page.ids.indexOf(id) >= 0) paintHead()
    return placeholder
  }
  function paintGroup (key) {
    var o = objs.get(key), g = groups.get(key)
    if (o && g) {
      o.state = g.state
      var kind = key.slice(0, key.indexOf(':')), type = M.S.at && M.S.at[0] === 'catalog-artist'
      M.view.querySelectorAll('.mu-card[data-' + kind + '="dz:' + o.dz_id + '"]').forEach(function (el) {
        el.outerHTML = kind === 'album' ? (type ? M.albumCardType(o) : M.albumCard(o)) : M.artistCard(o)
      })
    }
    if (page && page.key === key) paintHead()
  }

  // ---- Requests ---------------------------------------------------------------
  var ERRORS = { 403: 'Adding music is turned off', 404: 'Not found in the catalog', 409: 'Not available', 429: 'Daily limit reached' }
  function setSong (id, st) { songs.set(id, Object.assign(songs.get(id) || {}, { state: st })); paintSong(id) }
  function setGroup (key, patch) { groups.set(key, Object.assign(groups.get(key) || {}, patch)); paintGroup(key) }
  // kind: 'song' | 'album' | 'artist'; source: where the button was ('search', 'artist', 'album', 'play')
  async function request (kind, dz, source) {
    var id = 'dz:' + dz, key = kind + ':' + dz
    var before = kind === 'song' ? stateOf(id) : (groups.get(key) || {}).state || 'new'
    if (kind === 'song') setSong(id, 'adding'); else setGroup(key, { state: 'adding' })
    var r = null, d = null
    try { r = await send('/music/api/requests', { kind: kind, dz_id: dz, source: source }); if (r.ok) d = await r.json() } catch (e) {}
    if (!d) {
      var st = r && r.status === 409 ? 'unavailable' : before
      if (kind === 'song') setSong(id, st); else setGroup(key, { state: st === 'unavailable' && kind === 'artist' ? before : st })
      toast(ERRORS[r && r.status] || 'Could not add this')
      if (r && r.status === 403) level = 'off'
      return null
    }
    var tracksState = d.state === 'pending' ? 'pending' : 'adding'
    if (kind === 'song') {
      songs.set(id, Object.assign(songs.get(id) || {}, { state: d.state === 'ready' ? 'adding' : d.state }))
      checkOnce.add(id)   // ready: the status call brings its library row
      paintSong(id)
    } else {
      setGroup(key, { state: d.state, request_id: d.request_id, done: 0, total: (d.tracks || []).length })
      ;(d.tracks || []).forEach(function (t) {
        var tid = 'dz:' + t, s = stateOf(tid)
        if (s !== 'ready' && s !== 'adding') setSong(tid, tracksState)
      })
      if (kind === 'artist') loadFollows()
    }
    pollSince = Date.now()
    schedule(d.state === 'ready')
    return d
  }
  function toast (m) { M.toast(m, 'error') }
  async function unfollow (dz) {
    try {
      var r = await send('/music/api/follows/' + dz, null, 'DELETE')
      if (!r.ok) throw new Error('unfollow')
      setGroup('artist:' + dz, { state: 'new' })
      loadFollows()
    } catch (e) { toast('Could not unfollow') }
  }
  function sourceHere () {
    var v = M.S.at && M.S.at[0]
    return v === 'catalog-artist' ? 'artist' : v === 'catalog-album' ? 'album' : 'search'
  }
  // A [data-cat-act] button (or card overlay) was clicked
  function act (el) {
    var kind = el.getAttribute('data-cat-act'), dz = +el.getAttribute('data-dz')
    if (!dz) return
    if (kind === 'unfollow') unfollow(dz); else request(kind, dz, sourceHere())
  }
  // A heart or "Add to playlist" on a catalog song: the server made a request; the next status call says which
  function watch (id) { if (isDz(id)) { checkOnce.add(id); schedule(true) } }

  // ---- Previews -----------------------------------------------------------------
  // Click on a catalog row (music.js): true when handled here. Level 'add' also
  // requests the song and swaps the preview for it once it is in the library.
  function rowClick (el) {
    var id = el.getAttribute('data-song-id')
    if (!isDz(id)) return false
    var cur = M.cur(), t = cur.tracks[+el.getAttribute('data-track-index')], mp = player()
    if (!t || t.id !== id || t.available === false) return false
    if (!mp || !mp.playPreview) { toast('Player not ready'); return true }
    var st = stateOf(id, t.state), getting = level === 'add' && (st === 'new' || st === 'adding')
    swap = getting ? { id: id, ctx: cur.key } : null
    mp.playPreview({ id: id, dz_id: t.dz_id || +id.slice(3), title: t.title, artists: t.artists || [], album_id: t.album_id, cover_url: t.cover_url, label: getting ? 'Preview · getting the full song' : 'Preview' })
    if (getting && st === 'new') {
      request('song', t.dz_id || +id.slice(3), 'play').then(function (d) {
        if (d && d.state !== 'pending') return
        if (swap && swap.id === id) swap = null
        if (mp.setPreviewLabel) mp.setPreviewLabel(id, 'Preview')
      })
    } else if (getting) schedule(true)
    return true
  }

  // ---- Status polling ---------------------------------------------------------------
  // Every 3 s while something on screen is adding (or a preview waits for its
  // song), every 15 s after 2 minutes; nothing while the tab is hidden.
  var pollT = 0, pollSince = 0, polling = false, checkOnce = new Set()
  function onScreen (sel) { return !!M.view.querySelector(sel) }
  function pending () {
    var ids = [], reqs = [], previewing = swap && player() && player().getPreviewId && player().getPreviewId() === swap.id
    songs.forEach(function (s, id) {
      if (s.state === 'adding' && ((previewing && swap.id === id) || onScreen('[data-song-id="' + id + '"]'))) ids.push(id)
    })
    checkOnce.forEach(function (id) { if (ids.indexOf(id) < 0) ids.push(id) })
    groups.forEach(function (g, key) {
      if (g.state === 'adding' && g.request_id && key.indexOf('album:') === 0 && onScreen('[data-album="dz:' + key.slice(6) + '"]')) reqs.push(g.request_id)
    })
    return { songs: ids.slice(0, 200), requests: reqs.slice(0, 50) }
  }
  function schedule (soon) {
    clearTimeout(pollT); pollT = 0
    if (document.hidden || polling) return
    var p = pending()
    if (!p.songs.length && !p.requests.length) { pollSince = 0; return }
    if (!pollSince) pollSince = Date.now()
    pollT = setTimeout(poll, soon ? 0 : Date.now() - pollSince > 120000 ? 15000 : 3000)
  }
  async function poll () {
    pollT = 0
    var p = pending()
    checkOnce.clear()
    if (p.songs.length || p.requests.length) {
      polling = true
      try {
        var r = await send('/music/api/requests/status', p)
        if (r.ok) applyStatus(await r.json())
      } catch (e) {}
      polling = false
    }
    schedule()
  }
  function applyStatus (d) {
    var reload = false, mp = player()
    Object.keys(d.songs || {}).forEach(function (id) {
      var n = d.songs[id], s = songs.get(id) || {}, changed = s.state !== n.state
      songs.set(id, Object.assign(s, n))
      if (n.state === 'ready' && n.library && swap && swap.id === id) {
        if (mp && mp.getPreviewId && mp.getPreviewId() === id) mp.previewReady(id, M.toPlayable(n.library), n.preview_offset_ms, swap.ctx)
        swap = null
      }
      if (changed && paintSong(id)) reload = true
    })
    Object.keys(d.requests || {}).forEach(function (rid) {
      var n = d.requests[rid]
      groups.forEach(function (g, key) {
        if (String(g.request_id) !== String(rid)) return
        var st = n.state === 'pending' || n.state === 'rejected' ? n.state : n.total && n.done >= n.total ? 'ready' : 'adding'
        if (key.indexOf('artist:') === 0) st = st === 'pending' || st === 'rejected' ? st : 'following'
        setGroup(key, { state: st, done: n.done || 0, total: n.total || 0 })
      })
    })
    // The server rewrote ready placeholders to their library ids: show them as such
    if (reload && M.S.at && /^(liked|playlist)$/.test(M.S.at[0])) M.reload()
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { clearTimeout(pollT); pollT = 0 } else schedule(true)
  })
  // Every view (music.js render): catalog rows and placeholders on screen join the polling
  function afterRender () {
    var any = false
    M.cur().tracks.forEach(function (t) {
      if (!t || !isDz(t.id)) return
      any = any || t.available !== false
      if (!songs.has(t.id) && t.state) songs.set(t.id, { state: t.state })
    })
    if (any && player() && player().preparePreview) player().preparePreview()
    schedule()
  }

  // ---- Search ---------------------------------------------------------------------------
  // The library's results are on screen at once (music.js viewSearch); the
  // catalog's join them 300 ms after the last keystroke, appended to the same
  // sections. A quiet row shows only when the answer takes over 150 ms.
  var sCtl = null, sT = 0, waitT = 0
  var WAIT = '<div class="mu-cat-wait">' + SPIN + 'Searching the catalog…</div>'
  function abortSearch () {
    clearTimeout(sT); clearTimeout(waitT)
    if (sCtl) { sCtl.abort(); sCtl = null }
    var w = M.view.querySelector('.mu-cat-wait'); if (w) w.remove()
  }
  function norm (s) { return String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim() }
  // Top result: the closest name match (exact, or a prefix of 3+ letters).
  // Ties go to artists, then albums, then songs; library before catalog.
  function pick (q, lib, cat, base) {
    q = norm(q)
    var best = null
    function consider (kind, item, name, idx) {
      var n = norm(name), score = !n || !q ? 0 : n === q ? 3 : q.length >= 3 && n.indexOf(q) === 0 ? 2 : 0
      if (score > (best ? best.score : 1)) best = { kind: kind, item: item, score: score, idx: idx }
    }
    ;(lib.artists || []).forEach(function (a) { consider('artist', a, a.name) })
    ;(cat.artists || []).forEach(function (a) { consider('artist', a, a.name) })
    ;(lib.albums || []).forEach(function (a) { consider('album', a, a.name) })
    ;(cat.albums || []).forEach(function (a) { consider('album', a, a.name) })
    ;(lib.songs || []).forEach(function (s, i) { consider('song', s, s.title, i) })
    ;(cat.songs || []).forEach(function (s, i) { consider('song', s, s.title, base + i) })
    return best
  }
  function slotHtml (p) {
    var body = !p ? '' : p.kind === 'artist' ? '<div class="mu-grid mu-grid-artists">' + M.artistCard(p.item) + '</div>'
      : p.kind === 'album' ? '<div class="mu-grid">' + M.albumCard(p.item) + '</div>'
        : '<div class="mu-tracks has-art">' + M.trackRow(p.item, p.idx, { art: true }) + '</div>'
    return '<div class="mu-top-slot" id="muTopSlot">' + (p ? M.sectionTitle('Top result') + body : '') + '</div>'
  }
  // Before the library sections (music.js viewSearch, only with results)
  function topHtml (q, lib) {
    if (level === 'off') return ''
    top = pick(q, lib, {}, 0)
    return slotHtml(top)
  }
  function search (q, epoch, lib) {
    abortSearch()
    if (level === 'off' || q.length < 2) return
    sT = setTimeout(function () { runSearch(q, epoch, lib) }, Math.max(0, 300 - (Date.now() - M.typedAt())))
  }
  async function runSearch (q, epoch, lib) {
    var ctl = sCtl = new AbortController(), d = null
    waitT = setTimeout(function () { if (M.isCurrentView(epoch) && !M.view.querySelector('.mu-cat-wait')) M.view.insertAdjacentHTML('beforeend', WAIT) }, 150)
    try { d = await M.jget('/music/api/catalog/search?q=' + encodeURIComponent(q), ctl.signal) } catch (e) {}
    if (ctl !== sCtl) return   // a keystroke or another view cancelled it
    abortSearch()
    if (!d || !M.isCurrentView(epoch)) return
    if (d.level) level = d.level
    if (level !== 'off') appendResults(q, d, lib)
  }
  // Library rows stay where they are: catalog rows and cards go after them
  // (new sections in their usual order), the top result may change.
  function appendResults (q, d, lib) {
    var v = M.view, libSongs = lib.songs || [], base = libSongs.length
    var cs = (d.songs || []).map(row), ca = d.albums || [], cr = d.artists || []
    ca.forEach(function (a) { keep('album', a) })
    cr.forEach(function (a) { keep('artist', a) })
    if (!cs.length && !ca.length && !cr.length) return
    var none = v.querySelector('.mu-empty'); if (none) none.remove()
    function section (kind, title, items, list) {
      if (!items.length) return
      var el = v.querySelector('[data-sec="' + kind + '"]')
      if (el) {
        el.insertAdjacentHTML('beforeend', list)
        var sub = el.previousElementSibling && el.previousElementSibling.querySelector('.mu-sec-sub')
        if (sub) sub.textContent = String(el.querySelectorAll(kind === 'songs' ? '.mu-track' : '.mu-card').length)
        return
      }
      var h = M.sectionTitle(title, String(items.length)) + (kind === 'songs' ? M.trackList(items, { art: true, album: true, sec: 'songs' })
        : '<div class="mu-grid' + (kind === 'artists' ? ' mu-grid-artists' : '') + '" data-sec="' + kind + '">' + list + '</div>')
      var later = ['songs', 'albums', 'artists'].slice(['songs', 'albums', 'artists'].indexOf(kind) + 1)
        .map(function (k) { return v.querySelector('[data-sec="' + k + '"]') }).filter(Boolean)[0]
      if (later && later.previousElementSibling) later.previousElementSibling.insertAdjacentHTML('beforebegin', h)
      else v.insertAdjacentHTML('beforeend', h)
    }
    if (cs.length) M.setCur({ tracks: libSongs.concat(cs), albumName: '', key: 'search:' + q })
    section('songs', 'Songs', cs, cs.map(function (t, k) { return M.trackRow(t, base + k, { art: true, album: true }) }).join(''))
    section('albums', 'Albums', ca, ca.map(function (a) { return M.albumCard(a) }).join(''))
    section('artists', 'Artists', cr, cr.map(function (a) { return M.artistCard(a) }).join(''))
    var best = pick(q, lib, { songs: cs, albums: ca, artists: cr }, base)
    if (best && (!top || best.item !== top.item)) {
      var slot = v.querySelector('#muTopSlot')
      if (slot) slot.outerHTML = slotHtml(best); else v.insertAdjacentHTML('afterbegin', slotHtml(best))
      top = best
    }
    afterRender()
  }

  // ---- Catalog artist / album pages -------------------------------------------------------
  function heldCount (tracks) { return tracks.filter(function (t) { return !isDz(t.id) }).length }
  function headHtml () {
    var g = groups.get(page.key) || {}, st = g.state || 'new', total = page.ids.length
    var ready = page.ids.filter(function (id) { return stateOf(id) === 'ready' }).length
    var adding = page.ids.some(function (id) { return stateOf(id) === 'adding' })
    var progress = adding ? ' · ' + ready + ' of ' + total + ' ready' : ''
    if (page.kind === 'album' && total && ready === total) st = 'ready'
    if (st === 'new') return addButton(page.kind, page.dz, true, page.kind === 'album' && ready > 0)
    if (st === 'following') {
      return '<button type="button" class="mu-cat-btn is-on" data-cat-act="unfollow" data-dz="' + page.dz + '" aria-pressed="true" title="Unfollow">Following</button>' +
        (adding ? stateHtml('adding', progress) : '')
    }
    return stateHtml(st, st === 'adding' ? progress : '')
  }
  function paintHead () {
    var el = document.getElementById('muCatHead')
    if (!el || !page || !M.S.at || M.S.at[0] !== 'catalog-' + page.kind || String(M.S.at[1]) !== String(page.dz)) return
    el.innerHTML = headHtml()
  }
  // The play button plays the songs the library holds; the header button adds the rest
  function actions (tracks) {
    var head = '<span class="mu-cat-head" id="muCatHead">' + headHtml() + '</span>'
    return heldCount(tracks) ? M.playButton(head) : '<div class="mu-actions">' + head + '</div>'
  }
  async function viewArtist (dz, again) {
    M.setActive(''); var epoch = M.startView(['catalog-artist', dz], again)
    try {
      var r = await M.jget('/music/api/catalog/artist/' + encodeURIComponent(dz))
      if (!M.isCurrentView(epoch)) return
      if (r.level) level = r.level
      var a = r.artist, top10 = (r.top || []).map(row), albums = r.albums || []
      keep('artist', a)
      albums.forEach(function (x) { keep('album', x) })
      page = { key: 'artist:' + a.dz_id, kind: 'artist', dz: a.dz_id, ids: (r.top || []).map(function (s) { return s.id }) }
      M.setCur({ tracks: top10, albumName: '', key: 'catalog-artist:' + dz })
      M.wash(a.cover_url)
      var full = albums.filter(function (x) { return x.album_type === 'album' || x.album_type === 'compilation' })
      var short = albums.filter(function (x) { return full.indexOf(x) < 0 })
      var h = M.hero({ html: M.cover(a.cover_url, '', 640, true), cls: 'mu-round' }, 'Artist', a.name, M.facts([a.nb_fan ? M.plural(a.nb_fan, 'fan') : '', albums.length ? M.plural(albums.length, 'release') : '']))
      h += actions(top10)
      if (top10.length) h += M.sectionTitle('Popular') + M.trackList(top10, { art: true, album: true })
      if (full.length) h += M.sectionTitle('Albums', String(full.length)) + '<div class="mu-grid">' + full.map(M.albumCardType).join('') + '</div>'
      if (short.length) h += M.sectionTitle('Singles and EPs', String(short.length)) + '<div class="mu-grid">' + short.map(M.albumCardType).join('') + '</div>'
      M.render(h)
    } catch (e) { if (M.isCurrentView(epoch)) M.view.innerHTML = M.empty('Could not load this artist', 'Check your connection and try again.') }
  }
  async function viewAlbum (dz, again) {
    M.setActive(''); var epoch = M.startView(['catalog-album', dz], again)
    try {
      var r = await M.jget('/music/api/catalog/album/' + encodeURIComponent(dz))
      if (!M.isCurrentView(epoch)) return
      if (r.level) level = r.level
      var al = r.album, tracks = (r.tracks || []).map(function (s, i) { return Object.assign({}, row(s), { track_number: i + 1 }) })
      keep('album', al)
      page = { key: 'album:' + al.dz_id, kind: 'album', dz: al.dz_id, ids: (r.tracks || []).map(function (s) { return s.id }) }
      M.setCur({ tracks: tracks, albumName: al.name, key: 'catalog-album:' + dz })
      M.wash(al.cover_url)
      var h = M.hero({ html: M.cover(al.cover_url, '', 640, true) }, M.typeLabel(al.album_type) || 'Album', al.name,
        M.facts(['<strong>' + M.artistLinks(al.artists) + '</strong>', M.esc(al.year || ''), M.esc(M.plural(al.total_tracks || tracks.length, 'song')), M.esc(M.totalDur(tracks.filter(function (t) { return !isDz(t.id) })))]))
      h += actions(tracks)
      h += tracks.length ? M.trackList(tracks, {}) : M.empty('This album has no tracks')
      M.render(h)
    } catch (e) { if (M.isCurrentView(epoch)) M.view.innerHTML = M.empty('Could not load this album', 'Check your connection and try again.') }
  }

  // ---- Following (library rail) --------------------------------------------------------------
  async function loadFollows (boot) {
    var el = document.getElementById('muRailFollows')
    if (!el) return
    var arr = Array.isArray(boot) ? boot : null
    if (!arr) try { arr = await M.jget('/music/api/follows') } catch (e) { return }
    el.innerHTML = arr.length ? '<h3 class="mu-lib-group">Following</h3>' + arr.map(function (a) {
      return '<button type="button" class="mu-lib-row" data-cat-artist="' + M.esc(a.dz_id) + '" title="' + M.esc(a.name) + '">' +
        '<span class="mu-lib-art mu-round">' + M.cover(a.cover_url, '', 96) + '</span>' +
        '<span class="mu-lib-text"><span class="mu-lib-name">' + M.esc(a.name) + '</span><span class="mu-lib-sub">Artist</span></span></button>'
    }).join('') : ''
  }
  var follows = document.getElementById('muRailFollows')
  if (follows) {
    follows.addEventListener('click', function (e) {
      var b = e.target.closest('[data-cat-artist]')
      if (b) { viewArtist(+b.getAttribute('data-cat-artist')); M.closeRail() }
    })
    loadFollows(window.MU_BOOT && MU_BOOT.follows)  // rides with the page; later refreshes fetch
  }

  return {
    views: { 'catalog-artist': viewArtist, 'catalog-album': viewAlbum },
    level: function () { return level },
    rowAction: rowAction, cardAction: cardAction, cardNote: cardNote,
    rowClick: rowClick, act: act, watch: watch,
    topHtml: topHtml, search: search, abortSearch: abortSearch, afterRender: afterRender
  }
}
