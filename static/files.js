/* ============================================================================
   files.js — Frost Files view logic (from scratch).
   Fetches the existing JSON APIs (/files/list, /search, /trash/*, /upload,
   /folder/create, …) and calls window.OneGyCrypto for all E2EE work — names,
   thumbnails, upload encryption, download decryption. The crypto is never
   re-implemented here; this file is UI + orchestration only.
   ========================================================================== */
(function () {
  'use strict'

  // files.html puts the on-demand module URLs on this tag (loadExtra).
  var extrasTag = document.currentScript

  // ---- State ---------------------------------------------------------------
  var SEARCH_PAGE = 200      // search hits rendered per "Show more"
  var S = {
    folderId: null,          // current folder (null = root)
    rootName: rootLabel(window.__FX_ROOT_NAME__),
    folders: [], files: [],  // current listing (names decrypted in place)
    breadcrumbs: [],
    sidebar: [],             // flat folder tree
    treeSeq: null,           // server tree_seq S.sidebar was built from
    view: 'grid',
    sort: 'name',
    sel: new Set(),          // "f<id>" files, "d<id>" folders
    multi: false,            // true when built via checkbox / Ctrl / Shift / Ctrl+A
    lastFocus: null,         // keyboard + range endpoint
    anchor: null,            // shift-range anchor (set on non-shift select)
    trashMode: false,
    searchLimit: SEARCH_PAGE,
    loadFailed: false,       // last listing load errored (empty !== "nothing there")
    treeOpen: new Set(['root']) // expanded sidebar folder ids
  }

  // The server default root name is the legacy uppercase 'FILES'.
  function rootLabel (n) { return (!n || n === 'FILES') ? 'Files' : n }
  var $ = function (id) { return document.getElementById(id) }
  var el = { view: null }
  var mobileViewMedia = window.matchMedia('(max-width:620px)')

  // Monotonic listing token. Fast tree clicks and the 260 ms search debounce
  // can overlap, and a slower earlier response used to win — leaving S.folderId
  // disagreeing with what is rendered, so the next upload / New folder targeted
  // a folder that was not on screen. Every load takes a token and abandons its
  // result after each await once a newer load has started.
  var loadSeq = 0
  function newLoad () { return ++loadSeq }
  function stale (seq) { return seq !== loadSeq }

  // ---- Small helpers -------------------------------------------------------
  function csrf () {
    var m = document.querySelector('meta[name="csrf-token"]')
    return m ? m.getAttribute('content') : ''
  }
  function esc (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }
  function keyOf (item, isFolder) { return (isFolder ? 'd' : 'f') + item.id }
  function haveKeys () { return typeof OneGyCrypto !== 'undefined' && OneGyCrypto.hasSessionKeys && OneGyCrypto.hasSessionKeys() }
  function toast (m, c) { if (window.showToast) window.showToast(m, c) }
  // Pull the server's own error string off a failed response so the toast says
  // what actually went wrong instead of a generic message.
  async function errText (r) {
    var d = null
    try { d = await r.json() } catch (e) {}
    return String((d && d.error) || ('HTTP ' + r.status))
  }

  var ICON = {
    folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M4 20V6a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2z"/></svg>',
    lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="10" width="16" height="11" rx="1"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>',
    // Two-tone filled folder; .fx-fold-front tilts open on drop hover (files.css)
    folderFill: '<svg class="fx-fold" viewBox="0 0 24 24" aria-hidden="true"><path class="fx-fold-back" d="M2.5 6.2A2.2 2.2 0 0 1 4.7 4h4.1c.55 0 1.08.2 1.48.58L11.8 6h7.5a2.2 2.2 0 0 1 2.2 2.2v9.6a2.2 2.2 0 0 1-2.2 2.2H4.7a2.2 2.2 0 0 1-2.2-2.2z"/><path class="fx-fold-front" d="M2.5 9.4A1.4 1.4 0 0 1 3.9 8h16.2a1.4 1.4 0 0 1 1.4 1.4v8.4a2.2 2.2 0 0 1-2.2 2.2H4.7a2.2 2.2 0 0 1-2.2-2.2z"/></svg>',
    drive: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 13.5 6 6.2A2 2 0 0 1 7.9 5h8.2a2 2 0 0 1 1.9 1.2l2.5 7.3"/><rect x="3.5" y="13.5" width="17" height="5.5" rx="1.8"/><path d="M16.5 16.25h.01"/></svg>',
    chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9.5 6 6 6-6 6"/></svg>'
  }
  // File kinds drive the type colour (data-kind → --k in files.css) and the
  // list view's Kind column.
  var KIND = {}
  ;[['image', 'jpg jpeg png gif webp bmp svg avif apng ico jfif heic heif tif tiff psd raw dng cr2 cr3 nef arw raf orf rw2'], ['pdf', 'pdf'],
    ['archive', 'zip rar 7z tar gz tgz bz2 xz zst iso dmg'], ['sheet', 'csv tsv xls xlsx ods numbers'],
    ['doc', 'txt md rtf doc docx odt pages ppt pptx odp key log epub'],
    ['code', 'js ts tsx jsx py go rs c cpp h hpp java rb php sh bash html css scss json xml yaml yml toml sql lua swift kt ini cfg conf env bat ps1 r pl diff makefile'],
    ['audio', 'mp3 wav ogg m4a aac flac opus oga weba m4b wma'], ['video', 'mp4 webm mov mkv avi wmv flv m4v 3gp mpg mpeg']
  ].forEach(function (g) { g[1].split(' ').forEach(function (e) { KIND[e] = g[0] }) })
  var KIND_NOUN = { image: 'image', pdf: 'document', archive: 'archive', sheet: 'spreadsheet', doc: 'document', code: 'file', audio: 'audio', video: 'video', file: 'file' }
  function kindOf (item) { var e = extOf(item.name, item.extension); return KIND[e] || (isDotenvName(item.name) ? 'code' : 'file') }
  function kindLabel (item, isFolder) {
    if (isFolder) return 'Folder'
    var e = extOf(item.name, item.extension)
    return e ? e.toUpperCase() + ' ' + KIND_NOUN[kindOf(item)] : 'File'
  }
  function pageIcon () {
    return '<svg class="fx-page" viewBox="0 0 40 48" aria-hidden="true"><path class="fx-page-body" d="M7 1.5h18.5L37.5 13.5V42A4.5 4.5 0 0 1 33 46.5H7A4.5 4.5 0 0 1 2.5 42V6A4.5 4.5 0 0 1 7 1.5z"/><path class="fx-page-fold" d="M25.5 1.5v8.5a3.5 3.5 0 0 0 3.5 3.5h8.5z"/></svg>'
  }
  // Small glyph for rows / ghosts; large doc (page + ext label) for tiles.
  function itemIcon (item, isFolder) {
    if (isFolder) return '<span class="fx-ico" data-kind="folder">' + ICON.folderFill + '</span>'
    return '<span class="fx-ico" data-kind="' + kindOf(item) + '">' + pageIcon() + '</span>'
  }
  function docIcon (item) {
    var ext = extOf(item.name, item.extension)
    return '<span class="fx-doc" data-kind="' + kindOf(item) + '">' + pageIcon() + (ext ? '<span class="fx-doc-ext">' + esc(ext.slice(0, 4)) + '</span>' : '') + '</span>'
  }
  var IMG_EXT = { jpg: 1, jpeg: 1, png: 1, gif: 1, webp: 1, bmp: 1, svg: 1, avif: 1, apng: 1, ico: 1, jfif: 1 }
  var AUDIO_EXT = { mp3: 1, wav: 1, ogg: 1, m4a: 1, aac: 1, flac: 1, opus: 1, oga: 1, weba: 1, m4b: 1 }
  var THUMB_EXT = {
    jpg: 1, jpeg: 1, png: 1, gif: 1, bmp: 1, webp: 1, avif: 1, apng: 1, ico: 1, jfif: 1,
    txt: 1, md: 1, log: 1, csv: 1, json: 1, xml: 1, yaml: 1, yml: 1, py: 1, js: 1,
    html: 1, css: 1, sh: 1, bat: 1, ini: 1, cfg: 1, conf: 1, c: 1, cpp: 1, h: 1,
    hpp: 1, lua: 1, rb: 1, rs: 1, go: 1, java: 1, ts: 1, tsx: 1, jsx: 1, toml: 1,
    ps1: 1, sql: 1, r: 1, swift: 1, kt: 1, php: 1, pl: 1, diff: 1, makefile: 1, env: 1,
    mp4: 1, webm: 1, ogg: 1, mov: 1, mkv: 1, avi: 1, wmv: 1, flv: 1, m4v: 1, '3gp': 1
  }
  function extOf (name, ext) {
    if (ext) return ext.replace(/^\./, '').toLowerCase()
    var m = /\.([a-z0-9]+)$/i.exec(name || ''); return m ? m[1].toLowerCase() : ''
  }
  function isDotenvName (name) {
    var base = String(name || '').split(/[/\\]/).pop().toLowerCase()
    return base === '.env' || base.indexOf('.env.') === 0
  }
  // E2EE thumbs cannot be generated server-side. Fernet image/text/video tiles
  // always expose data-thumb so /file/<id>/thumbnail can fill a missing render
  // on first view (upload-time daemon may have skipped the semaphore).
  function canThumb (item) {
    if (!item) return false
    if (item.has_thumbnail) return true
    if (item.is_e2e) return false
    if (item.thumbnailable) return true
    var ext = extOf(item.name, item.extension)
    return THUMB_EXT[ext] === 1 || isDotenvName(item.name)
  }

  // ---- Crypto: decrypt listing names (reuse OneGyCrypto) -------------------
  // Decrypted names (and file keys) by item id + ciphertext, so a reload, the
  // sidebar and the search index only decrypt items that are new or changed.
  // An entry is the in-flight promise: an item in several lists decrypts once.
  var nameCache = new Map()
  var NAME_CACHE_MAX = 50000
  function cachedDecrypt (key, job) {
    var p = nameCache.get(key)
    if (!p) {
      p = job().then(null, function () { return null })
      // Failures are not kept: the next load tries again, as before.
      p.then(function (v) { if (!v && nameCache.get(key) === p) nameCache.delete(key) })
      nameCache.set(key, p)
      if (nameCache.size > NAME_CACHE_MAX) nameCache.delete(nameCache.keys().next().value)
    }
    return p
  }
  async function decryptNames (files, folders) {
    if (!haveKeys()) return
    var masterKey
    try { masterKey = await OneGyCrypto.getMasterKeyFromSession() } catch (e) { return }
    if (!masterKey) return

    var fJobs = (files || []).filter(function (f) { return f.encrypted_name && f.name_nonce && f.encrypted_file_key }).map(async function (f) {
      var v = await cachedDecrypt(['f', f.id, f.encrypted_name, f.name_nonce, f.encrypted_file_key, f.file_key_nonce].join('|'), async function () {
        var fk = await OneGyCrypto.unwrapFileKeyWithMasterKey(f.encrypted_file_key, f.file_key_nonce, masterKey)
        if (!fk) return null
        var n = await OneGyCrypto.decryptFileName(f.encrypted_name, f.name_nonce, fk)
        return n ? { name: n, fileKey: fk } : null
      })
      if (v) { f.name = v.name; f._dec = true; f._fileKey = v.fileKey }
    })
    var dJobs = (folders || []).filter(function (d) { return d.encrypted_name && d.name_nonce && d.encrypted_name_key && d.name_key_nonce }).map(async function (d) {
      var v = await cachedDecrypt(['d', d.id, d.encrypted_name, d.name_nonce, d.encrypted_name_key, d.name_key_nonce].join('|'), async function () {
        var nk = await OneGyCrypto.unwrapFolderNameKey(d.encrypted_name_key, d.name_key_nonce, masterKey)
        var n = await OneGyCrypto.decryptFolderName(d.encrypted_name, d.name_nonce, nk)
        return n ? { name: n } : null
      })
      if (v) { d.name = v.name; d._dec = true }
    })
    await Promise.all(fJobs.concat(dJobs))
  }
  // Some folder/file names come through as the literal placeholder "encrypted".
  function displayName (item, isFolder) {
    if (item._dec) return item.name
    if (item.is_e2e && (item.name === 'encrypted' || !item.name)) return isFolder ? 'Encrypted folder' : 'Encrypted file'
    return item.name || (isFolder ? 'Folder' : 'File')
  }

  // ---- E2EE unlock (logged in, but keys not yet in this browser session) ---
  // Mirrors the old dashboard's unlock banner: fetch the encrypted key material
  // for the current session, derive the wrapping key from the password, unwrap
  // the master key, and cache it. No re-implementation of the crypto itself.
  function hasE2EContent () {
    return S.files.some(function (f) { return f.is_e2e }) || S.folders.some(function (f) { return f.is_e2e })
  }
  function updateLockBar () {
    var lb = $('fxLockBar'); if (!lb) return
    lb.hidden = !(hasE2EContent() && !haveKeys())
  }
  async function unlockKeys (pw) {
    var r = await fetch('/api/keys', { headers: { 'X-Requested-With': 'XMLHttpRequest' } })
    if (!r.ok) throw new Error('keys')
    var kd = await r.json()
    if (!kd.has_e2ee_keys) { toast('This account has no encryption keys', 'error'); return null }
    var wrap = pw, sk = null
    if (kd.split_key_version >= 1 && kd.auth_token_salt) {
      sk = await OneGyCrypto.deriveAuthAndWrappingKeys(pw, kd.auth_token_salt)
      wrap = sk.wrappingKey
    }
    // AUDIT FIX: only a failed unwrap means a wrong password; other failures throw.
    var res
    try {
      res = await OneGyCrypto.unlockUserKeys(wrap, {
        encryptedMasterKey: kd.encrypted_master_key, masterKeyNonce: kd.master_key_nonce, masterKeySalt: kd.master_key_salt,
        encryptedPrivateKey: kd.encrypted_private_key, privateKeyNonce: kd.private_key_nonce
      })
    } catch (e) { return false }
    await OneGyCrypto.storeMasterKeyInSession(res.masterKey)
    if (res.privateKey && OneGyCrypto.storePrivateKeyInSession) { try { await OneGyCrypto.storePrivateKeyInSession(res.privateKey) } catch (e) {} }
    // Phones: offer a fingerprint, face or PIN for next time, while the password is at hand.
    if (sk && window.OneGyQuickUnlock) { try { await OneGyQuickUnlock.offer(document.querySelector('#fxLockBar .fx-lock-card'), { authToken: sk.authToken, masterKey: res.masterKey, username: kd.username }) } catch (e) {} }
    return true
  }

  // ---- Sorting -------------------------------------------------------------
  // Names are lower-cased once per item, not per comparison. The last result
  // per kind is kept: S.files / S.folders are only ever reassigned, so a view
  // change, "Show more" or a preview of the same listing sorts nothing again.
  var sortMemo = {}
  function sortItems (arr, isFolder) {
    var s = S.sort, memo = sortMemo[isFolder ? 'd' : 'f']
    if (memo && memo.src === arr && memo.sort === s) return memo.out
    var a = arr.map(function (x) { return { x: x, n: displayName(x, isFolder).toLowerCase() } })
    a.sort(function (p, q) {
      var x = p.x, y = q.x, nx = p.n, ny = q.n
      switch (s) {
        case 'name-desc': return ny < nx ? -1 : ny > nx ? 1 : 0
        case 'size': return (y.size || 0) - (x.size || 0)
        case 'size-asc': return (x.size || 0) - (y.size || 0)
        case 'date': return (y.updated_at_iso || y.upload_date_iso || '') < (x.updated_at_iso || x.upload_date_iso || '') ? -1 : 1
        case 'date-asc': return (x.updated_at_iso || x.upload_date_iso || '') < (y.updated_at_iso || y.upload_date_iso || '') ? -1 : 1
        default: return nx < ny ? -1 : nx > ny ? 1 : 0
      }
    })
    var out = a.map(function (p) { return p.x })
    sortMemo[isFolder ? 'd' : 'f'] = { src: arr, sort: s, out: out }
    return out
  }

  // ---- Data load -----------------------------------------------------------
  // What the view currently shows ('f:<id>' | 'trash' | 'search'). A reload of
  // the same listing (after a move, rename, upload...) swaps content in place;
  // only real navigation dims the old listing, then fades the new one in.
  var shownKey = null
  var skelTimer = null
  function beginLoad (key) {
    var nav = key !== shownKey
    clearTimeout(skelTimer)
    if (nav) {
      stopThumbs()
      el.view.classList.add('is-loading')
      skelTimer = setTimeout(skeleton, shownKey == null ? 0 : 220)
    }
    return nav
  }
  function endLoad (key) { clearTimeout(skelTimer); el.view.classList.remove('is-loading'); shownKey = key }
  // files.html starts the first listing request inline, before the deferred
  // scripts: take that response once if it is for this URL, else fetch.
  async function fetchListing (url) {
    var pre = window.__FX_PREFETCH__
    window.__FX_PREFETCH__ = null
    if (pre && pre.url === url) { try { return await pre.p } catch (e) {} }
    return fetch(url, { headers: { 'X-Requested-With': 'XMLHttpRequest' } })
  }
  // The session ran out while the page sat open (6 h idle): load the page for
  // real so the server sends it to sign-in. The desktop app signs its view in
  // again there and comes back to this path.
  function sessionExpired (r, path) {
    if (r.status !== 401) return false
    location.assign(path)
    return true
  }

  async function loadFolder (id, opts) {
    opts = opts || {}
    var seq = newLoad()
    var key = 'f:' + (id == null ? 'root' : id)
    var nav = beginLoad(key)
    if (nav) resetSearchBox()
    // reload() must re-run the folder being opened, not the one still shown:
    // S.folderId only changes once the response lands.
    S.navFolderId = id
    S.searchQ = ''
    S.trashMode = false
    $('fxTrashBtn').classList.remove('is-active')
    var restoreAllBtn = $('restoreAllBtn'); if (restoreAllBtn) restoreAllBtn.hidden = true
    $('fxNewFolder').hidden = false; $('fxUploadBtn').hidden = false
    // clearSel, not resetSelState: the selection bar must close now, not stay
    // up with a dead count until the listing lands (or forever if it fails).
    if (!opts.keepSel) clearSel()
    var url = (id == null) ? '/files/list' : '/files/list/' + id
    try {
      var r = await fetchListing(withTreeSeq(url))
      if (stale(seq)) return
      if (!r.ok) {
        if (sessionExpired(r, id == null ? '/files' : '/files/folder/' + id)) return
        if (opts.fallbackRoot && r.status === 404 && id != null) return loadFolder(null)
        throw new Error('HTTP ' + r.status)
      }
      var d = await r.json()
      if (stale(seq)) return
      S.loadFailed = false
      S.folderId = d.current_folder_id != null ? d.current_folder_id : null
      S.folders = d.folders || []
      S.files = d.files || []
      S.breadcrumbs = d.breadcrumbs || []
      if (d.root_folder_name) S.rootName = rootLabel(d.root_folder_name)
      await Promise.all([decryptNames(S.files, S.folders), decryptNames(null, S.breadcrumbs)])
      if (stale(seq)) return
      if (opts.keepSel) pruneSel()
      endLoad('f:' + (S.folderId == null ? 'root' : S.folderId))
      renderStorage(d)
      renderTrashCount(d.trash_count || 0)
      renderBreadcrumb()
      render(nav)
      if (window.MusicPlayer && MusicPlayer.onFolderChanged) MusicPlayer.onFolderChanged()
      updateSelbar()
      // Compare with the URL, not the previous folder: leaving /trash for the
      // root keeps S.folderId null but must still get its own history entry.
      var path = S.folderId == null ? '/files' : '/files/folder/' + S.folderId
      if (!opts.noPush && window.location.pathname !== path) history.pushState({ fx: true, folderId: S.folderId }, '', path)
      // The tree holds every folder in the account, so it comes after the
      // listing; the previous (decrypted) tree stays until then.
      await setSidebar(d.sidebar_unchanged ? null : (d.sidebar_folders || []), seq, d.tree_seq)
    } catch (e) {
      if (stale(seq)) return
      endLoad(null)
      S.loadFailed = true
      S.loadError = 'Could not load this folder.'
      // The previous listing is no longer on screen: keyboard actions
      // (Ctrl+A, Delete) must not act on it.
      S.folders = []; S.files = []
      resetSelState(); updateSelbar()
      render()
    }
  }

  async function loadTrash (opts) {
    opts = opts || {}
    var seq = newLoad()
    var nav = beginLoad('trash')
    if (nav) resetSearchBox()
    // Trash actions (restore, ...) reload through here: the live index changed.
    searchIndex = null
    S.searchQ = ''
    S.trashMode = true; clearSel()
    $('fxNewFolder').hidden = true; $('fxUploadBtn').hidden = true
    try {
      var r = await fetchListing(withTreeSeq('/trash/list'))
      if (stale(seq)) return
      // A JSON error body used to be parsed as an empty listing, which renders
      // "Trash is empty" — telling the user their deleted data is already gone
      // when the request merely failed.
      if (sessionExpired(r, '/trash')) return
      if (!r.ok) throw new Error('HTTP ' + r.status)
      var d = await r.json()
      if (stale(seq)) return
      S.loadFailed = false
      S.folderId = null
      S.folders = d.folders || []
      S.files = d.files || []
      await decryptNames(S.files, S.folders)
      if (stale(seq)) return
      S.breadcrumbs = []
      endLoad('trash')
      renderStorage(d)
      renderTrashCount(d.trash_count || 0)
      renderBreadcrumb()
      render(nav)
      var restoreAllBtn = $('restoreAllBtn')
      if (restoreAllBtn) restoreAllBtn.hidden = !(S.files.length || S.folders.length)
      updateSelbar()
      if (!opts.noPush && window.location.pathname !== '/trash') history.pushState({ fx: true, trash: true }, '', '/trash')
      await setSidebar(d.sidebar_unchanged ? null : (d.sidebar_folders || []), seq, d.tree_seq)
    } catch (e) {
      if (stale(seq)) return
      endLoad(null)
      S.loadFailed = true
      S.loadError = 'Could not load the trash. Nothing has been deleted. Reload to try again.'
      S.folders = []; S.files = []; S.breadcrumbs = []
      var restoreAllBtn = $('restoreAllBtn'); if (restoreAllBtn) restoreAllBtn.hidden = true
      render()
    }
    document.querySelectorAll('.fx-tree-row').forEach(function (r) { r.classList.remove('is-active') })
    $('fxTrashBtn').classList.add('is-active')
  }

  // The listing calls send the tree_seq of the tree on screen; the server then
  // leaves an unchanged tree out (sidebar_unchanged).
  function withTreeSeq (url) { return S.treeSeq == null ? url : url + '?tree_seq=' + encodeURIComponent(S.treeSeq) }
  // Decrypts and paints a new sidebar tree, unless a newer load has started.
  // sidebar null: the tree on screen is still current, so only the open path
  // and the active row follow the new folder (names left encrypted while the
  // keys were locked get another try).
  async function setSidebar (sidebar, seq, treeSeq) {
    if (!sidebar) {
      var undecrypted = haveKeys() && S.sidebar.some(function (f) { return f.is_e2e && f.encrypted_name && !f._dec })
      if (undecrypted) await decryptNames(null, S.sidebar)
      if (stale(seq)) return
      var opened = S.treeOpen.size
      if (!S.trashMode) openActiveTreePath()
      if (undecrypted || S.treeOpen.size !== opened || !markTreeActive()) renderSidebar()
      return
    }
    await decryptNames(null, sidebar)
    if (stale(seq)) return
    S.sidebar = sidebar
    S.treeSeq = treeSeq == null ? null : treeSeq
    if (!S.trashMode) openActiveTreePath()
    renderSidebar(!S._sbAnimated); S._sbAnimated = true
  }
  // Moves .is-active to the open folder's row; false when no tree is painted.
  function markTreeActive () {
    var rows = document.querySelectorAll('#fxTree .fx-tree-row')
    if (!rows.length) return false
    var cur = S.trashMode ? null : (S.folderId == null ? '' : String(S.folderId))
    rows.forEach(function (r) { r.classList.toggle('is-active', r.getAttribute('data-fid') === cur) })
    return true
  }

  // Re-run whatever is on screen (folder, trash or search results) after a
  // mutation, so a rename or upload does not silently drop the search view.
  // Every mutation comes through here, so the search index goes too.
  function reload (opts) {
    searchIndex = null
    if (S.trashMode) return loadTrash()
    if (S.searchQ) return doSearch(S.searchQ, opts)
    return loadFolder(S.navFolderId, opts)
  }

  // ---- Rendering: chrome ---------------------------------------------------
  function fmtBytes (b) { if (!b) return '0 B'; var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024))); return (b / Math.pow(1024, i)).toFixed(i ? 1 : 0) + ' ' + u[i] }
  function renderStorage (d) {
    // Exact bytes: storage_used_gb is rounded to 0.01 GB, which showed "0 / 25 GB" for anything under ~5 MB
    var used = d.storage_used_bytes, lim = d.storage_limit_gb
    if (used == null) return
    $('fxStorageTxt').textContent = fmtBytes(used) + ' of ' + lim + ' GB'
    var pct = lim > 0 ? Math.min(100, (used / (lim * 1073741824)) * 100) : 0
    var f = $('fxMeter'); f.style.width = pct + '%'
    f.classList.toggle('is-warn', pct >= 75 && pct < 90)
    f.classList.toggle('is-bad', pct >= 90)
  }
  function renderTrashCount (n) {
    var b = $('fxTrashCount'); b.textContent = n; b.hidden = !(n > 0)
  }
  var prevCrumbKeys = []
  function renderBreadcrumb () {
    var bc = $('fxBcrumb'); bc.innerHTML = ''
    // Segments that were not in the previous path (plus the new current one)
    // get a quick slide-in; unchanged ancestors stay put.
    var keys = ['root']
    if (S.trashMode) keys.push('trash')
    else if (S.searchQ) keys.push('search')
    else S.breadcrumbs.forEach(function (b) { keys.push(String(b.id)) })
    var changed = keys.join('/') !== prevCrumbKeys.join('/')
    function isNew (i) { return prevCrumbKeys[i] !== keys[i] || (changed && i === keys.length - 1) }
    var home = document.createElement('button')
    home.className = 'fx-bc-item' + ((S.folderId == null && !S.trashMode) ? ' is-current' : '') + (isNew(0) ? ' fx-bc-in' : '')
    home.textContent = S.rootName
    home.title = S.rootName
    home.setAttribute('data-fid', '')
    home.onclick = function () { loadFolder(null) }
    bc.appendChild(home)
    if (S.trashMode || S.searchQ) {
      home.classList.remove('is-current')
      bc.appendChild(sep(isNew(1))); var t = document.createElement('span'); t.className = 'fx-bc-item is-current' + (isNew(1) ? ' fx-bc-in' : ''); t.textContent = S.trashMode ? 'Trash' : 'Search results'; bc.appendChild(t); prevCrumbKeys = keys; renderUp(); fitCrumbs(); return
    }
    S.breadcrumbs.forEach(function (b, i) {
      var anim = isNew(i + 1)
      bc.appendChild(sep(anim))
      var isLast = i === S.breadcrumbs.length - 1
      var btn = document.createElement('button')
      btn.className = 'fx-bc-item' + (isLast ? ' is-current' : '') + (anim ? ' fx-bc-in' : '')
      btn.textContent = displayName(b, true)
      btn.title = btn.textContent
      btn.setAttribute('data-fid', b.id)
      if (!isLast) btn.onclick = function () { loadFolder(b.id) }
      bc.appendChild(btn)
    })
    prevCrumbKeys = keys
    renderUp()
    fitCrumbs()
    function sep (anim) { var s = document.createElement('span'); s.className = 'fx-bc-sep' + (anim ? ' fx-bc-in' : ''); s.setAttribute('aria-hidden', 'true'); s.innerHTML = ICON.chev; return s }
  }
  // Up a level (a back arrow on phones, where the path shows only the current
  // folder). Disabled at the root, in Trash and in search. Takes drops.
  function canGoUp () { return S.folderId != null && !S.trashMode && !S.searchQ }
  function renderUp () {
    var b = $('fxUp'), can = canGoUp(), p = can ? parentFolderId() : null
    var label = can ? 'Up to ' + folderLabel(p) : 'Up a level'
    b.disabled = !can
    b.title = can ? label + ' (Alt+\u2191)' : label
    b.setAttribute('aria-label', label)
    if (can) b.setAttribute('data-fid', p == null ? '' : p)
    else b.removeAttribute('data-fid')
  }
  // A path too long for the bar folds folders into a "…" crumb that lists
  // them: the middle ones first, then the root, then the parent, so the
  // current folder is the last thing cut short. If even that leaves it cut,
  // the toolbar goes .is-tight (New folder / Upload drop their labels) and
  // the path is fitted again. Runs after every render and whenever the
  // toolbar's room changes.
  var FOLDER_PATH = '<path d="M4 20V6a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2z"/>'
  function fitCrumbs () {
    var bc = $('fxBcrumb'); if (!bc) return
    bc.parentNode.classList.remove('is-tight')
    if (foldCrumbs(bc)) { bc.parentNode.classList.add('is-tight'); foldCrumbs(bc) }
  }
  // Returns true when the current folder still doesn't fit.
  function foldCrumbs (bc) {
    bc.querySelectorAll('.fx-bc-more, .fx-bc-more-sep').forEach(function (n) { n.remove() })
    bc.querySelectorAll('.is-folded').forEach(function (n) { n.classList.remove('is-folded') })
    var crumbs = bc.querySelectorAll('.fx-bc-item'), n = crumbs.length, order = [], more = null
    for (var i = 1; i < n - 2; i++) order.push(i)
    if (n > 1) order.push(0)
    if (n > 2) order.push(n - 2)
    bc.classList.add('is-fitting')
    // +1: the bar is sized to its content, so sub-pixel rounding alone can
    // make scrollWidth exceed clientWidth by one.
    for (var k = 0; k < order.length && bc.scrollWidth > bc.clientWidth + 1; k++) {
      if (!more) {
        more = document.createElement('button')
        more.type = 'button'; more.className = 'fx-bc-item fx-bc-more'; more.textContent = '\u2026'
        more.title = 'Show the hidden folders'; more.setAttribute('aria-label', 'Show the hidden folders')
        more.onclick = function () {
          var r = this.getBoundingClientRect()
          RdMenu.open(r.left, r.bottom + 4, Array.prototype.filter.call(crumbs, function (c) { return c.classList.contains('is-folded') }).map(function (c) {
            var fid = c.getAttribute('data-fid')
            return { label: c.textContent, icon: FOLDER_PATH, action: function () { loadFolder(fid === '' ? null : fid) } }
          }))
        }
        var s = crumbs[1].previousSibling.cloneNode(true); s.classList.add('fx-bc-more-sep'); s.classList.remove('fx-bc-in')
        bc.insertBefore(more, crumbs[1]); bc.insertBefore(s, crumbs[1])
      }
      var c = crumbs[order[k]]
      c.classList.add('is-folded'); c.nextSibling.classList.add('is-folded')
    }
    var cut = bc.scrollWidth > bc.clientWidth + 1
    bc.classList.remove('is-fitting')
    return cut
  }

  function renderSidebar (animate) {
    // Animate only on fresh folder loads; open/close toggles rebuild the tree
    // and must not replay the entrance (it would flicker on every toggle).
    // A just-toggled-open branch (S.treeReveal) gets its own quick reveal.
    var tree = $('fxTree'); tree.classList.toggle('is-anim', !!animate); tree.innerHTML = ''
    var byParent = {}
    S.sidebar.forEach(function (f) { var p = f.parent_id || 'root'; (byParent[p] = byParent[p] || []).push(f) })
    var revealKey = S.treeReveal; S.treeReveal = null
    var revealIdx = 0
    // Root row
    var rootOpen = S.treeOpen.has('root')
    var rootRow = mkTreeRow({ id: null, name: S.rootName, is_e2e: true }, 0, rootOpen, byParent['root'] && byParent['root'].length)
    tree.appendChild(rootRow.el)
    function walk (parentKey, depth, reveal) {
      var kids = byParent[parentKey]; if (!kids) return
      kids.sort(function (a, b) { return displayName(a, true).toLowerCase() < displayName(b, true).toLowerCase() ? -1 : 1 })
      kids.forEach(function (f) {
        var hasKids = byParent[f.id] && byParent[f.id].length
        var open = S.treeOpen.has(String(f.id))
        var row = mkTreeRow(f, depth, open, hasKids)
        if (reveal) { row.el.classList.add('is-reveal'); row.el.style.setProperty('--ti', revealIdx++) }
        tree.appendChild(row.el)
        if (open) walk(f.id, depth + 1, reveal || String(f.id) === revealKey)
      })
    }
    if (!S.trashMode && S.folderId == null) rootRow.el.classList.add('is-active')
    if (rootOpen) walk('root', 1, revealKey === 'root')
    if (animate) for (var i = 0; i < tree.children.length; i++) tree.children[i].style.setProperty('--i', i)
    paintSyncs()
  }
  // Collapse a branch: fade its descendant rows out first, then rebuild the
  // tree (the rebuild is what actually removes them — the animation is cosmetic).
  function collapseTreeChildren (rowEl) {
    var depth = parseInt(rowEl.getAttribute('data-depth') || '0', 10)
    rowEl.classList.remove('is-open')
    var doomed = [], n = rowEl.nextElementSibling
    while (n && parseInt(n.getAttribute('data-depth') || '0', 10) > depth) { doomed.push(n); n = n.nextElementSibling }
    if (!doomed.length) { renderSidebar(); return }
    doomed.forEach(function (d) { d.classList.add('is-closing') })
    setTimeout(renderSidebar, 120)
  }
  function openActiveTreePath () {
    S.treeOpen.add('root')
    if (S.folderId == null) return
    var byId = {}
    S.sidebar.forEach(function (f) { byId[String(f.id)] = f })
    var current = byId[String(S.folderId)]
    while (current) {
      if (current.parent_id != null) S.treeOpen.add(String(current.parent_id))
      current = current.parent_id == null ? null : byId[String(current.parent_id)]
    }
  }
  function revealTreeBranch (id) {
    S.treeOpen.add('root')
    if (id == null) return
    var byId = {}
    S.sidebar.forEach(function (f) { byId[String(f.id)] = f })
    var current = byId[String(id)]
    while (current) {
      S.treeOpen.add(String(current.id))
      current = current.parent_id == null ? null : byId[String(current.parent_id)]
    }
  }
  function mkTreeRow (f, depth, open, hasKids) {
    var row = document.createElement('div')
    row.className = 'fx-tree-row rd-side-row' + (open ? ' is-open' : '') + (f.id === S.folderId && !S.trashMode ? ' is-active' : '')
    row.setAttribute('data-fid', f.id == null ? '' : f.id)
    row.setAttribute('data-depth', depth)
    // Capped, so a deep branch never squeezes the name to nothing
    row.style.paddingLeft = 'min(' + (depth * 0.85) + 'rem, 45%)'
    var name = f.id == null ? f.name : displayName(f, true)
    row.innerHTML =
      (hasKids ? '<button type="button" class="fx-tree-toggle" title="TOGGLE FOLDER" aria-label="TOGGLE ' + esc(name) + '"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 18 6-6-6-6"/></svg></button>' : '<span class="fx-tree-spacer"></span>') +
      '<button type="button" class="fx-tree-link"><span class="fx-ico fx-tree-ico">' + (f.id == null ? ICON.drive : ICON.folder) + '</span><span class="fx-tree-name">' + esc(name) + '</span></button>' +
      '<span class="fx-tree-actions"><button type="button" class="fx-tree-action" data-tree-action="new" title="NEW SUBFOLDER" aria-label="NEW SUBFOLDER"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg></button>' +
      (f.id == null ? '' : '<button type="button" class="fx-tree-action is-danger" data-tree-action="delete" title="MOVE TO TRASH" aria-label="MOVE FOLDER TO TRASH"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg></button>') + '</span>'
    row.querySelector('.fx-tree-toggle') && (row.querySelector('.fx-tree-toggle').onclick = function (e) {
      e.stopPropagation()
      var key = f.id == null ? 'root' : String(f.id)
      if (S.treeOpen.has(key)) { S.treeOpen.delete(key); collapseTreeChildren(row) }
      else { S.treeOpen.add(key); S.treeReveal = key; renderSidebar() }
    })
    row.querySelector('.fx-tree-link').onclick = function () {
      loadFolder(f.id)
      closeSide()
    }
    row.querySelector('[data-tree-action="new"]').onclick = function (e) { e.stopPropagation(); newFolder(f.id, true) }
    var deleteButton = row.querySelector('[data-tree-action="delete"]')
    if (deleteButton) deleteButton.onclick = function (e) { e.stopPropagation(); deleteItems([{ item: f, isFolder: true }]) }
    return { el: row }
  }

  // ---- Desktop app: this computer's syncs (site-bridge.md onSyncs) ----------
  // Inside ONE.GY Desktop a folder this computer syncs gets a sync mark after
  // its name (tree and listing, coloured by state), and an icon after the
  // toolbar path shows how the open folder syncs, also anywhere below a sync's
  // folder (details in its tooltip); it opens the app's sync panel. In a browser there is no onSyncs, so none of this shows.
  var desk = window.onegyDesktop && typeof window.onegyDesktop.onSyncs === 'function' ? window.onegyDesktop : null
  var syncByFolder = {}
  var SYNC_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12a8 8 0 0 1-13.7 5.6M4 12a8 8 0 0 1 13.7-5.6"/><path d="M18 3v3.6h-3.6M6 21v-3.6h3.6"/></svg>'
  var SYNC_KIND = { two_way: 'Two-way sync', full: 'Whole drive sync', backup: 'Backup', archive: 'Upload only', mirror: 'Mirror' }
  var SYNC_WITH = {
    two_way: 'Syncs with this computer', full: 'Syncs with this computer', archive: 'Uploads from this computer, deletes are kept here',
    backup: 'Backup of this computer, read-only on one.gy', mirror: 'Copied to this computer, changes there do not come back'
  }
  var SYNC_TONE = { up_to_date: ' is-good', syncing: ' is-accent', issues: ' is-warn', error: ' is-warn' }
  function syncStateText (s) {
    switch (s.state) {
      case 'up_to_date': return 'Up to date'
      case 'syncing': return s.pending > 0 ? 'Syncing, ' + s.pending + ' left' : 'Syncing'
      case 'paused': return 'Paused'
      case 'issues': return s.issues + (s.issues === 1 ? ' issue' : ' issues')
      case 'offline': return 'Offline'
      case 'locked': return 'Locked'
      default: return 'Needs attention'
    }
  }
  function syncLabel (s) { return (SYNC_WITH[s.type] || SYNC_WITH.two_way) + ' · ' + syncStateText(s) }
  function syncFor (id) { return syncByFolder[id == null || id === '' ? 'root' : String(id)] }
  function onSyncs (list) {
    syncByFolder = {}
    list.forEach(function (s) { syncByFolder[s.folder_id == null ? 'root' : String(s.folder_id)] = s })
    paintSyncs()
  }
  // Adds, updates or removes the mark right after a name element.
  function markName (nameEl, s) {
    if (!nameEl) return
    var m = nameEl.nextElementSibling
    if (m && !m.classList.contains('fx-sync-mark')) m = null
    if (!s) { if (m) m.remove(); return }
    if (!m) { m = document.createElement('span'); m.className = 'fx-sync-mark'; m.setAttribute('role', 'img'); m.innerHTML = SYNC_ICON; nameEl.after(m) }
    m.setAttribute('data-sync-state', s.state)
    m.title = syncLabel(s)
    m.setAttribute('aria-label', syncLabel(s))
  }
  function paintSyncs () {
    if (!desk) return
    el.view.querySelectorAll('[data-folder="true"][data-id]').forEach(function (it) {
      markName(it.querySelector('.fx-item-name, .fx-name, .fx-col-name'), syncFor(it.getAttribute('data-id')))
    })
    document.querySelectorAll('#fxTree .fx-tree-row').forEach(function (r) { markName(r.querySelector('.fx-tree-name'), syncFor(r.getAttribute('data-fid'))) })
    var chip = $('fxSyncChip'), s = null
    if (!S.trashMode && !S.searchQ) {
      for (var i = S.breadcrumbs.length - 1; i >= 0 && !s; i--) s = syncFor(S.breadcrumbs[i].id)
      s = s || syncFor(null)
    }
    // The path only needs fitting again when the chip comes or goes: a
    // fit here after every render() forced a layout of the fresh listing.
    if (chip.hidden !== !s) { chip.hidden = !s; fitCrumbs() }
    if (!s) return
    chip.className = 'rd-pill fx-sync-chip' + (SYNC_TONE[s.state] || '')
    chip.setAttribute('data-sync-state', s.state)
    chip.innerHTML = SYNC_ICON
    var said = (SYNC_KIND[s.type] || SYNC_KIND.two_way) + ', ' + syncStateText(s) + '. ' + (SYNC_WITH[s.type] || SYNC_WITH.two_way) + '. Open in Sync'
    chip.title = said + '.'
    chip.setAttribute('aria-label', said)
    chip.onclick = function () {
      var u = document.querySelector('[data-desktop-sync][data-username]')
      if (u && typeof desk.openSync === 'function') desk.openSync({ username: u.getAttribute('data-username'), screen: s.issues ? 'issues' : 'syncs' })
    }
  }

  // ---- Rendering: listing --------------------------------------------------
  function skeleton () {
    el.view.classList.remove('is-enter')
    stopMore()
    keyNodes = null
    el.view.innerHTML = '<div class="fx-skel">' + Array(9).join('<div class="fx-skel-card"></div>') + '</div>'
  }
  function errorState (msg) {
    return '<div class="fx-empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/></svg><h3>Something went wrong</h3><p>' + esc(msg) + '</p></div>'
  }
  function emptyState () {
    if (S.trashMode) return '<div class="fx-empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg><h3>Trash is empty</h3><p>Deleted files and folders will appear here.</p></div>'
    if (S.searchQ) return '<div class="fx-empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg><h3>No matches</h3><p>Nothing found for “' + esc(S.searchQ) + '”.</p></div>'
    return '<div class="fx-empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M4 20V6a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2z"/></svg><h3>This folder is empty</h3><p>Drop files here or upload them. Everything is end‑to‑end encrypted before it leaves your device.</p><button type="button" class="rd-btn rd-btn-primary" data-empty-upload>Upload files</button></div>'
  }

  // enter = this render follows a navigation: fade the listing in once.
  function render (enter) {
    updateLockBar()
    el.view.setAttribute('data-view', S.view)
    el.view.classList.toggle('is-enter', !!enter)
    var folders = sortItems(S.folders, true)
    var files = sortItems(S.files, false)
    // Search can match the whole account: show it a page at a time.
    var hidden = folders.length + files.length - S.searchLimit
    if (S.searchQ && hidden > 0) {
      folders = folders.slice(0, S.searchLimit)
      files = files.slice(0, Math.max(0, S.searchLimit - folders.length))
    }
    // The content below replaces every node, each rendered with selClass().
    listed = folders.map(function (f) { return keyOf(f, true) }).concat(files.map(function (f) { return keyOf(f, false) }))
    keyNodes = null
    marked = new Set(S.sel); if (S.lastFocus) marked.add(S.lastFocus)
    stopMore()
    // Failed loads leave the listing empty, so the error is derived here: a
    // later sort / view change must not repaint it as "Trash is empty".
    if (!folders.length && !files.length) { el.view.innerHTML = S.loadFailed ? errorState(S.loadError) : emptyState(); stopThumbs(); paintSyncs(); return }
    var fn = { grid: renderGrid, list: renderList, gallery: renderGallery, columns: renderColumns }[S.view] || renderGrid
    var n = { folders: folders.length, files: files.length }
    if (n.folders + n.files > RENDER_FIRST) {
      var nf = Math.min(n.folders, RENDER_FIRST), nfi = RENDER_FIRST - nf
      more = { folders: folders.slice(nf), files: files.slice(nfi), n: n }
      fn(folders.slice(0, nf), files.slice(0, nfi), n)
      watchMore()
    } else fn(folders, files, n)
    if (S.searchQ && hidden > 0) {
      (el.view.querySelector('.fx-col') || el.view).insertAdjacentHTML('beforeend', '<div class="fx-more"><button type="button" class="rd-btn rd-btn-ghost" data-show-more>Show more (' + hidden + ' not shown)</button></div>')
    }
    observeThumbs()
    columnPreview()
    paintSyncs()
  }

  // E2EE is the default, so it gets no badge; only exceptions are flagged.
  function badges (item, isFolder) {
    var b = ''
    if (!item.is_e2e && item.is_public) b += '<span class="fx-badge is-public">Public</span>'
    if (item.expires) b += '<span class="fx-badge is-exp">' + item.expires.value + item.expires.unit + '</span>'
    return b + (isFolder ? '' : backupMark(item))
  }
  // Remote backup of a file: words for the exceptions, a small icon for a
  // finished backup. No remote backup at all is the server's setup, not a
  // file's: that is in the details only.
  function backupMark (item) {
    var b = window.OneGyBackup && OneGyBackup.info(item.backup_status)
    if (!b || item.backup_status === 'unavailable') return ''
    var done = item.backup_status === 'backed_up'
    return '<span class="fx-badge fx-backup' + (b.tone ? ' is-' + b.tone : '') + (done ? ' is-icon' : '') + '" data-backup="' + item.backup_status + '" title="' + esc(b.label + ': ' + b.note) + '"' +
      (done ? ' role="img" aria-label="' + esc(b.label) + '"' : '') + '>' + b.icon + (done ? '' : '<span class="fx-backup-text">' + esc(b.label) + '</span>') + '</span>'
  }

  // A big listing renders RENDER_FIRST items, then RENDER_CHUNK more whenever
  // a sentinel after them nears the visible part of the view. Keys, selection
  // and keyboard moves cover every item; a node is made when it is reached.
  var RENDER_FIRST = 300
  var RENDER_CHUNK = 300
  var more = null            // { folders, files, n } not yet in the DOM
  var moreObs = null
  function stopMore () {
    if (moreObs) moreObs.disconnect()
    moreObs = null; more = null
  }
  function moreSentinel () { return el.view.querySelector('.fx-more-sentinel') }
  function watchMore () {
    var col = S.view === 'columns' && el.view.querySelector('.fx-col')
    ;(col || el.view).insertAdjacentHTML('beforeend', '<div class="fx-more-sentinel" aria-hidden="true"></div>')
    if (!('IntersectionObserver' in window)) { while (more) appendMore(); return }
    moreObs = new IntersectionObserver(function (ents) {
      if (ents.some(function (en) { return en.isIntersecting })) appendMore()
    }, { root: el.view, rootMargin: '1200px' })
    moreObs.observe(moreSentinel())
  }
  function itemHtml (item, isFolder) {
    switch (S.view) {
      case 'list': return listRow(item, isFolder)
      case 'columns': return colRow(item, isFolder)
      case 'gallery': return isFolder ? gridCard(item, true) : galItem(item)
      default: return gridCard(item, isFolder)
    }
  }
  // Where the next items of a kind go. Folders always come first, so a grid's
  // Files section may not exist yet.
  function moreTarget (isFolder) {
    if (S.view === 'list') return el.view.querySelector('.fx-list')
    if (S.view === 'columns') return el.view.querySelector('.fx-col')
    if (isFolder) return el.view.querySelector('.fx-grid[data-sec="d"]')
    if (S.view === 'gallery') return el.view.querySelector('.fx-gallery')
    var g = el.view.querySelector('.fx-grid[data-sec="f"]')
    if (!g) {
      moreSentinel().insertAdjacentHTML('beforebegin', sectionLabel('Files', more.n.files) + '<div class="fx-grid" data-sec="f"></div>')
      g = el.view.querySelector('.fx-grid[data-sec="f"]')
    }
    return g
  }
  function appendMore () {
    var s = more && moreSentinel()
    if (!s) { stopMore(); return }
    var fo = more.folders.splice(0, RENDER_CHUNK)
    var fi = more.files.splice(0, RENDER_CHUNK - fo.length)
    var thumbs = []
    ;[[fo, true], [fi, false]].forEach(function (part) {
      if (!part[0].length) return
      var box = moreTarget(part[1]), t = document.createElement('template')
      t.innerHTML = part[0].map(function (item) { return itemHtml(item, part[1]) }).join('')
      thumbs = thumbs.concat(Array.prototype.slice.call(t.content.querySelectorAll('[data-thumb]')))
      if (s.parentNode === box) box.insertBefore(t.content, s); else box.appendChild(t.content)
    })
    keyNodes = null
    watchThumbs(thumbs)
    paintSyncs()
    if (!more.folders.length && !more.files.length) { stopMore(); s.remove(); return }
    // A fresh observe reports at once if the sentinel is still near.
    if (moreObs) { moreObs.unobserve(s); moreObs.observe(s) }
  }

  function parentFolderId () { var b = S.breadcrumbs; return b.length > 1 ? b[b.length - 2].id : null }
  function folderGrid (folders, n) {
    if (!folders.length) return ''
    return sectionLabel('Folders', n.folders) + '<div class="fx-grid" data-sec="d">' + folders.map(function (f) { return gridCard(f, true) }).join('') + '</div>'
  }

  var TICK = '<span class="fx-check"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></span>'

  // GRID
  function renderGrid (folders, files, n) {
    var h = folderGrid(folders, n)
    if (files.length) { h += sectionLabel('Files', n.files) + '<div class="fx-grid" data-sec="f">'; files.forEach(function (f) { h += gridCard(f, false) }); h += '</div>' }
    el.view.innerHTML = h
  }
  function sectionLabel (label, n) { return '<div class="fx-section-label">' + label + '<span class="fx-section-count">' + n + '</span></div>' }
  function gridCard (item, isFolder) {
    var k = keyOf(item, isFolder)
    var nm = displayName(item, isFolder)
    var thumb = isFolder
      ? '<div class="fx-thumb">' + itemIcon(item, true) + '</div>'
      : fileThumb(item)
    var meta = isFolder
      ? (item.file_count || 0) + ' item' + ((item.file_count === 1) ? '' : 's')
      : (item.size_formatted || '')
    return '<div class="fx-item' + (isFolder ? ' is-folder' : '') + selClass(k) + '" data-k="' + k + '" data-id="' + item.id + '" data-folder="' + isFolder + '" draggable="true">' +
      TICK +
      thumb +
      '<div class="fx-item-body"><div class="fx-item-top">' +
      '<span class="fx-item-name" title="' + esc(nm) + '">' + esc(nm) + '</span>' +
      '<button class="rd-icon-btn fx-item-kebab" data-kebab aria-label="More options"><svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/></svg></button></div>' +
      '<div class="fx-item-sub"><span class="fx-meta">' + esc(meta) + '</span>' + badges(item, isFolder) + '</div>' +
      '</div></div>'
  }
  // A loaded thumb is kept as a local blob URL, so re-renders paint it straight
  // away (no fade, .is-cached) instead of flashing the placeholder while the
  // queue refills it. E2EE thumbs are keyed by the thumbnail nonce too: a
  // content save or sync replace mints a new thumbnail under a new nonce, so
  // the old decrypted blob stops matching. Plain ones by size and date.
  function thumbKey (item) { return item.id + ':' + (item.enc_thumb_nonce || '') }
  function plainThumbKey (item) { return item.id + ':' + (item.size || 0) + ':' + (item.upload_date_iso || '') + ':' + (item.thumb_v || '') }
  function cachedThumb (item) {
    var u = item.is_e2e ? e2eThumbCache.get(thumbKey(item)) : plainThumbCache.get(plainThumbKey(item))
    return u ? '<img src="' + u + '" alt="" class="is-cached' + (isTextThumb(item) ? ' is-text' : '') + '">' : ''
  }
  function isTextThumb (item) { var k = kindOf(item); return k === 'code' || k === 'doc' || k === 'sheet' }
  function fileThumb (item) {
    var ph = docIcon(item)
    var cached = cachedThumb(item)
    if (cached) return '<div class="fx-thumb">' + cached + '</div>'
    // Never emit <img src> here. Native loading=lazy still inserts a src for
    // every tile at render, and Chrome's lazy margin is thousands of pixels —
    // a flick-scroll of a large grid opens a burst of GETs. That burst 429s
    // at the Cloudflare/NPM edge (Flask-Limiter on this route is 20000/min
    // and does not log those 429s). All thumbs go through the IO + rate-capped
    // queue in observeThumbs().
    if (canThumb(item)) {
      return '<div class="fx-thumb" data-thumb="' + item.id + '">' + ph + '</div>'
    }
    return '<div class="fx-thumb">' + ph + '</div>'
  }

  // LIST
  function renderList (folders, files) {
    var col = S.sort.split('-')[0]
    // Name sorts A→Z by default, size/date largest/newest first.
    var desc = col === 'name' ? S.sort === 'name-desc' : !/-asc$/.test(S.sort)
    function head (c, label) {
      var on = c === col
      return '<button data-sortcol="' + c + '"' + (on ? ' class="is-sorted" aria-sort="' + (desc ? 'descending' : 'ascending') + '"' : '') + '>' + label +
        (on ? '<svg class="fx-sort-ind' + (desc ? ' is-desc' : '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 15 6-6 6 6"/></svg>' : '') + '</button>'
    }
    var h = '<div class="fx-list"><div class="fx-list-head">' +
      head('name', 'Name') + '<span>Kind</span>' + head('size', 'Size') + head('date', 'Modified') + '<span></span></div>'
    folders.forEach(function (f) { h += listRow(f, true) })
    files.forEach(function (f) { h += listRow(f, false) })
    h += '</div>'
    el.view.innerHTML = h
  }
  function listRow (item, isFolder) {
    var k = keyOf(item, isFolder), nm = displayName(item, isFolder)
    var type = kindLabel(item, isFolder)
    var size = isFolder ? itemCount(item) : (item.size_formatted || '')
    var date = isFolder ? (item.updated_at || '') : (item.upload_date || '')
    var ico = itemIcon(item, isFolder).replace('class="fx-ico"', 'class="fx-ico fx-row-ico"')
    var cached = isFolder ? '' : cachedThumb(item)
    var rowIco = cached ? '<span class="fx-row-thumb">' + cached + '</span>'
      : (!isFolder && canThumb(item)) ? '<span class="fx-row-thumb" data-thumb="' + item.id + '">' + ico + '</span>' : ico
    return '<div class="fx-row' + selClass(k) + '" data-k="' + k + '" data-id="' + item.id + '" data-folder="' + isFolder + '" draggable="true">' +
      TICK +
      '<div class="fx-row-name">' + rowIco +
      '<span class="fx-name">' + esc(nm) + '</span>' + (isFolder ? '' : backupMark(item)) + '</div>' +
      '<span class="fx-meta fx-list-type">' + esc(type) + '</span>' +
      '<span class="fx-meta fx-list-size">' + esc(size) + '</span>' +
      '<span class="fx-meta fx-list-date">' + esc(date) + '</span>' +
      '<button class="rd-icon-btn fx-row-kebab" data-kebab aria-label="More"><svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/></svg></button>' +
      '</div>'
  }

  // GALLERY
  function renderGallery (folders, files, n) {
    var h = folderGrid(folders, n)
    if (folders.length && n.files) h += sectionLabel('Files', n.files)
    h += '<div class="fx-gallery">'
    files.forEach(function (f) { h += galItem(f) })
    h += '</div>'
    el.view.innerHTML = h
  }
  function galItem (f) {
    var k = keyOf(f, false), nm = displayName(f, false)
    var cached = cachedThumb(f)
    var inner = cached ? '<div class="fx-gal-thumb">' + cached + '</div>'
      : canThumb(f) ? '<div class="fx-gal-thumb" data-thumb="' + f.id + '"><div class="fx-gal-ph">' + docIcon(f) + '</div></div>'
        : '<div class="fx-gal-ph">' + docIcon(f) + '</div>'
    return '<a class="fx-gal-item' + selClass(k) + '" data-k="' + k + '" data-id="' + f.id + '" data-folder="false" draggable="true">' +
      TICK +
      inner +
      '<span class="fx-gal-cap"><span class="fx-name" title="' + esc(nm) + '">' + esc(nm) + '</span>' + backupMark(f) + '</span></a>'
  }

  // COLUMNS (Miller) — renders current folder as a single column with a preview pane.
  function renderColumns (folders, files) {
    var h = '<div class="fx-cols"><div class="fx-col">'
    folders.forEach(function (f) { h += colRow(f, true) })
    files.forEach(function (f) { h += colRow(f, false) })
    h += '</div><div class="fx-col fx-col-preview" id="fxColPreview"></div></div>'
    el.view.innerHTML = h
  }
  function colRow (item, isFolder) {
    var k = keyOf(item, isFolder), nm = esc(displayName(item, isFolder))
    return '<button class="fx-col-row' + selClass(k) + '" data-k="' + k + '" data-id="' + item.id + '" data-folder="' + isFolder + '" draggable="true">' + TICK + colIcon(item, isFolder) + '<span class="fx-col-name" title="' + nm + '">' + nm + '</span>' + (isFolder ? '' : backupMark(item)) + (isFolder ? '<span class="fx-col-chev">' + ICON.chev + '</span>' : '') + '</button>'
  }
  function colIcon (item, isFolder) { return itemIcon(item, isFolder).replace('class="fx-ico"', 'class="fx-ico fx-col-ico"') }
  function itemCount (f) { var n = f.file_count || 0; return n + (n === 1 ? ' item' : ' items') }
  // The columns preview pane follows the focused item (S.lastFocus); called on
  // every render and selection change, so it cannot outlive a deselect.
  function columnPreview () {
    var p = $('fxColPreview'); if (!p) return
    var cur = infoFromKey(S.lastFocus), k = cur ? S.lastFocus : ''
    if (p.getAttribute('data-for') === k) return
    p.setAttribute('data-for', k)
    if (!cur) {
      p.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M14 3v5h5"/><path d="M6 21a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8l6 6v10a2 2 0 0 1-2 2z"/></svg><p class="fx-meta">Select an item to preview it</p>'
      return
    }
    var item = cur.item, isFolder = cur.isFolder
    var nm = displayName(item, isFolder)
    var cached = isFolder ? '' : cachedThumb(item)
    var thumbAttr = (!cached && !isFolder && canThumb(item)) ? ' data-thumb="' + item.id + '"' : ''
    p.innerHTML = '<div class="fx-cp-thumb"' + thumbAttr + '>' + (cached || (isFolder ? itemIcon(item, true) : docIcon(item))) + '</div><h4>' + esc(nm) + '</h4>' +
      '<div class="fx-meta">' + esc(kindLabel(item, isFolder)) + ' · ' + esc(isFolder ? itemCount(item) : (item.size_formatted || '')) + '</div>' +
      badges(item, isFolder) +
      (!isFolder ? '<button class="rd-btn rd-btn-ghost" data-open-details="1">Details</button>' : '')
    p.querySelector('[data-open-details]') && (p.querySelector('[data-open-details]').onclick = function () { openDetails(item, isFolder) })
    if (thumbAttr) loadThumb(p.querySelector('[data-thumb]'))
  }

  // ---- Thumbnails (lazy, E2E-aware) ---------------------------------------
  var thumbObs = null
  var thumbQueue = []
  var thumbQueued = new Set()
  var thumbInFlight = 0
  var THUMB_CONCURRENCY = 8
  // Aborts the previous render's queued loads: their tiles are gone.
  var thumbCtl = null
  var e2eThumbCache = new Map()
  var plainThumbCache = new Map()
  var THUMB_CACHE_MAX = 500
  var thumbRetries = new Map()
  function stopThumbs () {
    if (thumbObs) thumbObs.disconnect()
    if (thumbCtl) thumbCtl.abort()
    thumbCtl = new AbortController()
    thumbQueue = []
    thumbQueued = new Set()
  }
  function observeThumbs () {
    stopThumbs()
    watchThumbs(el.view.querySelectorAll('[data-thumb]'))
  }
  // Adds nodes to the current render's queue (appendMore's items too).
  function watchThumbs (nodes) {
    if (!nodes.length) return
    if (!('IntersectionObserver' in window)) {
      nodes.forEach(function (n) { enqueueThumb(n) })
      return
    }
    if (!thumbObs) {
      thumbObs = new IntersectionObserver(function (ents) {
        ents.forEach(function (en) {
          if (!en.isIntersecting) return
          thumbObs.unobserve(en.target)
          enqueueThumb(en.target)
        })
      }, { root: el.view, rootMargin: '280px' })
    }
    nodes.forEach(function (n) { thumbObs.observe(n) })
  }
  function enqueueThumb (node) {
    var id = node.getAttribute('data-thumb')
    if (!id || thumbQueued.has(id)) return
    thumbQueued.add(id)
    thumbQueue.push(node)
    pumpThumbs()
  }
  function scheduleThumbRetry (node) {
    var id = node.getAttribute('data-thumb')
    var n = (thumbRetries.get(id) || 0) + 1
    if (n > 8) return
    thumbRetries.set(id, n)
    setTimeout(function () {
      if (!id || !node.isConnected) return
      thumbQueued.delete(id)
      enqueueThumb(node)
    }, Math.min(8000, 700 * n))
  }
  function pumpThumbs () {
    while (thumbInFlight < THUMB_CONCURRENCY && thumbQueue.length) {
      var node = thumbQueue.shift()
      thumbInFlight++
      Promise.resolve(loadThumb(node, thumbCtl.signal)).then(function () {}, function () {}).then(function () {
        thumbInFlight--
        pumpThumbs()
      })
    }
  }
  function rememberThumb (cache, id, url) {
    if (cache.has(id)) {
      var prev = cache.get(id)
      if (prev && prev !== url) { try { URL.revokeObjectURL(prev) } catch (e) {} }
    }
    cache.set(id, url)
    while (cache.size > THUMB_CACHE_MAX) {
      var oldest = cache.keys().next().value
      var oldUrl = cache.get(oldest)
      cache.delete(oldest)
      try { URL.revokeObjectURL(oldUrl) } catch (e) {}
    }
  }
  // A saved file gets a new thumbnail even when its size stays the same.
  function forgetPlainThumbs (id) {
    var prefix = id + ':'
    Array.from(plainThumbCache.keys()).forEach(function (k) {
      if (k.indexOf(prefix) !== 0) return
      try { URL.revokeObjectURL(plainThumbCache.get(k)) } catch (e) {}
      plainThumbCache.delete(k)
    })
  }
  function paintThumb (node, blobUrl, file) {
    return new Promise(function (resolve) {
      var img = new Image(); img.alt = ''
      if (file && isTextThumb(file)) img.className = 'is-text'
      img.onload = function () {
        node.innerHTML = ''
        node.appendChild(img)
        if (file) file.has_thumbnail = true
        resolve()
      }
      img.onerror = function () { resolve() }
      img.src = blobUrl
    })
  }
  // signal: set for queued (render) loads; direct ones (drawer, preview) run on.
  async function loadThumb (node, signal) {
    var id = node.getAttribute('data-thumb')
    var f = itemById(id, false)
    if (!f) return
    try {
      var blobUrl
      if (f.is_e2e) {
        if (!haveKeys() || !f.enc_thumb_nonce) return
        var ck = thumbKey(f)
        if (e2eThumbCache.has(ck)) {
          blobUrl = e2eThumbCache.get(ck)
        } else {
          var fk = f._fileKey || (await OneGyCrypto.unwrapFileKeyWithMasterKey(f.encrypted_file_key, f.file_key_nonce, await OneGyCrypto.getMasterKeyFromSession()))
          if (!fk) return
          // Versioned by the nonce: a new thumbnail gets a new nonce, so the
          // server lets the browser keep this URL's bytes for good.
          var er = await fetch('/file/' + encodeURIComponent(id) + '/e2e-thumbnail?v=' + encodeURIComponent(f.enc_thumb_nonce), { signal: signal })
          if (er.status === 429) { scheduleThumbRetry(node); return }
          if (!er.ok) return
          var enc = await er.arrayBuffer()
          if (!enc || enc.byteLength < 16) return
          var dec = await OneGyCrypto.decryptThumbnail(enc, f.enc_thumb_nonce, fk)
          blobUrl = URL.createObjectURL(new Blob([dec], { type: 'image/jpeg' }))
          rememberThumb(e2eThumbCache, ck, blobUrl)
        }
      } else {
        var pk = plainThumbKey(f)
        blobUrl = plainThumbCache.get(pk)
        if (!blobUrl) {
          var tr
          // thumb_v (the stored thumbnail's checksum) versions the URL the same way.
          var tu = '/file/' + encodeURIComponent(id) + '/thumbnail' + (f.thumb_v ? '?v=' + encodeURIComponent(f.thumb_v) : '')
          try { tr = await fetch(tu, { signal: signal }) } catch (e) { if (!(signal && signal.aborted)) scheduleThumbRetry(node); return }
          // 404 is almost always permanent: one retry still picks up the
          // server's on-demand fill, more only for 429 / transient errors.
          if (!tr.ok) { if (tr.status !== 404 || !thumbRetries.has(id)) scheduleThumbRetry(node); return }
          blobUrl = URL.createObjectURL(await tr.blob())
          rememberThumb(plainThumbCache, pk, blobUrl)
        }
      }
      if (signal && signal.aborted) return
      await paintThumb(node, blobUrl, f)
    } catch (e) {}
  }

  // ---- Selection -----------------------------------------------------------
  // Click = replace-select (highlight, no selbar). Double-click = open.
  // Checkbox / Ctrl / Shift / Ctrl+A = multi-select (filled ticks + selbar).
  function selClass (k) {
    var c = ''
    if (S.sel.has(k)) c += ' is-sel'
    if (S.sel.has(k) && S.multi) c += ' is-checked'
    if (S.lastFocus === k) c += ' is-focus'
    return c
  }
  function resetSelState () {
    S.sel.clear()
    S.multi = false
    S.lastFocus = null
    S.anchor = null
  }
  // id -> item for the current listing, rebuilt when S.files / S.folders are
  // replaced (they are only ever reassigned, never changed in place).
  var itemIdx = { files: null, folders: null }
  function itemById (id, isFolder) {
    if (itemIdx.files !== S.files || itemIdx.folders !== S.folders) {
      itemIdx = { files: S.files, folders: S.folders, f: new Map(), d: new Map() }
      S.files.forEach(function (x) { var k = String(x.id); if (!itemIdx.f.has(k)) itemIdx.f.set(k, x) })
      S.folders.forEach(function (x) { var k = String(x.id); if (!itemIdx.d.has(k)) itemIdx.d.set(k, x) })
    }
    return (isFolder ? itemIdx.d : itemIdx.f).get(String(id))
  }
  // Keys in on-screen order, nodes by key, and the keys that carry a selection
  // class: all from the last render(), so a click only touches what changes.
  var listed = []
  var keyNodes = null
  var marked = new Set()
  function nodeFor (k) {
    if (!keyNodes) {
      keyNodes = new Map()
      el.view.querySelectorAll('[data-k]').forEach(function (n) { keyNodes.set(n.getAttribute('data-k'), n) })
    }
    return keyNodes.get(k)
  }
  // Drop selected keys whose item is no longer listed (moved, re-keyed, deleted).
  function pruneSel () {
    S.sel.forEach(function (k) { if (!infoFromKey(k)) S.sel.delete(k) })
    if (!S.sel.size) S.multi = false
    if (!infoFromKey(S.lastFocus)) S.lastFocus = null
    if (!infoFromKey(S.anchor)) S.anchor = null
  }
  function listedKeys () { return listed }
  function infoFromKey (k) {
    if (!k) return null
    var isFolder = k[0] === 'd'
    var it = itemById(k.slice(1), isFolder)
    return it ? { item: it, isFolder: isFolder } : null
  }
  function markSel () {
    if (!el.view) return
    var now = new Set(S.sel)
    if (S.lastFocus) now.add(S.lastFocus)
    var touch = new Set(marked)
    now.forEach(function (k) { touch.add(k) })
    touch.forEach(function (k) {
      var n = nodeFor(k); if (!n) return
      var on = S.sel.has(k)
      n.classList.toggle('is-sel', on)
      n.classList.toggle('is-checked', on && S.multi)
      n.classList.toggle('is-focus', k === S.lastFocus)
    })
    marked = now
    columnPreview()
  }
  function updateSelbar () {
    var bar = $('fxSelbar'), n = S.sel.size
    if (!bar) return
    $('fxSelCount').textContent = n
    bar.classList.toggle('is-open', !!(S.multi && n > 0))
    if (el.view) el.view.classList.toggle('is-selecting', !!(S.multi && n > 0))
    fitSelbar()
  }
  // A main column too narrow for the selection bar (wide rail, open details
  // drawer): its buttons drop their labels, as on phones.
  function fitSelbar () {
    var bar = $('fxSelbar'); if (!bar) return
    // Closed, it has nothing to fit; it is measured again as it opens.
    if (!bar.classList.contains('is-open')) return
    bar.classList.remove('is-tight')
    if (bar.scrollWidth > bar.clientWidth + 1) bar.classList.add('is-tight')
  }
  function selectOnly (k) {
    if (!k) return
    S.sel = new Set([k])
    S.multi = false
    S.lastFocus = k
    S.anchor = k
    markSel(); updateSelbar()
  }
  function toggleSel (k, viaCheckbox) {
    if (!k) return
    if (viaCheckbox && S.sel.has(k) && !S.multi) {
      S.multi = true
    } else if (S.sel.has(k)) {
      S.sel.delete(k)
      if (!S.sel.size) S.multi = false
    } else {
      S.sel.add(k)
      S.multi = true
    }
    S.lastFocus = k
    S.anchor = k
    markSel(); updateSelbar()
  }
  function selectRange (from, to) {
    var keys = listedKeys()
    var i = keys.indexOf(from), j = keys.indexOf(to)
    if (j < 0) { selectOnly(to); return }
    if (i < 0) i = j
    // Pin the anchor: without one, each further Shift+click measured from the
    // previous range end instead of from where the range started.
    S.anchor = keys[i]
    if (i > j) { var t = i; i = j; j = t }
    S.sel = new Set(keys.slice(i, j + 1))
    S.multi = S.sel.size > 0
    S.lastFocus = to
    markSel(); updateSelbar()
  }
  function clearSel () {
    resetSelState()
    markSel(); updateSelbar()
  }
  function selectedItems () {
    var out = []
    S.sel.forEach(function (k) {
      var info = infoFromKey(k)
      if (info) out.push(info)
    })
    return out
  }
  function openItem (info) {
    if (!info || !info.item) return
    if (info.isFolder) loadFolder(info.item.id)
    else openPreview(info.item)
  }
  function isCoarsePointer () {
    try { return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches) } catch (e) { return false }
  }

  // Resolves true once the server confirmed the move.
  async function moveSidebarItem (raw, targetId) {
    var parts = raw.split(':'), type = parts.shift(), id = parts.join(':')
    if (!id || (type === 'folder' && targetId != null && String(id) === String(targetId))) return false
    try {
      var response
      if (type === 'folder') {
        response = await fetch('/folder/' + encodeURIComponent(id) + '/move', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrf(), 'X-Requested-With': 'XMLHttpRequest' },
          body: JSON.stringify({ target_folder_id: targetId == null ? null : parseInt(targetId, 10) })
        })
      } else {
        var fd = new FormData(); fd.append('folder_id', targetId == null ? '' : targetId); fd.append('csrf_token', csrf())
        response = await fetch('/file/' + encodeURIComponent(id) + '/move', { method: 'POST', body: fd, headers: { 'X-Requested-With': 'XMLHttpRequest' } })
      }
      var data = await response.json().catch(function () { return {} })
      if (!response.ok) throw new Error(data.error || 'MOVE FAILED')
      // The move itself succeeded, but a file dropped into a link-shared folder
      // is undecryptable for recipients until its key is wrapped for the link.
      // genLinkKeys swallows per-file errors, so its result is the only signal.
      var linkRes = null
      if (type === 'folder' && data.needs_link_keys && data.ancestor_share_token && data.file_ids) linkRes = mergeLinkRes(await genLinkKeys(data.file_ids, 'folder', data.ancestor_share_token), await genFolderNameLinkKeys(data.folders, data.ancestor_share_token))
      if (type === 'file' && data.needs_link_key && data.ancestor_share_token && data.file_id) linkRes = await genLinkKeys([data.file_id], 'folder', data.ancestor_share_token)
      if (linkRes && !linkRes.success) {
        var missed = Math.max((linkRes.total || 0) - (linkRes.keyed || 0), 1)
        toast('Moved, but share-link keys failed for ' + missed + ' of ' + (linkRes.total || missed) + ' file(s). Recipients cannot decrypt them' + (linkRes.error ? ' (' + linkRes.error + ')' : ''), 'error')
      } else toast('Moved', 'success')
      if (type === 'folder') revealTreeBranch(targetId)
      reload()
      return true
    } catch (e) { toast(e.message || 'Move failed', 'error'); return false }
  }

  // Folder keys ('root' | id) the given items cannot move into: a folder into
  // itself or anything below it, and the one folder they all already sit in.
  // Search results carry folder_id/parent_id; a listing's items live in S.folderId.
  // shallow: skip descendants (drag-and-drop leaves that check to the server).
  function blockedTargets (items, shallow) {
    var kids = {}, blocked = new Set()
    ;(S.sidebar || []).forEach(function (folder) { var p = folder.parent_id == null ? 'root' : String(folder.parent_id); (kids[p] = kids[p] || []).push(String(folder.id)) })
    var stack = items.filter(function (it) { return it.isFolder }).map(function (it) { return String(it.item.id) })
    while (stack.length) { var fid = stack.pop(); if (!blocked.has(fid)) { blocked.add(fid); if (!shallow) stack = stack.concat(kids[fid] || []) } }
    var homes = new Set(items.map(function (it) { var p = it.isFolder ? it.item.parent_id : it.item.folder_id; if (p === undefined) p = S.folderId; return p == null ? 'root' : String(p) }))
    if (homes.size === 1) homes.forEach(function (home) { blocked.add(home) })
    return blocked
  }

  // Move several items at once (Move dialog, multi-item drag). Resolves true on
  // a complete move; a partial or failed move toasts and keeps the selection.
  async function bulkMoveTo (items, targetId) {
    var target = targetId == null ? null : parseInt(targetId, 10)
    var files = [], folders = []
    items.forEach(function (it) { (it.isFolder ? folders : files).push(it.item.id) })
    var expected = files.length + folders.length
    try {
      var response = await fetch('/bulk/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrf(), 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ file_ids: files, folder_ids: folders, target_folder_id: target })
      })
      var data = await response.json().catch(function () { return {} })
      if (!response.ok) throw new Error(data.error || 'MOVE FAILED')
      if (folders.length) revealTreeBranch(target)
      // Key whatever the server DID move before reporting a partial move: those
      // files already lost their previous folder-link keys.
      var linkRes = null
      if (data.needs_link_keys && data.ancestor_share_token && data.file_ids) linkRes = mergeLinkRes(await genLinkKeys(data.file_ids, 'folder', data.ancestor_share_token), await genFolderNameLinkKeys(data.folders, data.ancestor_share_token))
      if (Number(data.moved) !== expected) throw new Error('ONLY ' + Number(data.moved || 0) + ' OF ' + expected + ' ITEMS MOVED')
      clearSel()
      if (linkRes && !linkRes.success) {
        var missed = Math.max((linkRes.total || 0) - (linkRes.keyed || 0), 1)
        toast('Moved, but share-link keys failed for ' + missed + ' of ' + (linkRes.total || missed) + ' file(s). Recipients cannot decrypt them' + (linkRes.error ? ': ' + linkRes.error : ''), 'error')
      }
      else toast(expected === 1 ? 'Moved' : ('Moved ' + expected + ' items'), 'success')
      reload()
      return true
    } catch (e) {
      toast(String(e.message || 'Move failed'), 'error')
      reload({ keepSel: true })
      return false
    }
  }

  // ---- Move picker ---------------------------------------------------------
  var moveItemsPending = []
  var moveTarget = undefined
  function closeMoveModal () {
    var modal = $('bulkMoveModal')
    if (modal) { modal.classList.remove('rd-open'); modal.setAttribute('aria-hidden', 'true') }
    moveItemsPending = []; moveTarget = undefined
    var confirm = $('confirmMoveBtn'); if (confirm) confirm.disabled = true
  }
  function openMoveModal (items) {
    if (!items || !items.length) return
    moveItemsPending = items.slice(); moveTarget = undefined
    var blocked = blockedTargets(items)
    var rows = '<button type="button" class="fx-move-row folder-tree-item" data-folder-id="root" role="option"' + (blocked.has('root') ? ' disabled' : '') + '>' + ICON.drive + '<span>' + esc(S.rootName) + '</span></button>'
    // Depth-first, indented like the sidebar so same-named folders stay distinguishable
    var byParent = {}
    ;(S.sidebar || []).forEach(function (f) { var p = f.parent_id == null ? 'root' : String(f.parent_id); (byParent[p] = byParent[p] || []).push(f) })
    ;(function walk (parent, depth) {
      sortItems(byParent[parent] || [], true).forEach(function (folder) {
        var disabled = blocked.has(String(folder.id))
        rows += '<button type="button" class="fx-move-row folder-tree-item" data-folder-id="' + folder.id + '" role="option" style="padding-left:min(' + (10 + depth * 18) + 'px, 45%)"' + (disabled ? ' disabled' : '') + '>' + ICON.folderFill + '<span>' + esc(displayName(folder, true)) + '</span></button>'
        walk(String(folder.id), depth + 1)
      })
    })('root', 1)
    $('moveFolderTree').innerHTML = rows
    var modal = $('bulkMoveModal'); modal.classList.add('rd-open'); modal.setAttribute('aria-hidden', 'false')
  }
  async function submitMove () {
    if (!moveItemsPending.length || moveTarget === undefined) return
    var button = $('confirmMoveBtn'); button.disabled = true
    if (await bulkMoveTo(moveItemsPending, moveTarget)) closeMoveModal()
    else button.disabled = false
  }

  // ---- Details drawer ------------------------------------------------------
  function openDetails (item, isFolder) {
    var nm = displayName(item, isFolder)
    var body = $('fxDrawerBody')
    var cached = isFolder ? '' : cachedThumb(item)
    var prev = '<div class="fx-dpreview">' + (cached || (isFolder ? itemIcon(item, true) : docIcon(item))) + '</div>'
    if (!cached && !isFolder && canThumb(item)) prev = '<div class="fx-dpreview" data-thumb="' + item.id + '">' + docIcon(item) + '</div>'
    var rows = ''
    function row (k, v) { if (v == null || v === '') return; rows += '<dt>' + k + '</dt><dd>' + esc(v) + '</dd>' }
    row('Kind', kindLabel(item, isFolder))
    row('Size', isFolder ? (itemCount(item) + ', ' + (item.size_formatted || '0 B')) : item.size_formatted)
    row('Modified', isFolder ? item.updated_at : item.upload_date)
    row('Encryption', item.is_e2e ? 'End-to-end' : (item.is_public ? 'Public link' : 'Private'))
    if (item.expires) row('Expires', item.expires.value + item.expires.unit)
    var backup = !isFolder && window.OneGyBackup && OneGyBackup.info(item.backup_status)
    if (backup) row('Remote backup', backup.text)
    body.innerHTML = prev +
      '<div class="fx-dtitle">' + esc(nm) + '</div>' +
      '<dl class="fx-dl">' + rows + '</dl>' +
      (backup && item.backup_status !== 'backed_up' ? '<p class="fx-dnote" data-backup="' + item.backup_status + '">' + backup.icon + '<span>' + esc(backup.note) + '</span></p>' : '') +
      '<div class="fx-drawer-actions">' +
      (isFolder ? '' : '<button class="rd-btn rd-btn-primary" data-act="download">Download</button>') +
      '<button class="rd-btn rd-btn-ghost" data-act="rename">Rename</button>' +
      '<button class="rd-btn rd-btn-ghost" data-act="delete" style="color:var(--bad)">Move to trash</button>' +
      '</div>'
    body.querySelectorAll('[data-act]').forEach(function (b) {
      b.onclick = function () { doAction(b.getAttribute('data-act'), item, isFolder) }
    })
    var drawer = $('fxDrawer'); drawer.classList.add('is-open'); drawer.setAttribute('aria-hidden', 'false')
    observeDrawerThumb(item)
  }
  function observeDrawerThumb (item) {
    var n = $('fxDrawerBody').querySelector('[data-thumb]'); if (n) loadThumb(n)
  }
  function closeDrawer () { var d = $('fxDrawer'); d.classList.remove('is-open'); d.setAttribute('aria-hidden', 'true') }

  // ---- Actions -------------------------------------------------------------
  function doAction (act, item, isFolder) {
    switch (act) {
      case 'open': isFolder ? loadFolder(item.id) : openDetails(item, false); break
      case 'download': isFolder ? toast('Folder download coming soon', 'error') : download(item); break
      case 'details': openDetails(item, isFolder); break
      case 'rename': renameItem(item, isFolder); break
      case 'delete': deleteItems([{ item: item, isFolder: isFolder }]); break
    }
  }

  async function download (f) {
    var nm = displayName(f, false)
    if (!f.is_e2e) { triggerDownload('/f/' + f.id + '/' + encodeURIComponent(nm), nm); return }
    if (!haveKeys()) { toast('Unlock your keys to download', 'error'); return }
    var t = toast('Decrypting ' + nm, 'info')
    try {
      var masterKey = await OneGyCrypto.getMasterKeyFromSession()
      var r = await fetch('/f/' + f.id + '/encrypted')
      if (!r.ok) throw new Error('fetch')
      var fileKey = await OneGyCrypto.unwrapFileKeyWithMasterKey(f.encrypted_file_key, f.file_key_nonce, masterKey)
      var dec = await OneGyCrypto.decryptResponse(r, fileKey)
      var url = URL.createObjectURL(new Blob([dec], { type: 'application/octet-stream' }))
      triggerDownload(url, nm); setTimeout(function () { URL.revokeObjectURL(url) }, 4000)
    } catch (e) { toast('Download failed', 'error') }
  }
  function triggerDownload (url, name) {
    var a = document.createElement('a'); a.href = url; a.download = name || 'file'; document.body.appendChild(a); a.click(); a.remove()
  }
  // One file at a time: several location.href changes in one tick kept only
  // the last download, and E2EE files were all fetched + decrypted in parallel.
  async function downloadMany (items) {
    if (items.some(function (s) { return s.isFolder })) {
      toast('Folder downloads are not supported. Select files only', 'error')
      return
    }
    for (var i = 0; i < items.length; i++) {
      if (i) await new Promise(function (resolve) { setTimeout(resolve, 400) })
      await download(items[i].item)
    }
  }

  // Delete → trash (in the trash view this becomes a permanent delete)
  function deleteItems (list) {
    if (!list.length) return
    if (S.trashMode) { deleteForeverItems(list); return }
    var msg = list.length === 1 ? ('Move "' + displayName(list[0].item, list[0].isFolder) + '" to trash?') : ('Move ' + list.length + ' items to trash?')
    confirmThen('Move to trash', msg, 'Move to trash', async function () {
      // Every request is status-checked: reporting "MOVED TO TRASH" for items
      // still sitting in the folder is a lie the user acts on.
      var res = { failed: 0, firstErr: '' }
      for (var i = 0; i < list.length; i += BULK_MAX) {
        var part = list.length > 1 ? await trashBulk(list.slice(i, i + BULK_MAX), list) : await trashEach(list)
        res.failed += part.failed
        if (!res.firstErr) res.firstErr = part.firstErr
      }
      var failed = res.failed, firstErr = res.firstErr
      closeDrawer()
      if (!failed) toast(list.length > 1 ? ('Moved ' + list.length + ' items to trash') : 'Moved to trash', 'success')
      else if (failed < list.length) toast('Moved ' + (list.length - failed) + ' of ' + list.length + ' items to trash: ' + failed + ' failed' + (firstErr ? ': ' + firstErr : ''), 'error')
      else toast((list.length > 1 ? 'Could not move items to trash' : 'Could not move to trash') + (firstErr ? ': ' + firstErr : ''), 'error')
      reload({ fallbackRoot: true })
    })
  }

  // One request per item.
  async function trashEach (list) {
    var failed = 0, firstErr = ''
    for (var i = 0; i < list.length; i++) {
      var it = list[i]
      var url = it.isFolder ? ('/folder/' + it.item.id + '/delete') : ('/file/' + it.item.id + '/delete')
      try {
        var r = await fetch(url, { method: 'POST', headers: { 'X-CSRFToken': csrf(), 'X-Requested-With': 'XMLHttpRequest' } })
        if (!r.ok) { failed++; if (!firstErr) firstErr = await errText(r) }
      } catch (e) { failed++; if (!firstErr) firstErr = 'NETWORK ERROR' }
    }
    return { failed: failed, firstErr: firstErr }
  }
  // One /bulk/delete for up to BULK_MAX items (its per-list cap). It rejects
  // the whole request when any item is in a read-only backup, so a 403 falls
  // back to one request per item: the rest still go, the backup ones fail.
  // Items inside another selected folder go to the trash with it and are not
  // counted by the server; any other shortfall was no longer there.
  var BULK_MAX = 1000
  async function trashBulk (part, all) {
    var files = [], folders = []
    part.forEach(function (it) { (it.isFolder ? folders : files).push(it.item.id) })
    var r, d = null
    try {
      r = await fetch('/bulk/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrf(), 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ file_ids: files, folder_ids: folders })
      })
      d = await r.json().catch(function () { return null })
    } catch (e) { return { failed: part.length, firstErr: 'NETWORK ERROR' } }
    if (r.status === 403) return trashEach(part)
    if (!r.ok || !d || d.success !== true) return { failed: part.length, firstErr: String((d && d.error) || ('HTTP ' + r.status)) }
    var missing = part.length - Number(d.trashed_files || 0) - Number(d.deleted_folders || 0) - countInsideSelected(part, all)
    return missing > 0 ? { failed: missing, firstErr: 'NOT FOUND' } : { failed: 0, firstErr: '' }
  }
  function countInsideSelected (part, all) {
    var sel = new Set(), up = {}
    all.forEach(function (it) { if (it.isFolder) sel.add(String(it.item.id)) })
    if (!sel.size) return 0
    ;(S.sidebar || []).forEach(function (f) { up[String(f.id)] = f.parent_id == null ? null : String(f.parent_id) })
    return part.filter(function (it) {
      var p = it.isFolder ? it.item.parent_id : it.item.folder_id
      if (p === undefined) p = S.folderId
      for (var id = p == null ? null : String(p), depth = 0; id != null && depth < 64; id = up[id], depth++) if (sel.has(id)) return true
      return false
    }).length
  }

  // ---- Trash view actions (mirrors the notes trash menu) -------------------
  async function restoreItem (item, isFolder) {
    var url = isFolder ? ('/trash/restore-folder/' + item.id) : ('/trash/restore/' + item.id)
    try {
      var r = await fetch(url, { method: 'POST', headers: { 'X-CSRFToken': csrf(), 'X-Requested-With': 'XMLHttpRequest' } })
      var d = await r.json()
      if (d && d.success) toast('Restored', 'success')
      else toast(((d && d.error) || 'Restore failed'), 'error')
    } catch (e) { toast('Restore failed', 'error') }
    closeDrawer(); loadTrash()
  }
  function deleteForeverItems (list) {
    if (!list.length) return
    var msg = list.length === 1 ? ('Delete "' + displayName(list[0].item, list[0].isFolder) + '" forever? This cannot be undone.') : ('Delete ' + list.length + ' items forever? This cannot be undone.')
    confirmThen('Delete forever', msg, 'Delete forever', async function () {
      var fileIds = [], folderIds = []
      list.forEach(function (it) { (it.isFolder ? folderIds : fileIds).push(it.item.id) })
      try {
        // Claiming permanent destruction that did not happen (or staying silent
        // about one that did) is unacceptable in both directions — status-check.
        var r = await fetch('/trash/bulk-delete', {
          method: 'POST',
          headers: { 'X-CSRFToken': csrf(), 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/json' },
          body: JSON.stringify({ file_ids: fileIds, folder_ids: folderIds })
        })
        if (!r.ok) throw new Error(await errText(r))
        var d = null
        try { d = await r.json() } catch (e2) {}
        if (!d || d.success !== true) throw new Error(String((d && d.error) || 'Delete failed'))
        if (!Number.isInteger(d.deleted) || d.deleted < 0 || d.deleted > list.length) toast('Delete count unknown', 'error')
        else if (!d.deleted) toast('No items deleted', 'error')
        else if (d.deleted < list.length) toast('Deleted ' + d.deleted + ' of ' + list.length + ' items forever', 'error')
        else toast(d.deleted > 1 ? ('Deleted ' + d.deleted + ' items forever') : 'Deleted forever', 'success')
      } catch (e) { toast('Delete failed: ' + String(e.message || 'Unknown error'), 'error') }
      S.sel.clear(); closeDrawer(); loadTrash()
    })
  }
  function emptyTrash () {
    // The listing failed to load: an empty S.files here means "unknown", not
    // "nothing to delete", so refuse instead of silently doing nothing.
    if (S.loadFailed) { toast('Trash could not be loaded. Reload before emptying it', 'error'); return }
    if (!S.files.length && !S.folders.length) return
    confirmThen('Empty trash', 'Permanently delete everything in the trash? This cannot be undone.', 'Empty trash', async function () {
      try {
        var r = await fetch('/trash/empty', { method: 'POST', headers: { 'X-CSRFToken': csrf(), 'X-Requested-With': 'XMLHttpRequest' } })
        if (!r.ok) throw new Error(await errText(r))
        var d = null
        try { d = await r.json() } catch (e2) {}
        if (!d || d.success !== true) throw new Error(String((d && d.error) || 'Unknown error'))
        toast('Trash emptied', 'success')
      } catch (e) { toast('Could not empty trash: ' + String(e.message || 'Unknown error'), 'error') }
      S.sel.clear(); loadTrash()
    })
  }
  function restoreAll () {
    if (S.loadFailed) { toast('Trash could not be loaded. Reload before restoring it', 'error'); return }
    if (!S.files.length && !S.folders.length) return
    confirmThen('Restore all', 'Restore every item in the trash?', 'Restore all', async function () {
      try {
        var r = await fetch('/trash/restore-all', { method: 'POST', headers: { 'X-CSRFToken': csrf(), 'X-Requested-With': 'XMLHttpRequest' } })
        if (!r.ok) throw new Error(await errText(r))
        var d = await r.json()
        if (!d || d.success !== true) throw new Error(String((d && d.error) || 'Restore failed'))
        toast('Restored ' + Number(d.restored || 0) + ' items', 'success')
        loadTrash()
      } catch (e) { toast('Restore failed: ' + String(e.message || 'Unknown error'), 'error') }
    })
  }

  // Rename (E2E-aware)
  function renameItem (item, isFolder) {
    // A preview save can rotate the listing's key while the rename dialog is open.
    if (!isFolder) item = Object.assign({}, item)
    var cur = displayName(item, isFolder)
    openNameModal(isFolder ? 'Rename folder' : 'Rename file', cur, 'Save', async function (newName) {
      // Zero-knowledge invariant: sending a plaintext `name` for an E2EE item
      // leaks the filename to the server AND leaves the stale encrypted_name in
      // place, so the listing keeps showing the old name. Refuse instead.
      if (item.is_e2e && !haveKeys()) { toast('Unlock your keys to rename this encrypted item', 'error'); return }
      try {
        var fd = new FormData(); fd.append('csrf_token', csrf())
        if (item.is_e2e) {
          var masterKey = await OneGyCrypto.getMasterKeyFromSession()
          if (isFolder) {
            var nk = await OneGyCrypto.unwrapFolderNameKey(item.encrypted_name_key, item.name_key_nonce, masterKey)
            var en = await OneGyCrypto.encryptFolderName(newName, nk)
            fd.append('name', 'encrypted'); fd.append('encrypted_name', en.encryptedName); fd.append('name_nonce', en.nameNonce)
          } else {
            var fk = item._fileKey || await OneGyCrypto.unwrapFileKeyWithMasterKey(item.encrypted_file_key, item.file_key_nonce, masterKey)
            var enf = await OneGyCrypto.encryptFileName(newName, fk)
            fd.append('expected_encrypted_file_key', item.encrypted_file_key || '')
            fd.append('expected_name_nonce', item.name_nonce || '')
            fd.append('name', 'encrypted'); fd.append('encrypted_name', enf.encryptedName); fd.append('name_nonce', enf.nameNonce)
            fd.append('stored_extension', OneGyCrypto.extractExtension(newName))
          }
        } else {
          if (!isFolder) fd.append('expected_name', item.name)
          fd.append('name', newName)
        }
        var url = isFolder ? ('/folder/' + item.id + '/rename') : ('/file/' + item.id + '/rename')
        var r = await fetch(url, { method: 'POST', body: fd, headers: { 'X-Requested-With': 'XMLHttpRequest' } })
        if (!r.ok) throw new Error(await errText(r))
        toast('Renamed', 'success'); closeDrawer(); reload()
      } catch (e) { toast('Rename failed' + (e && e.message ? ': ' + e.message : ''), 'error') }
    })
  }

  // New folder (E2E-aware)
  // Navigation starts before the new listing replaces S.folderId. A null target means root.
  function destinationFolderId () { return S.searchQ || S.navFolderId === undefined ? S.folderId : S.navFolderId }
  function newFolder (parentId, explicitParent) {
    var parent = explicitParent ? parentId : ((parentId != null) ? parentId : destinationFolderId())
    // Zero-knowledge: a folder name is never sent in the clear. Same UX as upload.
    if (!haveKeys()) {
      var lb = $('fxLockBar'); if (lb) lb.hidden = false
      toast('Unlock your keys to create a folder', 'error'); return
    }
    openNameModal('New folder', '', 'Create', async function (name) {
      try {
        if (!haveKeys()) throw new Error('KEYS LOCKED')
        var fd = new FormData(); fd.append('csrf_token', csrf())
        fd.append('parent_id', parent == null ? 'null' : parent)
        var masterKey = await OneGyCrypto.getMasterKeyFromSession()
        var nameKey = await OneGyCrypto.generateFolderNameKey()
        var enc = await OneGyCrypto.encryptFolderName(name, nameKey)
        var wrapped = await OneGyCrypto.wrapFolderNameKey(nameKey, masterKey)
        fd.append('name', 'encrypted')
        fd.append('encrypted_name', enc.encryptedName); fd.append('name_nonce', enc.nameNonce)
        fd.append('encrypted_name_key', wrapped.encryptedNameKey); fd.append('name_key_nonce', wrapped.nonce)
        var r = await fetch('/folder/create', { method: 'POST', body: fd })
        if (!r.ok) throw new Error()
        revealTreeBranch(parent)
        toast('Folder created', 'success'); reload()
      } catch (e) { toast('Could not create folder', 'error') }
    })
  }

  // ---- Upload (E2E, reuses OneGyCrypto) ------------------------------------
  var upInFlight = 0
  var UPLOAD_MAX_RETRIES = 3
  // Small files go up in one request each, a few at a time. Larger ones go one
  // after the other in parts that can be resumed (upload-session.js).
  var UPLOAD_CONCURRENCY = 3
  var UPLOAD_ONE_REQUEST_MAX = 64 * 1024 * 1024
  // dest: folder id to upload into (null = root); omitted = the open folder.
  async function uploadFiles (fileList, dest) {
    var files = Array.prototype.slice.call(fileList || [])
    if (!files.length) return
    // MUST return: without session keys uploadOne would fall through and POST
    // the plaintext File, which the server stores under server-side Fernet —
    // while the drop overlay promises end-to-end encryption.
    if (!haveKeys()) {
      // Reveal the unlock bar too — it is hidden when the folder holds no E2E
      // content, which would otherwise leave the user with no way to act.
      var lb = $('fxLockBar'); if (lb) lb.hidden = false
      toast('Unlock your keys to upload', 'error'); return
    }
    // Capture the destination ONCE. Encrypting a multi-GB file easily outlives
    // a folder navigation, and reading S.folderId at send time filed the upload
    // into whatever folder happened to be on screen when it finished.
    var destFolderId = dest === undefined ? destinationFolderId() : dest
    var jobs = await planUpload(files, destFolderId)
    if (jobs) await runUploads(jobs, destFolderId)
  }

  // Size, quota and backup checks, before any work. Without an answer from
  // /upload/limits the server's own checks decide. Returns [{ file, large,
  // entry, tooLarge, localOnly }], or null when nothing is to be uploaded.
  async function planUpload (files, destFolderId) {
    var limits = null
    try { limits = await OneGyUpload.limits() } catch (e) {}
    if (limits && !limits.signed_in) { toast('Your session ended. Sign in again to upload', 'error'); return null }
    var masterKey = await OneGyCrypto.getMasterKeyFromSession()
    var max = limits ? limits.max_bytes : Infinity
    var backupMax = limits ? limits.remote_backup_max_bytes : Infinity
    var oneRequest = Math.min(UPLOAD_ONE_REQUEST_MAX, limits ? limits.oneshot_max_bytes - 1024 * 1024 : Infinity)
    var jobs = []
    for (var i = 0; i < files.length; i++) {
      var f = files[i], job = { file: f, large: f.size > oneRequest, entry: null, localOnly: f.size > backupMax ? OneGyUpload.localOnlyNote(backupMax) : '' }
      if (f.size > max) job.tooLarge = 'LARGER THAN THE ' + OneGyUpload.bytes(max) + ' UPLOAD LIMIT'
      // Interrupted earlier: it goes on where it stopped, its space is reserved.
      else if (job.large) job.entry = await OneGyUpload.find({ source: uploadSource(f), temp: false, mode: 'e2ee', folderId: destFolderId, masterKey: masterKey })
      jobs.push(job)
    }
    var fresh = jobs.filter(function (j) { return !j.tooLarge && !j.entry })
    var need = fresh.reduce(function (n, j) { return n + j.file.size }, 0)
    if (limits && limits.account && need > limits.account.available_bytes) {
      toast('Not enough storage: ' + OneGyUpload.bytes(need) + ' selected, ' + OneGyUpload.bytes(Math.max(0, limits.account.available_bytes)) + ' free', 'error')
      return null
    }
    // With remote backup turned off no file is special: the rows say it, no question.
    var local = backupMax > 0 ? fresh.filter(function (j) { return j.localOnly }) : []
    if (local.length && window.showConfirm) {
      var go = await window.showConfirm(local.length === 1 ? local[0].file.name : local.length + ' files', local[0].localOnly, 'Upload anyway', UP_WARN, 'confirm-warn')
      if (!go) return null
    }
    return jobs
  }
  function uploadSource (file) { return { blob: file, name: file.name, size: file.size, stamp: String(file.lastModified) } }

  async function runUploads (jobs, destFolderId) {
    var tray = $('fxUptray')
    tray.classList.add('is-open')
    var ok = 0, failed = 0, firstErr = '', linkIds = {}
    upInFlight++
    setSpin(true)
    updateUnloadGuard()
    // Its row among the unfinished ones goes: from here on this one counts.
    jobs.forEach(function (j) { if (j.entry) removePendingRow(j.entry.id) })
    async function one (job) {
      var row = job.row || addUpRow(job)
      try {
        if (job.tooLarge) throw new Error(job.tooLarge)
        if (job.cancelled) throw cancelledError()
        var result = await (job.large ? sendInParts(job, row, destFolderId) : uploadOne(job, row, destFolderId))
        doneRow(row, result)
        ok++
        if (result && result.needs_link_key && result.ancestor_share_token) {
          (linkIds[result.ancestor_share_token] = linkIds[result.ancestor_share_token] || []).push(result.file_id)
        }
      } catch (e) {
        if (e && (e.cancelled || e.code === 'cancelled')) { cancelRow(row); return }
        failed++
        var retry = null
        if (job.file) retry = job.tooLarge ? null : function () { row.remove(); uploadFiles([job.file], destFolderId) }
        // Sent completely in an earlier visit: only finishing it is tried
        // again, or the file asked for when the server lacks a part after all.
        else if (e && e.code === 'need_file') { row.remove(); addPendingRow(job.entry); return }
        else if (e && e.resumable) retry = function () { row.remove(); runUploads([{ name: job.name, entry: job.entry, large: true }], destFolderId) }
        failRow(row, e && e.message, retry, e && e.resumable)
        if (!firstErr) firstErr = String((e && e.message) || 'Upload failed')
      }
    }
    try {
      await runPool(jobs.filter(function (j) { return !j.large }), UPLOAD_CONCURRENCY, one)
      var large = jobs.filter(function (j) { return j.large })
      // All of them show (and can be cancelled) while they wait their turn.
      large.forEach(function (j) { j.row = addUpRow(j) })
      for (var i = 0; i < large.length; i++) await one(large[i])
      // A file that lands in a shared folder opens there only once its key is
      // wrapped for the folder's link.
      for (var token in linkIds) {
        var linkRes = await genLinkKeys(linkIds[token], 'folder', token)
        if (!linkRes.success) toast('Uploaded, but share-link keys failed for ' + Math.max(linkRes.total - linkRes.keyed, 1) + ' file(s). Recipients cannot decrypt them', 'error')
      }
    } finally {
      upInFlight = Math.max(0, upInFlight - 1)
      updateUnloadGuard()
    }
    if (!upInFlight) setSpin(false)   // another batch may still be running
    if (failed) {
      // The tray is collapsible — force it back open so the FAILED rows (and
      // their per-row reason) are actually on screen next to the toast.
      tray.classList.add('is-open'); tray.classList.remove('is-min'); foldLabel()
      if (ok) toast('Uploaded ' + ok + ' of ' + jobs.length + ' files: ' + failed + ' failed' + (firstErr ? ': ' + firstErr : ''), 'error')
      else toast((failed > 1 ? 'All ' + failed + ' uploads failed' : 'Upload failed') + (firstErr ? ': ' + firstErr : ''), 'error')
    } else if (ok) toast('Upload complete', 'success')
    else toast('Upload cancelled', 'info')
    if (!ok) return
    searchIndex = null
    // Only refresh if the user is still looking at the folder we uploaded into
    // (or at its parent, whose tile shows the item count).
    var isChild = S.folders.some(function (f) { return String(f.id) === String(destFolderId) })
    if (!S.trashMode && (S.searchQ || String(destinationFolderId()) === String(destFolderId) || isChild)) reload({ keepSel: true })
  }

  // ---- Upload tray rows ----------------------------------------------------
  var UP_WARN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/></svg>'
  function addUpRow (job) {
    var row = document.createElement('div'); row.className = 'fx-up-row'
    row.innerHTML = '<div class="fx-up-row-top"><span class="fx-name"></span><span class="fx-up-pct">0%</span>' +
      '<button type="button" class="fx-up-x" title="Cancel"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div>' +
      '<div class="fx-up-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div class="fx-up-bar-fill"></div></div>' +
      '<div class="fx-up-sub"></div>' +
      '<div class="fx-up-note" hidden>' + UP_WARN + '<span></span></div>' +
      '<div class="fx-up-actions" hidden></div>'
    var name = job.name || job.file.name
    row.querySelector('.fx-name').textContent = row.querySelector('.fx-name').title = name
    row.querySelector('.fx-up-bar').setAttribute('aria-label', name)
    row.querySelector('.fx-up-x').setAttribute('aria-label', 'Cancel upload of ' + name)
    row.querySelector('.fx-up-x').onclick = function () {
      if (job.stop) {
        if (!job.stop()) { toast('Already sent. The server is saving it, it can no longer be cancelled', 'error'); return }
        setSub(row, 'Cancelling…')
      } else { job.cancelled = true; cancelRow(row) }
    }
    if (job.large) setSub(row, 'Waiting')
    if (job.localOnly) {
      row.querySelector('.fx-up-note span').textContent = job.localOnly
      row.querySelector('.fx-up-note').hidden = false
    }
    var list = $('fxUpList')
    list.insertBefore(row, list.firstChild)
    return row
  }
  function setPct (row, p) {
    row.querySelector('.fx-up-bar-fill').style.transform = 'scaleX(' + (p / 100) + ')'
    row.querySelector('.fx-up-pct').textContent = Math.round(p) + '%'
    row.querySelector('.fx-up-bar').setAttribute('aria-valuenow', Math.round(p))
  }
  function setSub (row, text) { row.querySelector('.fx-up-sub').textContent = text || '' }
  function endRow (row, cls) { row.classList.add(cls); row.querySelector('.fx-up-x').hidden = true }
  function doneRow (row, result) {
    setPct(row, 100)
    endRow(row, 'is-done')
    var backup = result && window.OneGyBackup && OneGyBackup.info(result.backup_status)
    setSub(row, backup ? 'Uploaded. Remote backup: ' + backup.text.charAt(0).toLowerCase() + backup.text.slice(1) : 'Uploaded')
  }
  function failRow (row, reason, retry, resumable) {
    endRow(row, 'is-err')
    row.querySelector('.fx-up-pct').textContent = 'FAILED'
    setSub(row, (reason || 'Upload failed') + (resumable ? '. What was sent is kept' : ''))
    if (reason) row.title = String(reason)
    if (retry) rowAction(row, resumable ? 'Resume' : 'Try again', retry)
  }
  function cancelRow (row) {
    endRow(row, 'is-off')
    row.querySelector('.fx-up-pct').textContent = 'Cancelled'
    setSub(row, '')
  }
  function rowAction (row, label, fn) {
    var box = row.querySelector('.fx-up-actions'), b = document.createElement('button')
    b.type = 'button'; b.className = 'rd-btn rd-btn-ghost rd-btn-sm'; b.textContent = label; b.onclick = fn
    box.appendChild(b); box.hidden = false
  }
  function setSpin (on) {
    $('fxUpSpin').style.display = on ? '' : 'none'; $('fxUpTitle').textContent = on ? 'Uploading' : 'Done'
    $('fxUptray').classList.toggle('is-busy', on)
    if (!on) $('fxUptray').classList.remove('is-min')
    foldLabel()
  }
  function foldLabel () {
    var t = $('fxUptray').classList
    $('fxUpClose').setAttribute('aria-label', !t.contains('is-busy') ? 'Hide' : t.contains('is-min') ? 'Show uploads' : 'Fold uploads')
  }
  function cancelledError () { var err = new Error('UPLOAD CANCELLED'); err.cancelled = true; return err }

  // ---- Large files: in parts, resumable --------------------------------------
  async function sendInParts (job, row, destFolderId) {
    if (!haveKeys()) throw new Error('ENCRYPTION KEYS ARE LOCKED')
    var up = OneGyUpload.start({
      source: job.file ? uploadSource(job.file) : null, entry: job.entry,
      temp: false, mode: 'e2ee', folderId: destFolderId,
      masterKey: await OneGyCrypto.getMasterKeyFromSession(),
      thumb: job.file ? OneGyCrypto.generateThumbnail(job.file) : null,
      onProgress: function (p) {
        var d = OneGyUpload.describe(p)
        setPct(row, d.percent)
        setSub(row, p.phase === 'uploading' ? d.detail + (p.speed ? ' · ' + d.speed : '') : d.status + ' ' + d.detail)
        row.querySelector('.fx-up-x').setAttribute('aria-disabled', String(!p.canCancel))
      }
    })
    job.stop = up.cancel
    if (job.cancelled) up.cancel()
    var sent = await up.done
    await up.forget()
    return sent.result
  }

  async function restartChanged (entry, file) {
    try { await OneGyUpload.discard(entry) } catch (e) { toast(String(e.message), 'error'); return }
    removePendingRow(entry.id)
    toast('The file changed, so it is uploaded from the start', 'info')
    uploadFiles([file], entry.folderId)
  }

  // Uploads interrupted earlier in this browser, in the tray: the file has to
  // be selected again. One the server has completely is just finished.
  var pendingShown = false
  var pendingRows = {}       // upload id -> row
  function removePendingRow (id) {
    if (pendingRows[id]) pendingRows[id].remove()
    delete pendingRows[id]
  }
  async function showPendingUploads () {
    if (pendingShown || !haveKeys()) return
    pendingShown = true
    var entries = await OneGyUpload.pending({ temp: false, masterKey: await OneGyCrypto.getMasterKeyFromSession() })
    if (!entries.length) return
    entries.filter(function (e) { return e.ready }).forEach(function (e) { runUploads([{ name: e.name, entry: e, large: true }], e.folderId) })
    var open = entries.filter(function (e) { return !e.ready })
    if (!open.length) return
    open.forEach(addPendingRow)
    if (!upInFlight) { $('fxUpSpin').style.display = 'none'; $('fxUpTitle').textContent = 'Unfinished uploads' }
    $('fxUptray').classList.add('is-open')
  }
  function addPendingRow (entry) {
    removePendingRow(entry.id)
    var row = pendingRows[entry.id] = addUpRow({ name: entry.name })
    row.classList.add('is-paused')
    row.querySelector('.fx-up-x').hidden = true
    setPct(row, Math.floor((entry.sent || 0) / entry.size * 100))
    setSub(row, 'Interrupted' + (entry.sent == null ? '' : ', ' + OneGyUpload.bytes(entry.sent) + ' of ' + OneGyUpload.bytes(entry.size) + ' sent') + '. Select the same file to continue')
    rowAction(row, 'Select file', function () {
      var input = document.createElement('input'); input.type = 'file'
      input.onchange = function () {
        var file = input.files[0]
        if (!file) return
        var is = OneGyUpload.compare(entry, uploadSource(file))
        if (is === 'other') { toast('This is not the same file', 'error'); return }
        if (is === 'changed') { restartChanged(entry, file); return }
        runUploads([{ file: file, entry: entry, large: true }], entry.folderId)
      }
      input.click()
    })
    rowAction(row, 'Discard', async function () {
      try { await OneGyUpload.discard(entry); removePendingRow(entry.id) } catch (e) { toast(String(e.message), 'error') }
      if (!$('fxUpList').children.length) $('fxUptray').classList.remove('is-open')
    })
  }

  // A multi-GB transfer is silently aborted by a stray navigation otherwise.
  var unloadGuard = null
  function updateUnloadGuard () {
    if (upInFlight > 0 && !unloadGuard) {
      unloadGuard = function (e) { e.preventDefault(); e.returnValue = ''; return '' }
      window.addEventListener('beforeunload', unloadGuard)
    } else if (upInFlight <= 0 && unloadGuard) {
      window.removeEventListener('beforeunload', unloadGuard)
      unloadGuard = null
    }
  }

  // A small file: encrypted whole, sent in one request. Resolves to the
  // server's answer.
  async function uploadOne (job, row, destFolderId) {
    var file = job.file
    job.stop = function () {
      if (job.bodySent) return false
      job.cancelled = true
      if (job.xhr) job.xhr.abort()
      return true
    }
    // Never silently downgrade encryption: a file we cannot end-to-end encrypt
    // is rejected outright, never uploaded in the clear.
    if (!haveKeys()) throw new Error('ENCRYPTION KEYS ARE LOCKED')
    var uid = OneGyCrypto.randomUUID()
    var masterKey = await OneGyCrypto.getMasterKeyFromSession()
    var fileKey = await OneGyCrypto.generateFileKey()
    // The thumbnail renders while the file encrypts.
    var thumbJob = (async function () {
      try {
        var tb = await OneGyCrypto.generateThumbnail(file)
        if (!tb) return null
        var et = await OneGyCrypto.encryptThumbnail(await tb.arrayBuffer(), fileKey)
        return { blob: new Blob([et.data], { type: 'application/octet-stream' }), nonce: et.nonce }
      } catch (e) { return null }
    })()
    // NOTE (memory): the File itself goes to encryptFileData, which reads it in
    // chunks inside the crypto worker (same framing as the ArrayBuffer path), so
    // the plaintext is never copied on the main thread; the ciphertext is still
    // held whole in RAM until the upload ends.
    var encData = await OneGyCrypto.encryptFileData(file, fileKey, function (pct) { setPct(row, pct * 0.6) })
    var wrapped = await OneGyCrypto.wrapFileKeyWithMasterKey(fileKey, masterKey)
    var nameRes = await OneGyCrypto.encryptFileName(file.name, fileKey)
    var encFile = new File([encData], 'encrypted.bin', { type: 'application/octet-stream' })
    var thumb = await thumbJob
    // A FormData cannot be re-sent once an XHR consumed it, so each attempt
    // gets a fresh one built from the SAME ciphertext. The file key is minted
    // once above and never partially consumed, so no retry re-encrypts with
    // half-used key material. Reusing upload_id keeps retries idempotent
    // server-side (_find_existing_upload_by_key).
    function buildForm () {
      var fd = new FormData()
      fd.append('e2e', 'true')
      fd.append('encrypted_file_key', wrapped.encryptedFileKey); fd.append('file_key_nonce', wrapped.nonce)
      fd.append('encrypted_name', nameRes.encryptedName); fd.append('name_nonce', nameRes.nameNonce)
      fd.append('stored_extension', OneGyCrypto.extractExtension(file.name))
      if (thumb) { fd.append('encrypted_thumbnail', thumb.blob, 'thumb.enc.jpg'); fd.append('thumbnail_nonce', thumb.nonce) }
      fd.append('files', encFile); fd.append('csrf_token', csrf())
      fd.append('file_id', uid); fd.append('upload_id', uid); fd.append('is_temp', 'false')
      if (destFolderId != null) fd.append('folder_id', destFolderId)
      return fd
    }
    // Bounded retry with exponential backoff, mirroring static/script.js.
    // 4xx is a client error (quota, validation) and is never retried.
    for (var attempt = 1; ; attempt++) {
      if (job.cancelled) throw cancelledError()
      try { return await sendUpload(buildForm(), row, job) } catch (err) {
        if (job.cancelled) throw cancelledError()
        var retryable = !!(err && (err.retryable || (err.status && err.status >= 500)))
        if (!retryable || attempt === UPLOAD_MAX_RETRIES) throw err
        row.querySelector('.fx-up-pct').textContent = 'RETRY ' + attempt
        await new Promise(function (r) { setTimeout(r, Math.pow(2, attempt) * 1000) })
        setPct(row, 0)
      }
    }
  }

  function sendUpload (fd, row, job) {
    return new Promise(function (resolve, reject) {
      var xhr = job.xhr = new XMLHttpRequest()
      xhr.upload.onprogress = function (e) {
        if (!e.lengthComputable) return
        setPct(row, 60 + (e.loaded / e.total) * 40)
        // From here on the server may already have stored the file.
        if (e.loaded === e.total) job.bodySent = true
      }
      xhr.onload = function () {
        if (xhr.status >= 200 && xhr.status < 300) {
          var result = null
          try { result = JSON.parse(xhr.responseText) } catch (e) {}
          if (OneGyUpload.validResult(result)) resolve(result)
          else {
            var invalid = new Error('INVALID UPLOAD RESPONSE')
            invalid.retryable = true
            reject(invalid)
          }
          return
        }
        var msg = 'UPLOAD FAILED (HTTP ' + xhr.status + ')'
        try { var d = JSON.parse(xhr.responseText); if (d && d.error) msg = String(d.error) } catch (e) {}
        var err = new Error(msg); err.status = xhr.status; reject(err)
      }
      xhr.onabort = function () { reject(cancelledError()) }
      xhr.onerror = function () { var err = new Error('NETWORK ERROR DURING UPLOAD'); err.retryable = true; reject(err) }
      xhr.ontimeout = function () { var err = new Error('UPLOAD TIMED OUT'); err.retryable = true; reject(err) }
      // Header copy of upload_id: lets the server return an already-committed
      // upload on retry before the body is checked against remaining quota.
      xhr.open('POST', '/upload'); xhr.setRequestHeader('X-Upload-Id', fd.get('upload_id'))
      // Same budget as static/script.js: 10 min base, ~1.5 s per MB beyond it.
      var mb = Math.ceil(fd.get('files').size / (1024 * 1024))
      xhr.timeout = Math.max(600000, mb * 1500)
      xhr.send(fd)
    })
  }

  // ---- File preview (image / text editor / media) --------------------------
  function openPreview (item) {
    var extension = extOf(item.name, item.extension)
    if (AUDIO_EXT[extension] && window.MusicPlayer && MusicPlayer.open) {
      MusicPlayer.open(String(item.id), displayName(item, false), extension, item.is_e2e === true, {
        folderId: S.folderId,
        tracks: sortItems(S.files, false).map(function (file) {
          return {
            id: String(file.id), name: displayName(file, false),
            extension: extOf(file.name, file.extension), isE2E: file.is_e2e === true,
            encryptedFileKey: file.encrypted_file_key, fileKeyNonce: file.file_key_nonce
          }
        })
      })
      return
    }
    // Images browse their siblings: same order as the view, same thumb loader.
    var gallery = IMG_EXT[extension] ? {
      list: sortItems(S.files, false).filter(function (f) { return IMG_EXT[extOf(f.name, f.extension)] }),
      thumb: function (node) { if (canThumb(itemById(node.getAttribute('data-thumb'), false))) loadThumb(node) }
    } : null
    loadExtra('preview').then(function () {
      if (!window.FxPreview || !FxPreview.open) { openDetails(item, false); return }
      FxPreview.open(item, gallery)
    }, function () { openDetails(item, false) })
  }
  function initPreview () {
    if (window.FxPreview) FxPreview._onSaved = function (item) { if (item) forgetPlainThumbs(item.id); reload({ keepSel: true }) }
  }

  // ---- Right-click context menus (shared RdMenu component) -----------------
  var CI = {
    open: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="9" y1="14" x2="15" y2="14"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    manage: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
    rename: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
    trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    restore: '<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>',
    newfolder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/>',
    upload: '<path d="M12 16V4M6 10l6-6 6 6"/><path d="M4 20h16"/>',
    select: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.4 2.4 4.6-4.8"/>'
  }
  // Touch has no Ctrl/Shift or hover ticks, so the menus offer Select instead.
  function selectEntry (item, isFolder) {
    return isCoarsePointer() ? [{ label: 'Select', icon: CI.select, action: function () { toggleSel(keyOf(item, isFolder), true) } }] : []
  }
  function fileMenu (f) {
    return selectEntry(f, false).concat([
      { label: 'Open', icon: CI.open, action: function () { openPreview(f) } },
      { sep: true },
      { label: 'Download', icon: CI.download, action: function () { download(f) } },
      { label: 'Copy link', icon: CI.link, action: function () { copyLink(f, false) } },
      { label: 'Manage', icon: CI.manage, action: function () { openManage(f, false, true) } },
      { label: 'Rename', icon: CI.rename, action: function () { renameItem(f, false) } },
      { sep: true },
      { label: 'Move to trash', icon: CI.trash, danger: true, action: function () { deleteItems([{ item: f, isFolder: false }]) } }
    ])
  }
  function folderMenu (f, inTree) {
    return (inTree ? [] : selectEntry(f, true)).concat([
      { label: 'Open', icon: CI.open, action: function () { loadFolder(f.id) } },
      { label: 'New subfolder', icon: CI.newfolder, action: function () { newFolder(f.id, true) } },
      { sep: true },
      { label: 'Copy link', icon: CI.link, action: function () { copyLink(f, true) } },
      { label: 'Manage', icon: CI.manage, action: function () { openManage(f, true, true) } },
      { label: 'Rename', icon: CI.rename, action: function () { renameItem(f, true) } },
      { sep: true },
      { label: 'Move to trash', icon: CI.trash, danger: true, action: function () { deleteItems([{ item: f, isFolder: true }]) } }
    ])
  }
  function emptyMenu () {
    return [
      { header: 'Create' },
      { label: 'New folder', icon: CI.newfolder, action: function () { newFolder() } },
      { label: 'Upload files', icon: CI.upload, action: function () { $('fxFileInput').click() } }
    ]
  }
  // Trash view menus — same shape as the notes trash menus
  function trashItemMenu (item, isFolder) {
    return [
      { label: 'Restore', icon: CI.restore, action: function () { restoreItem(item, isFolder) } },
      { sep: true },
      { label: 'Delete forever', icon: CI.trash, danger: true, action: function () { deleteForeverItems([{ item: item, isFolder: isFolder }]) } }
    ]
  }
  function trashEmptyMenu () {
    return [
      { header: 'Trash' },
      { label: 'Empty trash', icon: CI.trash, danger: true, disabled: !(S.files.length || S.folders.length), action: function () { emptyTrash() } }
    ]
  }
  function bulkMenu () {
    var items = selectedItems()
    var n = items.length
    if (S.trashMode) {
      return [
        { header: n + ' items' },
        { label: 'Restore', icon: CI.restore, action: function () {
          ;(async function () {
            // /trash/bulk-restore is all or nothing per request and skips
            // items no longer in the trash, so a short count means those.
            var files = [], folders = [], restored = 0, err = ''
            items.forEach(function (it) { (it.isFolder ? folders : files).push(it.item.id) })
            for (var i = 0; i < Math.max(files.length, folders.length) && !err; i += BULK_MAX) {
              try {
                var r = await fetch('/trash/bulk-restore', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrf(), 'X-Requested-With': 'XMLHttpRequest' },
                  body: JSON.stringify({ file_ids: files.slice(i, i + BULK_MAX), folder_ids: folders.slice(i, i + BULK_MAX) })
                })
                var d = await r.json().catch(function () { return {} })
                if (!r.ok || d.success !== true) err = String(d.error || ('HTTP ' + r.status))
                else restored += Number(d.restored || 0)
              } catch (e) { err = 'NETWORK ERROR' }
            }
            var why = err ? 'FAILED: ' + err : (items.length - restored) + ' WERE NO LONGER IN THE TRASH'
            if (!err && restored >= items.length) toast('Restored ' + restored + ' items', 'success')
            else if (restored) toast('Restored ' + restored + ' of ' + items.length + '. ' + why, 'error')
            else toast('Restore failed for all ' + items.length + ' items: ' + (err || 'No longer in the trash'), 'error')
            S.sel.clear()
            loadTrash()
          })()
        } },
        { sep: true },
        { label: 'Delete forever', icon: CI.trash, danger: true, action: function () { deleteForeverItems(items) } }
      ]
    }
    var hasFile = items.some(function (s) { return !s.isFolder })
    var menu = [{ header: n + ' items' }]
    if (hasFile) menu.push({ label: 'Download', icon: CI.download, action: function () { downloadMany(items) } })
    menu.push({ sep: true })
    menu.push({ label: 'Move to trash', icon: CI.trash, danger: true, action: function () { deleteItems(items) } })
    return menu
  }
  function ctxOpen (x, y, info) {
    if (typeof RdMenu === 'undefined') { openManage(info.item, info.isFolder, true); return }
    // Its Manage entry is a click away.
    if (!S.trashMode) loadExtra('manage').catch(function () {})
    var menu = S.trashMode
      ? trashItemMenu(info.item, info.isFolder)
      : (info.isFolder ? folderMenu(info.item) : fileMenu(info.item))
    RdMenu.open(x, y, menu)
  }
  function ctxOpenAt (x, y, info) {
    if (info && S.sel.size > 1 && S.sel.has(keyOf(info.item, info.isFolder))) {
      if (typeof RdMenu !== 'undefined') RdMenu.open(x, y, bulkMenu())
      return
    }
    ctxOpen(x, y, info)
  }
  async function copyLink (item, isFolder) {
    try {
      var url = isFolder ? ('/folder/' + item.id + '/manage-data') : ('/file/' + item.id + '/manage-data')
      var response = await fetch(url, { headers: { 'X-Requested-With': 'XMLHttpRequest' } })
      if (!response.ok) throw new Error('SHARE DETAILS UNAVAILABLE')
      var d = await response.json()
      var shared = isFolder ? (d.is_browsable || d.is_link_shared || d.inherited_browsable) : (d.is_public || d.is_link_shared || d.parent_is_browsable)
      if (!shared) { toast('Enable sharing in manage to get a link', 'error'); return }
      if (d.is_e2e || d.is_e2e_encrypted || item.is_e2e) {
        toast('Copy the complete encrypted link from manage', 'error')
        return
      }
      var link = d.share_url || d.public_url || d.link || d.url || ''
      if (!link && d.share_token) link = window.location.origin + '/f/' + d.share_token
      if (!link) { toast('Enable sharing in manage to get a link', 'error'); return }
      await navigator.clipboard.writeText(link); toast('Link copied', 'success')
    } catch (e) { toast('Could not copy link', 'error') }
  }

  // ---- On-demand modules ---------------------------------------------------
  // The manage modal (manage-e2e, manage-modal and file-versions + manage.css)
  // and the preview (preview.js + preview.css) load on first use, as the
  // uploader extras do (_uploader.html). Each stylesheet goes in before
  // files.css, where the page used to link it, and has loaded before its modal
  // shows. A URL that failed is tried again on the next use.
  var fetched = {}
  function once (url, add) {
    if (!fetched[url]) {
      fetched[url] = new Promise(add)
      fetched[url].catch(function () { delete fetched[url] })
    }
    return fetched[url]
  }
  function addCss (href) {
    return once(href, function (resolve, reject) {
      var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href
      l.onload = resolve; l.onerror = reject
      var anchor = $('fxCss')
      if (anchor) anchor.parentNode.insertBefore(l, anchor); else document.head.appendChild(l)
    })
  }
  function addScript (src) {
    return once(src, function (resolve, reject) {
      var s = document.createElement('script'); s.src = src
      s.async = false  // run in list order, like the deferred tags
      s.onload = resolve; s.onerror = reject
      document.head.appendChild(s)
    })
  }
  var extras = {}
  function loadExtra (name) {
    if (!extras[name]) {
      var attr = function (k) { return (extrasTag && extrasTag.getAttribute('data-' + name + '-' + k)) || '' }
      var css = attr('css')
      extras[name] = Promise.all([css ? addCss(css) : null].concat(attr('js').split(' ').filter(Boolean).map(addScript))).then(function () {
        document.documentElement.classList.add('fx-' + name + '-css')
        if (name === 'manage') initManageModal(); else initPreview()
      }, function (err) { extras[name] = null; throw err })
    }
    return extras[name]
  }
  // Until manage-modal.js has loaded, ManageModal is this stand-in: its open
  // calls load the modal, then hand over (the testsv2 page objects call
  // ManageModal.openFile / openFolder directly).
  if (typeof window.ManageModal === 'undefined') {
    var manageStub = window.ManageModal = { close: function () {} }
    ;['openFile', 'openFileByToken', 'openFolder'].forEach(function (fn) {
      manageStub[fn] = function () {
        var args = arguments
        return loadExtra('manage').then(function () {
          if (window.ManageModal === manageStub) throw new Error('MANAGE MODAL UNAVAILABLE')
          return window.ManageModal[fn].apply(window.ManageModal, args)
        })
      }
    })
  }

  // ---- Manage / preview modal (reuse ManageModal engine) -------------------
  // Click = select, double-click = open (folder navigate / file preview),
  // right-click / kebab = manage (Settings).
  async function openManage (item, isFolder, manageTab) {
    try { await loadExtra('manage') } catch (e) { openDetails(item, isFolder); return }
    if (typeof ManageModal === 'undefined' || !ManageModal.init) { openDetails(item, isFolder); return }
    try {
      if (isFolder) await ManageModal.openFolder(item.id); else await ManageModal.openFile(item.id, manageHint(item))
      if (manageTab) { var t = document.querySelector('.manage-modal-tab[data-tab="settings"]'); if (t) t.click() }
    } catch (e) { openDetails(item, isFolder) }
  }
  // What the modal would fetch and decrypt again: the unwrapped file key and
  // the decrypted thumbnail. It checks both against its own data before use.
  function manageHint (f) {
    if (!f.is_e2e) return null
    return { fileKey: f._fileKey || null, encryptedFileKey: f.encrypted_file_key, thumbUrl: e2eThumbCache.get(thumbKey(f)) || null, thumbNonce: f.enc_thumb_nonce }
  }
  function initManageModal () {
    if (typeof ManageModal === 'undefined' || !ManageModal.init) return
    ManageModal.init({
      showToast: window.showToast,
      showConfirm: window.showConfirm,
      getCSRFToken: csrf,
      domain: window.location.host,
      generateLinkKeysForFiles: genLinkKeys,
      // The whole folder tree, as the last listing sent it.
      getFolderTree: function () { return S.sidebar },
      onAfterSave: function () { reload({ keepSel: true }) },
      onFileIdChanged: function () { reload({ keepSel: true }) },
      onDelete: async function (type, data) {
        var ok = window.showConfirm
          ? await window.showConfirm((data && data.name ? data.name : 'This item'), 'This will be moved to trash and auto-deleted after 48 hours.', 'Move to trash')
          : window.confirm('Move to trash?')
        if (!ok) return
        ManageModal.close()
        var url = type === 'folder' ? ('/folder/' + data.id + '/delete') : ('/file/' + data.id + '/delete')
        try {
          var r = await fetch(url, { method: 'POST', headers: { 'X-CSRFToken': csrf(), 'X-Requested-With': 'XMLHttpRequest' } })
          if (!r.ok) throw new Error(await errText(r))
          toast('Moved to trash', 'success')
        } catch (e) { toast('Delete failed' + (e && e.message ? ': ' + e.message : ''), 'error') }
        reload({ fallbackRoot: true })
      },
      onDownload: function (type, data) {
        ManageModal.close()
        if (type === 'folder') { toast('Folder download coming soon', 'info'); return }
        var f = itemById(data.id, false) || data
        download(f)
      }
    })
  }
  // Runs fn(item, index) over items, at most n at a time; fn handles its own
  // errors.
  var LINK_KEY_CONCURRENCY = 6
  var LINK_KEY_BATCH = 200   // /f/batch-link-key's cap per request
  var NAME_LINK_KEY_BATCH = 500   // /folder/batch-name-link-key's cap per request
  async function runPool (items, n, fn) {
    var next = 0
    async function worker () { while (next < items.length) { var i = next++; await fn(items[i], i) } }
    var workers = []
    for (var w = 0; w < Math.min(n, items.length); w++) workers.push(worker())
    await Promise.all(workers)
  }
  // E2E share-link key generation (ported from dashboard.js so sharing E2E
  // content via the manage modal keeps working). Reuses OneGyCrypto only.
  async function genLinkKeys (fileIds, resourceType, resourceId) {
    if (!fileIds || !fileIds.length || !resourceId) return { success: true, keyed: 0, total: 0 }
    if (!haveKeys()) return { success: false, keyed: 0, total: fileIds.length, error: 'E2E KEYS NOT AVAILABLE' }
    try {
      var masterKey = await OneGyCrypto.getMasterKeyFromSession()
      if (!masterKey) return { success: false, keyed: 0, total: fileIds.length, error: 'E2E KEYS NOT AVAILABLE' }
      var ls = await OneGyCrypto.deriveLinkSecret(masterKey, resourceType, resourceId)
      var linkKey = ls.linkKey
      var token = csrf(), keyed = 0, keyMap = {}, firstError = ''
      // The server answers at most 200 ids per request, so send them in chunks.
      for (var b = 0; b < fileIds.length; b += 200) {
        try {
          var br = await fetch('/f/batch-key-info', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRFToken': token }, body: JSON.stringify({ file_ids: fileIds.slice(b, b + 200) }) })
          if (br.ok) Object.assign(keyMap, (await br.json()).keys || {})
          else if (!firstError) firstError = 'BATCH KEY LOAD HTTP ' + br.status
        } catch (e) { if (!firstError) firstError = 'BATCH KEY LOAD FAILED' }
      }
      // Errors by index: the reported one is the first in list order, as before.
      var errs = [], wraps = {}, at = new Map()
      await runPool(fileIds, LINK_KEY_CONCURRENCY, async function (fileId, i) {
        at.set(String(fileId), i)
        try {
          var keyInfo = keyMap[fileId]
          if (!keyInfo) {
            var kr = await fetch('/f/' + fileId + '/key-info')
            if (!kr.ok) { errs[i] = 'FILE ' + fileId + ' KEY LOAD HTTP ' + kr.status; return }
            keyInfo = await kr.json()
          }
          if (!keyInfo.encrypted_file_key) { errs[i] = 'FILE ' + fileId + ' KEY NOT FOUND'; return }
          var fileKey = await OneGyCrypto.unwrapFileKeyWithMasterKey(keyInfo.encrypted_file_key, keyInfo.file_key_nonce, masterKey)
          var linkData = await OneGyCrypto.wrapFileKeyForLink(fileKey, linkKey)
          wraps[String(fileId)] = { expected_encrypted_file_key: keyInfo.encrypted_file_key, folder_link_share_token: resourceType === 'folder' ? resourceId : null, encrypted_file_key: linkData.encryptedFileKey, file_key_nonce: linkData.nonce }
        } catch (e) { errs[i] = 'FILE ' + fileId + ' LINK KEY FAILED' }
      })
      // The wrapped keys go up LINK_KEY_BATCH per request.
      var ready = Object.keys(wraps)
      for (var c = 0; c < ready.length; c += LINK_KEY_BATCH) {
        var part = ready.slice(c, c + LINK_KEY_BATCH), keys = {}, missed = part, why = 'LINK KEY FAILED'
        part.forEach(function (id) { keys[id] = wraps[id] })
        try {
          var sr = await fetch('/f/batch-link-key', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRFToken': token }, body: JSON.stringify({ keys: keys, scope: resourceType === 'folder' ? 'folder' : 'file' }) })
          var sd = await sr.json().catch(function () { return {} })
          if (sr.ok && sd.success) { keyed += (sd.keyed || []).length; missed = sd.failed || []; why = 'LINK KEY NOT STORED' }
          else why = 'LINK KEY HTTP ' + sr.status
        } catch (e) {}
        missed.forEach(function (id) { errs[at.get(String(id))] = 'FILE ' + id + ' ' + why })
      }
      if (!firstError) firstError = errs.filter(Boolean)[0] || ''
      return { success: keyed === fileIds.length, keyed: keyed, total: fileIds.length, error: firstError }
    } catch (e) { return { success: false, keyed: 0, total: fileIds.length, error: 'LINK KEY GENERATION FAILED' } }
  }
  // Moved E2EE folders lost their link name-key wrap; re-wrap it for the new share.
  async function genFolderNameLinkKeys (folders, shareToken) {
    if (!folders || !folders.length || !shareToken) return { success: true, keyed: 0, total: 0 }
    if (!haveKeys()) return { success: false, keyed: 0, total: folders.length, error: 'E2E KEYS NOT AVAILABLE' }
    var keyed = 0, firstError = ''
    try {
      var masterKey = await OneGyCrypto.getMasterKeyFromSession()
      if (!masterKey) return { success: false, keyed: 0, total: folders.length, error: 'E2E KEYS NOT AVAILABLE' }
      var linkKey = (await OneGyCrypto.deriveLinkSecret(masterKey, 'folder', shareToken)).linkKey
      var errs = [], items = []
      await runPool(folders, LINK_KEY_CONCURRENCY, async function (fo, i) {
        try {
          var nameKey = await OneGyCrypto.unwrapFolderNameKey(fo.encrypted_name_key, fo.name_key_nonce, masterKey)
          var wrapped = await OneGyCrypto.wrapFolderNameKeyForLink(nameKey, linkKey)
          items[i] = { folder_id: Number(fo.id), expected_encrypted_name_key: fo.encrypted_name_key, folder_link_share_token: shareToken, encrypted_name_key: wrapped.encryptedNameKey, nonce: wrapped.nonce }
        } catch (e) { errs[i] = 'FOLDER ' + fo.id + ' NAME LINK KEY FAILED' }
      })
      // The wrapped keys go up NAME_LINK_KEY_BATCH per request.
      var ready = []
      items.forEach(function (it, i) { if (it) ready.push(i) })
      for (var c = 0; c < ready.length; c += NAME_LINK_KEY_BATCH) {
        var part = ready.slice(c, c + NAME_LINK_KEY_BATCH), failed = null, why = 'NAME LINK KEY FAILED'
        try {
          var r = await fetch('/folder/batch-name-link-key', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRFToken': csrf() }, body: JSON.stringify({ items: part.map(function (i) { return items[i] }) }) })
          var rd = await r.json().catch(function () { return {} })
          if (r.ok && rd.success) { failed = (rd.failed || []).map(String); why = 'NAME LINK KEY NOT STORED' }
          else why = 'NAME LINK KEY HTTP ' + r.status
        } catch (e) {}
        part.forEach(function (i) {
          if (failed && failed.indexOf(String(items[i].folder_id)) === -1) keyed++
          else errs[i] = 'FOLDER ' + folders[i].id + ' ' + why
        })
      }
      firstError = errs.filter(Boolean)[0] || ''
    } catch (e) { if (!firstError) firstError = 'FOLDER NAME LINK KEY GENERATION FAILED' }
    return { success: keyed === folders.length, keyed: keyed, total: folders.length, error: firstError }
  }
  function mergeLinkRes (a, b) {
    return { success: a.success && b.success, keyed: a.keyed + b.keyed, total: a.total + b.total, error: a.error || b.error }
  }

  // ---- Modals / confirm ----------------------------------------------------
  // (All right-click / kebab menus go through the shared RdMenu component —
  // the old page-local #fxMenu was removed so there is exactly one menu look.)
  var nameCb = null
  function openNameModal (title, val, btn, cb) {
    $('fxNameTitle').textContent = title
    var inp = $('fxNameInput'); inp.value = val || ''
    $('fxNameSave').textContent = btn || 'Save'
    nameCb = cb
    var mo = $('fxNameModal'); mo.classList.add('rd-open'); mo.setAttribute('aria-hidden', 'false')
    setTimeout(function () { inp.focus(); inp.select() }, 30)
  }
  function closeNameModal () { var mo = $('fxNameModal'); mo.classList.remove('rd-open'); mo.setAttribute('aria-hidden', 'true'); nameCb = null }
  function confirmThen (title, msg, okText, cb) {
    if (window.showConfirm) {
      var r = window.showConfirm(title, msg, okText)
      if (r && r.then) { r.then(function (ok) { if (ok) cb() }); return }
    }
    if (window.confirm(msg)) cb()
  }

  // ---- Event wiring --------------------------------------------------------
  function itemFrom (node) {
    // File ids are strings, folder ids are ints — always compare as strings.
    var isFolder = node.getAttribute('data-folder') === 'true', id = node.getAttribute('data-id')
    return { item: itemById(id, isFolder), isFolder: isFolder }
  }
  function wire () {
    el.view = $('fxView')
    $('fxUp').addEventListener('click', function () { if (canGoUp()) loadFolder(parentFolderId()) })
    new ResizeObserver(function () { fitCrumbs(); fitSelbar() }).observe(document.querySelector('.fx-toolbar'))

    // View region — click selects, double-click opens (folder / preview).
    // Checkbox, Ctrl/Cmd+click and Shift+click build a multi-selection.
    // Right-click / kebab = context menu (selects the target first).
    el.view.addEventListener('click', function (e) {
      if (e.target.closest('[data-empty-upload]')) { $('fxFileInput').click(); return }
      if (e.target.closest('[data-show-more]')) { S.searchLimit += SEARCH_PAGE; render(); return }
      if (e.target.closest('[data-sortcol]')) { var c = e.target.closest('[data-sortcol]').getAttribute('data-sortcol'); cycleSort(c); return }
      if (e.target.closest('[data-kebab]')) {
        var kb = e.target.closest('[data-kebab]')
        var cardK = kb.closest('[data-k]')
        if (!cardK) return
        var it = itemFrom(cardK)
        var kk = cardK.getAttribute('data-k')
        if (it.item && !S.sel.has(kk)) selectOnly(kk)
        var r = kb.getBoundingClientRect()
        ctxOpenAt(r.right, r.bottom, it)
        e.stopPropagation()
        return
      }
      if (e.target.closest('.fx-check')) {
        var n = e.target.closest('[data-k]')
        toggleSel(n.getAttribute('data-k'), true)
        return
      }
      var card = e.target.closest('[data-k]')
      if (!card) { if (!e.target.closest('.fx-col-preview')) clearSel(); return }
      var info = itemFrom(card)
      if (!info.item) return
      var k = card.getAttribute('data-k')
      // Touch counts quick taps on neighbouring items as a double tap
      // (detail 2): those must still toggle, only a repeated open is dropped.
      if (isCoarsePointer()) { if (S.multi && S.sel.size) toggleSel(k, false); else if (e.detail < 2) openItem(info); return }
      if (e.detail > 1) return
      if (e.shiftKey) { selectRange(S.anchor || S.lastFocus || k, k); return }
      if (e.ctrlKey || e.metaKey) { toggleSel(k, false); return }
      selectOnly(k)
    })
    el.view.addEventListener('dblclick', function (e) {
      if (e.target.closest('.fx-check') || e.target.closest('[data-kebab]') || e.target.closest('[data-sortcol]')) return
      if (isCoarsePointer()) return
      var card = e.target.closest('[data-k]'); if (!card) return
      var info = itemFrom(card)
      if (info.item) openItem(info)
    })
    el.view.addEventListener('contextmenu', function (e) {
      if (e.target.closest('[data-sortcol]') || e.target.closest('.fx-list-head')) return
      e.preventDefault()
      var card = e.target.closest('[data-k]')
      if (card) {
        var info = itemFrom(card)
        if (!info.item) return
        var ck = card.getAttribute('data-k')
        if (!S.sel.has(ck)) selectOnly(ck)
        ctxOpenAt(e.clientX, e.clientY, info)
      } else if (typeof RdMenu !== 'undefined') { RdMenu.open(e.clientX, e.clientY, S.trashMode ? trashEmptyMenu() : emptyMenu()) }
    })
    wireDrag()
    // The focus ring is a keyboard cursor: any pointer use retires it, so a
    // mouse deselect does not leave an outline on the row.
    document.addEventListener('pointerdown', function () { el.view.classList.remove('is-kbd') })
    // A press on a file is the likely start of a double-click: fetch the
    // preview now, so the second click finds it loaded.
    el.view.addEventListener('pointerdown', function (e) {
      if (e.target.closest('[data-k][data-folder="false"]')) loadExtra('preview').catch(function () {})
    })
    // Right-click a folder in the sidebar tree.
    $('fxTree').addEventListener('contextmenu', function (e) {
      var row = e.target.closest('.fx-tree-row'); if (!row) return
      e.preventDefault()
      var fid = row.getAttribute('data-fid')
      if (!fid) { if (typeof RdMenu !== 'undefined') RdMenu.open(e.clientX, e.clientY, emptyMenu()); return }
      var f = S.sidebar.filter(function (x) { return String(x.id) === String(fid) })[0]
      if (f && typeof RdMenu !== 'undefined') RdMenu.open(e.clientX, e.clientY, folderMenu(f, true))
    })

    // Toolbar
    $('fxViewSeg').addEventListener('click', function (e) {
      var b = e.target.closest('[data-view]'); if (!b) return
      S.view = b.getAttribute('data-view')
      try { localStorage.setItem('onegy_files_view', S.view) } catch (e2) {}
      $('fxViewSeg').querySelectorAll('.fx-seg-btn').forEach(function (x) { x.classList.toggle('is-active', x === b) })
      render(true)
    })
    $('fxSort').addEventListener('change', function () { S.sort = this.value; render() })
    // Must wrap: assigning newFolder directly passes the click PointerEvent as
    // `parentId`, which is non-null, so it is sent as parent_id and the server
    // rejects the request with 400 "Invalid parent folder". Call it with no
    // arguments so it falls back to the navigation target, matching the context-menu path.
    $('fxNewFolder').onclick = function () { newFolder() }
    $('fxUploadBtn').onclick = function () { $('fxFileInput').click() }
    $('fxFileInput').onchange = function () { uploadFiles(this.files); this.value = '' }

    // Search — collapsed icon that expands into a live field on click
    var sBox = $('fxSearchBox'), sInput = $('fxSearch'), sToggle = $('fxSearchToggle'), sClear = $('fxSearchClear')
    function openSearch () {
      // The index downloads while the query is typed.
      loadSearchIndex().catch(function () {})
      sBox.classList.add('is-open')
      sToggle.setAttribute('aria-expanded', 'true')
      sInput.tabIndex = 0
      setTimeout(function () { sInput.focus() }, 30)
    }
    function closeSearch () {
      sBox.classList.remove('is-open')
      sToggle.setAttribute('aria-expanded', 'false')
      sInput.tabIndex = -1
      sInput.value = ''
      sClear.hidden = true
      endSearch()
    }
    // Decided by what is shown (S.searchQ), not by the input text: clearing the
    // box and blurring within the debounce used to leave stale results up.
    function endSearch () { clearTimeout(searchTimer); if (S.searchQ) loadFolder(S.folderId) }
    // Keep the input from blurring first when the icon is used to collapse it
    sToggle.addEventListener('mousedown', function (e) { if (sBox.classList.contains('is-open')) e.preventDefault() })
    sToggle.onclick = function () { sBox.classList.contains('is-open') ? closeSearch() : openSearch() }
    // The toolbar keeps its size while the search widens or narrows, so its
    // ResizeObserver misses it: refit the path once the width has settled.
    sBox.addEventListener('transitionend', function (e) { if (e.target === sBox && e.propertyName === 'width') fitCrumbs() })
    sClear.onclick = function () { sInput.value = ''; sClear.hidden = true; endSearch(); sInput.focus() }
    sInput.addEventListener('input', function () {
      var q = this.value.trim(); clearTimeout(searchTimer)
      sClear.hidden = !q
      searchTimer = setTimeout(function () { q ? doSearch(q) : endSearch() }, 260)
    })
    sInput.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.stopPropagation(); closeSearch(); sToggle.focus() } })
    sInput.addEventListener('blur', function () { if (!sInput.value.trim()) closeSearch() })
    sBox.addEventListener('mousedown', function (e) { if (e.target === sBox) { e.preventDefault(); openSearch() } })
    sInput.addEventListener('focus', function () { if (!sBox.classList.contains('is-open')) openSearch() })
    document.addEventListener('keydown', function (e) {
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !filesKeysBlocked(e)) { e.preventDefault(); openSearch() }
    })

    // Sidebar / trash
    $('fxTrashBtn').onclick = function () { closeSide(); loadTrash() }
    $('fxSideToggle').onclick = function () {
      var open = $('fxSide').classList.toggle('is-open')
      $('fxSideScrim').classList.toggle('is-open', open)
      this.setAttribute('aria-expanded', open ? 'true' : 'false')
    }
    $('fxSideScrim').onclick = closeSide
    mobileViewMedia.addEventListener('change', normalizeMobileView)

    // Selection bar
    $('fxSelClear').onclick = function () { clearSel() }
    $('fxSelDelete').onclick = function () { deleteItems(selectedItems()) }
    $('fxSelDownload').onclick = function () { downloadMany(selectedItems()) }
    $('fxSelMove').onclick = function () { openMoveModal(selectedItems()) }
    $('moveFolderTree').addEventListener('click', function (e) {
      var row = e.target.closest('[data-folder-id]'); if (!row || row.disabled) return
      var raw = row.getAttribute('data-folder-id')
      moveTarget = raw === 'root' ? null : parseInt(raw, 10)
      this.querySelectorAll('.fx-move-row').forEach(function (item) { item.classList.toggle('is-selected', item === row); item.setAttribute('aria-selected', item === row ? 'true' : 'false') })
      $('confirmMoveBtn').disabled = false
    })
    $('confirmMoveBtn').onclick = submitMove
    document.querySelectorAll('#bulkMoveModal [data-move-close]').forEach(function (item) { item.onclick = closeMoveModal })
    $('restoreAllBtn').onclick = restoreAll

    // Drawer
    $('fxDrawerClose').onclick = closeDrawer

    // E2EE unlock
    function unlocked () { $('fxUnlockPw').value = ''; $('fxLockBar').hidden = true; toast('Encryption keys unlocked', 'success'); reload(); showPendingUploads() }
    $('fxUnlockForm').addEventListener('submit', async function (e) {
      e.preventDefault()
      var pw = $('fxUnlockPw').value; if (!pw) return
      var btn = this.querySelector('button'); btn.disabled = true
      var ok = false, failMsg = 'INCORRECT PASSWORD'
      try { ok = await unlockKeys(pw) } catch (err) {
        console.error('[FILES] Unlock failed:', err)
        failMsg = err instanceof TypeError ? 'COULD NOT REACH THE SERVER. TRY AGAIN' : 'COULD NOT UNLOCK ENCRYPTION KEYS. TRY AGAIN'
      }
      btn.disabled = false
      if (ok) unlocked()
      else if (ok !== null) toast(failMsg, 'error')
    })
    if (window.OneGyQuickUnlock && !haveKeys()) OneGyQuickUnlock.mount($('fxUnlockForm'), unlocked)

    // Name modal
    $('fxNameSave').onclick = function () { var v = $('fxNameInput').value.trim(); if (!v) return; var cb = nameCb; closeNameModal(); if (cb) cb(v) }
    $('fxNameInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('fxNameSave').click() })
    document.querySelectorAll('#fxNameModal [data-rd-modal-close]').forEach(function (b) { b.onclick = closeNameModal })
    // While something uploads the tray only folds, so its rows (and Cancel) stay in reach.
    $('fxUpClose').onclick = function () {
      if (upInFlight) { $('fxUptray').classList.toggle('is-min'); foldLabel() }
      else $('fxUptray').classList.remove('is-open')
    }

    // Global: ESC (RdMenu dismisses itself), arrows, Enter, Space, Delete, Ctrl+A
    document.addEventListener('keydown', function (e) {
      if (filesKeysBlocked(e)) return
      if (e.key === 'Escape') { closeSide(); closeDrawer(); clearSel(); return }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAll(); return }
      if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); if (canGoUp()) loadFolder(parentFolderId()); return }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (!S.sel.size) return
        e.preventDefault()
        deleteItems(selectedItems())
        return
      }
      if (e.key === 'Enter') {
        var info = infoFromKey(S.lastFocus)
        if (!info && S.sel.size === 1) info = selectedItems()[0]
        if (info) { e.preventDefault(); openItem(info) }
        return
      }
      if (e.key === ' ') {
        if (!S.lastFocus) return
        e.preventDefault()
        el.view.classList.add('is-kbd')
        toggleSel(S.lastFocus, true)
        return
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault()
        moveFocus(e)
      }
    })

  }

  // ---- Drag & drop ---------------------------------------------------------
  // One pipeline for both kinds of drag: items being moved (`drag` is set at
  // dragstart) and files coming from the desktop (types include 'Files').
  // Targets: folder tiles / rows in the view, sidebar tree rows, breadcrumb
  // ancestors and the up button. A collapsed tree branch springs open after a
  // short hover.
  var drag = null            // { items, keys, raw, blocked } while moving items
  var dropEl = null          // element currently highlighted as the target
  var springTimer = null, springKey = null
  var fileDragDepth = 0
  function isFileDrag (e) { return !!(e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0) }
  function folderKey (id) { return id == null || id === '' ? 'root' : String(id) }
  function dropTargetAt (node) {
    if (S.trashMode || !node || !node.closest) return null
    var t = node.closest('.fx-tree-row, .fx-bc-item[data-fid]:not(.is-current), #fxView [data-k][data-folder="true"], #fxUp[data-fid]')
    if (!t) return null
    var raw = t.hasAttribute('data-k') ? t.getAttribute('data-id') : t.getAttribute('data-fid')
    var id = raw === '' || raw == null ? null : raw
    if (drag && drag.blocked.has(folderKey(id))) return null
    return { el: t, id: id }
  }
  function setDropEl (node) {
    if (dropEl === node) return
    if (dropEl) dropEl.classList.remove('is-drop-target')
    dropEl = node || null
    if (dropEl) dropEl.classList.add('is-drop-target')
  }
  function folderLabel (id) {
    if (id == null) return S.rootName
    var f = S.folders.concat(S.breadcrumbs, S.sidebar).filter(function (x) { return String(x.id) === String(id) })[0]
    return f ? displayName(f, true) : 'this folder'
  }
  function spring (t) {
    var row = t && t.el.classList.contains('fx-tree-row') && !t.el.classList.contains('is-open') && t.el.querySelector('.fx-tree-toggle')
    var key = row ? folderKey(t.id) : null
    if (key === springKey) return
    clearTimeout(springTimer); springKey = key
    if (key) springTimer = setTimeout(function () { S.treeOpen.add(key); S.treeReveal = key; dropEl = null; springKey = null; renderSidebar() }, 650)
  }
  function dragGhost (e, items) {
    var first = items[0]
    var img = !first.isFolder && el.view.querySelector('[data-k="' + keyOf(first.item, false) + '"] img')
    var g = document.createElement('div'); g.className = 'fx-ghost'
    g.innerHTML = '<span class="fx-ghost-ico">' + (img ? '<img src="' + img.src + '" alt="">' : itemIcon(first.item, first.isFolder)) + '</span>' +
      '<span class="fx-ghost-name">' + esc(displayName(first.item, first.isFolder)) + '</span>' +
      (items.length > 1 ? '<span class="fx-ghost-count">' + items.length + '</span>' : '')
    document.body.appendChild(g)
    try { e.dataTransfer.setDragImage(g, 20, 18) } catch (err) {}
    setTimeout(function () { g.remove() }, 0)
  }
  function endDrag () {
    clearTimeout(springTimer); springKey = null
    setDropEl(null)
    document.querySelectorAll('.is-dragging').forEach(function (n) { n.classList.remove('is-dragging') })
    $('fxDrop').classList.remove('is-active', 'is-on-folder')
    fileDragDepth = 0
    drag = null
  }
  function markLeaving (keys, on) {
    keys.forEach(function (k) { var n = nodeFor(k); if (n) n.classList.toggle('is-leaving', on) })
  }
  // Moved items shrink away at once; the reload after the server confirms
  // removes them for good, a failure brings them back.
  async function dropItems (targetId) {
    var d = drag; endDrag()
    if (!d) return
    markLeaving(d.keys, true)
    var ok = d.items.length > 1 ? await bulkMoveTo(d.items, targetId) : await moveSidebarItem(d.raw, targetId)
    if (!ok) markLeaving(d.keys, false)
  }
  function wireDrag () {
    var overlay = $('fxDrop')
    el.view.addEventListener('dragstart', function (e) {
      var card = e.target.closest('[data-k]'); if (!card || !e.dataTransfer) return
      var info = itemFrom(card); if (!info.item) return
      var dk = card.getAttribute('data-k')
      if (!S.sel.has(dk)) selectOnly(dk)
      var items = S.sel.size > 1 ? selectedItems() : [info]
      var keys = items.map(function (it) { return keyOf(it.item, it.isFolder) })
      drag = { items: items, keys: keys, raw: (info.isFolder ? 'folder:' : 'file:') + info.item.id, blocked: blockedTargets(items, true) }
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', drag.raw)
      dragGhost(e, items)
      // Dim the sources only after the browser has snapshotted the drag image
      requestAnimationFrame(function () { if (drag) markDragging(keys) })
    })
    function markDragging (keys) { keys.forEach(function (k) { var n = nodeFor(k); if (n) n.classList.add('is-dragging') }) }
    document.addEventListener('dragend', endDrag)
    document.addEventListener('dragenter', function (e) {
      if (!drag && isFileDrag(e) && !S.trashMode) { fileDragDepth++; overlay.classList.add('is-active') }
      onDragMove(e)
    })
    // dragenter on the next element fires before dragleave on the last one, and
    // Chrome leaves relatedTarget null, so only clear once no move followed.
    var lastMove = 0
    document.addEventListener('dragleave', function (e) {
      if (!drag && isFileDrag(e)) {
        fileDragDepth = Math.max(0, fileDragDepth - 1)
        if (!fileDragDepth) endDrag()
      } else if (drag && !e.relatedTarget) {
        setTimeout(function () { if (Date.now() - lastMove > 90) { setDropEl(null); spring(null) } }, 100)
      }
    })
    document.addEventListener('dragover', onDragMove)
    function onDragMove (e) {
      var files = !drag && isFileDrag(e)
      if (!drag && !files) return
      lastMove = Date.now()
      var t = dropTargetAt(e.target)
      setDropEl(t && t.el); spring(t)
      if (files) {
        if (S.trashMode) return
        e.preventDefault(); e.dataTransfer.dropEffect = 'copy'
        overlay.classList.toggle('is-on-folder', !!t)
        $('fxDropTitle').textContent = 'Upload to ' + folderLabel(t ? t.id : destinationFolderId())
        return
      }
      if (t) { e.preventDefault(); e.dataTransfer.dropEffect = 'move' }
    }
    document.addEventListener('drop', function (e) {
      var files = !drag && isFileDrag(e)
      if (!drag && !files) return
      var t = dropTargetAt(e.target)
      e.preventDefault()
      if (files) {
        var list = e.dataTransfer.files
        endDrag()
        if (!S.trashMode && list && list.length) uploadFiles(list, t ? t.id : undefined)
        return
      }
      if (t) dropItems(t.id); else endDrag()
    })
  }
  function closeSide () { $('fxSide').classList.remove('is-open'); $('fxSideScrim').classList.remove('is-open'); $('fxSideToggle').setAttribute('aria-expanded', 'false') }
  function normalizeMobileView () {
    if (!mobileViewMedia.matches || (S.view !== 'gallery' && S.view !== 'columns')) return
    S.view = 'grid'
    $('fxViewSeg').querySelectorAll('.fx-seg-btn').forEach(function (x) { x.classList.toggle('is-active', x.getAttribute('data-view') === S.view) })
    render()
  }
  function filesKeysBlocked (e) {
    var t = e.target
    if (t && (t.isContentEditable || /input|textarea|select/i.test(t.tagName))) return true
    if ((e.key === 'Enter' || e.key === ' ') && t && t.closest('button, a[href]')) return true
    if (document.querySelector('#previewModal.preview-visible')) return true
    if (document.querySelector('.manage-modal-visible')) return true
    if (document.querySelector('.rd-cmenu.is-open')) return true
    if (document.querySelector('#ucmOverlay.ucm-visible')) return true
    if (document.querySelector('.rd-modal.rd-open')) return true
    var lock = $('fxLockBar'); if (lock && !lock.hidden) return true
    return false
  }
  function gridColCount () {
    var g = el.view && el.view.querySelector('.fx-grid:has(> [data-k])')
    if (!g || !g.children.length) return 1
    var top = g.children[0].offsetTop, n = 1
    for (var i = 1; i < g.children.length; i++) {
      if (g.children[i].offsetTop !== top) break
      n++
    }
    return Math.max(1, n)
  }
  function moveFocus (e) {
    var keys = listedKeys()
    if (!keys.length) return
    el.view.classList.add('is-kbd')
    var idx = S.lastFocus ? keys.indexOf(S.lastFocus) : -1
    if (idx < 0) idx = 0
    else {
      var step = 1
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && S.view === 'grid') step = gridColCount()
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') idx -= step
      else idx += step
      if (idx < 0) idx = 0
      if (idx >= keys.length) idx = keys.length - 1
    }
    var k = keys[idx]
    while (more && !nodeFor(k)) appendMore()
    if (e.shiftKey) selectRange(S.anchor || S.lastFocus || k, k)
    else if (e.ctrlKey || e.metaKey) { S.lastFocus = k; markSel() }
    else selectOnly(k)
    var node = nodeFor(k)
    if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' })
  }
  // Everything on screen (a search shows its hits a page at a time).
  function selectAll () {
    var keys = listedKeys()
    S.sel = new Set(keys)
    S.multi = S.sel.size > 0
    S.lastFocus = keys[0] || null
    S.anchor = S.lastFocus
    markSel(); updateSelbar()
  }
  function cycleSort (col) {
    var map = { name: ['name', 'name-desc'], size: ['size', 'size-asc'], date: ['date', 'date-asc'] }
    if (!map[col]) return
    S.sort = (S.sort === map[col][0]) ? map[col][1] : map[col][0]
    $('fxSort').value = S.sort; render()
  }

  // Search runs in the browser: E2EE names only exist encrypted on the server,
  // so /search could never match them. The index (every live file + folder) is
  // fetched once and kept across folder navigation; every mutation drops it
  // (reload(), loadTrash(), a finished upload), and after SEARCH_INDEX_TTL it is
  // fetched again so changes made elsewhere show up. The name cache makes a
  // rebuild decrypt only what changed.
  // A dropped index is not thrown away: the next fetch sends its ETag, and a 304
  // (nothing in it changed) reuses it, already parsed and decrypted.
  var searchIndex = null
  var searchIndexAt = 0
  var searchIndexKept = null   // { etag, idx } of the last index fetched
  var SEARCH_INDEX_TTL = 5 * 60 * 1000
  var searchTimer = null
  // Navigation leaves search: drop the query text and a pending debounce,
  // which would otherwise fire after the click and supersede it.
  function resetSearchBox () {
    clearTimeout(searchTimer)
    var inp = $('fxSearch'); if (!inp || !inp.value) return
    inp.value = ''; $('fxSearchClear').hidden = true
    if (document.activeElement !== inp) { $('fxSearchBox').classList.remove('is-open'); $('fxSearchToggle').setAttribute('aria-expanded', 'false'); inp.tabIndex = -1 }
  }
  function loadSearchIndex () {
    if (searchIndex && Date.now() - searchIndexAt < SEARCH_INDEX_TTL) return searchIndex
    searchIndexAt = Date.now()
    var p = searchIndex = (async function () {
      var kept = searchIndexKept, headers = { 'X-Requested-With': 'XMLHttpRequest' }
      if (kept) headers['If-None-Match'] = kept.etag
      var r = await fetch('/search/index', { headers: headers, cache: 'no-store' })
      if (r.status === 304 && kept) {
        // Names the locked keys left encrypted get another try.
        var idx0 = kept.idx
        if (haveKeys() && idx0.files.concat(idx0.folders).some(function (x) { return x.is_e2e && x.encrypted_name && !x._dec })) {
          await decryptNames(idx0.files, idx0.folders)
          lowerNames(idx0)
        }
        return idx0
      }
      // An unchecked error body would render as "No matches" — a failed search
      // must never look like a search that found nothing.
      if (!r.ok) throw new Error('HTTP ' + r.status)
      var d = await r.json()
      var files = d.files || [], folders = d.folders || []
      await decryptNames(files, folders)
      // Folder tiles show recursive item counts, as /files/list does.
      var byId = {}
      folders.forEach(function (f) { f.file_count = 0; f.size = 0; byId[f.id] = f })
      files.forEach(function (f) {
        for (var anc = byId[f.folder_id], depth = 0; anc && depth < 64; anc = byId[anc.parent_id], depth++) { anc.file_count++; anc.size += f.size || 0 }
      })
      var idx = { files: files, folders: folders }
      lowerNames(idx)
      var etag = r.headers.get('ETag')
      searchIndexKept = etag ? { etag: etag, idx: idx } : null
      return idx
    })()
    p.catch(function () { if (searchIndex === p) searchIndex = null })
    return p
  }

  // Each keystroke matches against names lower-cased once per index.
  function lowerNames (idx) {
    idx.lc = {
      f: idx.files.map(function (f) { return displayName(f, false).toLowerCase() }),
      d: idx.folders.map(function (f) { return displayName(f, true).toLowerCase() })
    }
  }

  // opts.keepSel: a reload of the same query (after a mutation) keeps the
  // selection; a new query starts with none.
  async function doSearch (q, opts) {
    opts = opts || {}
    var seq = newLoad()
    if (q !== S.searchQ) S.searchLimit = SEARCH_PAGE
    S.searchQ = q
    // The index holds live items only, so leave trash mode (as loadFolder does):
    // trash-only actions such as Delete forever must not be offered on them.
    if (S.trashMode) {
      S.trashMode = false; resetSelState()
      $('fxTrashBtn').classList.remove('is-active')
      var restoreAllBtn = $('restoreAllBtn'); if (restoreAllBtn) restoreAllBtn.hidden = true
      $('fxNewFolder').hidden = false; $('fxUploadBtn').hidden = false
    }
    if (!opts.keepSel) { resetSelState(); updateSelbar() }
    var nav = beginLoad('search')
    try {
      var idx = await loadSearchIndex()
      if (stale(seq)) return
      endLoad('search')
      var needle = q.toLowerCase()
      // An E2EE name that did not decrypt is a server placeholder — never match it.
      var hit = function (lc) { return function (item, i) { return (!item.is_e2e || item._dec) && lc[i].indexOf(needle) >= 0 } }
      S.loadFailed = false
      S.folders = idx.folders.filter(hit(idx.lc.d))
      S.files = idx.files.filter(hit(idx.lc.f))
      S.breadcrumbs = []
      if (opts.keepSel) { pruneSel(); updateSelbar() }
      renderBreadcrumb()
      render(nav)
    } catch (e) {
      if (stale(seq)) return
      endLoad(null)
      S.loadFailed = true
      S.loadError = 'Search failed. This is not an empty result. Try again.'
      S.folders = []; S.files = []
      resetSelState(); updateSelbar()
      render()
    }
  }

  // ---- History -------------------------------------------------------------
  function onPopState (e) {
    if (!e.state || !e.state.fx) return
    // Closing an overlay that pushed its own entry (player fullscreen, manage
    // modal) pops back to the entry already on screen: nothing to reload.
    if (e.state.trash ? S.trashMode : (!S.trashMode && String(e.state.folderId) === String(S.folderId))) return
    if (e.state.trash) loadTrash({ noPush: true }); else loadFolder(e.state.folderId, { noPush: true })
  }
  window.addEventListener('popstate', onPopState)

  // ---- Boot ----------------------------------------------------------------
  function boot () {
    el.view = $('fxView')
    try {
      var v = localStorage.getItem('onegy_files_view')
      if (v) S.view = v
      if (mobileViewMedia.matches && (S.view === 'gallery' || S.view === 'columns')) S.view = 'grid'
      $('fxViewSeg').querySelectorAll('.fx-seg-btn').forEach(function (x) { x.classList.toggle('is-active', x.getAttribute('data-view') === S.view) })
    } catch (e) {}
    wire()
    if (window.MusicPlayer && MusicPlayer.init) MusicPlayer.init('dashboard')
    if (desk) desk.onSyncs(onSyncs)
    if (!window.__FX_NO_AUTOLOAD__) {
      // /trash renders this same page and asks for the trash view up front, so
      // the legacy dashboard.html trash screen is no longer needed.
      if (window.__FX_INITIAL_TRASH__) { history.replaceState({ fx: true, trash: true }, ''); loadTrash(); return }
      var init = window.__FX_INITIAL_FOLDER__
      history.replaceState({ fx: true, folderId: init != null ? init : null }, '')
      // After a UI update reload (core.js) the preview that was open comes back.
      var keep = window.OneGyUpdate && OneGyUpdate.resume
      loadFolder(init != null ? init : null, { noPush: true }).then(function () {
        var f = keep && keep.preview && itemById(keep.preview, false)
        if (f) openPreview(f)
        showPendingUploads()
      })
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot()
})()
