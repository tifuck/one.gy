/* ============================================================================
   notes.js — Frost Notes controller (from scratch).
   Reuses the existing /notes/api/* endpoints and window.OneGyCrypto for all
   E2EE (per-note keys; title via encryptFileName, body via encryptFileData).
   The crypto is never re-implemented here. Mirrors the proven create/save
   payloads from the legacy notes.js.
   ========================================================================== */
(function () {
  'use strict'

  var S = {
    notebooks: [], notes: [], view: 'all', noteId: null,
    noteKey: null, meta: null, ver: null, titles: {}, dirty: false, saveTimer: null, saveBytes: 0,
    currentType: null, canvas: null, isSaving: false, saveAgain: false,
    editRevision: 0, openSeq: 0, pendingOpenId: null, saveFailures: 0, query: '',
    trashCount: 0, editorReady: false, saveBlocked: false
  }
  var $ = function (id) { return document.getElementById(id) }
  var listEl, editorEl
  // The canvas engine (notes-canvas.js) and its styles load on first use: their versioned URLs come from this script tag (notes.html).
  var CANVAS_JS = (document.currentScript && document.currentScript.getAttribute('data-canvas-js')) || '', canvasEngine = null
  var CANVAS_CSS = (document.currentScript && document.currentScript.getAttribute('data-canvas-css')) || '', canvasStyles = null
  // Waited for, so a canvas never shows unstyled for a frame; a stylesheet that fails to load does not stop the engine.
  function loadCanvasStyles () {
    if (!canvasStyles) {
      canvasStyles = new Promise(function (resolve) {
        if (!CANVAS_CSS) { resolve(); return }
        var link = document.createElement('link'); link.rel = 'stylesheet'; link.href = CANVAS_CSS
        link.onload = link.onerror = function () { resolve() }
        document.head.appendChild(link)
      })
    }
    return canvasStyles
  }
  function loadCanvasEngine () {
    if (window.FxCanvas) return loadCanvasStyles().then(function () { return window.FxCanvas })
    if (!canvasEngine) {
      canvasEngine = Promise.all([new Promise(function (resolve, reject) {
        if (!CANVAS_JS) { reject(new Error('NO CANVAS ENGINE')); return }
        var script = document.createElement('script'); script.src = CANVAS_JS
        script.onload = function () { if (window.FxCanvas) resolve(window.FxCanvas); else reject(new Error('NO CANVAS ENGINE')) }
        script.onerror = function () { script.remove(); reject(new Error('NO CANVAS ENGINE')) }
        document.head.appendChild(script)
      }), loadCanvasStyles()]).then(function (loaded) { return loaded[0] })
        .catch(function (e) { canvasEngine = null; throw e }) // a failed load is tried again on the next open
    }
    return canvasEngine
  }
  var longPress = null, lpFired = false
  function cancelLongPress () { if (longPress) { clearTimeout(longPress.timer); longPress = null } }

  // ---- Size budgets (mirror the server, app.py /notes/api/*) ---------------
  // NOTES_NOTE_CONTENT_MAX_BYTES in app.py: anything larger comes back as a
  // 413 that no amount of retrying will ever clear, so we refuse locally.
  var NOTES_CONTENT_MAX_BYTES = 100 * 1024 * 1024
  // encrypted_content is base64 of the AES-GCM blob, so the raw ciphertext
  // budget is 3/4 of the base64 budget. crypto.js prepends a 17-byte header
  // and adds a 16-byte tag per 64MB chunk; 2MB of headroom covers those plus
  // multi-byte UTF-8 characters (we measure plaintext in UTF-16 units).
  var NOTES_CIPHERTEXT_MAX_BYTES = Math.floor(NOTES_CONTENT_MAX_BYTES / 4) * 3
  var NOTES_BODY_MAX_BYTES = NOTES_CIPHERTEXT_MAX_BYTES - (2 * 1024 * 1024)
  // ONE aggregate write-side budget for everything that ends up inline in a
  // note body — canvas block text/paths/image data URLs and document images
  // alike. Per-item caps alone let a note grow past the server limit one image
  // at a time, and every save after that is a hard, permanent 413.
  var NOTES_INLINE_BUDGET_BYTES = NOTES_BODY_MAX_BYTES
  var NOTES_IMAGE_MAX_BYTES = 10 * 1024 * 1024
  var NOTES_IMAGE_SRC_MAX_BYTES = 16 * 1024 * 1024
  function mbLabel (bytes) { return Math.round(bytes / (1024 * 1024)) + 'MB' }

  var NOTE_TAGS = { a: 1, abbr: 1, b: 1, blockquote: 1, br: 1, caption: 1, code: 1, col: 1, colgroup: 1, dd: 1, del: 1, div: 1, dl: 1, dt: 1, em: 1, figcaption: 1, figure: 1, font: 1, h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1, hr: 1, i: 1, img: 1, input: 1, ins: 1, kbd: 1, li: 1, mark: 1, ol: 1, p: 1, pre: 1, q: 1, s: 1, samp: 1, small: 1, span: 1, strike: 1, strong: 1, sub: 1, sup: 1, table: 1, tbody: 1, td: 1, tfoot: 1, th: 1, thead: 1, tr: 1, u: 1, ul: 1, var: 1, wbr: 1 }
  var DANGEROUS_TAGS = { script: 1, style: 1, iframe: 1, object: 1, embed: 1, applet: 1, form: 1, link: 1, meta: 1, base: 1, frame: 1, frameset: 1, noscript: 1, template: 1, svg: 1, math: 1, title: 1, button: 1, textarea: 1, select: 1, option: 1 }
  var GLOBAL_ATTRS = { style: 1, class: 1, align: 1, title: 1, dir: 1, lang: 1, spellcheck: 1 }
  var TAG_ATTRS = { a: { href: 1, target: 1, rel: 1 }, img: { src: 1, alt: 1, width: 1, height: 1 }, td: { colspan: 1, rowspan: 1, headers: 1, scope: 1 }, th: { colspan: 1, rowspan: 1, headers: 1, scope: 1 }, col: { span: 1, width: 1 }, colgroup: { span: 1, width: 1 }, font: { color: 1, face: 1, size: 1 }, ol: { start: 1, type: 1 }, ul: { type: 1 } }
  var SAFE_NOTE_CLASSES = { 'notes-checklist-item': 1, 'notes-code-block': 1, 'notes-code-header': 1, 'notes-code-lang': 1, 'notes-code-copy': 1, 'notes-code-delete': 1, 'notes-attachment-chip': 1, 'notes-attachment-icon': 1, 'notes-attachment-name': 1, 'notes-attachment-size': 1 }
  var SAFE_NOTE_DATA_ATTRS = { 'data-file-id': 1, 'data-file-name': 1, 'data-file-ext': 1, 'data-file-e2e': 1, 'data-file-previewable': 1 }

  function esc (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] }) }
  // The server only accepts strict #RRGGBB; mirror that before it reaches a
  // style attribute so a bad value can never be injected into the markup.
  function normColor (v) { return (typeof v === 'string' && /^#[0-9A-Fa-f]{6}$/.test(v.trim())) ? v.trim().toUpperCase() : null }
  var NOTE_COLORS = [
    { color: null, label: 'No colour' },
    { color: '#DE1833', label: 'Red' },
    { color: '#E67E22', label: 'Orange' },
    { color: '#F1C40F', label: 'Yellow' },
    { color: '#27AE60', label: 'Green' },
    { color: '#3498DB', label: 'Blue' },
    { color: '#9B59B6', label: 'Purple' },
    { color: '#E91E8F', label: 'Pink' }
  ]
  function csrf () { var m = document.querySelector('meta[name="csrf-token"]'); return m ? m.getAttribute('content') : '' }
  function toast (m, c) { if (window.showToast) window.showToast(m, c) }
  function safeUrl (raw, image) {
    if (typeof raw !== 'string') return ''
    var value = raw.trim().replace(/[\u0000-\u001f\u007f\s]+/g, '')
    if (!value) return ''
    if (image && /^data:image\/(png|jpe?g|gif|webp|bmp);base64,/i.test(value)) return value
    try { var parsed = new URL(value, window.location.origin); if (!image && (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:')) return parsed.href } catch (e) {}
    return ''
  }
  function sanitizeNodeTree (root) {
    function clean (node) {
      if (node.nodeType === Node.COMMENT_NODE) { node.remove(); return }
      if (node.nodeType !== Node.ELEMENT_NODE) return
      var tag = node.tagName.toLowerCase()
      if (DANGEROUS_TAGS[tag]) { node.remove(); return }
      if (tag === 'input' && String(node.getAttribute('type') || '').toLowerCase() !== 'checkbox') { node.remove(); return }
      Array.prototype.slice.call(node.childNodes).forEach(clean)
      if (!NOTE_TAGS[tag]) { var parent = node.parentNode; if (parent) { while (node.firstChild) parent.insertBefore(node.firstChild, node); node.remove() }; return }
      Array.prototype.slice.call(node.attributes).forEach(function (attr) {
        var name = attr.name.toLowerCase(), value = attr.value.trim()
        if (tag === 'input') {
          if (name === 'type') node.setAttribute('type', 'checkbox')
          else if (name !== 'checked' && name !== 'disabled') node.removeAttribute(attr.name)
        } else if (name.indexOf('on') === 0 || name === 'srcdoc' || name === 'id' || name === 'name' || name === 'contenteditable') node.removeAttribute(attr.name)
        else if (name === 'href') { var href = safeUrl(value, false); if (!href) node.removeAttribute(attr.name); else { node.setAttribute('href', href); node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer') } }
        else if (name === 'src') { var src = tag === 'img' && safeUrl(value, true); if (src) node.setAttribute('src', src); else node.removeAttribute(attr.name) }
        else if (name === 'target') node.setAttribute('target', '_blank')
        else if (name === 'rel') node.setAttribute('rel', 'noopener noreferrer')
        else if (name === 'class') { var classes = value.split(/\s+/).filter(function (className) { return SAFE_NOTE_CLASSES[className] }); if (classes.length) node.className = classes.join(' '); else node.removeAttribute('class') }
        else if (name === 'style') {
          var safe = value.split(';').map(function (part) { var pair = part.split(':'); if (pair.length < 2) return ''; var prop = pair.shift().trim().toLowerCase(), val = pair.join(':').trim(); if (!/^(color|background-color|font-weight|font-style|text-align|margin-left)$/.test(prop) || /url\s*\(|expression\s*\(|javascript\s*:/i.test(val) || (prop === 'margin-left' && !/^\d{1,3}px$/.test(val))) return ''; return prop + ':' + val }).filter(Boolean).join(';')
          if (safe) node.setAttribute('style', safe); else node.removeAttribute('style')
        } else if ((name.indexOf('data-') === 0 && !SAFE_NOTE_DATA_ATTRS[name]) || (name.indexOf('data-') !== 0 && !GLOBAL_ATTRS[name] && !(TAG_ATTRS[tag] && TAG_ATTRS[tag][name]))) node.removeAttribute(attr.name)
      })
    }
    Array.prototype.slice.call(root.childNodes).forEach(clean)
  }
  function sanitizeToFragment (html) {
    var template = document.createElement('template'); template.innerHTML = String(html || '')
    sanitizeNodeTree(template.content)
    return template.content
  }
  function sanitizeHtml (html) {
    var wrap = document.createElement('div')
    wrap.appendChild(sanitizeToFragment(html))
    return wrap.innerHTML
  }
  // The same cleaning, run on a copy of a live element's children instead of a serialise + re-parse of its markup
  // (a note's inline pictures are MBs of attribute text). The copy lives in the template's inert document, so
  // nothing in it loads or runs.
  function sanitizeElementHtml (el) {
    var template = document.createElement('template'), doc = template.content.ownerDocument
    Array.prototype.forEach.call(el.childNodes, function (node) { template.content.appendChild(doc.importNode(node, true)) })
    sanitizeNodeTree(template.content)
    var wrap = doc.createElement('div')
    wrap.appendChild(template.content)
    return wrap.innerHTML
  }
  function validateCanvasData (data, maxTotal) {
    var types = { text: 1, image: 1, todo: 1, table: 1, code: 1, draw: 1, line: 1, attachment: 1 }
    if (!data || typeof data !== 'object' || !Array.isArray(data.blocks) || data.blocks.length > 1000) return null
    var ids = {}, totalCells = 0, totalItems = 0, totalPaths = 0, totalPoints = 0, totalText = 0
    for (var i = 0; i < data.blocks.length; i++) {
      var block = data.blocks[i]
      if (!block || typeof block !== 'object' || !types[block.type || 'text']) return null
      var blockId = String(block.id == null ? '' : block.id)
      if (!blockId || blockId.length > 120 || ids[blockId]) return null
      ids[blockId] = true
      var invalidGeometry = false
      ;['x', 'y', 'w', 'h', 'rotation', 'zIndex'].forEach(function (key) { if (block[key] != null && !Number.isFinite(Number(block[key]))) invalidGeometry = true })
      if (invalidGeometry || Number(block.w || 1) > 100000 || Number(block.h || 1) > 100000) return null
      if (block.type === 'table') {
        var rows = Number(block.rows), cols = Number(block.cols)
        if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || rows > 100 || cols < 1 || cols > 30) return null
        totalCells += rows * cols
      }
      if (typeof block.content === 'string') { if (block.content.length > 2 * 1024 * 1024) return null; totalText += block.content.length }
      if (typeof block.code === 'string') { if (block.code.length > 2 * 1024 * 1024) return null; totalText += block.code.length }
      if (typeof block.pathData === 'string') { if (block.pathData.length > 5 * 1024 * 1024) return null; totalText += block.pathData.length }
      if (Array.isArray(block.items)) { if (block.items.length > 2000) return null; totalItems += block.items.length; block.items.forEach(function (item) { totalText += String(item && item.text || '').length }) }
      if (Array.isArray(block.cells) && block.cells.length > 100) return null
      if (Array.isArray(block.cells)) block.cells.forEach(function (row) { if (Array.isArray(row)) row.forEach(function (cell) { totalText += String(cell || '').length }) })
      if (Array.isArray(block.paths)) { totalPaths += block.paths.length; block.paths.forEach(function (path) { totalText += String(path && path.d || '').length }) }
      if (Array.isArray(block.points)) { if (block.points.length > 100000) return null; totalPoints += block.points.length }
      // Image data URLs must count towards the SAME accumulator as everything
      // else: checking block.src per block let 1000 image blocks through
      // untotalled. The aggregate ceiling here is the SERVER limit, not the
      // tighter write-side NOTES_INLINE_BUDGET_BYTES — this function also runs
      // on load, and rejecting a canvas the server happily stored would lock
      // the owner out of their own note.
      if (typeof block.src === 'string') { if (block.src.length > NOTES_IMAGE_SRC_MAX_BYTES) return null; totalText += block.src.length }
      if (totalCells > 20000 || totalItems > 20000 || totalPaths > 20000 || totalPoints > 200000 || totalText > (maxTotal || NOTES_CONTENT_MAX_BYTES)) return null
    }
    return data
  }
  function haveKeys () { return typeof OneGyCrypto !== 'undefined' && OneGyCrypto.hasSessionKeys && OneGyCrypto.hasSessionKeys() }
  function headers () { return { 'Content-Type': 'application/json', 'X-CSRFToken': csrf(), 'X-Requested-With': 'XMLHttpRequest' } }
  // notes.html starts the first load's requests (notebooks, the saved view's notes, the open note) before any script
  // runs; each is taken once, by URL, and what the first load leaves is dropped (loadAll).
  var prefetched = window.__NT_PREFETCH__ || {}
  window.__NT_PREFETCH__ = null
  async function takePrefetch (url) {
    var p = prefetched[url]; delete prefetched[url]
    var r = p ? await p.catch(function () { return null }) : null
    return r && r.ok ? r : null
  }
  async function apiGet (u) { var r = (await takePrefetch(u)) || await fetch(u, { headers: { 'X-Requested-With': 'XMLHttpRequest' } }); if (!r.ok) throw new Error(u); return r.json() }
  async function apiSend (m, u, b) {
    var r = await fetch(u, { method: m, headers: headers(), body: b ? JSON.stringify(b) : undefined })
    if (!r.ok) {
      var body = {}; try { body = await r.json() } catch (x) {}
      var err = new Error(body.error || ('HTTP ' + r.status)); err.status = r.status; err.body = body
      throw err
    }
    var data = await r.json()
    var creating = m === 'POST' && (u === '/notes/api/notes' || u === '/notes/api/notebooks')
    if (!data || (creating ? !data.id : data.success !== true)) throw new Error('WRITE NOT CONFIRMED')
    if (b && b.expected_content_version != null && (!Number.isSafeInteger(data.content_version) || data.content_version !== b.expected_content_version + 1)) throw new Error('INVALID NOTE VERSION')
    return data
  }

  async function masterKey () { try { return await OneGyCrypto.getMasterKeyFromSession() } catch (e) { return null } }

  // ---- Crypto (reuse) ------------------------------------------------------
  // Tags: an encrypted JSON array of {name}, under the note key like the title.
  async function decTags (n, nk) {
    try { var list = JSON.parse(await OneGyCrypto.decryptFileName(n.encrypted_tags, n.tags_nonce, nk)); return Array.isArray(list) ? list.map(function (t) { return String((t && t.name) || '').slice(0, 40) }).filter(Boolean).slice(0, 20) : null } catch (e) { return null }
  }
  // Unwrapped note keys and decrypted titles and tags, by note id and the ciphertext they came from: a list reload
  // only decrypts what changed (memory only, like everything else decrypted here).
  var noteKeys = new Map(), titleCache = new Map()
  async function noteKeyOf (n, mk) {
    var hit = noteKeys.get(n.id)
    if (hit && hit.wrapped === n.encrypted_note_key) return hit.key
    var key = await OneGyCrypto.unwrapFileKeyWithMasterKey(n.encrypted_note_key, n.note_key_nonce, mk)
    noteKeys.set(n.id, { wrapped: n.encrypted_note_key, key: key })
    return key
  }
  // Also fills n._tags, from the same unwrapped key.
  async function decTitle (n, mk) {
    var sig = n.encrypted_note_key + '|' + (n.encrypted_title || '') + '|' + (n.encrypted_tags || ''), hit = titleCache.get(n.id)
    if (hit && hit.sig === sig) { n._tags = hit.tags; return hit.title }
    n._tags = n.encrypted_tags ? null : []
    try {
      var nk = await noteKeyOf(n, mk)
      if (n.encrypted_tags && n.tags_nonce) n._tags = await decTags(n, nk)
      var title = n.encrypted_title ? await OneGyCrypto.decryptFileName(n.encrypted_title, n.title_nonce, nk) : null
      titleCache.set(n.id, { sig: sig, title: title, tags: n._tags })
      return title
    } catch (e) { return null }
  }
  async function decNotebookName (nb, mk) {
    if (!nb.encrypted_name) return nb.name || 'Notebook'
    try { var k = await OneGyCrypto.unwrapFolderNameKey(nb.encrypted_name_key, nb.name_key_nonce, mk); return (await OneGyCrypto.decryptFolderName(nb.encrypted_name, nb.name_nonce, k)) || 'Notebook' } catch (e) { return 'Notebook' }
  }
  // A note with inline pictures runs to MBs: build the binary string 32 KB at a time, not one concatenation per byte.
  function bytesToB64 (bytes) {
    var parts = []
    for (var i = 0; i < bytes.length; i += 0x8000) parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)))
    return btoa(parts.join(''))
  }
  function b64ToBytes (b64) {
    var bin = atob(b64), bytes = new Uint8Array(bin.length)
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return bytes
  }
  async function encContent (str, nk) {
    var data = new TextEncoder().encode(str)
    var enc = await OneGyCrypto.encryptFileData(data, nk)
    return bytesToB64(new Uint8Array(enc))
  }
  async function decContent (b64, nk) {
    var dec = await OneGyCrypto.decryptFileData(b64ToBytes(b64).buffer, nk)
    return new TextDecoder().decode(dec)
  }
  // The server requires encrypted_content and content_nonce as a pair (app.py
  // _notes_validate_content_field). The base nonce already lives in the blob
  // header (crypto.js: 1 version byte + 4 chunkCount + 12 baseNonce), so ship
  // a copy from bytes 5..17; the server stores it as metadata and never uses
  // it to decrypt. Only the first 24 characters (18 bytes) are decoded, not the whole note.
  function contentNonceOf (b64) {
    var bin = atob(b64.slice(0, 24))
    if (bin.length < 17) throw new Error('BAD ENCRYPTED CONTENT HEADER')
    return btoa(bin.slice(5, 17))
  }

  // ---- Load / render -------------------------------------------------------
  // The open note and view survive leaving the page; with no note open the list stays visible.
  var LS_OPEN = 'onegy_notes_open', LS_VIEW = 'onegy_notes_view', restored = false
  function lsGet (k) { try { return localStorage.getItem(k) } catch (e) { return null } }
  function lsSet (k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v) } catch (e) {} }
  function showList () { if (window.RdPanels) RdPanels.setCollapsed('side', false, true) }

  // The query string of a view's note list (the search text endpoint takes the same one). notes.html builds the same
  // URL for its prefetch.
  function viewQuery (view) { return view === 'trash' ? '?trash=true' : view === 'unfiled' ? '?notebook_id=unfiled' : view !== 'all' ? '?notebook_id=' + view : '' }
  async function loadAll () {
    if (!haveKeys()) { showLock(true); return }
    showLock(false)
    var first = !restored
    // A link to a note (/notes#n=<id>, made by "Link to a note" or "Copy link to note") opens that note.
    var linked = first && noteLinkId(location.href), open = first && (linked || lsGet(LS_OPEN))
    if (open && !S.noteId && (!editorEl.firstElementChild || editorEl.querySelector('.nt-empty-editor'))) editorEl.innerHTML = editorSkeleton()
    var mk = await masterKey(); if (!mk) { clearEditorSkeleton(); showLock(true); return }
    // The notes of the view to show are asked for alongside the notebooks; a saved view that is gone loads again as All notes.
    var want = linked ? 'all' : first ? lsGet(LS_VIEW) || S.view : S.view, list = { url: '/notes/api/notes' + viewQuery(want) }
    list.p = apiGet(list.url); list.p.catch(function () {})
    try {
      var nbData = await apiGet('/notes/api/notebooks')
      S.notebooks = nbData.notebooks || []
      await Promise.all(S.notebooks.map(async function (nb) { nb._name = await decNotebookName(nb, mk) }))
      // trash_count also counts trashed notebooks, which the Trash view never lists; trash_notes_count is the notes alone.
      S.trashCount = nbData.trash_notes_count != null ? nbData.trash_notes_count : (nbData.trash_count || 0)
      if (first && (['all', 'unfiled', 'trash'].indexOf(want) >= 0 || S.notebooks.some(function (nb) { return String(nb.id) === want }))) S.view = want
      if (linked) history.replaceState(history.state, '', location.pathname)
      await loadNotes(list, first ? function (notes) { restoreOpen(notes, open, linked) } : null)
      if (first) { restored = true; prefetched = {} }
    } catch (e) { clearEditorSkeleton(); listItemsEl().innerHTML = errState('Could not load notebooks.') }
  }
  // The note open when the page was left reopens as soon as the list names it, while the titles still decrypt.
  function restoreOpen (notes, open, linked) {
    var entry = open && notes.filter(function (n) { return n.id === open })[0]
    // A blank note is no page to land on: show the list beside it.
    if (entry) { openNote(open, entry).then(function () { if (S.openedBlank && S.noteId === open) showList() }); if (linked) showEditorMobile() }
    else { lsSet(LS_OPEN, null); clearEditorSkeleton(); showList() }
  }
  function editorSkeleton () {
    return '<div class="nt-ed-skel" aria-hidden="true"><div class="rd-skel nt-ed-skel-bar"></div>' + new Array(6).join('<div class="rd-skel nt-ed-skel-line"></div>') + '</div>'
  }
  function clearEditorSkeleton () { if (!S.noteId && editorEl.querySelector('.nt-ed-skel')) editorEl.innerHTML = '' }

  var loadNotesSeq = 0
  var loadedView = null  // entrance animation: only when a view's notes are first shown
  // pre: {url, p} a request already under way (loadAll); used when it is for this view.
  // onList: called with the notes as soon as they arrive, before their titles are decrypted.
  async function loadNotes (pre, onList) {
    var seq = ++loadNotesSeq  // a later view switch supersedes this response
    var mk = await masterKey(); if (!mk || seq !== loadNotesSeq) return
    var url = '/notes/api/notes' + viewQuery(S.view)
    var fresh = loadedView !== S.view
    // The head (e.g. "Empty trash") is built from S.notes: do not let it
    // describe the previous view's notes while this one loads.
    if (fresh) { S.notes = []; indexGen++ }
    if (fresh) listItemsEl().innerHTML = '<div class="nt-skel-list" aria-hidden="true">' + new Array(7).join('<div class="rd-skel nt-skel-item"></div>') + '</div>'
    try {
      var d = await (pre && pre.url === url ? pre.p : apiGet(url))
      if (seq !== loadNotesSeq) return
      var notes = d.notes || []
      if (onList) onList(notes)
      await Promise.all(notes.map(async function (n) { var t = await decTitle(n, mk); if (n.encrypted_title) { S.titles[n.id] = t || 'Untitled'; n._title = S.titles[n.id] } else n._title = n.title || 'Untitled' }))
      if (seq !== loadNotesSeq) return
      S.notes = notes
      loadedView = S.view
      lsSet(LS_VIEW, String(S.view))
      renderList(null, fresh)
      if (S.query.trim().length > 1) indexBodies()
      if (!S.noteId && (!editorEl.firstElementChild || editorEl.querySelector('.nt-empty-editor, .nt-ed-skel'))) editorEl.innerHTML = emptyEditor()
    } catch (e) { if (seq === loadNotesSeq) { clearEditorSkeleton(); listItemsEl().innerHTML = errState('Could not load notes.') } }
  }

  // ---- Search inside notes ---------------------------------------------------
  // The decrypted text of each note, held in memory only (never on disk: see the zero-knowledge note further down).
  // Every save stores the note's text with it, encrypted under the note key like its title (encrypted_search_text), so
  // a search reads a whole view's text in one request; only notes not saved since then are fetched one by one.
  // shortcut: a search sees the first 32 KB of a note's text (the column is a 64 KB TEXT); a longer column if that bites.
  var SEARCH_TEXT_MAX_BYTES = 32 * 1024
  // A note with no stored text that is bigger than this (pictures, mostly) is not fetched: it is found after its next save.
  var SEARCH_FETCH_MAX_BYTES = 2 * 1024 * 1024
  // indexGen: a cleared search or another view stops the indexing under way.
  var bodyText = {}, indexing = 0, indexGen = 0
  function htmlText (html) { var t = document.createElement('template'); t.innerHTML = String(html || '').replace(/</g, ' <'); return t.content.textContent }
  function canvasText (data) {
    return ((data && data.blocks) || []).map(function (b) {
      return [htmlText(b.content), b.code || '', (b.items || []).map(function (item) { return (item && item.text) || '' }).join(' '), (b.cells || []).map(function (row) { return (row || []).map(htmlText).join(' ') }).join(' '), b.fileName || ''].join(' ')
    }).join(' ')
  }
  function plainText (type, body) {
    if (type !== 'canvas') return htmlText(body)
    try { return canvasText(JSON.parse(body || '{}')) } catch (e) { return '' }
  }
  // The open document's text read off the editor (no copy of its markup, pictures and all): a space where an element
  // starts or ends, as htmlText() reads the markup.
  function editorText (el) {
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), parts = []
    while (walker.nextNode()) {
      var node = walker.currentNode
      if (parts.length && node.previousSibling && node.previousSibling.nodeType === 3) parts[parts.length - 1] += node.nodeValue
      else parts.push(node.nodeValue)
    }
    return parts.join(' ')
  }
  // Whitespace folded and cut to SEARCH_TEXT_MAX_BYTES of UTF-8.
  function searchText (text) {
    text = String(text || '').slice(0, SEARCH_TEXT_MAX_BYTES * 4).replace(/\s+/g, ' ').trim().slice(0, SEARCH_TEXT_MAX_BYTES)
    var bytes = new TextEncoder().encode(text)
    return bytes.length <= SEARCH_TEXT_MAX_BYTES ? text : new TextDecoder().decode(bytes.subarray(0, SEARCH_TEXT_MAX_BYTES)).replace(/\uFFFD$/, '')
  }
  function setBodyText (id, text) { text = searchText(text); bodyText[id] = { text: text, low: text.toLowerCase() } }
  // A save hands over the text it stored, so a search shows the note as it is now.
  function noteSaved (id, text) { setBodyText(id, text) }
  async function indexBodies () {
    var mk = await masterKey(), gen = indexGen, view = S.view, todo = S.notes.filter(function (n) { return !bodyText[n.id] })
    if (!mk || !todo.length || indexing) return
    var live = function () { return gen === indexGen && S.query.trim().length > 1 }
    indexing = todo.length; renderList()
    var rest = todo
    try {
      var stored = {}
      ;((await apiGet('/notes/api/search-text' + viewQuery(view))).notes || []).forEach(function (x) { stored[x.id] = x })
      if (live()) {
        rest = []
        await Promise.all(todo.map(async function (n) {
          var x = stored[n.id]
          try { if (x) { setBodyText(n.id, await OneGyCrypto.decryptFileName(x.encrypted_search_text, x.search_text_nonce, await noteKeyOf(n, mk))); return } } catch (e) {}
          rest.push(n)
        }))
      }
    } catch (e) {}
    var worker = async function () {
      for (var n = rest.shift(); n && live(); n = rest.shift()) {
        if (bodyText[n.id]) continue
        var hit = noteCache.get(n.id)
        if (hit && hit.d.content_version === n.content_version) { setBodyText(n.id, plainText(hit.d.note_type, hit.content)); continue }
        if ((n.size || 0) > SEARCH_FETCH_MAX_BYTES) { bodyText[n.id] = { text: '', low: '' }; continue }
        try {
          var d = await apiGet('/notes/api/notes/' + encodeURIComponent(n.id)), nk = await noteKeyOf(d, mk)
          setBodyText(n.id, plainText(d.note_type, d.encrypted_content ? await decContent(d.encrypted_content, nk) : ''))
        } catch (e) { bodyText[n.id] = { text: '', low: '' } }
        // Each note is decoded and parsed on the main thread: let typing and painting in between.
        await new Promise(function (resolve) { setTimeout(resolve, 0) })
      }
    }
    if (live()) await Promise.all([worker(), worker(), worker(), worker()])
    indexing = 0
    if (S.query.trim().length > 1) { renderList(); indexBodies() } // the view may have changed meanwhile
  }
  // Where the search matched in the text (not for title matches, which the row already shows).
  function snippet (n, q) {
    var body = q && bodyText[n.id], at = q && body && (n._title || '').toLowerCase().indexOf(q) < 0 ? body.low.indexOf(q) : -1
    return at < 0 ? '' : (at > 24 ? '…' : '') + body.text.slice(Math.max(0, at - 24), at + q.length + 48)
  }

  // ---- Links between notes ---------------------------------------------------
  function noteLinkId (url) {
    try { var parsed = new URL(url, location.origin), m = parsed.origin === location.origin && parsed.pathname === '/notes' && /^#n=([\w-]{1,64})$/.exec(parsed.hash); return m ? m[1] : null } catch (e) { return null }
  }
  async function openNoteLink (id) {
    if (!S.notes.some(function (n) { return n.id === id })) { S.view = 'all'; await loadNotes() }
    if (S.notes.some(function (n) { return n.id === id })) { openNote(id); showEditorMobile() } else toast('That note is no longer there', 'error')
  }
  function followLink (url) { var id = noteLinkId(url); if (id) openNoteLink(id); else window.open(url, '_blank', 'noopener,noreferrer') }

  var TRASH_PATH = 'M4 6.5h16M9.5 6.5V4.5h5v2M6.5 6.5l.8 12.2a1.5 1.5 0 0 0 1.5 1.3h6.4a1.5 1.5 0 0 0 1.5-1.3l.8-12.2'

  // The head and search box are patched in place and only .nt-items is
  // replaced: rebuilding the whole pane reset the list's scroll on every
  // open/autosave and destroyed the search input mid-typing (IME, the query).
  var shownHead = null
  function listItemsEl () {
    var head = listHead(), items = listEl.querySelector('.nt-items')
    if (!items || !$('ntSearch')) {
      listEl.innerHTML = head + '<div class="nt-search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4-4"/></svg><input type="search" id="ntSearch" placeholder="Search notes" aria-label="Search notes" autocomplete="off" spellcheck="false"></div><div class="nt-items"></div>'
      $('ntSearch').value = S.query
      items = listEl.querySelector('.nt-items')
    } else if (head !== shownHead) {
      listEl.querySelector('.nt-list-head').outerHTML = head
    }
    shownHead = head
    return items
  }
  function listHead () {
    var nb = S.notebooks.filter(function (n) { return String(n.id) === String(S.view) })[0], col = nb && normColor(nb.color)
    return '<div class="nt-list-head"><h2 class="nt-list-title"><button type="button" class="nt-switch" id="ntSwitch" title="' + esc(viewTitle()) + '" aria-haspopup="menu">' +
      (col ? '<span class="nt-switch-dot" style="--nb-color:' + col + '"></span>' : '') + '<span class="nt-switch-name">' + esc(viewTitle()) + '</span>' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg></button></h2>' +
      (S.view !== 'trash' ? '<button type="button" class="nt-newnote" id="ntNewNote" title="New note, canvas or notebook" aria-label="New" aria-haspopup="menu"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5.5v13M5.5 12h13"/></svg><span>New</span><svg class="nt-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 10 5 5 5-5"/></svg></button>'
        : S.notes.length ? '<button type="button" class="nt-newnote nt-empty-trash" id="ntEmptyTrash">Empty trash</button>' : '') + '</div>'
  }
  function renderList (query, animate) {
    // Entrance only on fresh data loads — note clicks / search re-renders
    // rebuild the list for highlight state and must not replay it
    listEl.classList.toggle('is-anim', !!animate)
    if (query != null) S.query = query
    var notes = S.notes.slice()
    var q = S.query.toLowerCase()
    if (q) notes = notes.filter(function (n) { var body = bodyText[n.id]; return (n._title || '').toLowerCase().indexOf(q) >= 0 || (body ? body.low : '').indexOf(q) >= 0 || (n._tags || []).join(' ').toLowerCase().indexOf(q) >= 0 })
    notes.sort(function (a, b) { return (b.is_pinned ? 1 : 0) - (a.is_pinned ? 1 : 0) || ((b.updated_at || '') < (a.updated_at || '') ? -1 : 1) })
    var pinned = S.view === 'trash' ? 0 : notes.filter(function (n) { return n.is_pinned }).length
    var nbById = new Map(S.notebooks.map(function (nb) { return [String(nb.id), nb] }))
    var items = notes.map(function (n, i) {
      var label = pinned && (i === 0 || i === pinned) ? sectionLabel(i ? 'Notes' : 'Pinned', i ? notes.length - pinned : pinned) : ''
      return label + rowHtml(n, q, pinned, nbById)
    }).join('')
    listItemsEl().innerHTML = items || listEmpty(S.query.trim())
    if (animate) { var its = listEl.querySelectorAll('.nt-item'); for (var ii = 0; ii < its.length; ii++) its[ii].style.setProperty('--i', ii) }
  }
  // pinned: the list has a Pinned section, so a row needs no pin of its own.
  function rowHtml (n, q, pinned, nbById) {
    var col = normColor(n.color), canvas = n.note_type === 'canvas'
    return '<button type="button" class="nt-item' + (col ? ' has-color' : '') + (n.id === S.noteId ? ' is-active' : '') + '" data-note="' + esc(n.id) + '"' +
      (col ? ' style="--nt-color:' + col + '"' : '') + '>' +
      '<span class="nt-item-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + (canvas ? NI.canvas : NI.doc) + '</svg></span>' +
      '<span class="nt-item-main"><span class="nt-item-row"><span class="nt-item-title">' + (n.is_pinned && !pinned ? '<svg class="nt-pin" viewBox="0 0 24 24" fill="currentColor"><path d="M14 4v6l3 3v2H7v-2l3-3V4z"/></svg>' : '') + '<span class="nt-item-name">' + esc(n._title || 'Untitled') + '</span></span></span>' +
      '<span class="nt-item-meta"><span>' + esc(snippet(n, q) || fmtDate(n.updated_at) || 'No date') + (n.received_from ? ' · from ' + esc(n.received_from) : '') + '</span>' + nbTag(n, nbById) +
      (n._tags || []).slice(0, 3).map(function (tag) { return '<span class="nt-badge">#' + esc(tag) + '</span>' }).join('') +
      (canvas ? '<span class="nt-badge">Canvas</span>' : '') + '</span></span></button>'
  }
  // A colour, rename or tag change redraws that note's row only. While a search filters the list the change may make the
  // note match or not, so the list is rebuilt.
  function patchRow (n) {
    if (S.query) { renderList(); return }
    var row = listEl.querySelector('.nt-item[data-note="' + CSS.escape(n.id) + '"]'); if (!row) return
    listEl.classList.remove('is-anim')
    var pinned = S.view !== 'trash' && S.notes.some(function (x) { return x.is_pinned })
    row.outerHTML = rowHtml(n, '', pinned, new Map(S.notebooks.map(function (nb) { return [String(nb.id), nb] })))
  }
  // All notes mixes notebooks, so each row names its own.
  function nbTag (n, nbById) {
    var nb = S.view === 'all' && n.notebook_id != null && nbById.get(String(n.notebook_id))
    if (!nb) return ''
    var col = normColor(nb.color)
    return '<span class="nt-item-nb"' + (col ? ' style="--nb-color:' + col + '"' : '') + '>' + esc(nb._name) + '</span>'
  }
  // Opening a note only moves the highlight; rebuilding the whole list for that is wasted work.
  function markActiveRow () {
    listEl.classList.remove('is-anim')
    listEl.querySelectorAll('.nt-item.is-active').forEach(function (row) { row.classList.remove('is-active') })
    var row = S.noteId && listEl.querySelector('.nt-item[data-note="' + CSS.escape(S.noteId) + '"]'); if (row) row.classList.add('is-active')
  }
  // After a save only the open note's row changes. Patched in place while it already sits first in its group, where
  // the sort puts the newest note; otherwise (or while a search filters the list) the list is rebuilt.
  function patchSavedRow (n) {
    var row = !S.query && listEl.querySelector('.nt-item[data-note="' + CSS.escape(n.id) + '"]'), prev = row && row.previousElementSibling
    var first = row && !(prev && prev.classList.contains('nt-item')) && !S.notes.some(function (x) { return x !== n && !x.is_pinned === !n.is_pinned && (x.updated_at || '') > (n.updated_at || '') })
    if (!first) { renderList(); return }
    row.querySelector('.nt-item-name').textContent = n._title || 'Untitled'
    row.querySelector('.nt-item-meta > span').textContent = (fmtDate(n.updated_at) || 'No date') + (n.received_from ? ' · from ' + n.received_from : '')
  }
  function sectionLabel (label, count) { return '<div class="nt-section">' + label + '<span>' + count + '</span></div>' }
  function listEmpty (q) {
    var copy = q ? (indexing ? ['Searching…', 'Looking through the text of your notes.'] : ['No matches', 'No notes contain “' + esc(q) + '”.'])
      : S.view === 'trash' ? ['Trash is empty', 'Notes you move to the trash show up here.']
      : S.view === 'all' ? ['No notes yet', 'Notes and canvases you create show up here.']
      : S.view === 'unfiled' ? ['No unfiled notes', 'Notes that are not in a notebook show up here.']
      : ['This notebook is empty', 'Create a note here, or move one in from its menu.']
    var icon = q ? '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4-4"/>' : S.view === 'trash' ? '<path d="' + TRASH_PATH + '"/>' : NI.doc
    return '<div class="rd-empty"><span class="rd-empty-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + icon + '</svg></span>' +
      '<h3 class="rd-empty-title">' + copy[0] + '</h3><p class="rd-empty-text">' + copy[1] + '</p></div>'
  }
  function viewTitle () {
    if (S.view === 'all') return 'All notes'; if (S.view === 'unfiled') return 'Unfiled'; if (S.view === 'trash') return 'Trash'
    var nb = S.notebooks.filter(function (n) { return String(n.id) === String(S.view) })[0]; return nb ? nb._name : 'Notes'
  }

  // ---- Editor --------------------------------------------------------------
  // Every path that leaves or abandons an open note MUST go through this.
  // Leaving the previous note's #ntBody (and its markDirty listener) mounted
  // while S.noteId already pointed at the next note is what let a keystroke
  // encrypt note A's body under A's key and PUT it over note B — permanently
  // bricking B. Unmounting the DOM drops the listeners with it, and clearing
  // the key material means saveNote() can no longer pass its preconditions.
  function resetOpenState (html) {
    clearTimeout(S.saveTimer); S.saveTimer = null
    S.saveAgain = false; S.saveBlocked = false
    S.editRevision++
    S.dirty = false
    destroyCanvas()
    S.noteKey = null; S.meta = null; S.ver = null; S.currentType = null; S.editorReady = false
    if (editorEl) { editorEl.inert = false; editorEl.innerHTML = html == null ? '' : html }
  }

  // ---- Opened notes, kept in memory ------------------------------------------
  // Metadata and decrypted content of recently opened notes (memory only, like bodyText) with the server's tag for them
  // (360_notes.py _notes_etag): reopening one asks only whether it changed, and a 304 skips the download and decrypt.
  var NOTE_CACHE_MAX_CHARS = 32 * 1024 * 1024
  var noteCache = new Map(), noteCacheChars = 0
  function cacheNote (id, etag, d, content) {
    dropCachedNote(id)
    if (!etag || content.length > NOTE_CACHE_MAX_CHARS / 2) return
    noteCache.set(id, { etag: etag, d: d, content: content }); noteCacheChars += content.length
    noteCache.forEach(function (hit, key) { if (noteCacheChars > NOTE_CACHE_MAX_CHARS && key !== id) dropCachedNote(key) }) // oldest first
  }
  function dropCachedNote (id) { var hit = noteCache.get(id); if (hit) { noteCacheChars -= hit.content.length; noteCache.delete(id) } }
  // After this tab's own PUT the copy follows it (the fields written, the server's new tag); content: a content save's body.
  function cacheNoteWrite (id, fields, resp, content) {
    var hit = noteCache.get(id); if (!hit) return
    // The list may have refreshed past this body. Check before applyMetadataVersion mutates the shared metadata.
    if (!resp || !resp.etag || hit.d.content_version !== fields.expected_content_version) { dropCachedNote(id); return }
    Object.keys(fields).forEach(function (key) { if (!/^(encrypted_content|encrypted_search_text|search_text_nonce|expected_content_version|force_version)$/.test(key)) hit.d[key] = fields[key] })
    hit.d.content_version = resp.content_version
    if (resp.updated_at) hit.d.updated_at = resp.updated_at
    if (resp.position != null) hit.d.position = resp.position
    if (resp.size != null) hit.d.size = resp.size
    hit.etag = resp.etag
    if (content != null) { noteCacheChars += content.length - hit.content.length; hit.content = content }
  }
  // The note's current metadata ({d}), or the copy in memory ({d, content}) when the server says it is still current.
  async function fetchNote (id) {
    var url = '/notes/api/notes/' + encodeURIComponent(id), hit = noteCache.get(id)
    var r = (await takePrefetch(url)) || await fetch(url, { headers: hit ? { 'X-Requested-With': 'XMLHttpRequest', 'If-None-Match': hit.etag } : { 'X-Requested-With': 'XMLHttpRequest' } })
    if (r.status === 304 && hit) { cacheNote(id, hit.etag, hit.d, hit.content); return hit } // newest again (or back, if evicted meanwhile)
    if (!r.ok) throw new Error(url)
    return { d: await r.json() }
  }

  // entry: the note's list row when S.notes does not hold it yet (the first load); preload: {d, content} of a note this
  // tab has just created.
  async function openNote (id, entry, preload) {
    // Monotonic open token, taken at ENTRY: every await below re-checks it so
    // a superseded open can never write its note into the current editor.
    var seq = ++S.openSeq
    S.pendingOpenId = id
    S.openedBlank = false
    if (S.canvas && S.canvas.flush) S.canvas.flush()
    if (S.dirty) await saveNote()
    if (seq !== S.openSeq) return
    if (S.dirty) {
      // A save is still in flight or a retry is queued — saveNote's finally
      // re-opens S.pendingOpenId for us. Only a save that can NEVER succeed
      // (413 / other non-retryable 4xx / 409) is allowed to prompt, so one
      // unsaveable note can no longer wedge the whole app.
      if (!S.saveBlocked || S.isSaving) return
      if (!(await confirmAbandonUnsaved())) return
      if (seq !== S.openSeq) return
    }
    if (S.pendingOpenId !== id) { if (S.pendingOpenId !== S.noteId) openNote(S.pendingOpenId); return }
    // Keep an inert copy of the outgoing note on screen (dimmed below) instead
    // of a blank pane; clones carry no listeners, the real DOM goes with the reset.
    var outgoing = Array.prototype.map.call(editorEl.childNodes, function (n) { return n.cloneNode(true) })
    resetOpenState()
    outgoing.forEach(function (n) { editorEl.appendChild(n) })
    editorEl.querySelectorAll('[contenteditable]').forEach(function (n) { n.setAttribute('contenteditable', 'false') })
    editorEl.querySelectorAll('input, textarea, select, button').forEach(function (n) { n.disabled = true })
    S.noteId = id
    lsSet(LS_OPEN, id)
    markActiveRow()
    // Seamless switch: dim the outgoing note and hold the spinner back so
    // fast opens (cache/local) swap directly without a loading flash
    editorEl.classList.add('nt-ed-busy')
    var spinT = setTimeout(function () { if (seq === S.openSeq && !editorEl.querySelector('.nt-ed-skel')) editorEl.innerHTML = '<div class="nt-ed-loading"><span class="nt-spin"></span></div>' }, 180)
    var endBusy = function () { clearTimeout(spinT); editorEl.classList.remove('nt-ed-busy') }
    var fail = function (msg) { endBusy(); resetOpenState('<div class="nt-ed-head nt-ed-head-bare">' + BACK_BTN + '</div>' + errState(msg)) }
    var mk = await masterKey()
    if (seq !== S.openSeq) return
    if (!mk) { fail('Your encryption keys are locked. Unlock them and open the note again.'); return }
    var n = entry || S.notes.filter(function (x) { return x.id === id })[0]
    if (!n) { fail('That note is no longer in this list.'); return }
    try {
      // A canvas starts loading its engine while the note itself is fetched and decrypted.
      var engine = n.note_type === 'canvas' ? loadCanvasEngine().catch(function () {}) : null
      var noteKey = await noteKeyOf(n, mk)
      if (seq !== S.openSeq) return
      var got = preload || await fetchNote(id), d = got.d
      if (seq !== S.openSeq) return
      // The list entry may be stale (another tab renamed or re-keyed the note);
      // the title must come from the same fetch as the version we will save over.
      if (d.encrypted_note_key && d.encrypted_note_key !== n.encrypted_note_key) {
        noteKey = await noteKeyOf(d, mk)
        if (seq !== S.openSeq) return
      }
      if (d.encrypted_title) {
        var freshTitle = null
        try { freshTitle = await OneGyCrypto.decryptFileName(d.encrypted_title, d.title_nonce, noteKey) } catch (e) {}
        if (seq !== S.openSeq) return
        if (freshTitle) { S.titles[id] = freshTitle; n._title = freshTitle }
      }
      // Pair editable tags with the same revision and key as the body, even if the list is stale.
      d._tags = d.encrypted_tags ? await decTags(d, noteKey) : []
      if (seq !== S.openSeq) return
      var content = got.content
      if (content == null) {
        content = d.encrypted_content ? await decContent(d.encrypted_content, noteKey) : ''
        delete d.encrypted_content // kept decrypted below, not twice
        cacheNote(id, d.etag, d, content)
      }
      if (d.note_type === 'canvas') await (engine || loadCanvasEngine().catch(function () {})) // renderCanvasNote reports a failed load
      if (seq !== S.openSeq || S.pendingOpenId !== id) return
      if (n.content_version < d.content_version) {
        Object.assign(n, d)
        patchRow(n)
      }
      S.noteKey = noteKey; S.meta = d; S.ver = d.content_version || 1; S.saveBytes = (d.encrypted_content || '').length || d.size || 0
      if (d.note_type === 'canvas') {
        var canvasData
        try { canvasData = validateCanvasData(JSON.parse(content || '{"blocks":[]}')) } catch (e) { canvasData = null }
        if (!canvasData) { fail('Canvas data is invalid. This note was not changed.'); return }
        endBusy()
        S.openedBlank = !canvasData.blocks.length
        renderCanvasNote(n._title || S.titles[id] || 'Untitled', canvasData, !!d.is_trashed); return
      }
      endBusy()
      // From the fetched note, not S.view: the view can change during the awaits.
      renderEditor(n._title || S.titles[id] || 'Untitled', content, !!d.is_trashed)
      var body = $('ntBody')
      S.openedBlank = !!body && !body.textContent.trim() && !body.querySelector('img, table, hr, input')
    } catch (e) { dropCachedNote(id); if (seq === S.openSeq) fail('Could not decrypt this note. It was not changed.') }
  }
  function renderEditor (title, html, readonly) {
    S.currentType = 'document'
    var tools = readonly ? '' :
      // Groups wrap whole; the break splits the bar into text (top) and paragraph / insert (bottom) rows when one row is too narrow.
      '<div class="nt-toolbar" role="toolbar" aria-label="Note formatting"><div class="nt-tb-flow">' + BACK_BTN +
      tbGroup('hist', tbtn('undo', ico(TB.undo), 'Undo') + tbtn('redo', ico(TB.redo), 'Redo')) +
      tbGroup('font',
        '<select class="nt-tb-select nt-tb-font" data-cmd="fontName" title="Font" aria-label="Font"><option value="inherit">Default</option>' + FONT_FACES.map(function (face) { return '<option>' + face + '</option>' }).join('') + '</select>' +
        '<select class="nt-tb-select nt-tb-size" data-cmd="fontSize" title="Font size" aria-label="Font size">' + FONT_SIZES.map(function (size, i) { return '<option value="' + (i + 1) + '"' + (i === 2 ? ' selected' : '') + '>' + size + '</option>' }).join('') + '</select>') +
      tbGroup('char', tbtn('bold', 'B', 'Bold', 'font-weight:700') + tbtn('italic', 'I', 'Italic', 'font-style:italic') + tbtn('underline', 'U', 'Underline', 'text-decoration:underline;text-underline-offset:2px') + tbtn('strikeThrough', 'S', 'Strikethrough', 'text-decoration:line-through') + menuBtn('fmt', 'x²', 'More formatting')) +
      tbGroup('block', tbtn2('formatBlock', 'H1', 'Heading 1', '<h1>') + tbtn2('formatBlock', 'H2', 'Heading 2', '<h2>') + tbtn2('formatBlock', 'H3', 'Heading 3', '<h3>') + tbtn2('formatBlock', ico(TB.quote), 'Quote', '<blockquote>') + tbtn2('formatBlock', ico(TB.code), 'Code block', '<pre>')) +
      '<span class="nt-tb-break" aria-hidden="true"></span>' +
      tbGroup('list', tbtn('insertUnorderedList', ico(TB.ul), 'Bulleted list') + tbtn('insertOrderedList', ico(TB.ol), 'Numbered list') +
        '<button type="button" class="nt-tb-btn" data-check title="Checklist (Ctrl+1)" aria-label="Checklist">' + ico(TB.check) + '</button>') +
      tbGroup('align', Object.keys(ALIGN).map(function (key) { return tbtn(ALIGN[key][0], ico(ALIGN[key][2]), ALIGN[key][1] + ' (Ctrl+Shift+' + key.toUpperCase() + ')') }).join('')) +
      tbGroup('insert', '<button type="button" class="nt-tb-btn" data-link title="Insert link (Ctrl+K)" aria-label="Insert link">' + ico(TB.link) + '</button><button type="button" class="nt-tb-btn" data-image title="Insert image" aria-label="Insert image">' + ico(TB.image) + '</button>' +
        '<button type="button" class="nt-tb-btn" data-table title="Table" aria-label="Table" aria-haspopup="menu">' + ico(TB.table) + '</button>' + menuBtn('insert', ico('<path d="M12 5.5v13M5.5 12h13"/>'), 'Insert')) +
      tbGroup('color', '<label class="nt-tb-color" title="Text colour">' + ico(TB.color) + '<input type="color" data-color="foreColor" value="#d8231b" aria-label="Text colour"></label><label class="nt-tb-color" title="Highlight">' + ico(TB.mark) + '<input type="color" data-color="hiliteColor" value="#faef5a" aria-label="Highlight colour"></label>' +
        tbtn('removeFormat', ico(TB.clear), 'Clear formatting')) +
      tbGroup('more', MORE_BTN) +
      '<span class="nt-tb-zoom"><button type="button" class="nt-tb-btn" data-zoom="-1" title="Zoom out" aria-label="Zoom out">' + ico(TB.zoomOut) + '</button>' +
      '<button type="button" class="nt-tb-btn nt-tb-zoomlevel" id="ntZoomLevel" data-zoom="0" title="Reset zoom" aria-label="Reset zoom">100%</button>' +
      '<button type="button" class="nt-tb-btn" data-zoom="1" title="Zoom in" aria-label="Zoom in">' + ico(TB.zoomIn) + '</button></span>' +
      SAVE_STATE +
      '<input type="file" id="ntImageInput" accept="image/*" multiple hidden>' +
      '</div></div>'
    editorEl.innerHTML = editorHead(title, 'Untitled note', readonly) + tools +
      '<div class="nt-ed-body" id="ntBody" ' + (readonly ? '' : 'contenteditable="true"') + ' spellcheck="true"></div>'
    var body = $('ntBody')
    if (body) {
      body.appendChild(sanitizeToFragment(html)); inkHighlights(body)
      if (readonly) body.querySelectorAll('input').forEach(function (box) { box.disabled = true }) // a tick in the trash would not be saved
      // Ctrl/Cmd + wheel (and a trackpad pinch, which arrives as one) zooms the text, as in Word.
      body.addEventListener('wheel', function (e) { if (e.ctrlKey || e.metaKey) { e.preventDefault(); setDocZoom(docZoom * Math.exp(-e.deltaY * 0.002)) } }, { passive: false })
      body.addEventListener('scroll', placeImageFrame)
    }
    setDocZoom(docZoom)
    wireEditor(readonly)
  }
  function renderCanvasNote (title, data, readonly) {
    S.currentType = 'canvas'
    editorEl.innerHTML = editorHead(title, 'Untitled canvas', readonly) +
      '<div class="nt-canvas-mount" id="ntCanvas"></div>'
    S.editorReady = false
    if (typeof FxCanvas !== 'undefined') {
      try { S.canvas = FxCanvas.mount($('ntCanvas'), { data: data, readonly: readonly, zoom: canvasZoom, onZoom: function (z) { canvasZoom = z }, onDirty: function () { if (!readonly) markDirty() }, validate: function (d) { return !!validateCanvasData(d, NOTES_INLINE_BUDGET_BYTES) } }) } catch (e) { S.canvas = null }
    }
    var bar = $('ntCanvas').querySelector('.fxc-bar')
    if (bar && !readonly) { bar.insertAdjacentHTML('afterbegin', BACK_BTN); bar.insertAdjacentHTML('beforeend', MORE_BTN + SAVE_STATE) } else if (!readonly) editorEl.insertAdjacentHTML('afterbegin', '<div class="nt-ed-head nt-ed-head-bare">' + BACK_BTN + '</div>')
    var rb = editorEl.querySelector('[data-restore]'); if (rb) rb.onclick = restoreNote
    var dp = editorEl.querySelector('[data-delete-perm]'); if (dp) dp.onclick = function () { deleteNote(true) }
    // If the canvas engine never mounted there is no #ntBody either, so a save
    // would serialise this note as an empty body. Do NOT arm markDirty on the
    // title in that state — one keystroke used to be enough to wipe the note.
    if (!S.canvas) {
      $('ntCanvas').innerHTML = errState('Canvas engine failed to load. Reload the page. This note was not changed.')
      setSaveState('Read-only')
      return
    }
    if (!readonly && $('ntTitle')) { wireTitle(); S.editorReady = true }
  }
  // Zoom is a view setting kept for the session (like OneNote's window zoom); it is never written into a note.
  var docZoom = 1, canvasZoom = 1
  function setDocZoom (z) {
    docZoom = Math.max(.5, Math.min(3, +z || 1))
    var body = $('ntBody'); if (body) body.style.zoom = Math.abs(docZoom - 1) < .005 ? '' : docZoom
    var level = $('ntZoomLevel'); if (level) level.textContent = Math.round(docZoom * 100) + '%'
    placeImageFrame()
  }
  // An untitled note shows its default name as the placeholder, so typing a
  // title never starts with deleting "Untitled note".
  function titleValue (el) { return (el.value || '').trim() || el.getAttribute('placeholder') || 'Untitled' }
  function focusEditorBody () { if (S.canvas && S.canvas.focusStart) S.canvas.focusStart(); else if ($('ntBody')) $('ntBody').focus() }
  function wireTitle () {
    var title = $('ntTitle')
    // OneNote: the page list follows the title as it is typed, not a second after the typing stops.
    title.addEventListener('input', function () { markDirty(); var name = listEl.querySelector('.nt-item.is-active .nt-item-name'); if (name) name.textContent = titleValue(title) })
    // OneNote: Enter (or Down) in the title moves into the page.
    title.addEventListener('keydown', function (e) { if ((e.key === 'Enter' || e.key === 'ArrowDown') && !e.isComposing) { e.preventDefault(); focusEditorBody() } })
  }
  // An editable note has no head row: its toolbar carries back (phones) and the
  // save state, and the title stays as a hidden input because saveNote() writes
  // it (rename and pin live in the list's context menu). The trash keeps the row.
  function editorHead (title, placeholder, readonly) {
    var input = '<input class="nt-ed-title" id="ntTitle" value="' + esc(title === placeholder ? '' : title) + '" placeholder="' + placeholder + '" maxlength="200" aria-label="Note title" autocomplete="off"' + (readonly ? ' readonly' : ' hidden') + '>'
    if (!readonly) return input
    return '<div class="nt-ed-head">' + BACK_BTN + input +
        '<div class="nt-ed-actions">' + SAVE_STATE +
          '<button type="button" class="rd-btn rd-btn-ghost rd-btn-sm" data-restore>Restore</button><button type="button" class="rd-btn rd-btn-danger rd-btn-sm" data-delete-perm title="Delete forever">' + ico('<path d="' + TRASH_PATH + '"/>') + '<span class="nt-btn-label">Delete forever</span></button>' +
        '</div>' +
      '</div>' +
      '<div class="nt-ro">' + ico('<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>') + 'This note is in the trash. Restore it to edit.</div>'
  }
  var SAVE_STATE = '<span class="nt-savestate" id="ntSaveState" aria-live="polite"></span>'
  var BACK_BTN = '<button type="button" class="nt-back" id="ntBackBtn" aria-label="Back to notes" title="Back to notes"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg></button>'
  var TB = {
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-1"/>',
    redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H9a5 5 0 0 0 0 10h1"/>',
    quote: '<path d="M10 7H6.5A1.5 1.5 0 0 0 5 8.5V12h5zm0 5c0 3-1.5 4.5-4 5M19 7h-3.5A1.5 1.5 0 0 0 14 8.5V12h5zm0 5c0 3-1.5 4.5-4 5"/>',
    code: '<path d="m8.5 8-4 4 4 4M15.5 8l4 4-4 4"/>',
    ul: '<path d="M9.5 6.5h10M9.5 12h10M9.5 17.5h10"/><circle cx="5" cy="6.5" r="1" fill="currentColor" stroke="none"/><circle cx="5" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="5" cy="17.5" r="1" fill="currentColor" stroke="none"/>',
    ol: '<path d="M10 6.5h9.5M10 12h9.5M10 17.5h9.5"/><path d="M4.5 5 6 4v5M4 14c.3-.7 1-1 1.6-1 .8 0 1.4.5 1.4 1.2 0 1.2-3 2-3 3.8h3"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3A4 4 0 0 0 11 18.66l1-1"/>',
    image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="9.5" r="1.6"/><path d="m20.5 16-4.8-4.8L7 19.5"/>',
    color: '<path d="m6.5 16 5.5-12 5.5 12M8.6 11.5h6.8"/>',
    mark: '<path d="m14 5 5 5-7 7H7v-5z"/><path d="m11 8 5 5"/>',
    clear: '<path d="M6 6.5V5h11v1.5M11.5 5 9 19M7 19h4M15 14l5 5M20 14l-5 5"/>',
    check: '<rect x="4" y="4.5" width="6" height="6" rx="1.5"/><path d="M14 7.5h6M4.5 17l2 2 3.5-4.5M14 17h6"/>',
    table: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.2"/><path d="M3.5 9.5h17M3.5 14.5h17M9.2 4.5v15M14.8 4.5v15"/>',
    zoomOut: '<circle cx="11" cy="11" r="6.5"/><path d="M8.5 11h5M20 20l-4-4"/>',
    zoomIn: '<circle cx="11" cy="11" r="6.5"/><path d="M11 8.5v5M8.5 11h5M20 20l-4-4"/>'
  }
  var FONT_FACES = ['Arial', 'Georgia', 'Times New Roman', 'Courier New', 'Verdana']
  // <font size="1".."7">, labelled with the point size each step shows at (notes.css scales them from the note text).
  var FONT_SIZES = [8, 10, 11, 14, 18, 24, 36]
  // Shortcut letter (with Ctrl+Shift, as in Google Docs: Word's Ctrl+L/E/R/J belong to the browser) -> command, label, icon.
  var ALIGN = {
    l: ['justifyLeft', 'Align left', '<path d="M4 6h16M4 10.5h10M4 15h16M4 19.5h10"/>'],
    e: ['justifyCenter', 'Centre', '<path d="M4 6h16M7 10.5h10M4 15h16M7 19.5h10"/>'],
    r: ['justifyRight', 'Align right', '<path d="M4 6h16M10 10.5h10M4 15h16M10 19.5h10"/>'],
    j: ['justifyFull', 'Justify', '<path d="M4 6h16M4 10.5h16M4 15h16M4 19.5h16"/>']
  }
  // Toolbar buttons that drop a menu: "fmt" and "insert" (documents), "more" (the open note's own menu, both note types).
  function menuBtn (kind, label, title) { return '<button type="button" class="nt-tb-btn" data-menu="' + kind + '" title="' + title + '" aria-label="' + title + '" aria-haspopup="menu">' + label + '</button>' }
  var MORE_BTN = menuBtn('more', '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="18.5" cy="12" r="1.6"/></svg>', 'Note options')
  var MARK_COLORS = [{ color: null, label: 'No highlight' }, { color: '#FAEF5A', label: 'Yellow' }, { color: '#A6F0A0', label: 'Green' }, { color: '#9FE3FF', label: 'Blue' }, { color: '#FFB8D2', label: 'Pink' }, { color: '#FFD08A', label: 'Orange' }, { color: '#D9C7FF', label: 'Purple' }]
  function ico (paths) { return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>' }
  function tbGroup (name, html) { return '<span class="nt-tb-grp nt-tbg-' + name + '">' + html + '</span>' }
  function tbtn (cmd, label, title, style) { return '<button type="button" class="nt-tb-btn" data-cmd="' + cmd + '" title="' + title + '" aria-label="' + title + '"' + (style ? ' style="' + style + '"' : '') + '>' + label + '</button>' }
  function tbtn2 (cmd, label, title, arg) { return '<button type="button" class="nt-tb-btn" data-cmd="' + cmd + '" data-arg="' + esc(arg) + '" title="' + title + '" aria-label="' + title + '">' + label + '</button>' }

  function wireEditor (readonly) {
    if (readonly) {
      var rb = editorEl.querySelector('[data-restore]'); if (rb) rb.onclick = restoreNote
      var dp = editorEl.querySelector('[data-delete-perm]'); if (dp) dp.onclick = function () { deleteNote(true) }
      return
    }
    editorEl.querySelectorAll('.nt-tb-btn').forEach(function (b) {
      b.onmousedown = function (e) { e.preventDefault() }
      if (b.hasAttribute('data-menu')) return // wire(): one delegated handler, shared with the canvas bar
      if (b.hasAttribute('data-image')) b.onclick = function () { $('ntImageInput').click() }
      else if (b.hasAttribute('data-link')) b.onclick = insertLink
      else if (b.hasAttribute('data-check')) b.onclick = toggleChecklist
      else if (b.hasAttribute('data-table')) b.onclick = function () { tableButton(b) }
      else if (b.hasAttribute('data-zoom')) b.onclick = function () { var step = +b.getAttribute('data-zoom'); setDocZoom(step ? (Math.round(docZoom * 10) + step) / 10 : 1) }
      else b.onclick = function () {
        var cmd = b.getAttribute('data-cmd'), arg = b.getAttribute('data-arg'), el = selEl()
        // A block button is a toggle: pressing H1 inside a heading goes back to plain text.
        if (arg && el && el.closest(arg.replace(/[<>]/g, ''))) arg = '<div>'
        document.execCommand(cmd, false, arg || null); markDirty(); syncToolbar()
      }
    })
    editorEl.querySelectorAll('[data-color]').forEach(function (input) {
      input.oninput = function () { document.execCommand(input.dataset.color, false, input.value); inkHighlights($('ntBody')); markDirty() }
      // The picker leaves focus on its input, where typing went nowhere: go back to the text, with the colour armed for what is typed next.
      input.onchange = function () { $('ntBody').focus(); if (window.getSelection().isCollapsed) document.execCommand(input.dataset.color, false, input.value) }
    })
    // A swatch menu first (a phone's native colour wheel is slow going); "Custom colour" still opens the picker.
    editorEl.querySelectorAll('.nt-tb-color').forEach(function (label) {
      var input = label.querySelector('input'), cmd = input.dataset.color, custom = false
      label.onmousedown = function (e) { e.preventDefault() }
      label.onclick = function (e) {
        if (custom || !hasMenu()) { custom = false; return }
        e.preventDefault()
        var caret = keepCaret(), rect = label.getBoundingClientRect()
        RdMenu.open(rect.left, rect.bottom + 4, [
          { header: cmd === 'hiliteColor' ? 'Highlight' : 'Text colour' },
          { swatches: cmd === 'hiliteColor' ? MARK_COLORS : NOTE_COLORS.slice(1), onPick: function (c) { if (!caret()) return; document.execCommand(cmd, false, c || 'transparent'); inkHighlights($('ntBody')); markDirty() } },
          { label: 'Custom colour…', icon: TB.color, action: function () { caret(); custom = true; input.click() } }
        ])
      }
    })
    editorEl.querySelectorAll('.nt-tb-select').forEach(function (select) {
      select.onchange = function () { $('ntBody').focus(); document.execCommand(select.getAttribute('data-cmd'), false, select.value); markDirty(); syncToolbar() }
    })
    wireTitle()
    // Ticking a checkbox must not move focus onto it: typing then went nowhere and Space unticked it again.
    $('ntBody').addEventListener('mousedown', function (e) { if (e.target.nodeName === 'INPUT' || colBorderAt(e)) e.preventDefault() })
    $('ntBody').addEventListener('keydown', bodyKeydown)
    $('ntBody').addEventListener('pointerdown', function (e) { tapType = e.pointerType; startColResize(e) })
    // Written only when it changes: a write on every move invalidated style right before the next move's layout read.
    $('ntBody').addEventListener('pointermove', function (e) { var cursor = !e.buttons && colBorderAt(e) ? 'col-resize' : ''; if (this.style.cursor !== cursor) this.style.cursor = cursor })
    $('ntBody').addEventListener('contextmenu', function (e) { if (e.target.nodeName !== 'IMG' || !hasMenu()) return; e.preventDefault(); frameImage(e.target); imageMenu(e.target, e.clientX, e.clientY) })
    $('ntBody').addEventListener('click', bodyClick)
    $('ntBody').addEventListener('input', markDirty)
    $('ntBody').addEventListener('input', placeImageFrame)
    $('ntBody').addEventListener('input', syncToolbar) // an undo changes the alignment or font without moving the caret
    $('ntBody').addEventListener('change', function (event) {
      var checkbox = event.target.closest && event.target.closest('input[type="checkbox"]')
      if (!checkbox) return
      if (checkbox.checked) checkbox.setAttribute('checked', '')
      else checkbox.removeAttribute('checked')
      markDirty()
    })
    $('ntBody').addEventListener('paste', documentPaste)
    $('ntBody').addEventListener('dragstart', function () { ownDrag = true })
    $('ntBody').addEventListener('dragend', function () { ownDrag = false })
    $('ntBody').addEventListener('dragover', function (event) { event.preventDefault() })
    $('ntBody').addEventListener('drop', documentDrop)
    $('ntImageInput').onchange = function () { if (this.isConnected) insertDocumentImages(imageFiles(this.files)); this.value = '' }
    S.editorReady = true
  }
  // ---- Document editing behaviour ------------------------------------------
  // The element holding the caret, or null when the selection is outside the note body.
  function selEl () {
    var body = $('ntBody'), sel = window.getSelection(), node = sel && sel.rangeCount ? sel.anchorNode : null
    if (node && node.nodeType !== 1) node = node.parentNode
    return node && body && body.contains(node) ? node : null
  }
  // Toolbar buttons show what applies at the caret, as in Word. Input and selectionchange both ask for it (twice or
  // more per keystroke): it runs once per frame and only writes what changed.
  var toolbarFrame = 0
  function syncToolbar () { if (!toolbarFrame) toolbarFrame = requestAnimationFrame(paintToolbar) }
  function paintToolbar () {
    toolbarFrame = 0
    var bar = editorEl && editorEl.querySelector('.nt-toolbar'), el = bar && selEl(); if (!el) return
    bar.querySelectorAll('[data-cmd]').forEach(function (b) {
      var cmd = b.getAttribute('data-cmd'), arg = b.getAttribute('data-arg'), on = false
      if (b.tagName === 'SELECT') { var attr = cmd === 'fontName' ? 'face' : 'size', font = el.closest('font[' + attr + ']'), value = font ? font.getAttribute(attr) : attr === 'face' ? 'inherit' : '3'; if (b.value !== value) b.value = value; return }
      if (arg) on = !!el.closest(arg.replace(/[<>]/g, ''))
      else if (/^(bold|italic|underline|strikeThrough|insertUnorderedList|insertOrderedList|justify\w+)$/.test(cmd)) { try { on = document.queryCommandState(cmd) } catch (e) {} } else return
      if (b.getAttribute('aria-pressed') !== String(on)) { b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', String(on)) }
    })
  }
  // Text of a code block with its line breaks, whichever way the browser stored them.
  function blockText (node) { var copy = node.cloneNode(true); copy.querySelectorAll('br').forEach(function (br) { br.replaceWith('\n') }); return copy.textContent }
  // Checklists (OneNote's to-do tag): a checkbox at the start of a line.
  var CHECKBOX = '<input type="checkbox">&nbsp;'
  function lineBlock (el) { var body = $('ntBody'); while (el && el !== body && !/^(DIV|P|LI|H[1-6]|BLOCKQUOTE)$/.test(el.tagName)) el = el.parentNode; return el && el !== body ? el : null }
  function leadingCheckbox (block) { var first = block && block.firstChild; while (first && first.nodeType === 3 && !first.nodeValue.trim()) first = first.nextSibling; return first && first.nodeName === 'INPUT' ? first : null }
  function toggleChecklist () {
    var body = $('ntBody'); if (!selEl()) { body.focus(); if (!selEl()) return }
    if (!lineBlock(selEl())) document.execCommand('formatBlock', false, '<div>') // a first line is bare text until it is wrapped
    var box = leadingCheckbox(lineBlock(selEl())), sel = window.getSelection()
    if (box) { if (box.nextSibling && box.nextSibling.nodeType === 3) box.nextSibling.nodeValue = box.nextSibling.nodeValue.replace(/^[\u00a0 ]/, ''); box.remove() } else {
      sel.modify('move', 'backward', 'lineboundary'); document.execCommand('insertHTML', false, CHECKBOX); sel.modify('move', 'forward', 'lineboundary')
    }
    markDirty()
  }
  function bodyKeydown (e) {
    if (e.isComposing) return
    var el = selEl(); if (!el) return
    var mod = e.ctrlKey || e.metaKey
    if ((e.key === ' ' || e.key === 'Enter') && !mod && !e.altKey) { autoLink(); el = selEl() || el }
    if (e.key === ' ' && !mod && !e.altKey && !e.shiftKey && autoFormat(el)) { e.preventDefault(); return }
    if (mod && !e.shiftKey && !e.altKey && (e.key === 'k' || e.key === '1')) { e.preventDefault(); if (e.key === 'k') insertLink(); else toggleChecklist(); return }
    var align = mod && e.shiftKey && !e.altKey && ALIGN[String(e.key).toLowerCase()]
    if (align) { e.preventDefault(); document.execCommand(align[0]); markDirty(); syncToolbar(); return }
    var cell = el.closest('td,th')
    if (e.key === 'Tab' && !mod && !e.altKey && cell) {
      // Word: Tab walks the cells and adds a row after the last one; Shift+Tab walks back.
      e.preventDefault()
      var cells = Array.prototype.slice.call(cell.closest('table').querySelectorAll('td,th')), next = cells[cells.indexOf(cell) + (e.shiftKey ? -1 : 1)]
      if (next) window.getSelection().selectAllChildren(next)
      else if (!e.shiftKey) tableEdit(cell, 'rowBelow', 0)
      return
    }
    if (e.key === 'Tab' && !mod && !e.altKey) {
      // Tab indents (a list level, or a gap in text) instead of throwing focus
      // out of the note. Shift+Tab outside a list still leaves the editor.
      var li = el.closest('li')
      if (!li && e.shiftKey) return
      e.preventDefault()
      if (li) document.execCommand(e.shiftKey ? 'outdent' : 'indent')
      else document.execCommand('insertText', false, el.closest('pre') ? '  ' : '\u00a0\u00a0\u00a0\u00a0')
      return
    }
    if (e.key !== 'Enter' || e.shiftKey || mod || e.altKey) return
    var pre = el.closest('pre'), box = pre || el.closest('blockquote')
    if (box) {
      // Enter adds a line to a code block (it used to start a new block per line). Enter on an empty last line leaves
      // the code block or quote: Firefox keeps a quote's lines in one element, so an "empty quote" never came up there.
      var range = window.getSelection().getRangeAt(0)
      var head = range.cloneRange(); head.selectNodeContents(box); head.setEnd(range.startContainer, range.startOffset)
      var tail = range.cloneRange(); tail.selectNodeContents(box); tail.setStart(range.endContainer, range.endOffset)
      var onEmptyLastLine = range.collapsed && /\n$/.test(blockText(head.cloneContents())) && !blockText(tail.cloneContents()).replace(/\n$/, '')
      if (!blockText(box).trim() && !box.querySelector('img')) { e.preventDefault(); document.execCommand('formatBlock', false, '<div>'); return }
      if (onEmptyLastLine) {
        e.preventDefault()
        document.execCommand('delete')
        var after = document.createRange(), sel = window.getSelection(); after.setStartAfter(box); after.collapse(true); sel.removeAllRanges(); sel.addRange(after)
        document.execCommand('insertHTML', false, '<div><br></div>')
        // Firefox leaves the caret behind the new line's <br> and keeps that <br> beside what is typed (a stray blank
        // line above or below the text). With the <br> selected, typing replaces it in every browser.
        var line = box.nextElementSibling; if (line && line.tagName === 'DIV') sel.selectAllChildren(line)
        return
      }
      if (pre) { e.preventDefault(); document.execCommand('insertLineBreak'); return }
    }
    if (leadingCheckbox(lineBlock(el))) {
      // Enter continues a checklist; on an empty item it ends it.
      e.preventDefault()
      var item = lineBlock(el)
      if (item.textContent.replace(/\u00a0/g, ' ').trim()) { document.execCommand('insertParagraph'); document.execCommand('insertHTML', false, CHECKBOX) } else {
        item.innerHTML = '<br>'; var caret = document.createRange(), sel2 = window.getSelection(); caret.setStart(item, 0); caret.collapse(true); sel2.removeAllRanges(); sel2.addRange(caret); markDirty()
      }
    }
  }
  function bodyClick (e) {
    var body = $('ntBody'), link = e.target.closest && e.target.closest('a[href]')
    var url = link && safeUrl(link.getAttribute('href'), false)
    if (url && (e.ctrlKey || e.metaKey)) { followLink(url); return }
    // A click or tap on a link offers to open, edit or remove it (Ctrl+click opens it straight away).
    if (url && hasMenu()) {
      RdMenu.open(e.clientX, e.clientY, [
        { header: url.replace(/^https?:\/\//, '').replace(/\/$/, '').slice(0, 34) },
        { label: noteLinkId(url) ? 'Open note' : 'Open link', icon: NI.open, action: function () { followLink(url) } },
        { label: 'Edit link', icon: NI.rename, action: insertLink },
        { label: 'Remove link', icon: NI.trash, danger: true, action: function () { if (!link.isConnected) return; window.getSelection().selectAllChildren(link); document.execCommand('unlink'); markDirty() } }
      ])
      return
    }
    frameImage(e.target.nodeName === 'IMG' ? e.target : null)
    // A note ending in a code block, quote, table or list had no way to type
    // below it: a click under the last block starts a fresh line there.
    var last = body.lastElementChild
    while (last && last.tagName === 'DIV' && last.lastElementChild && !(last.lastChild.nodeType === 3 && last.lastChild.nodeValue.trim())) last = last.lastElementChild // the browser nests blocks in wrapper divs
    if (e.target !== body || !last || !/^(PRE|BLOCKQUOTE|TABLE|UL|OL|HR|IMG)$/.test(last.tagName) || e.clientY <= last.getBoundingClientRect().bottom) return
    var line = document.createElement('div'); line.appendChild(document.createElement('br')); body.appendChild(line)
    var sel = window.getSelection(), range = document.createRange(); range.setStart(line, 0); range.collapse(true); sel.removeAllRanges(); sel.addRange(range)
  }
  async function insertLink () {
    var body = $('ntBody'), sel = window.getSelection()
    var range = selEl() ? sel.getRangeAt(0).cloneRange() : null
    // Word: Ctrl+K inside a link edits that link (it used to nest a second link in it); clearing the address removes it.
    var link = selEl() && selEl().closest('a[href]')
    var typed = await openPrompt(link ? 'Edit link' : 'Insert link', 'example.com', link ? link.getAttribute('href') : '')
    if (typed == null || $('ntBody') !== body || (link && !link.isConnected)) return
    typed = typed.trim()
    if (!typed && !link) return
    // A bare "example.com" used to resolve against this site and link to /example.com.
    var safe = safeUrl(/^(https?:\/\/|mailto:)/i.test(typed) ? typed : 'https://' + typed, false)
    if (typed && !safe) { toast('That link is not valid', 'error'); return }
    body.focus()
    if (link) sel.selectAllChildren(link)
    else if (range) { sel.removeAllRanges(); sel.addRange(range) }
    if (!typed) document.execCommand('unlink')
    else if (sel.isCollapsed) document.execCommand('insertHTML', false, '<a href="' + esc(safe) + '">' + esc(typed) + '</a>')
    else document.execCommand('createLink', false, safe)
    if (link) sel.collapseToEnd()
    markDirty()
  }

  // ---- Menus over the text ---------------------------------------------------
  // A menu or dialog takes the focus: this puts the caret (or selection) back where it was, ready for an edit.
  function keepCaret () {
    var body = $('ntBody'), sel = window.getSelection(), range = selEl() ? sel.getRangeAt(0).cloneRange() : null
    return function () { if (!body || $('ntBody') !== body || !S.editorReady) return false; body.focus(); if (range) { sel.removeAllRanges(); sel.addRange(range) } return true }
  }
  function editAt (caret, fn) { return function () { if (caret()) { fn(); markDirty(); syncToolbar() } } }
  function toggleInlineCode () {
    var el = selEl(), code = el && el.closest('code'), sel = window.getSelection()
    if (code && !code.closest('pre')) swapNode(code, esc(code.textContent))
    else if (!sel.isCollapsed) document.execCommand('insertHTML', false, '<code>' + esc(String(sel)) + '</code>')
  }
  // Indents the line by a step (lists use their own levels). A margin, so the text stays one block.
  function indentLine (dir) {
    if (selEl() && selEl().closest('li')) { document.execCommand(dir > 0 ? 'indent' : 'outdent'); return }
    if (!lineBlock(selEl())) document.execCommand('formatBlock', false, '<div>')
    var block = lineBlock(selEl()); if (!block) return
    // ponytail: set on the line itself (re-inserting an empty line merged it into its neighbour), so Ctrl+Z does not
    // take an indent back; "Decrease indent" does.
    var step = Math.max(0, Math.min(400, (parseInt(block.style.marginLeft) || 0) + dir * 40))
    block.style.marginLeft = step ? step + 'px' : ''
    if (!block.getAttribute('style')) block.removeAttribute('style')
  }
  function formatMenu () {
    var caret = keepCaret(), pre = selEl() && selEl().closest('pre')
    var items = [
      { label: 'Subscript', action: editAt(caret, function () { document.execCommand('subscript') }) },
      { label: 'Superscript', action: editAt(caret, function () { document.execCommand('superscript') }) },
      { label: 'Inline code', icon: TB.code, action: editAt(caret, toggleInlineCode) },
      { sep: true },
      { label: 'Increase indent', icon: '<path d="M4 6h16M11 12h9M4 18h16M4 9.5l3 2.5-3 2.5"/>', action: editAt(caret, function () { indentLine(1) }) },
      { label: 'Decrease indent', icon: '<path d="M4 6h16M11 12h9M4 18h16M7 9.5 4 12l3 2.5"/>', action: editAt(caret, function () { indentLine(-1) }) }
    ]
    if (pre) items.push({ sep: true }, { label: 'Copy code block', icon: NI.duplicate, action: function () { navigator.clipboard.writeText(blockText(pre)).then(function () { toast('Code copied', 'success') }, function () { toast('Could not copy', 'error') }) } })
    return items
  }
  function insertMenu () {
    var caret = keepCaret()
    // OneNote's note tags: a marker at the start of the line, which search then finds.
    var mark = function (label, sign) { return { label: label, hint: sign, action: editAt(caret, function () { window.getSelection().modify('move', 'backward', 'lineboundary'); document.execCommand('insertText', false, sign + ' ') }) } }
    return [
      { header: 'Insert' },
      { label: 'Horizontal line', icon: '<path d="M4 12h16"/>', action: editAt(caret, function () { document.execCommand('insertHorizontalRule') }) },
      { label: 'Date and time', icon: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>', action: editAt(caret, function () { document.execCommand('insertText', false, new Date().toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })) }) },
      { label: 'Link to a note…', icon: TB.link, action: function () { noteLinkMenu(caret) } },
      { header: 'Mark this line' }, mark('Important', '⭐'), mark('Question', '❓'), mark('Idea', '💡')
    ]
  }
  // ponytail: offers the notes of the view on screen (first 40); a search box if people link across notebooks a lot.
  function noteLinkMenu (caret) {
    var others = S.notes.filter(function (n) { return n.id !== S.noteId && !n.is_trashed }).slice(0, 40)
    RdMenu.open(S.menuX, S.menuY, [{ header: 'Link to a note' }].concat(others.length ? others.map(function (n) {
      return { label: n._title || 'Untitled', icon: n.note_type === 'canvas' ? NI.canvas : NI.doc, action: editAt(caret, function () {
        var url = location.origin + '/notes#n=' + n.id
        if (window.getSelection().isCollapsed) document.execCommand('insertHTML', false, '<a href="' + esc(url) + '">' + esc(n._title || 'Untitled') + '</a>')
        else document.execCommand('createLink', false, url)
      }) }
    }) : [{ label: 'No other notes in this view', disabled: true }]))
  }
  // Markdown-style shortcuts, typed at the start of a line and followed by a space.
  var AUTO_FORMAT = { '-': ['insertUnorderedList'], '*': ['insertUnorderedList'], '1.': ['insertOrderedList'], '#': ['formatBlock', '<h1>'], '##': ['formatBlock', '<h2>'], '###': ['formatBlock', '<h3>'], '>': ['formatBlock', '<blockquote>'], '[]': ['check'] }
  function autoFormat (el) {
    var sel = window.getSelection(), range = sel.isCollapsed && sel.rangeCount ? sel.getRangeAt(0) : null, node = range && range.startContainer
    if (!node || node.nodeType !== 3 || el.closest('pre,li,h1,h2,h3,blockquote,td,th,a')) return false
    var typed = node.nodeValue.slice(0, range.startOffset), rule = AUTO_FORMAT.hasOwnProperty(typed) && AUTO_FORMAT[typed], block = lineBlock(el), head = document.createRange()
    if (!rule || (!block && node.previousSibling)) return false
    if (block) head.selectNodeContents(block); else head.selectNode(node)
    head.setEnd(node, range.startOffset)
    if (head.toString() !== typed) return false // not at the start of the line
    head.setStart(node, 0); sel.removeAllRanges(); sel.addRange(head); document.execCommand('delete')
    if (rule[0] === 'check') toggleChecklist(); else document.execCommand(rule[0], false, rule[1] || null)
    markDirty(); syncToolbar()
    return true
  }
  // A typed address becomes a link when its word ends (space or Enter), as in Word and OneNote.
  function autoLink () {
    var sel = window.getSelection(), range = sel.isCollapsed && sel.rangeCount ? sel.getRangeAt(0) : null, node = range && range.startContainer
    if (!node || node.nodeType !== 3 || node.parentNode.closest('a,pre,code')) return
    var m = /(?:https?:\/\/|www\.)[^\s<>"']+$/i.exec(node.nodeValue.slice(0, range.startOffset)); if (!m) return
    var word = m[0].replace(/[.,;:!?)]+$/, ''), url = safeUrl(/^www\./i.test(word) ? 'https://' + word : word, false); if (!url || word.length < 5) return
    var link = document.createRange(); link.setStart(node, m.index); link.setEnd(node, m.index + word.length)
    sel.removeAllRanges(); sel.addRange(link); document.execCommand('createLink', false, url)
    // Carry on typing after the link (and after any full stop that followed the address), not inside it.
    var made = selEl() && selEl().closest('a'), after = document.createRange()
    if (made) { after.setStartAfter(made); after.collapse(true); sel.removeAllRanges(); sel.addRange(after) } else sel.collapseToEnd()
    for (var i = word.length; i < m[0].length; i++) sel.modify('move', 'forward', 'character')
    markDirty()
  }

  // ---- Tables and pictures -------------------------------------------------
  // Swaps one element for new markup (or nothing) as a single undo step, and returns the element that took its place.
  function swapNode (node, html) {
    var body = $('ntBody'), sel = window.getSelection(), range = document.createRange()
    range.selectNode(node); sel.removeAllRanges(); sel.addRange(range)
    if (!html) { document.execCommand('delete'); return null }
    body.querySelectorAll('[data-nt-new]').forEach(function (old) { old.removeAttribute('data-nt-new') }) // a redo brings the marker back
    document.execCommand('insertHTML', false, html.replace(/^<\w+/, '$& data-nt-new'))
    var fresh = body.querySelector('[data-nt-new]'); if (fresh) fresh.removeAttribute('data-nt-new')
    return fresh
  }
  // Row and column edits of the table around `cell`; `col` overrides the column the caret lands in.
  // ponytail: counts cells, not grid columns, so a pasted table with merged cells shifts; map colspans if that matters.
  function tableEdit (cell, op, col, value) {
    var table = cell.closest('table'), r = cell.parentNode.rowIndex, c = col == null ? cell.cellIndex : col
    var copy = table.cloneNode(true), width = copy.rows[r].cells.length
    var eachRow = function (fn) { Array.prototype.forEach.call(copy.rows, fn) }
    var blank = function (row, at) { row.insertCell(Math.min(at, row.cells.length)).innerHTML = '<br>' }
    if (op === 'rowAbove' || op === 'rowBelow') { if (op === 'rowBelow') r++; var added = copy.insertRow(r); for (var i = 0; i < width; i++) blank(added, i) }
    else if (op === 'colLeft' || op === 'colRight') { if (op === 'colRight') c++; eachRow(function (row) { blank(row, c) }) }
    else if (op === 'delRow') { copy.deleteRow(r); r = Math.min(r, copy.rows.length - 1) }
    else if (op === 'delCol') { eachRow(function (row) { if (row.cells[c]) row.deleteCell(c) }); c = Math.min(c, width - 2) }
    else if (op === 'header') Array.prototype.slice.call(copy.rows[0].cells).forEach(function (old) { var swap = document.createElement(old.tagName === 'TH' ? 'td' : 'th'); swap.innerHTML = old.innerHTML; if (old.getAttribute('style')) swap.setAttribute('style', old.getAttribute('style')); old.replaceWith(swap) })
    else if (op === 'shade') { copy.rows[r].cells[c].style.backgroundColor = value || ''; copy.rows[r].cells[c].style.color = '' } // the ink is worked out again for the new fill
    var gone = op === 'delTable' || !copy.rows.length || !copy.rows[0].cells.length
    var fresh = swapNode(table, gone ? '' : copy.outerHTML), target = fresh && fresh.rows[r] && (fresh.rows[r].cells[c] || fresh.rows[r].cells[0])
    if (target) window.getSelection().collapse(target, 0)
    markDirty()
  }
  // Outside a table the button inserts one; inside it offers the row and column commands (touch has no Tab key or right-click).
  function insertTable (cols, rows) {
    var row = '<tr>' + new Array(cols + 1).join('<td><br></td>') + '</tr>'
    insertSanitizedHtml('<table><tbody>' + new Array(rows + 1).join(row) + '</tbody></table><div><br></div>')
    var here = selEl(), table = here && (here.closest('table') || (lineBlock(here) || {}).previousElementSibling) // the caret is now in the line after the table
    if (table && table.tagName === 'TABLE') window.getSelection().collapse(table.rows[0].cells[0], 0)
    markDirty()
  }
  function tableButton (button) {
    var cell = selEl() && selEl().closest('td,th'), rect = button.getBoundingClientRect()
    if (!hasMenu()) { if (!cell) insertTable(3, 3); return }
    if (!cell) {
      var caret = keepCaret()
      RdMenu.open(rect.left, rect.bottom + 4, [{ header: 'Insert table (columns × rows)' }].concat([[2, 2], [3, 3], [4, 4], [5, 3], [3, 6]].map(function (size) {
        return { label: size[0] + ' × ' + size[1], icon: TB.table, action: function () { if (caret()) insertTable(size[0], size[1]) } }
      })))
      return
    }
    var item = function (label, op, danger) { return { label: label, danger: danger, action: function () { if (cell.isConnected) { $('ntBody').focus(); tableEdit(cell, op) } } } }
    RdMenu.open(rect.left, rect.bottom + 4, [
      item('Insert row above', 'rowAbove'), item('Insert row below', 'rowBelow'), item('Insert column left', 'colLeft'), item('Insert column right', 'colRight'), { sep: true },
      item(cell.closest('table').rows[0].cells[0].tagName === 'TH' ? 'Remove header row' : 'Make first row a header', 'header'),
      { header: 'Cell colour' },
      { swatches: NOTE_COLORS.map(function (c) { return { color: c.color, label: c.label } }), onPick: function (c) { if (cell.isConnected) { $('ntBody').focus(); tableEdit(cell, 'shade', null, c); inkHighlights($('ntBody')) } } },
      { sep: true },
      item('Delete row', 'delRow', true), item('Delete column', 'delCol', true), item('Delete table', 'delTable', true)
    ])
  }
  // Word: drag the border between two columns. Widths are kept as <col> percentages. Mouse and pen only.
  // ponytail: goes by the first row's cells, so a pasted table with merged cells resizes oddly.
  function colBorderAt (e) {
    var cell = e.pointerType !== 'touch' && e.target.closest && e.target.closest('td,th')
    return cell && cell.nextElementSibling && cell.getBoundingClientRect().right - e.clientX <= 5 ? cell : null
  }
  function startColResize (e) {
    var cell = S.editorReady && colBorderAt(e); if (!cell) return
    var table = cell.closest('table'), i = cell.cellIndex, had = table.querySelector('colgroup'), before = had && had.innerHTML, moved = false
    var start = Array.prototype.map.call(table.rows[0].cells, function (c) { return c.getBoundingClientRect().width })
    if (start[i + 1] == null) return
    e.preventDefault()
    var move = function (m) {
      var dx = Math.max(30 - start[i], Math.min(start[i + 1] - 30, m.clientX - e.clientX)), widths = start.slice(), total = start.reduce(function (sum, w) { return sum + w }, 0)
      widths[i] += dx; widths[i + 1] -= dx; moved = true
      var group = table.querySelector('colgroup') || table.insertBefore(document.createElement('colgroup'), table.firstChild)
      group.innerHTML = widths.map(function (w) { return '<col width="' + (w / total * 100).toFixed(2) + '%">' }).join('')
    }
    var up = function () {
      window.removeEventListener('pointermove', move)
      if (!moved || !table.isConnected) return
      // Put the old widths back, then make the change as an edit, so that Ctrl+Z undoes the resize.
      var copy = table.cloneNode(true), group = table.querySelector('colgroup')
      if (had) group.innerHTML = before; else group.remove()
      swapNode(table, copy.outerHTML); markDirty()
    }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up, { once: true })
  }
  // Word: clicking a picture selects it and shows a frame; dragging the frame's corner resizes it in proportion.
  // The frame lives outside the note body (so it is never saved), in a layer clipped to the body's box.
  var imgFrame = null, tapType = ''
  function frameImage (img) {
    if (imgFrame) imgFrame.remove()
    imgFrame = null
    if (!img || !S.editorReady) return
    var range = document.createRange(), sel = window.getSelection(); range.selectNode(img); sel.removeAllRanges(); sel.addRange(range) // Delete, copy and typing act on the picture
    imgFrame = document.createElement('div'); imgFrame.className = 'nt-img-layer'; imgFrame.innerHTML = '<div class="nt-img-frame"><button type="button" class="nt-img-more" title="Picture options" aria-label="Picture options" aria-haspopup="menu">' + ico('<circle cx="5.5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="18.5" cy="12" r="1"/>') + '</button><span class="nt-img-handle" title="Drag to resize"></span></div>'
    imgFrame.img = img; editorEl.appendChild(imgFrame); placeImageFrame()
    imgFrame.querySelector('.nt-img-handle').addEventListener('pointerdown', resizeImage)
    var more = imgFrame.querySelector('.nt-img-more')
    more.onmousedown = function (e) { e.preventDefault() }
    more.onclick = function () { var rect = more.getBoundingClientRect(); imageMenu(img, rect.left, rect.bottom + 4) }
  }
  function dataUrlBlob (url) {
    var m = /^data:([^;,]+);base64,(.*)$/.exec(url || ''); if (!m) return null
    var bin = atob(m[2]), bytes = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new Blob([bytes], { type: m[1] })
  }
  // Picture options: the frame's button, or a right-click on the picture.
  function imageMenu (img, x, y) {
    if (!hasMenu() || !img.isConnected) return
    var live = function (fn) { return function () { if (img.isConnected && S.editorReady) { $('ntBody').focus(); fn() } } }
    var figure = img.closest('figure'), blob = function () { return dataUrlBlob(img.getAttribute('src')) }
    var replace = function (copy) { var fresh = swapNode(img, copy.outerHTML); frameImage(fresh); markDirty() }
    var align = function (label, key) {
      return { label: label, icon: ALIGN[key][2], action: live(function () {
        var range = document.createRange(), sel = window.getSelection(); range.selectNode(figure || img); sel.removeAllRanges(); sel.addRange(range)
        document.execCommand(ALIGN[key][0]); markDirty(); frameImage(img.isConnected ? img : null)
      }) }
    }
    RdMenu.open(x, y, [
      { header: 'Picture' }, align('Align left', 'l'), align('Centre', 'e'), align('Align right', 'r'), { sep: true },
      { label: 'Rotate 90°', icon: NI.restore, action: live(function () {
        var canvas = document.createElement('canvas'), ctx = canvas.getContext('2d'), copy = img.cloneNode(false)
        canvas.width = img.naturalHeight; canvas.height = img.naturalWidth; ctx.translate(canvas.width, 0); ctx.rotate(Math.PI / 2); ctx.drawImage(img, 0, 0)
        copy.setAttribute('src', canvas.toDataURL(/^data:image\/jpeg/i.test(img.getAttribute('src')) ? 'image/jpeg' : 'image/webp', 0.9))
        copy.removeAttribute('height'); copy.setAttribute('width', Math.round(img.getBoundingClientRect().height / docZoom))
        if (documentInlineSize() + copy.getAttribute('src').length - img.getAttribute('src').length > NOTES_INLINE_BUDGET_BYTES) { budgetToast(); return }
        replace(copy)
      }) },
      { label: 'Alt text…', icon: NI.rename, action: live(async function () {
        var alt = await openPrompt('Alt text', 'Describe the picture', img.getAttribute('alt') || ''); if (alt == null || !img.isConnected || !S.editorReady) return
        var copy = img.cloneNode(false); copy.setAttribute('alt', alt.trim()); $('ntBody').focus(); replace(copy)
      }) },
      { label: figure ? 'Remove caption' : 'Add caption', icon: TB.quote, action: live(function () {
        if (figure) { frameImage(swapNode(figure, img.outerHTML)); markDirty(); return }
        var made = swapNode(img, '<figure>' + img.outerHTML + '<figcaption>Caption</figcaption></figure>'), caption = made && made.querySelector('figcaption')
        frameImage(null); if (caption) window.getSelection().selectAllChildren(caption); markDirty()
      }) },
      { sep: true },
      { label: 'Open full size', icon: NI.open, action: function () { var data = blob(); if (data) window.open(URL.createObjectURL(data), '_blank', 'noopener') } },
      { label: 'Download picture', icon: NI.save, action: function () {
        var data = blob(); if (!data) return
        var a = document.createElement('a'), url = URL.createObjectURL(data); a.href = url; a.download = fileStem(img.getAttribute('alt') || 'picture') + '.' + (data.type.split('/')[1] || 'png').replace('jpeg', 'jpg')
        document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(url) }, 30000)
      } },
      { sep: true },
      { label: 'Delete picture', icon: NI.trash, danger: true, action: live(function () { swapNode(figure || img, ''); frameImage(null); markDirty() }) }
    ])
  }
  function placeImageFrame () {
    if (!imgFrame) return
    var body = $('ntBody'), img = imgFrame.img
    if (!body || !img.isConnected) { frameImage(null); return }
    var host = editorEl.getBoundingClientRect(), clip = body.getBoundingClientRect(), box = img.getBoundingClientRect(), frame = imgFrame.firstChild
    imgFrame.style.cssText = 'left:' + (clip.left - host.left) + 'px;top:' + (clip.top - host.top) + 'px;width:' + body.clientWidth + 'px;height:' + clip.height + 'px'
    frame.style.cssText = 'left:' + (box.left - clip.left) + 'px;top:' + (box.top - clip.top) + 'px;width:' + box.width + 'px;height:' + box.height + 'px'
  }
  function resizeImage (e) {
    e.preventDefault()
    var handle = e.currentTarget, img = imgFrame.img, was = img.getAttribute('width'), start = img.getBoundingClientRect().width, width = 0
    handle.setPointerCapture(e.pointerId)
    handle.onpointermove = function (move) {
      width = Math.max(24, Math.round((start + move.clientX - e.clientX) / docZoom))
      img.removeAttribute('height'); img.setAttribute('width', width); placeImageFrame() // the height follows (notes.css: height auto)
    }
    handle.onpointerup = handle.onpointercancel = function (end) {
      handle.onpointermove = handle.onpointerup = handle.onpointercancel = null
      if (!width || !img.isConnected) return
      // Put the old width back, then make the change as an edit, so that Ctrl+Z undoes the resize.
      if (was == null) img.removeAttribute('width'); else img.setAttribute('width', was)
      if (end.type === 'pointercancel') { placeImageFrame(); return }
      var copy = img.cloneNode(false); copy.removeAttribute('height'); copy.setAttribute('width', width)
      frameImage(swapNode(img, copy.outerHTML)); markDirty()
    }
  }

  function markDirty () {
    // Never arm a save against an editor that is not fully mounted — the body
    // would serialise as '' and overwrite the note.
    if (!S.editorReady) return
    // Editing this note again cancels an open that is waiting on its save: the
    // save's finally would otherwise switch notes under the user's typing.
    S.pendingOpenId = S.noteId
    S.editRevision++; S.dirty = true; setSaveState('Unsaved')
    if (S.isSaving) { S.saveAgain = true; return }
    clearTimeout(S.saveTimer); S.saveTimer = setTimeout(saveNote, saveDelay())
  }
  // Every save uploads the whole note, pictures included: past 512 KB the pause
  // before a save grows by a second per MB (at most 6 s). Leaving the tab or the
  // note still saves at once (saveNow).
  function saveDelay () { var mb = S.saveBytes / 1048576; return mb < 0.5 ? 1100 : Math.min(6000, 1100 + Math.round(mb * 1000)) }
  function setSaveState (t) { var e = $('ntSaveState'); if (e) e.textContent = t }
  function imageFiles (files) { return Array.prototype.slice.call(files || []).filter(function (file) { return file && /^image\/(png|jpeg|gif|webp|bmp)$/i.test(file.type) }) }
  function firstImageFile (files) { return imageFiles(files)[0] || null }
  function hasImageFile (files) { return !!firstImageFile(files) }
  function documentInlineSize () { var el = $('ntBody'); return el ? (el.innerHTML || '').length : 0 }
  function budgetToast () { toast('Note is full (limit ' + mbLabel(NOTES_INLINE_BUDGET_BYTES) + '). Remove an image first', 'error') }
  // One after the other, so several pictures land in the order they were picked.
  async function insertDocumentImages (files) {
    var sourceId = S.noteId, sourceSeq = S.openSeq, sourceBody = $('ntBody')
    function current () { return S.noteId === sourceId && S.openSeq === sourceSeq && sourceBody && sourceBody.isConnected && sourceBody === $('ntBody') && !editorEl.inert }
    for (var i = 0; i < files.length && current(); i++) {
      var file = files[i], dataUrl = ''
      if (!file || file.size > NOTES_IMAGE_MAX_BYTES) { toast('Image too large (max ' + mbLabel(NOTES_IMAGE_MAX_BYTES) + ')', 'error'); continue }
      // Shrunk first (FxCanvas.shrinkImage): the picture is stored in the note body, which every save uploads whole.
      try { dataUrl = await (await loadCanvasEngine()).shrinkImage(file) } catch (e) {}
      if (!current()) return
      if (!dataUrl) { toast('Could not read image', 'error'); continue }
      // A per-image cap with no total budget lets a note grow past the server
      // limit one image at a time, and every save after that is a hard 413.
      if (documentInlineSize() + dataUrl.length > NOTES_INLINE_BUDGET_BYTES) { budgetToast(); continue }
      insertSanitizedHtml('<img src="' + esc(dataUrl) + '" alt="' + esc(file.name || 'Image') + '">'); markDirty()
    }
  }
  // Through execCommand, so a paste or drop is one undo step (direct DOM edits
  // are invisible to the browser's undo stack and corrupt it).
  function insertSanitizedHtml (html, text) {
    var clean = html ? sanitizeHtml(html) : ''
    if (!selEl()) { var body = $('ntBody'); if (!body) return; body.focus(); window.getSelection().selectAllChildren(body); window.getSelection().collapseToEnd() }
    if (clean) document.execCommand('insertHTML', false, clean)
    else document.execCommand('insertText', false, text || '')
  }
  function documentPaste (event) {
    var data = event.clipboardData, files = imageFiles(data && data.files)
    event.preventDefault()
    if (files.length) { insertDocumentImages(files); return }
    // A pasted address is a link: over a selection it links that text, as in Word.
    var html = data && data.getData('text/html'), text = (data && data.getData('text/plain')) || '', url = !html && /^https?:\/\/\S+$/i.test(text.trim()) && safeUrl(text.trim(), false)
    if (url && selEl() && !window.getSelection().isCollapsed) document.execCommand('createLink', false, url)
    else insertSanitizedHtml(url ? '<a href="' + esc(url) + '">' + esc(text.trim()) + '</a>' : html, text)
    markDirty()
  }
  // Dragging the note's own text or picture is the browser's native move. Handling that drop here re-inserted the
  // content without removing it from where it came from.
  var ownDrag = false
  function documentDrop (event) {
    if (ownDrag) return
    event.preventDefault()
    // Insert where it was dropped, not wherever the caret happened to be.
    var at = document.caretRangeFromPoint && document.caretRangeFromPoint(event.clientX, event.clientY)
    var pos = !at && document.caretPositionFromPoint && document.caretPositionFromPoint(event.clientX, event.clientY) // Firefox
    if (pos) { at = document.createRange(); at.setStart(pos.offsetNode, pos.offset); at.collapse(true) }
    if (at) { var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(at) }
    var files = imageFiles(event.dataTransfer && event.dataTransfer.files)
    if (files.length) { insertDocumentImages(files); return }
    insertSanitizedHtml(event.dataTransfer && event.dataTransfer.getData('text/html'), event.dataTransfer && event.dataTransfer.getData('text/plain'))
    markDirty()
  }
  // ---- Unsaved-work rescue -------------------------------------------------
  // ZERO-KNOWLEDGE CONSTRAINT: the unsaved body is PLAINTEXT note content, so
  // it must never be parked in localStorage/IndexedDB as a "draft" — that
  // leaves cleartext notes on disk for anyone with the device, which is the
  // exact threat the E2EE model exists to remove, and nothing in this app ever
  // cleans it up. So the escape hatch is transient and user-directed instead:
  // the content is copied to the clipboard AND offered as a one-shot Blob
  // download (object URL, revoked straight after). Both are in-memory,
  // user-initiated, and land wherever the USER chooses. Only after that do we
  // ask for the second, explicit confirmation to discard.
  function rescuePayload () {
    var body = readEditorBody(S.currentType)
    if (body == null) return null
    var titleEl = $('ntTitle')
    var title = titleEl ? titleValue(titleEl) : S.titles[S.noteId] || 'Untitled'
    var isCanvas = S.currentType === 'canvas'
    var stem = fileStem(title)
    return {
      text: isCanvas ? body : '<!doctype html>\n<meta charset="utf-8">\n<title>' + esc(title) + '</title>\n' + body,
      name: 'onegy-unsaved-' + stem + '-' + Date.now() + (isCanvas ? '.json' : '.html')
    }
  }
  function fileStem (title) { return String(title).replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'note' }
  function downloadRescue (payload) {
    try {
      var url = URL.createObjectURL(new Blob([payload.text], { type: 'text/plain;charset=utf-8' }))
      var a = document.createElement('a')
      a.href = url; a.download = payload.name; a.rel = 'noopener'
      document.body.appendChild(a); a.click(); a.remove()
      setTimeout(function () { try { URL.revokeObjectURL(url) } catch (e) {} }, 30000)
      return true
    } catch (e) { return false }
  }
  async function rescueUnsaved () {
    var payload = rescuePayload()
    if (!payload) { toast('Nothing to export. The editor is not mounted', 'error'); return false }
    var copied = false
    try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(payload.text); copied = true } } catch (e) { copied = false }
    var saved = downloadRescue(payload)
    if (copied && saved) toast('Unsaved note copied to the clipboard and downloaded', 'success')
    else if (saved) toast('Unsaved note downloaded', 'success')
    else if (copied) toast('Unsaved note copied to the clipboard', 'success')
    else { toast('Could not export the unsaved note', 'error'); return false }
    return true
  }
  function clearDirtyAfterRescue () {
    S.dirty = false; S.saveAgain = false; S.saveBlocked = false; S.editRevision++
    clearTimeout(S.saveTimer); S.saveTimer = null
  }
  // Offer the export, then require a SECOND explicit confirmation before the
  // edit is dropped. Returns true only when the user chose to move on.
  async function confirmAbandonUnsaved (headline) {
    var exported = false
    if (window.confirm((headline || 'THIS NOTE HAS UNSAVED CHANGES THAT COULD NOT BE SAVED.') +
      '\n\nOK: EXPORT A COPY NOW (CLIPBOARD + DOWNLOAD).\nCANCEL: SKIP THE EXPORT.')) exported = await rescueUnsaved()
    if (!window.confirm((exported ? 'A COPY WAS EXPORTED. ' : 'NO COPY WAS EXPORTED. ') +
      'DISCARD THE UNSAVED CHANGES AND CONTINUE?')) return false
    clearDirtyAfterRescue()
    return true
  }
  function showConflictState () {
    var state = $('ntSaveState'); if (!state) return
    state.innerHTML = '<button type="button" class="nt-conflict-btn">Conflict: reopen</button>'
    state.title = 'This note was changed in another tab.'
    state.querySelector('button').onclick = async function () {
      if (!(await confirmAbandonUnsaved('THIS NOTE WAS CHANGED IN ANOTHER TAB, SO YOUR VERSION CANNOT BE SAVED OVER IT.'))) return
      openNote(S.pendingOpenId || S.noteId)
    }
  }
  function showBlockedState (message) {
    var state = $('ntSaveState'); if (!state) return
    state.innerHTML = '<button type="button" class="nt-conflict-btn">Not saved: export</button>'
    state.title = message || 'This note could not be saved.'
    state.querySelector('button').onclick = function () { rescueUnsaved() }
  }

  // Reads the body for the CURRENT note type, or null when the editor root for
  // that type is not mounted. Returning null instead of '' is the whole point:
  // a canvas note with S.canvas === null used to serialise as an empty string
  // and silently overwrite the note while the UI reported "Saved".
  function readEditorBody (type) {
    if (type === 'canvas') { var data = readCanvasData(); return data ? JSON.stringify(data) : null }
    if (type !== 'document') return null
    var el = $('ntBody')
    if (!el || !el.isConnected) return null
    return sanitizeElementHtml(el)
  }
  // The canvas model as it stands (peekData: no deep copy; read it and serialise it at once, never change it).
  function readCanvasData () {
    if (!S.canvas || typeof S.canvas.getData !== 'function') return null
    var data
    try { data = S.canvas.peekData ? S.canvas.peekData() : S.canvas.getData() } catch (e) { return null }
    return data && Array.isArray(data.blocks) ? data : null
  }
  // One consistent snapshot of everything a write depends on.
  function saveSnapshot () { return { id: S.noteId, key: S.noteKey, ver: S.ver, type: S.currentType } }
  function snapshotIsCurrent (snap) {
    return !!snap && snap.id === S.noteId && snap.key === S.noteKey && snap.ver === S.ver && snap.type === S.currentType
  }
  // Every note PUT (content save AND pin/colour/rename/move) runs through this
  // one queue. The server bumps content_version on each of them, so two PUTs in
  // flight with the same expected version always 409 one of them.
  var writeQueue = Promise.resolve()
  function queueWrite (fn) {
    var run = writeQueue.then(fn)
    writeQueue = run.catch(function () {})
    return run
  }

  async function saveNote () {
    if (!S.dirty) return
    if (S.isSaving) { S.saveAgain = true; return }
    // Fail closed: one snapshot, taken together, and every element must be
    // present. A missing key/version/type means the editor is mid-swap, and
    // writing then is what encrypted note A's body under A's key into note B.
    var snap = saveSnapshot()
    // saveBlocked so a wedged state can still be escaped through openNote's
    // explicit prompt rather than silently blocking every future open.
    if (!snap.id || !snap.key || !snap.ver || !snap.type || !S.editorReady) { S.saveBlocked = true; setSaveState('Unsaved'); return }
    clearTimeout(S.saveTimer); S.saveTimer = null
    if (S.canvas && S.canvas.flush) S.canvas.flush(false)
    var titleEl = $('ntTitle')
    // A canvas is checked on the model itself (it used to be parsed back from its own JSON); body stays the JSON.
    var canvasData = snap.type === 'canvas' ? readCanvasData() : null
    var body = snap.type === 'canvas' ? (canvasData ? JSON.stringify(canvasData) : null) : readEditorBody(snap.type)
    if (!titleEl || !titleEl.isConnected || body == null) {
      // The editor root for this note type is absent. Abort and KEEP S.dirty
      // so nothing is reported as saved and nothing empty is sent.
      setSaveState('Save failed')
      S.saveBlocked = true
      showBlockedState('The editor is not mounted, so this note was not saved.')
      toast('Editor is not ready. Note not saved', 'error')
      return
    }
    if (snap.type === 'canvas' && !validateCanvasData(canvasData)) {
      // Saving would store a canvas openNote() refuses to load, locking the note.
      // Blocked (not just failed) so openNote/createNote can offer export + discard.
      setSaveState('Save failed')
      S.saveBlocked = true
      showBlockedState('This canvas is over its size limits, so it was not saved. Remove some content or export it.')
      toast('Canvas is over its size limits. Note not saved', 'error')
      return
    }
    var title = titleValue(titleEl)
    // Read in the same tick as the body, so the stored search text describes exactly this content.
    var text = searchText(snap.type === 'canvas' ? canvasText(canvasData) : editorText($('ntBody')))
    S.isSaving = true; S.saveAgain = false
    var saveRevision = S.editRevision
    setSaveState('Saving…')
    try {
      var contentEnc = await encContent(body, snap.key)
      if (snap.id === S.noteId) S.saveBytes = contentEnc.length
      // Preflight against the REAL server limit (app.py
      // NOTES_NOTE_CONTENT_MAX_BYTES) instead of firing a doomed request.
      if (contentEnc.length > NOTES_CONTENT_MAX_BYTES) {
        var big = new Error('NOTE TOO LARGE'); big.status = 413; big.oversize = true; throw big
      }
      var textEnc = await OneGyCrypto.encryptFileName(text, snap.key)
      var resp = await queueWrite(async function () {
        // Read the title only now, so a rename that landed while the body was
        // encrypting is not written back over.
        if (titleEl.isConnected) title = titleValue(titleEl)
        var titleEnc = await OneGyCrypto.encryptFileName(title, snap.key)
        // A queued metadata PUT may have bumped the version of this same note.
        if (snap.id === S.noteId && snap.key === S.noteKey && snap.type === S.currentType) snap.ver = S.ver
        // Re-verify the snapshot AFTER the awaits and BEFORE the PUT. The old
        // check ran after the request had already been sent, so it prevented
        // nothing.
        if (!snapshotIsCurrent(snap)) return null
        var fields = {
          encrypted_title: titleEnc.encryptedName, title_nonce: titleEnc.nameNonce,
          encrypted_content: contentEnc, content_nonce: contentNonceOf(contentEnc), expected_content_version: snap.ver,
          encrypted_search_text: textEnc.encryptedName, search_text_nonce: textEnc.nameNonce
        }
        var r = await apiSend('PUT', '/notes/api/notes/' + encodeURIComponent(snap.id), fields)
        // Inside the queue, so the next queued write already sends this version.
        cacheNoteWrite(snap.id, fields, r, body)
        applyMetadataVersion(snap.id, r)
        return r
      })
      if (!resp) { S.saveAgain = true; setSaveState('Unsaved'); return }
      var n = S.notes.filter(function (x) { return x.id === snap.id })[0]
      if (S.noteId !== snap.id) return
      S.saveFailures = 0
      S.saveBlocked = false
      S.titles[snap.id] = title
      noteSaved(snap.id, text)
      if (n) { n._title = title; n.updated_at = resp.updated_at || new Date().toISOString() }
      if (S.editRevision === saveRevision) { S.dirty = false; setSaveState('Saved'); setTimeout(function () { if (!S.dirty) setSaveState('') }, 1400) }
      else { S.dirty = true; S.saveAgain = true; setSaveState('Unsaved') }
      if (n) patchSavedRow(n)
    } catch (e) {
      var status = e && e.status
      var msg = 'COULD NOT SAVE NOTE'
      S.saveAgain = false; saveRevision = S.editRevision
      if (status === 409) {
        dropCachedNote(snap.id)
        S.saveBlocked = true
        msg = 'NOTE CHANGED IN ANOTHER TAB. REOPEN IT BEFORE SAVING'
        showConflictState()
      } else if (status >= 400 && status < 500) {
        // Non-retryable. Retrying byte-identical content forever would pin
        // S.dirty and block opening ANY note, so mark it blocked instead: the
        // content stays in the editor and openNote can now ask to move on.
        clearTimeout(S.saveTimer); S.saveTimer = null
        S.saveBlocked = true
        if (e.oversize || status === 413) {
          msg = (e.body && e.body.error === 'STORAGE LIMIT EXCEEDED')
            ? 'STORAGE LIMIT REACHED. FREE UP SPACE, THIS NOTE WAS NOT SAVED'
            : 'NOTE IS TOO LARGE TO SAVE (LIMIT ' + mbLabel(NOTES_CONTENT_MAX_BYTES) + ' ENCRYPTED). REMOVE SOME IMAGES'
        } else if (e.body && e.body.error) msg = String(e.body.error)
        setSaveState('Save failed')
        showBlockedState(msg)
      } else {
        setSaveState('Save failed')
        S.saveFailures++; clearTimeout(S.saveTimer); S.saveTimer = setTimeout(saveNote, Math.min(30000, 2000 * Math.pow(2, S.saveFailures - 1)))
      }
      toast(msg, 'error')
    } finally {
      S.isSaving = false
      if (S.noteId === snap.id && S.dirty && !S.saveBlocked && (S.saveAgain || S.editRevision > saveRevision)) {
        S.saveAgain = false; clearTimeout(S.saveTimer); S.saveTimer = setTimeout(saveNote, 0)
      } else if (!S.dirty && S.pendingOpenId && S.pendingOpenId !== S.noteId) {
        setTimeout(function () { openNote(S.pendingOpenId) }, 0)
      }
    }
  }

  async function createNote (type) {
    type = type === 'canvas' ? 'canvas' : 'document'
    var mk = await masterKey(); if (!mk) { toast('Unlock your keys first', 'error'); return }
    showEditorMobile()
    try {
      var noteKey = await OneGyCrypto.generateFileKey()
      var wrapped = await OneGyCrypto.wrapFileKeyWithMasterKey(noteKey, mk)
      var title = type === 'canvas' ? 'Untitled canvas' : 'Untitled note', body = type === 'canvas' ? '{"blocks":[]}' : ''
      var titleEnc = await OneGyCrypto.encryptFileName(title, noteKey)
      var notebookId = (S.view !== 'all' && S.view !== 'unfiled' && S.view !== 'trash') ? parseInt(S.view) : null
      var payload = {
        notebook_id: isNaN(notebookId) ? null : notebookId, note_type: type,
        encrypted_title: titleEnc.encryptedName, title_nonce: titleEnc.nameNonce,
        encrypted_note_key: wrapped.encryptedFileKey, note_key_nonce: wrapped.nonce
      }
      if (type === 'canvas') {
        var canvasEnc = await encContent(body, noteKey)
        payload.encrypted_content = canvasEnc
        payload.content_nonce = contentNonceOf(canvasEnc)
      }
      var resp = await apiSend('POST', '/notes/api/notes', payload)
      // One round trip: the list row and the editor come from what this tab just sent, not from reloading everything.
      var meta = createdNote(resp, payload), n = Object.assign({ _title: title, _tags: [] }, meta)
      noteKeys.set(meta.id, { wrapped: meta.encrypted_note_key, key: noteKey })
      addNoteLocally(n)
      cacheNote(meta.id, resp.etag, meta, body)
      await openNote(meta.id, n, { d: meta, content: body })
      if (S.noteId === resp.id && S.editorReady) focusEditorBody()
    } catch (e) { toast('Could not create note', 'error'); if (!S.noteId) hideEditorMobile() }
  }
  // The metadata the server holds for a note this tab just created (POST /notes/api/notes), as the list and GET return it.
  function createdNote (resp, payload) {
    return {
      id: resp.id, notebook_id: payload.notebook_id == null ? null : payload.notebook_id,
      encrypted_title: payload.encrypted_title, title_nonce: payload.title_nonce,
      encrypted_note_key: payload.encrypted_note_key, note_key_nonce: payload.note_key_nonce,
      note_type: payload.note_type, is_pinned: false, color: payload.color || null, size: resp.size || 0,
      content_version: resp.content_version || 1, position: 0, encrypted_tags: null, tags_nonce: null,
      received_from: null, is_read: true, is_trashed: false, created_at: resp.created_at, updated_at: resp.updated_at
    }
  }

  // ---- Optimistic list edits -------------------------------------------------
  // The list and the notebook counts follow a change at once instead of reloading everything; when the request fails,
  // the snapshot taken before puts them back (the caller restores the note's own fields) and the error toast shows.
  function inView (n) {
    if (S.view === 'trash') return !!n.is_trashed
    return !n.is_trashed && (S.view === 'all' || (S.view === 'unfiled' ? n.notebook_id == null : String(n.notebook_id) === String(S.view)))
  }
  function nbCount (notebookId, delta) {
    var nb = notebookId != null && S.notebooks.filter(function (x) { return String(x.id) === String(notebookId) })[0]
    if (nb) nb.note_count = Math.max(0, (nb.note_count || 0) + delta)
  }
  function listSnapshot () {
    var view = S.view, notes = S.notes.slice(), trash = S.trashCount, counts = S.notebooks.map(function (nb) { return [nb, nb.note_count] })
    // Another view loaded meanwhile came from the server, which the failed request did not change.
    return function () { if (S.view === view) S.notes = notes; S.trashCount = trash; counts.forEach(function (c) { c[0].note_count = c[1] }); renderList() }
  }
  function dropFromList (id) { S.notes = S.notes.filter(function (x) { return x.id !== id }) }
  function addNoteLocally (n) {
    if (inView(n) && !S.notes.some(function (x) { return x.id === n.id })) S.notes.push(n)
    nbCount(n.notebook_id, 1)
    renderList()
  }

  async function createNotebook (name) {
    var mk = await masterKey(); if (!mk) { toast('Unlock your keys first', 'error'); return }
    try {
      var nameKey = await OneGyCrypto.generateFolderNameKey()
      var enc = await OneGyCrypto.encryptFolderName(name, nameKey)
      var wrapped = await OneGyCrypto.wrapFolderNameKey(nameKey, mk)
      var made = await apiSend('POST', '/notes/api/notebooks', {
        encrypted_name: enc.encryptedName, name_nonce: enc.nameNonce,
        encrypted_name_key: wrapped.encryptedNameKey, name_key_nonce: wrapped.nonce
      })
      toast('Notebook created', 'success')
      if (made.id == null) { loadAll(); return }
      // The new notebook joins the switcher as sent and opens (empty): only its note list is asked for.
      if (!S.notebooks.some(function (nb) { return String(nb.id) === String(made.id) })) {
        S.notebooks.push({ id: made.id, encrypted_name: enc.encryptedName, name_nonce: enc.nameNonce, encrypted_name_key: wrapped.encryptedNameKey,
          name_key_nonce: wrapped.nonce, color: null, system_key: made.system_key || null, position: made.position, note_count: 0, _name: name })
      }
      S.view = String(made.id); loadNotes()
    } catch (e) { toast('Could not create notebook', 'error') }
  }

  // The trashed note's own buttons in the editor head.
  function deleteNote (perm) { if (S.noteId) return perm ? deleteForeverById(S.noteId) : trashNoteById(S.noteId) }
  function restoreNote () { if (S.noteId) return restoreNoteById(S.noteId) }

  // ---- Per-note actions (context menu) -------------------------------------
  // The editor-header actions above all operate on S.noteId. These variants
  // take an explicit id so the list context menu can act on any note without
  // opening it first.
  // The open note can be outside the list on screen (another notebook's view): its fetched copy stands in.
  function noteById (id) { return S.notes.filter(function (x) { return x.id === id })[0] || (S.meta && S.meta.id === id ? S.meta : null) }

  function noteVersion (id, row) {
    if (S.noteId === id && S.ver) return S.ver
    var n = noteById(id) || row
    if (!n || !n.content_version) throw new Error('MISSING NOTE VERSION')
    return n.content_version
  }

  // Waits its turn behind any in-flight save and only then reads the version.
  function putMetadata (id, payload, row) {
    // A move can remove the row from the list while an earlier write is still queued.
    row = row || noteById(id)
    return queueWrite(async function () {
      payload.expected_content_version = noteVersion(id, row)
      var resp = await apiSend('PUT', '/notes/api/notes/' + encodeURIComponent(id), payload)
      cacheNoteWrite(id, payload, resp)
      if (row && row.content_version === payload.expected_content_version) row.content_version = resp.content_version
      // A note opened during this PUT may have a different body from the list version we pinned.
      if (S.noteId !== id || S.ver === payload.expected_content_version) applyMetadataVersion(id, resp)
      return resp
    })
  }

  function applyMetadataVersion (id, response) {
    if (!response || !response.content_version) return
    var n = noteById(id)
    // The server stamps updated_at on pin/colour/rename/move too: follow it, or the list reorders on the next reload.
    if (n && response.updated_at) n.updated_at = response.updated_at
    if (n) n.content_version = response.content_version
    if (S.noteId === id) S.ver = response.content_version
    if (S.meta && S.meta.id === id) S.meta.content_version = response.content_version
  }

  // The empty state has no back button, so a phone must return to the list
  // with it (trashing the open note used to strand the phone on a blank pane).
  function closeEditor () {
    resetOpenState(emptyEditor())
    S.noteId = null
    lsSet(LS_OPEN, null)
    showList()
    hideEditorMobile()
  }
  function clearEditorIfOpen (id) { if (S.noteId === id) closeEditor() }

  // Trashing the open note while it has unsaved edits would silently lose them.
  async function flushIfOpen (id) {
    if (S.noteId !== id) return true
    if (S.canvas && S.canvas.flush) S.canvas.flush()
    if (!S.dirty) return true
    await saveNote()
    return !S.dirty
  }

  // Sets a field on the note's list row and on the open note's fetched copy (they are separate objects).
  function setNoteField (n, key, value) {
    n[key] = value
    if (S.meta && S.meta.id === n.id) S.meta[key] = value
  }

  async function setNoteColorById (id, color) {
    var n = noteById(id); if (!n) return
    var safe = normColor(color), was = n.color
    setNoteField(n, 'color', safe); patchRow(n)
    try { await putMetadata(id, { color: safe }) } catch (e) { setNoteField(n, 'color', was); patchRow(n); toast('Could not update colour', 'error') }
  }

  async function togglePinById (id) {
    var n = noteById(id); if (!n) return
    var np = !n.is_pinned
    // A pin moves the row between the sections, so the list is rebuilt.
    setNoteField(n, 'is_pinned', np); renderList()
    try { await putMetadata(id, { is_pinned: np }) } catch (e) { setNoteField(n, 'is_pinned', !np); renderList(); toast('Could not update PIN', 'error') }
  }

  async function renameNoteById (id) {
    var n = noteById(id); if (!n) return
    var mk = await masterKey(); if (!mk) { toast('Unlock your keys first', 'error'); return }
    var current = n._title || S.titles[id] || ''
    var next = await openPrompt('Rename note', 'Note title', current)
    if (next == null) return
    next = next.trim()
    if (!next || next === current) return
    var input = function (value) { if (S.noteId === id && $('ntTitle')) $('ntTitle').value = value }
    var applied = false
    try {
      var nk = await noteKeyOf(n, mk)
      var enc = await OneGyCrypto.encryptFileName(next, nk)
      n._title = next; S.titles[id] = next; applied = true
      // Keep the open editor in sync or the next autosave writes the old title back.
      input(next)
      patchRow(n)
      await putMetadata(id, { encrypted_title: enc.encryptedName, title_nonce: enc.nameNonce })
      toast('Note renamed', 'success')
    } catch (e) {
      if (applied) { n._title = current; S.titles[id] = current; if (S.noteId === id && $('ntTitle') && $('ntTitle').value === next) input(current); patchRow(n) }
      toast('Could not rename note', 'error')
    }
  }

  async function editTagsById (id) {
    var n = S.noteId === id ? S.meta : noteById(id); if (!n) return
    var mk = await masterKey(); if (!mk) { toast('Unlock your keys first', 'error'); return }
    if (n.encrypted_tags && !n._tags) { toast('Could not decrypt tags', 'error'); return }
    var typed = await openPrompt('Tags (separate with commas)', 'work, ideas, to read', (n._tags || []).join(', ')); if (typed == null) return
    var tags = typed.split(',').map(function (tag) { return tag.trim().replace(/^#/, '').slice(0, 40) }).filter(function (tag, i, all) { return tag && all.indexOf(tag) === i }).slice(0, 20)
    var was = n._tags || [], applied = false
    var setTags = function (list) { S.notes.concat(S.meta && S.meta.id === id ? [S.meta] : []).forEach(function (x) { if (x.id === id) x._tags = list }); n._tags = list; patchRow(n) }
    try {
      var nk = await noteKeyOf(n, mk)
      var enc = await OneGyCrypto.encryptFileName(JSON.stringify(tags.map(function (tag) { return { name: tag } })), nk)
      setTags(tags); applied = true
      await putMetadata(id, { encrypted_tags: enc.encryptedName, tags_nonce: enc.nameNonce })
      toast('Tags updated', 'success')
    } catch (e) { if (applied) setTags(was); toast('Could not update tags', 'error') }
  }

  // ---- Version history -------------------------------------------------------
  // A restore reuses the selected ciphertext and requires the server to keep what it replaces.
  async function versionMenu () {
    var id = S.noteId, x = S.menuX, y = S.menuY
    try {
      var list = (await apiGet('/notes/api/notes/' + encodeURIComponent(id) + '/versions')).versions || []
      if (S.noteId !== id) return
      RdMenu.open(x, y, [{ header: 'Version history' }].concat(list.length ? list.map(function (v) {
        var when = new Date(v.created_at), label = when.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) + ', ' + when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        return { label: label, icon: NI.restore, action: function () { restoreVersion(id, v.id, label) } }
      }) : [{ label: 'No earlier versions yet', disabled: true }]))
    } catch (e) { toast('Could not load versions', 'error') }
  }
  async function restoreVersion (id, versionId, label) {
    var revision = S.editRevision, url = '/notes/api/notes/' + encodeURIComponent(id)
    if (!(await confirmDanger('Restore this version?', 'The note goes back to how it was on ' + label + '. What it holds now is kept as a version.', 'Restore'))) return
    try {
      if (S.noteId !== id || !S.noteKey || !S.editorReady || S.editRevision !== revision) return
      if (!(await flushIfOpen(id))) { toast('Save the note before restoring a version', 'error'); return }
      if (S.editRevision !== revision) return
      var snap = saveSnapshot()
      var d = await apiGet(url + '/versions/' + versionId)
      var content = await decContent(d.encrypted_content, snap.key)
      if (snap.type === 'canvas') {
        var data = validateCanvasData(JSON.parse(content || '{"blocks":[]}'), NOTES_INLINE_BUDGET_BYTES); if (!data) throw new Error('BAD CANVAS')
      }
      var text = searchText(plainText(snap.type, content)), textEnc = await OneGyCrypto.encryptFileName(text, snap.key)
      await queueWrite(async function () {
        if (!snapshotIsCurrent(snap) || S.editRevision !== revision) return
        // Keep the editor intact until the server has committed both the snapshot and the replacement.
        var fields = {
          encrypted_content: d.encrypted_content, content_nonce: contentNonceOf(d.encrypted_content),
          encrypted_search_text: textEnc.encryptedName, search_text_nonce: textEnc.nameNonce,
          expected_content_version: snap.ver, force_version: true
        }
        var target = $(snap.type === 'canvas' ? 'ntCanvas' : 'ntBody'), resp
        target.inert = true
        try { resp = await apiSend('PUT', url, fields) } finally { target.inert = false }
        if (!resp.success || !resp.content_version) throw new Error('RESTORE NOT CONFIRMED')
        if (!snapshotIsCurrent(snap) || S.editRevision !== revision) { dropCachedNote(id); return }
        cacheNoteWrite(id, fields, resp, content)
        applyMetadataVersion(id, resp)
        S.editRevision++; S.saveBytes = resp.size
        if (snap.type === 'canvas') {
          var title = titleValue($('ntTitle')); destroyCanvas(); renderCanvasNote(title, data, false)
        } else { target.replaceChildren(sanitizeToFragment(content)); inkHighlights(target) }
        noteSaved(id, text)
        var n = noteById(id); if (n) patchSavedRow(n)
        toast('Version restored', 'success')
      })
    } catch (e) { toast((e.body && e.body.error) || 'Could not restore that version', 'error') }
  }

  // ---- Export, print, find, outline (the open note) ----------------------------
  function toMarkdown (root) {
    var out = ''
    Array.prototype.forEach.call(root.childNodes, function (node) {
      if (node.nodeType === 3) { out += node.nodeValue.replace(/\u00a0/g, ' '); return }
      if (node.nodeType !== 1) return
      var tag = node.tagName.toLowerCase(), inner = function () { return toMarkdown(node) }
      if (/^h[1-6]$/.test(tag)) out += '\n\n' + '######'.slice(0, +tag[1]) + ' ' + inner().trim() + '\n\n'
      else if (tag === 'b' || tag === 'strong') out += '**' + inner() + '**'
      else if (tag === 'i' || tag === 'em') out += '*' + inner() + '*'
      else if (tag === 's' || tag === 'strike' || tag === 'del') out += '~~' + inner() + '~~'
      else if (tag === 'pre') out += '\n\n```\n' + blockText(node).replace(/\n$/, '') + '\n```\n\n'
      else if (tag === 'code') out += '`' + inner() + '`'
      else if (tag === 'a') out += '[' + inner() + '](' + (node.getAttribute('href') || '') + ')'
      else if (tag === 'img') out += '![' + (node.getAttribute('alt') || 'image') + '](' + (node.getAttribute('src') || '') + ')'
      else if (tag === 'br') out += '\n'
      else if (tag === 'hr') out += '\n\n---\n\n'
      else if (tag === 'input') out += node.checked ? '- [x]' : '- [ ]'
      else if (tag === 'li') out += (node.parentNode.tagName === 'OL' ? (Array.prototype.indexOf.call(node.parentNode.children, node) + 1) + '. ' : '- ') + inner().trim().replace(/\n/g, '\n  ') + '\n'
      else if (tag === 'blockquote') out += '\n' + inner().trim().split('\n').map(function (line) { return '> ' + line }).join('\n') + '\n'
      else if (tag === 'tr') out += '| ' + Array.prototype.map.call(node.cells, function (cell) { return toMarkdown(cell).trim().replace(/\n+/g, ' ') }).join(' | ') + ' |\n' + (node.rowIndex ? '' : '|' + new Array(node.cells.length + 1).join(' --- |') + '\n')
      else if (tag === 'ul' || tag === 'ol' || tag === 'table') out += '\n' + inner() + '\n'
      else if (tag === 'div' || tag === 'p' || tag === 'figure' || tag === 'figcaption') out += '\n' + inner() + '\n'
      else out += inner()
    })
    return out
  }
  // Through a hidden frame holding just the note, so the app around it is not printed. "Save as PDF" is the browser's.
  // ponytail: a canvas wider than the paper is cut off at the right edge; scale it to fit if that comes up.
  function printNote (title) {
    var content
    if (S.currentType === 'canvas') {
      var world = editorEl.querySelector('.fxc-world'); if (!world) return
      var copy = world.cloneNode(true), areas = world.querySelectorAll('textarea')
      copy.style.transform = ''; copy.style.position = 'relative'
      copy.querySelectorAll('.fxc-grip, .fxc-colgrip').forEach(function (grip) { grip.remove() })
      copy.querySelectorAll('textarea').forEach(function (area, i) { area.textContent = areas[i].value })
      copy.querySelectorAll('input[type="checkbox"]').forEach(function (box) { if (box.checked) box.setAttribute('checked', ''); else box.removeAttribute('checked') })
      content = copy.outerHTML
    } else { content = readEditorBody('document'); if (content == null) return; content = '<h1>' + esc(title) + '</h1>' + content }
    var frame = document.createElement('iframe'), done = false
    frame.setAttribute('aria-hidden', 'true'); frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0'
    document.body.appendChild(frame)
    var go = function () { if (done) return; done = true; frame.contentWindow.focus(); frame.contentWindow.print(); setTimeout(function () { frame.remove() }, 1000) }
    var links = Array.prototype.map.call(document.querySelectorAll('link[rel="stylesheet"]'), function (link) { return link.outerHTML }).join('')
    var doc = frame.contentDocument; doc.open()
    doc.write('<!doctype html><html data-theme="frost"><head><meta charset="utf-8"><title>' + esc(title) + '</title>' + links +
      '<style>html,body{height:auto;overflow:visible;background:var(--bg)}.nt-ed-body{display:block;overflow:visible;padding:0}</style></head>' +
      '<body class="ui-v2"><div class="nt-ed-body">' + content + '</div></body></html>')
    doc.close()
    frame.contentWindow.addEventListener('load', go); setTimeout(go, 2500) // the stylesheets load first
  }
  function exportMenu () {
    var title = titleValue($('ntTitle')), doc = S.currentType === 'document' && $('ntBody')
    var save = function (text, ext) { if (!downloadRescue({ text: text, name: fileStem(title) + ext })) toast('Could not export the note', 'error') }
    RdMenu.open(S.menuX, S.menuY, [{ header: 'Export' }].concat(doc ? [
      { label: 'Web page (.html)', icon: NI.save, action: function () { save('<!doctype html>\n<meta charset="utf-8">\n<title>' + esc(title) + '</title>\n<h1>' + esc(title) + '</h1>\n' + sanitizeHtml(doc.innerHTML), '.html') } },
      { label: 'Markdown (.md)', icon: NI.save, action: function () { save('# ' + title + '\n\n' + toMarkdown(doc).replace(/\n{3,}/g, '\n\n').trim() + '\n', '.md') } }
    ] : [], [{ label: 'Print or save as PDF', icon: NI.print, action: function () { printNote(title) } }]))
  }
  // Replaces every match as an edit (selection + insertText), so Ctrl+Z takes each one back. Finding alone is the browser's Ctrl+F.
  async function findReplace () {
    var body = $('ntBody'); if (!body) return
    var find = await openPrompt('Find', 'Text to find', String(window.getSelection()).slice(0, 80)); if (!find) return
    var repl = await openPrompt('Replace “' + find.slice(0, 40) + '” with', 'Leave empty to remove it', ''); if (repl == null || $('ntBody') !== body || !S.editorReady) return
    var sel = window.getSelection(), count = 0
    body.focus(); sel.collapse(body, 0)
    while (count < 5000 && window.find(find, false, false, false) && sel.anchorNode && body.contains(sel.anchorNode)) { if (repl) document.execCommand('insertText', false, repl); else document.execCommand('delete'); count++ }
    if (!body.contains(sel.anchorNode)) sel.collapse(body, 0)
    if (count) markDirty()
    toast(count ? count + (count === 1 ? ' match replaced' : ' matches replaced') : 'No matches', count ? 'success' : 'error')
  }
  function outlineMenu () {
    var heads = Array.prototype.slice.call($('ntBody').querySelectorAll('h1,h2,h3')).filter(function (h) { return h.textContent.trim() })
    RdMenu.open(S.menuX, S.menuY, [{ header: 'Outline' }].concat(heads.length ? heads.map(function (h) {
      return { label: new Array(+h.tagName[1]).join('\u2003') + h.textContent.trim().slice(0, 60), action: function () { if (h.isConnected) h.scrollIntoView({ block: 'start', behavior: 'smooth' }) } }
    }) : [{ label: 'No headings in this note', disabled: true }]))
  }

  async function duplicateNoteById (id) {
    var mk = await masterKey(); if (!mk) { toast('Unlock your keys first', 'error'); return }
    try {
      if (!(await flushIfOpen(id))) { toast('Save the note before duplicating it', 'error'); return }
      var full = await apiGet('/notes/api/notes/' + encodeURIComponent(id))
      var srcKey = await OneGyCrypto.unwrapFileKeyWithMasterKey(full.encrypted_note_key, full.note_key_nonce, mk)
      // Never swallow a decrypt failure here. Silently substituting 'Untitled'
      // and an empty body produced a confidently-reported empty copy of a note
      // the user was duplicating precisely BECAUSE it looked broken — and they
      // might then trash the original, destroying the only recoverable
      // ciphertext. Any failure aborts the whole operation instead.
      var title = 'Untitled'
      if (full.encrypted_title && full.title_nonce) {
        title = (await OneGyCrypto.decryptFileName(full.encrypted_title, full.title_nonce, srcKey)) || ''
        if (!title) throw new Error('TITLE DECRYPT FAILED')
      }
      var body = ''
      if (full.encrypted_content) {
        body = await decContent(full.encrypted_content, srcKey)
        if (typeof body !== 'string') throw new Error('CONTENT DECRYPT FAILED')
      }

      // The copy gets a brand new note key — never reuse the source note's key.
      var noteKey = await OneGyCrypto.generateFileKey()
      var wrapped = await OneGyCrypto.wrapFileKeyWithMasterKey(noteKey, mk)
      var titleEnc = await OneGyCrypto.encryptFileName(title + ' (copy)', noteKey)
      var type = full.note_type === 'canvas' ? 'canvas' : 'document'
      // Canvas notes must always carry a parseable document, same as createNote().
      // Only reachable when the SOURCE genuinely had no stored content — a
      // failed decrypt has already thrown above, so this can no longer stand in
      // for content we could not read.
      if (type === 'canvas' && !body) body = '{"blocks":[]}'
      var payload = {
        notebook_id: full.notebook_id == null ? null : full.notebook_id,
        note_type: type, color: normColor(full.color),
        encrypted_title: titleEnc.encryptedName, title_nonce: titleEnc.nameNonce,
        encrypted_note_key: wrapped.encryptedFileKey, note_key_nonce: wrapped.nonce
      }
      if (body) {
        var copyEnc = await encContent(body, noteKey)
        payload.encrypted_content = copyEnc
        payload.content_nonce = contentNonceOf(copyEnc)
      }
      // The copy has a new key, so its search text is made again under that key.
      var textEnc = await OneGyCrypto.encryptFileName(searchText(plainText(type, body)), noteKey)
      payload.encrypted_search_text = textEnc.encryptedName; payload.search_text_nonce = textEnc.nameNonce
      var resp = await apiSend('POST', '/notes/api/notes', payload)
      noteKeys.set(resp.id, { wrapped: payload.encrypted_note_key, key: noteKey })
      addNoteLocally(Object.assign({ _title: title + ' (copy)', _tags: [] }, createdNote(resp, payload)))
      toast('Note duplicated', 'success')
    } catch (e) { toast('Could not confirm note duplication. Refresh to check', 'error') }
  }

  async function moveNoteById (id, notebookId) {
    var n = noteById(id); if (!n) return
    var from = n.notebook_id, undo = listSnapshot()
    setNoteField(n, 'notebook_id', notebookId)
    nbCount(from, -1); nbCount(notebookId, 1)
    if (!inView(n)) dropFromList(id)
    renderList()
    try {
      await putMetadata(id, { notebook_id: notebookId }, n)
      toast('Note moved', 'success')
    } catch (e) { setNoteField(n, 'notebook_id', from); undo(); toast('Could not move note', 'error') }
  }

  async function trashNoteById (id) {
    var n = noteById(id); if (!n) return
    if (!(await flushIfOpen(id)) || (S.noteId === id && S.dirty)) { toast('Save the note before moving it to trash', 'error'); return }
    if (S.noteId === id) editorEl.inert = true
    var undo = listSnapshot()
    dropFromList(id); S.trashCount++; nbCount(n.notebook_id, -1)
    renderList()
    try {
      await apiSend('DELETE', '/notes/api/notes/' + encodeURIComponent(id), null)
      toast('Moved to trash', 'success')
      dropCachedNote(id)
      if (S.noteId === id && S.dirty) {
        clearTimeout(S.saveTimer); S.saveBlocked = true
        showBlockedState('Note moved to trash. Keep a copy of your edits.'); return
      }
      clearEditorIfOpen(id)
    } catch (e) { undo(); toast('Could not delete note', 'error') } finally {
      if (S.noteId === id) editorEl.inert = false
    }
  }

  function confirmDanger (title, message, action) {
    if (window.showConfirm) return window.showConfirm(title, message, action)
    return Promise.resolve(window.confirm(title + '\n\n' + message))
  }
  function confirmForever () { return confirmDanger('Delete this note forever?', 'It will be removed permanently. This cannot be undone.', 'Delete forever') }

  async function deleteForeverById (id) {
    if (!(await confirmForever())) return
    var undo = listSnapshot()
    dropFromList(id); S.trashCount = Math.max(0, S.trashCount - 1)
    renderList()
    try {
      await apiSend('DELETE', '/notes/api/notes/' + encodeURIComponent(id) + '?permanent=true', null)
      toast('Note deleted', 'success')
      clearEditorIfOpen(id); dropCachedNote(id)
    } catch (e) { undo(); toast('Could not delete note', 'error') }
  }

  async function restoreNoteById (id) {
    var n = noteById(id), undo = listSnapshot()
    // The server files the note as unfiled when its notebook is in the trash too (the switcher lists live notebooks only).
    var lands = n && n.notebook_id != null && S.notebooks.some(function (nb) { return String(nb.id) === String(n.notebook_id) }) ? n.notebook_id : null
    dropFromList(id); S.trashCount = Math.max(0, S.trashCount - 1); nbCount(lands, 1)
    renderList()
    try {
      await apiSend('POST', '/notes/api/notes/' + encodeURIComponent(id) + '/restore', {})
      toast('Note restored', 'success')
      clearEditorIfOpen(id); dropCachedNote(id)
    } catch (e) { undo(); toast('Could not restore', 'error') }
  }

  async function emptyTrash () {
    if (!(await confirmDanger('Empty the trash?', 'Everything in the trash will be deleted permanently. This cannot be undone.', 'Empty trash'))) return
    // Only close the editor if it shows one of the deleted notes: a live note
    // left open while browsing the trash may hold unsaved edits.
    var trashed = S.view === 'trash' ? S.notes.map(function (n) { return n.id }) : [], undo = listSnapshot()
    if (S.view === 'trash') S.notes = []
    S.trashCount = 0
    renderList()
    try {
      await apiSend('DELETE', '/notes/api/trash', null)
      toast('Trash emptied', 'success')
      trashed.forEach(clearEditorIfOpen); trashed.forEach(dropCachedNote)
    } catch (e) { undo(); toast('Could not empty trash', 'error') }
  }

  // ---- Context menus -------------------------------------------------------
  var NI = {
    open: '<path d="M14 3v5h5"/><path d="M6 21a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8l6 6v10a2 2 0 0 1-2 2z"/>',
    rename: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
    duplicate: '<rect x="9" y="9" width="12" height="12" rx="1"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
    pin: '<path d="M14 4v6l3 3v2H7v-2l3-3V4z"/><path d="M12 15v5"/><path d="M9 4h6"/>',
    move: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
    trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    restore: '<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>',
    note: '<path d="M12 5v14M5 12h14"/>',
    doc: '<path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z"/><path d="M14 3.5V8h4.5M9 12.5h6M9 16h4"/>',
    canvas: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6"/>',
    notebook: '<path d="M5.5 18.5v-13a2 2 0 0 1 2-2h11v13h-11a2 2 0 0 0-2 2zm0 0a2 2 0 0 0 2 2h11"/><path d="M9.5 7.5h5"/>',
    back: '<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>',
    all: '<rect x="4.5" y="3.5" width="15" height="17" rx="2.5"/><path d="M8.5 8.5h7M8.5 12h7M8.5 15.5h4"/>',
    unfiled: '<path d="M4 13.5V6.5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7"/><path d="M4 13.5h4.5l1.5 2.5h4l1.5-2.5H20v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/>',
    tag: '<path d="M3.5 12.5V5A1.5 1.5 0 0 1 5 3.5h7.5l8 8-9 9z"/><circle cx="8" cy="8" r="1.2"/>',
    history: '<path d="M4 12a8 8 0 1 0 2.6-5.9L4 8.5"/><path d="M4 4.5v4h4M12 8v4.5l3 1.8"/>',
    save: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14"/>',
    print: '<path d="M7 9V4.5h10V9M7 17H5a1.5 1.5 0 0 1-1.5-1.5v-5A1.5 1.5 0 0 1 5 9h14a1.5 1.5 0 0 1 1.5 1.5v5A1.5 1.5 0 0 1 19 17h-2"/><path d="M7 14h10v5.5H7z"/>',
    find: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4-4"/>',
    outline: '<path d="M5 6.5h14M8 12h11M11 17.5h8"/>'
  }
  function hasMenu () { return typeof window.RdMenu !== 'undefined' }

  function colorRow (color, onPick) {
    var current = normColor(color)
    return { swatches: NOTE_COLORS.map(function (c) { return { color: c.color, label: c.label, active: normColor(c.color) === current } }), onPick: onPick }
  }

  // S.menuEd: opened from the open note's own toolbar button, which adds what works on the note in the editor.
  function noteMenu (n) {
    var ed = S.menuEd && n.id === S.noteId && S.editorReady, doc = ed && S.currentType === 'document'
    return (ed ? [] : [{ label: 'Open', icon: NI.open, action: function () { openNote(n.id); showEditorMobile() } }]).concat([
      { label: 'Rename', icon: NI.rename, action: function () { renameNoteById(n.id) } },
      { label: 'Duplicate', icon: NI.duplicate, action: function () { duplicateNoteById(n.id) } },
      { sep: true },
      { label: n.is_pinned ? 'Unpin' : 'Pin to top', icon: NI.pin, action: function () { togglePinById(n.id) } },
      { label: 'Move to notebook…', icon: NI.move, action: function () { openMoveMenu(S.menuX, S.menuY, n) } },
      { label: 'Tags…', icon: NI.tag, hint: (n._tags || []).length ? String(n._tags.length) : '', action: function () { editTagsById(n.id) } },
      { header: 'Colour' },
      colorRow(n.color, function (c) { setNoteColorById(n.id, c) }),
      { sep: true }
    ], doc ? [
      { label: 'Find and replace…', icon: NI.find, action: findReplace },
      { label: 'Outline', icon: NI.outline, action: outlineMenu }
    ] : [], ed ? [
      { label: 'Version history', icon: NI.history, action: versionMenu },
      { label: 'Export or print…', icon: NI.save, action: exportMenu }
    ] : [], [
      { label: 'Copy link to note', icon: TB.link, action: function () { navigator.clipboard.writeText(location.origin + '/notes#n=' + n.id).then(function () { toast('Link copied', 'success') }, function () { toast('Could not copy the link', 'error') }) } },
      { sep: true },
      { label: 'Move to trash', icon: NI.trash, danger: true, action: function () { trashNoteById(n.id) } }
    ])
  }
  function trashNoteMenu (n) {
    return [
      { label: 'Restore', icon: NI.restore, action: function () { restoreNoteById(n.id) } },
      { sep: true },
      { label: 'Delete forever', icon: NI.trash, danger: true, action: function () { deleteForeverById(n.id) } }
    ]
  }
  function listMenu () {
    if (S.view === 'trash') {
      return [
        { header: 'Trash' },
        { label: 'Empty trash', icon: NI.trash, danger: true, disabled: !S.notes.length, action: function () { emptyTrash() } }
      ]
    }
    return [
      { header: 'Create' },
      { label: 'New note', icon: NI.doc, hint: 'Document', action: function () { createNote('document') } },
      { label: 'New canvas', icon: NI.canvas, hint: 'Freeform page', action: function () { createNote('canvas') } },
      { sep: true },
      { label: 'New notebook', icon: NI.notebook, action: function () { openNbModal() } }
    ]
  }
  // The list head's two buttons drop a menu: the title switches notebook,
  // "New" offers the same create menu as a right-click on the list.
  function openNewMenu (btn, focusFirst) {
    var sw = btn.id === 'ntSwitch'
    if (!hasMenu()) { if (!sw) createNote('document'); return }
    var rect = btn.getBoundingClientRect()
    headMenuBtn = btn.id
    RdMenu.open(rect.left, rect.bottom + 4, sw ? switchMenu() : listMenu())
    var first = focusFirst && document.querySelector('.rd-cmenu.is-open .rd-cmenu-item'); if (first) first.focus()
  }

  // ---- Notebooks (the switcher: the list head's title) ----------------------
  function switchMenu () {
    var go = function (v) { return function () { S.view = v; loadNotes() } }
    var items = [
      { label: 'All notes', icon: NI.all, active: S.view === 'all', action: go('all') },
      { label: 'Unfiled', icon: NI.unfiled, active: S.view === 'unfiled', action: go('unfiled') },
      { header: 'Notebooks' }
    ]
    var current = null
    S.notebooks.filter(function (nb) { return !nb.is_trashed }).forEach(function (nb) {
      var col = normColor(nb.color), on = String(S.view) === String(nb.id)
      if (on) current = nb
      items.push({ label: nb._name || 'Notebook', icon: col ? '<g stroke="' + col + '">' + NI.notebook + '</g>' : NI.notebook, hint: String(nb.note_count || 0), active: on, action: go(String(nb.id)) })
    })
    items.push({ label: 'New notebook', icon: NI.note, action: openNbModal })
    // Rename, colour and delete act on the notebook being viewed.
    if (current) items = items.concat([{ sep: true }, { header: current._name }], notebookMenu(current))
    items.push({ sep: true }, { label: 'Trash', icon: NI.trash, hint: S.trashCount ? String(S.trashCount) : '', active: S.view === 'trash', action: go('trash') })
    return items
  }
  function notebookMenu (nb) {
    var items = []
    // The shared inbox is a system notebook: the server refuses to rename or delete it.
    if (!nb.system_key) items.push({ label: 'Rename', icon: NI.rename, action: function () { renameNotebook(nb) } })
    items.push({ header: 'Colour' }, colorRow(nb.color, function (c) { setNotebookColor(nb, c) }))
    if (!nb.system_key) items.push({ sep: true }, { label: 'Delete notebook', icon: NI.trash, danger: true, action: function () { deleteNotebook(nb) } })
    return items
  }
  async function renameNotebook (nb) {
    var mk = await masterKey(); if (!mk) { toast('Unlock your keys first', 'error'); return }
    var next = ((await openPrompt('Rename notebook', 'Notebook name', nb._name)) || '').trim()
    if (!next || next === nb._name) return
    var was = { encrypted_name: nb.encrypted_name, name_nonce: nb.name_nonce, _name: nb._name }, applied = false
    try {
      var key = await OneGyCrypto.unwrapFolderNameKey(nb.encrypted_name_key, nb.name_key_nonce, mk)
      var enc = await OneGyCrypto.encryptFolderName(next, key)
      nb.encrypted_name = enc.encryptedName; nb.name_nonce = enc.nameNonce; nb._name = next; applied = true
      renderList()
      await apiSend('PUT', '/notes/api/notebooks/' + nb.id, { encrypted_name: enc.encryptedName, name_nonce: enc.nameNonce })
      toast('Notebook renamed', 'success')
    } catch (e) { if (applied) { Object.assign(nb, was); renderList() } toast('Could not rename notebook', 'error') }
  }
  async function setNotebookColor (nb, color) {
    var safe = normColor(color), was = nb.color
    nb.color = safe; renderList()
    try { await apiSend('PUT', '/notes/api/notebooks/' + nb.id, { color: safe }) } catch (e) { nb.color = was; renderList(); toast('Could not update colour', 'error') }
  }
  async function deleteNotebook (nb) {
    var count = nb.note_count || 0
    var message = count ? (count === 1 ? 'Its note moves' : 'Its ' + count + ' notes move') + ' to the trash, where you can still restore ' + (count === 1 ? 'it' : 'them') + '.' : 'This notebook is empty.'
    if (!(await confirmDanger('Delete “' + nb._name + '”?', message, 'Delete notebook'))) return
    // The open note may be about to move to the trash: save it, then close it.
    if (S.noteId && S.meta && String(S.meta.notebook_id) === String(nb.id)) {
      if (!(await flushIfOpen(S.noteId))) { toast('Save the open note before deleting its notebook', 'error'); return }
      closeEditor()
    }
    try {
      await apiSend('DELETE', '/notes/api/notebooks/' + nb.id, null)
      toast('Notebook deleted', 'success')
      // Its notes are in the trash now. Not optimistic: All notes can only be shown once the server has moved them.
      S.notebooks = S.notebooks.filter(function (x) { return x !== nb }); S.trashCount += count
      if (String(S.view) === String(nb.id)) { S.view = 'all'; loadNotes() } else { S.notes = S.notes.filter(function (n) { return String(n.notebook_id) !== String(nb.id) }); renderList() }
    } catch (e) { toast('Could not delete notebook', 'error') }
  }

  // RdMenu has no nested submenus, so "Move to…" swaps the menu contents in
  // place and offers a way back.
  function openMoveMenu (x, y, n) {
    var items = [{ label: 'Back', icon: NI.back, action: function () { RdMenu.open(x, y, noteMenu(n)) } }, { header: 'Move to' }]
    items.push({ label: 'Unfiled', icon: NI.move, disabled: n.notebook_id == null, action: function () { moveNoteById(n.id, null) } })
    S.notebooks.filter(function (nb) { return !nb.is_trashed }).forEach(function (nb) {
      items.push({ label: nb._name || 'Notebook', icon: NI.notebook, disabled: String(nb.id) === String(n.notebook_id), action: function () { moveNoteById(n.id, nb.id) } })
    })
    RdMenu.open(x, y, items)
  }

  function openNoteMenu (x, y, id, fromEditor) {
    if (!hasMenu()) return
    var n = noteById(id); if (!n) return
    S.menuX = x; S.menuY = y; S.menuEd = !!fromEditor
    RdMenu.open(x, y, S.view === 'trash' ? trashNoteMenu(n) : noteMenu(n))
  }

  // ---- Prompt modal --------------------------------------------------------
  var promptResolve = null
  function openPrompt (title, placeholder, value) {
    return new Promise(function (resolve) {
      var m = $('ntPromptModal')
      if (!m) { resolve(window.prompt(title, value || '')); return }
      promptResolve = resolve
      $('ntPromptTitle').textContent = title
      var inp = $('ntPromptInput')
      inp.placeholder = placeholder || ''
      inp.value = value || ''
      m.classList.add('rd-open'); m.setAttribute('aria-hidden', 'false')
      setTimeout(function () { inp.focus(); inp.select() }, 30)
    })
  }
  function closePrompt (value) {
    var m = $('ntPromptModal')
    if (m) { m.classList.remove('rd-open'); m.setAttribute('aria-hidden', 'true') }
    var r = promptResolve; promptResolve = null
    if (r) r(value == null ? null : value)
  }

  // ---- Misc UI -------------------------------------------------------------
  function fmtDate (iso) { if (!iso) return ''; var d = new Date(iso); if (isNaN(d)) return ''; var now = new Date(); var sameDay = d.toDateString() === now.toDateString(); return sameDay ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], d.getFullYear() === now.getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' }) }
  function errState (m) { return '<div class="rd-empty is-error"><span class="rd-empty-icon">' + ico('<circle cx="12" cy="12" r="8.5"/><path d="M12 8v4.5M12 16h.01"/>') + '</span><p class="rd-empty-text">' + esc(m) + '</p></div>' }
  function emptyEditor () {
    var copy = S.view === 'trash' ? ['Nothing selected', 'Open a note in the trash to restore it or delete it forever.']
      : S.notes.length ? ['Select a note', 'Pick a note from the list or start a new one.']
      : S.view === 'all' ? ['Write your first note', 'Notes and canvases are end-to-end encrypted, so only you can read them.']
      : ['Start a note here', S.view === 'unfiled' ? 'Notes you create here stay outside any notebook.' : 'Notes you create here go into this notebook.']
    return '<div class="rd-empty nt-empty-editor"><span class="rd-empty-icon">' + ico(NI.doc) + '</span><h3 class="rd-empty-title">' + copy[0] + '</h3>' +
      '<p class="rd-empty-text">' + copy[1] + '</p>' + (S.view === 'trash' ? '</div>' :
      '<div class="nt-empty-actions"><button type="button" class="rd-btn rd-btn-primary" data-new="document">' + ico('<path d="M12 5.5v13M5.5 12h13"/>') + 'New note</button>' +
      '<button type="button" class="rd-btn rd-btn-ghost" data-new="canvas">' + ico(NI.canvas) + 'New canvas</button></div></div>')
  }

  function showLock (on) {
    var lb = $('ntLock'); if (!lb) return
    lb.hidden = !on
    $('ntPanes') && ($('ntPanes').style.display = on ? 'none' : '')
  }
  async function unlockKeys (pw) {
    var kd = await apiGet('/api/keys')
    if (!kd.has_e2ee_keys) { toast('This account has no encryption keys', 'error'); return null }
    var wrap = pw, sk = null
    if (kd.split_key_version >= 1 && kd.auth_token_salt) { sk = await OneGyCrypto.deriveAuthAndWrappingKeys(pw, kd.auth_token_salt); wrap = sk.wrappingKey }
    // AUDIT FIX: only a failed unwrap means a wrong password; other failures throw.
    var res
    try { res = await OneGyCrypto.unlockUserKeys(wrap, { encryptedMasterKey: kd.encrypted_master_key, masterKeyNonce: kd.master_key_nonce, masterKeySalt: kd.master_key_salt, encryptedPrivateKey: kd.encrypted_private_key, privateKeyNonce: kd.private_key_nonce }) } catch (e) { return false }
    await OneGyCrypto.storeMasterKeyInSession(res.masterKey)
    if (res.privateKey && OneGyCrypto.storePrivateKeyInSession) { try { await OneGyCrypto.storePrivateKeyInSession(res.privateKey) } catch (e) {} }
    // Phones: offer a fingerprint, face or PIN for next time, while the password is at hand.
    if (sk && window.OneGyQuickUnlock) { try { await OneGyQuickUnlock.offer(document.querySelector('#ntLock .nt-lock-card'), { authToken: sk.authToken, masterKey: res.masterKey, username: kd.username }) } catch (e) {} }
    return true
  }

  // ---- Wiring --------------------------------------------------------------
  function wire () {
    listEl.addEventListener('click', function (e) {
      // A long-press already opened the menu; swallow the click it trails.
      if (lpFired) { lpFired = false; e.preventDefault(); e.stopPropagation(); return }
      // A second click on the button closes its menu (RdMenu already did, on mousedown).
      var newBtn = e.target.closest('#ntNewNote, #ntSwitch'); if (newBtn) { if (e.detail === 0 || !newMenuWasOpen) openNewMenu(newBtn, e.detail === 0); return } // detail 0 = keyboard: no mousedown ever resets the flag
      if (e.target.closest('#ntEmptyTrash')) { emptyTrash(); return }
      // Clicking the note that is already open just shows it: reloading it threw away the caret and scroll position.
      var it = e.target.closest('[data-note]'); if (it) { if (it.getAttribute('data-note') !== S.noteId || !S.editorReady) openNote(it.getAttribute('data-note')); showEditorMobile(); return }
    })
    // Right-click: note card menu, or the create menu on empty list space.
    listEl.addEventListener('contextmenu', function (e) {
      if (!hasMenu()) return
      if (e.target.closest('#ntSearch') || e.target.closest('.nt-list-head')) return
      var it = e.target.closest('[data-note]')
      e.preventDefault()
      if (it) openNoteMenu(e.clientX, e.clientY, it.getAttribute('data-note'))
      else RdMenu.open(e.clientX, e.clientY, listMenu())
    })
    // Touch long-press stands in for right-click.
    bindLongPress(listEl, '[data-note]', function (x, y, card) { openNoteMenu(x, y, card.getAttribute('data-note')) })
    document.addEventListener('mousedown', function (e) { newMenuWasOpen = !!(headMenuBtn && e.target.closest && e.target.closest('#' + headMenuBtn) && document.querySelector('.rd-cmenu.is-open')) }, true)
    document.addEventListener('selectionchange', syncToolbar)
    // The picture frame goes when the selection moves off the picture.
    document.addEventListener('selectionchange', function () { if (imgFrame && !window.getSelection().containsNode(imgFrame.img)) frameImage(null) })
    // Ctrl/Cmd+S saves now instead of opening the browser's "save page" dialog.
    document.addEventListener('keydown', function (e) {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || String(e.key).toLowerCase() !== 's' || !S.noteId) return
      e.preventDefault(); saveNow()
    })
    // A phone can freeze or drop a background tab at any moment: do not leave an edit waiting on the autosave timer.
    document.addEventListener('visibilitychange', function () { if (document.hidden) saveNow() })
    // Phones: the browser/system back button returns from the editor to the list.
    window.addEventListener('popstate', function (e) { $('ntPanes') && $('ntPanes').classList.toggle('nt-show-editor', !!(e.state && e.state.ntEditor)) })
    listEl.addEventListener('input', function (e) { if (e.target.id === 'ntSearch') searchInput(e.target.value) })
    // The toolbar's menu buttons, in either note type: more formatting, insert, and the open note's own menu.
    editorEl.addEventListener('click', function (e) {
      var button = e.target.closest('[data-menu]'); if (!button || !hasMenu() || !S.noteId || !S.editorReady) return
      var rect = button.getBoundingClientRect(), kind = button.getAttribute('data-menu')
      S.menuX = rect.left; S.menuY = rect.bottom + 4
      if (kind === 'more') openNoteMenu(S.menuX, S.menuY, S.noteId, true)
      else RdMenu.open(S.menuX, S.menuY, kind === 'insert' ? insertMenu() : formatMenu())
    })
    window.addEventListener('hashchange', function () { var id = noteLinkId(location.href); if (!id) return; history.replaceState(history.state, '', location.pathname); openNoteLink(id) })
    document.addEventListener('click', function (e) { if (e.target.closest('#ntBackBtn')) hideEditorMobile() })
    // Notebook modal
    editorEl.addEventListener('click', function (e) { var nb = e.target.closest('[data-new]'); if (nb) createNote(nb.getAttribute('data-new')) })
    $('ntNbSave') && ($('ntNbSave').onclick = function () { var n = $('ntNbName').value.trim(); if (!n) return; closeNbModal(); createNotebook(n) })
    $('ntNbName') && $('ntNbName').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); $('ntNbSave').click() } })
    document.querySelectorAll('#ntNbModal [data-rd-modal-close]').forEach(function (b) { b.onclick = closeNbModal })
    // Prompt modal (rename)
    $('ntPromptSave') && ($('ntPromptSave').onclick = function () { closePrompt($('ntPromptInput').value) })
    $('ntPromptInput') && $('ntPromptInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); closePrompt(this.value) }
      else if (e.key === 'Escape') { e.preventDefault(); closePrompt(null) }
    })
    document.querySelectorAll('#ntPromptModal [data-rd-modal-close]').forEach(function (b) { b.onclick = function () { closePrompt(null) } })
    // Unlock
    $('ntUnlockForm') && $('ntUnlockForm').addEventListener('submit', async function (e) {
      e.preventDefault(); var pw = $('ntUnlockPw').value; if (!pw) return
      var btn = this.querySelector('button'); btn.disabled = true
      var ok = false, failMsg = 'INCORRECT PASSWORD'
      try { ok = await unlockKeys(pw) } catch (err) {
        console.error('[NOTES] Unlock failed:', err)
        failMsg = err instanceof TypeError ? 'COULD NOT REACH THE SERVER. TRY AGAIN' : 'COULD NOT UNLOCK ENCRYPTION KEYS. TRY AGAIN'
      }
      btn.disabled = false
      if (ok) unlocked(); else if (ok !== null) toast(failMsg, 'error')
    })
    function unlocked () { $('ntUnlockPw').value = ''; toast('Encryption keys unlocked', 'success'); loadAll() }
    if (window.OneGyQuickUnlock && $('ntUnlockForm') && !haveKeys()) OneGyQuickUnlock.mount($('ntUnlockForm'), unlocked)
    window.addEventListener('beforeunload', function (e) { if (S.dirty) { e.preventDefault(); e.returnValue = '' } })
  }
  var newMenuWasOpen = false, headMenuBtn = null  // the head button whose menu was opened last
  // The first keystroke filters at once; the rest of a burst waits for a 150 ms pause, so fast typing rebuilds the list
  // (and starts the body index) once instead of on every key.
  var searchTimer = null, searchPending = false
  function searchInput (value) {
    S.query = value
    if (searchTimer) { searchPending = true; clearTimeout(searchTimer) } else runSearch()
    searchTimer = setTimeout(function () { searchTimer = null; if (searchPending) { searchPending = false; runSearch() } }, 150)
  }
  function runSearch () { renderList(); if (S.query.trim().length > 1) indexBodies() }
  function saveNow () { if (!S.dirty || S.saveBlocked) return; if (S.canvas && S.canvas.flush) S.canvas.flush(); saveNote() }
  function bindLongPress (root, selector, open) {
    root.addEventListener('pointerdown', function (e) {
      lpFired = false
      if (e.pointerType === 'mouse') return
      var card = e.target.closest(selector); if (!card) return
      cancelLongPress()
      longPress = { x: e.clientX, y: e.clientY }
      longPress.timer = setTimeout(function () {
        if (!longPress) return
        lpFired = true
        open(longPress.x, longPress.y, card)
        longPress = null
      }, 500)
    })
    root.addEventListener('pointermove', function (e) {
      if (!longPress) return
      if (Math.abs(e.clientX - longPress.x) > 10 || Math.abs(e.clientY - longPress.y) > 10) cancelLongPress()
    })
    root.addEventListener('pointerup', cancelLongPress)
    root.addEventListener('pointercancel', cancelLongPress)
  }
  // One pane at a time on phones. Opening the editor adds a history entry there, so Back returns to the list.
  function showEditorMobile () {
    var panes = $('ntPanes'); if (!panes || panes.classList.contains('nt-show-editor')) return
    panes.classList.add('nt-show-editor')
    if (window.matchMedia('(max-width:720px)').matches) history.pushState({ ntEditor: true }, '')
  }
  function hideEditorMobile () {
    if (history.state && history.state.ntEditor) history.back()
    else if ($('ntPanes')) $('ntPanes').classList.remove('nt-show-editor')
  }
  function openNbModal () { var m = $('ntNbModal'); m.classList.add('rd-open'); m.setAttribute('aria-hidden', 'false'); $('ntNbName').value = ''; setTimeout(function () { $('ntNbName').focus() }, 30) }
  function closeNbModal () { var m = $('ntNbModal'); m.classList.remove('rd-open'); m.setAttribute('aria-hidden', 'true') }
  // Highlights carry their own ink (a yellow highlight under the dark theme's light text was unreadable). A copy of
  // inkOn/inkHighlights in notes-canvas.js, so a document needs no canvas engine for it: change both together.
  function inkOn (fill) {
    var value = String(fill || '').trim(), hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value), rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/i.exec(value)
    if (hex) rgb = (hex[1].length === 3 ? hex[1].replace(/./g, '$&$&') : hex[1]).match(/../g).map(function (part) { return parseInt(part, 16) })
    else if (rgb && !(rgb[4] != null && +rgb[4] === 0)) rgb = rgb.slice(1, 4).map(Number)
    else return ''
    var lum = rgb.map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) })
    return 0.2126 * lum[0] + 0.7152 * lum[1] + 0.0722 * lum[2] > 0.179 ? '#0f1720' : '#ffffff'
  }
  function inkHighlights (root) {
    var marks = root ? root.querySelectorAll('[style*="background"]') : []; if (!marks.length) return
    var base = getComputedStyle(root).color
    // Every read first, then the writes: alternating them recalculated styles once per mark. Same result as inner marks
    // first, since a mark's ink never changes the computed colour of a mark around or before it.
    var inks = Array.prototype.map.call(marks, function (node) { var style = getComputedStyle(node); return style.color === base && inkOn(style.backgroundColor) })
    inks.forEach(function (ink, i) { if (ink) marks[i].style.color = ink })
  }
  function destroyCanvas () { if (S.canvas) { try { S.canvas.destroy() } catch (e) {} S.canvas = null } }

  // ---- Mock hook (headless screenshots) ------------------------------------
  window.__ntMock = function (data) {
    S.notebooks = (data.notebooks || []).map(function (n) { n._name = n.name; return n })
    S.notes = (data.notes || []).map(function (n) { n._title = n.title; return n })
    S.view = data.view || 'all'
    showLock(false); renderList()
    if (data.openNote) { var n = S.notes.filter(function (x) { return x.id === data.openNote })[0]; S.noteId = data.openNote; if (n) { renderList(); renderEditor(n._title, data.noteHtml || '', false) } }
    else editorEl.innerHTML = emptyEditor()
  }

  // ---- Boot ----------------------------------------------------------------
  function boot () {
    listEl = $('ntList'); editorEl = $('ntEditor')
    if (!listEl) return
    // The empty state waits for the first list load: its copy depends on whether there are notes.
    wire()
    if (!window.__NT_NO_AUTOLOAD__) loadAll()
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot()
})()
