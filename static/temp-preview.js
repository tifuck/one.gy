// ─── Temp-Upload Page: Download Toast + File Preview ─────────────────
// Provides in-page E2E download with progress toast and file preview
// (image, audio, text) for the temp-upload page, using the guest's
// passphrase from sessionStorage for E2E decryption.

;(function() {
  'use strict'

  // ─── Constants ────────────────────────────────────────────────────
  const EDITOR_MAX_SIZE = 5 * 1024 * 1024  // 5 MB
  const HIGHLIGHT_DEBOUNCE_MS = 80

  const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg']
  const TEXT_EXTS = ['txt', 'md', 'log', 'csv', 'json', 'xml', 'yaml', 'yml', 'py', 'js', 'html', 'css', 'sh', 'ini', 'cfg', 'conf', 'c', 'cpp', 'h', 'hpp', 'lua', 'rb', 'rs', 'go', 'java', 'ts', 'tsx', 'jsx', 'toml', 'bat', 'ps1', 'sql', 'r', 'swift', 'kt', 'php', 'pl', 'diff', 'makefile']
  const AUDIO_EXTS = ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac']
  const VIDEO_EXTS = ['mp4', 'webm', 'ogg', 'mov', 'm4v', 'mkv']
  const PDF_EXTS = ['pdf']

  const IMAGE_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml' }
  const AUDIO_MIME = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac' }
  const VIDEO_MIME = { mp4: 'video/mp4', webm: 'video/webm', ogg: 'video/ogg', mov: 'video/quicktime', m4v: 'video/x-m4v', mkv: 'video/x-matroska' }

  const _SVG_AUDIO = '<svg class="audio-note-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>'

  // ─── Passphrase Helper ────────────────────────────────────────────
  function _getPassphrase() {
    try { return sessionStorage.getItem('e2e_passphrase') } catch (e) { return null }
  }

  // ─── Master Key Helper ──────────────────────────────────────────
  // Check if the current user has master key available (logged-in E2EE user)
  function _hasMasterKey() {
    return typeof OneGyCrypto !== 'undefined' && OneGyCrypto.hasSessionKeys()
  }

  function getCSRFToken() {
    const input = document.getElementById('csrf_token')
    if (input && input.value) return input.value
    const meta = document.querySelector('meta[name="csrf-token"]')
    return meta ? meta.getAttribute('content') || '' : ''
  }

  // ─── Passphrase Prompt ────────────────────────────────────────────
  // If passphrase is missing from the per-file keychain, prompt the user via unified overlay.
  function _promptPassphrase(signal) {
    return new Promise((resolve) => {
      if (signal && signal.aborted) { resolve(null); return }
      // Build the unified E2EE prompt overlay dynamically
      var existing = document.getElementById('e2eePassphraseOverlay')
      if (existing) existing.remove()

      var overlay = document.createElement('div')
      overlay.id = 'e2eePassphraseOverlay'
      overlay.className = 'e2ee-prompt-overlay'
      overlay.setAttribute('role', 'dialog')
      overlay.setAttribute('aria-modal', 'true')
      overlay.setAttribute('aria-labelledby', 'e2eePassTitle')
      overlay.innerHTML =
        '<div class="e2ee-prompt-backdrop"></div>' +
        '<div class="e2ee-prompt-card">' +
          '<button type="button" class="e2ee-prompt-dismiss" id="e2eePassDismiss" title="Dismiss" aria-label="Dismiss">&times;</button>' +
          '<div class="e2ee-prompt-icon">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/><circle cx="12" cy="16" r="1"/></svg>' +
          '</div>' +
          '<div class="e2ee-prompt-divider"></div>' +
          '<div class="e2ee-prompt-title" id="e2eePassTitle">Passphrase required</div>' +
          '<div class="e2ee-prompt-desc">This browser does not hold the key for this file. Enter its passphrase to decrypt it.</div>' +
          '<div class="e2ee-prompt-form">' +
            '<div class="e2ee-prompt-input-wrap">' +
              '<input type="password" id="passphrasePromptInput" class="form-input e2ee-prompt-input" placeholder="Passphrase" autocomplete="off" aria-labelledby="e2eePassTitle">' +
            '</div>' +
            '<button type="button" id="e2eePassDecryptBtn" class="rd-btn rd-btn-primary e2ee-prompt-btn">' +
              '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 5-5 5 5 0 0 1 5 5v4"/></svg> ' +
              'Decrypt' +
            '</button>' +
          '</div>' +
        '</div>'
      document.body.appendChild(overlay)

      var input = document.getElementById('passphrasePromptInput')
      var okBtn = document.getElementById('e2eePassDecryptBtn')
      var dismissBtn = document.getElementById('e2eePassDismiss')

      var settled = false
      setTimeout(function() { if (!settled && input && input.isConnected) input.focus() }, 100)

      var finish = function(val) {
        if (settled) return
        settled = true
        cleanup()
        overlay.remove()
        resolve(val)
      }

      var handleOk = function() {
        var val = input ? input.value.trim() : ''
        finish(val || null)
      }

      var handleCancel = function() {
        finish(null)
      }

      var handleKeydown = function(e) {
        if (e.key === 'Enter') { e.preventDefault(); handleOk() }
        if (e.key === 'Escape') { e.preventDefault(); handleCancel() }
      }

      var cleanup = function() {
        okBtn.removeEventListener('click', handleOk)
        dismissBtn.removeEventListener('click', handleCancel)
        document.removeEventListener('keydown', handleKeydown)
        if (signal) signal.removeEventListener('abort', handleCancel)
      }

      okBtn.addEventListener('click', handleOk)
      dismissBtn.addEventListener('click', handleCancel)
      document.addEventListener('keydown', handleKeydown)
      if (signal) signal.addEventListener('abort', handleCancel, { once: true })
    })
  }

  // ─── Unified E2EE Key Unlock (master-key OR passphrase) ──────────
  // Resolves the file key ONCE per operation (download / preview / save) so a
  // passphrase is asked for at most once, and is verified by unwrapping the file
  // key before anything uses it. A stored keychain entry is never deleted here:
  // for guest uploads it can be the only copy of the secret, and an unwrap or
  // AES-GCM failure may just as well mean corrupt or tampered ciphertext.
  function _throwIfAborted(signal) {
    if (signal && signal.aborted) {
      var error = new Error('ABORTED')
      error.name = 'AbortError'
      throw error
    }
  }

  async function _unlockE2EEFile(fileId, signal) {
    _throwIfAborted(signal)
    var keyResp = await fetch('/f/' + fileId + '/key-info', signal ? { signal: signal } : undefined)
    if (!keyResp.ok) throw new Error('KEY FETCH FAILED')
    var keyInfo = await keyResp.json()
    _throwIfAborted(signal)
    if (!keyInfo.encrypted_file_key) throw new Error('FILE KEY NOT FOUND')

    if (keyInfo.file_key_salt) {
      // Passphrase-wrapped file key (guest upload): per-file keychain, then the
      // legacy sessionStorage slot, then ask the user.
      var stored = null
      if (fileId && typeof TempKeychain !== 'undefined') {
        try { stored = await TempKeychain.get(fileId) } catch (e) {}
      }
      var legacy = stored ? null : _getPassphrase()
      var passphrase = stored || legacy || await _promptPassphrase(signal)
      _throwIfAborted(signal)
      if (!passphrase) throw new Error('PASSPHRASE NOT AVAILABLE')
      var fileKey
      try {
        fileKey = await OneGyCrypto.unwrapFileKeyWithPassphrase(
          keyInfo.encrypted_file_key, keyInfo.file_key_nonce, keyInfo.file_key_salt, passphrase
        )
      } catch (e) {
        throw new Error(stored ? 'STORED PASSPHRASE DOES NOT UNLOCK THIS FILE' : 'WRONG PASSPHRASE')
      }
      _throwIfAborted(signal)
      if (!stored && fileId && typeof TempKeychain !== 'undefined') {
        TempKeychain.store(fileId, passphrase).catch(function() {})
      }
      if (legacy) {
        try { sessionStorage.removeItem('e2e_passphrase') } catch (e) {}
      }
      return { keyInfo: keyInfo, fileKey: fileKey, passphrase: passphrase, masterKey: null }
    }
    if (_hasMasterKey()) {
      // Master-key-wrapped file key (logged-in user)
      var masterKey = await OneGyCrypto.getMasterKeyFromSession()
      _throwIfAborted(signal)
      if (!masterKey) throw new Error('MASTER KEY NOT AVAILABLE')
      var masterFileKey = await OneGyCrypto.unwrapFileKeyWithMasterKey(keyInfo.encrypted_file_key, keyInfo.file_key_nonce, masterKey)
      _throwIfAborted(signal)
      return { keyInfo: keyInfo, fileKey: masterFileKey, passphrase: null, masterKey: masterKey }
    }
    throw new Error('ENCRYPTION KEYS NOT AVAILABLE \u2014 LOG IN AGAIN')
  }

  async function _decryptE2EEFile(fileId, encData, onProgress, signal, unlocked) {
    unlocked = unlocked || await _unlockE2EEFile(fileId, signal)
    var decrypted = await OneGyCrypto.decryptFileData(encData, unlocked.fileKey, onProgress, { transfer: true })
    _throwIfAborted(signal)
    return decrypted
  }

  // ─── Download Toast ───────────────────────────────────────────────
  let _dlToastTimer = null

  function _getDlToastEls() {
    return {
      toast: document.getElementById('downloadProgress'),
      title: document.getElementById('downloadProgressTitle'),
      close: document.getElementById('downloadProgressClose'),
      fill: document.getElementById('downloadProgressFill'),
      status: document.getElementById('downloadProgressStatus'),
      percent: document.getElementById('downloadProgressPercent'),
      speed: document.getElementById('downloadProgressSpeed')
    }
  }

  function _showDownloadToast(titleText) {
    if (_dlToastTimer) { clearTimeout(_dlToastTimer); _dlToastTimer = null }
    const t = _getDlToastEls()
    if (!t.toast) return t
    t.title.textContent = titleText
    t.status.textContent = 'Preparing…'
    t.percent.textContent = '0%'
    t.speed.textContent = '–'
    t.fill.style.width = '0%'
    t.toast.classList.remove('is-done', 'is-error')
    t.close.style.display = 'none'
    t.toast.style.display = 'block'
    return t
  }

  function _updateDownloadToast(t, status, pct, fileName, speed) {
    if (t.status) t.status.textContent = status
    if (t.fill) t.fill.style.width = Math.round(pct) + '%'
    if (t.percent) t.percent.textContent = Math.round(pct) + '%'
    if (fileName !== undefined && t.title) t.title.textContent = fileName
    if (speed !== undefined && t.speed) t.speed.textContent = speed
  }

  function _completeDownloadToast(t) {
    if (!t.toast) return
    t.title.textContent = 'Download complete'
    t.status.textContent = 'Complete'
    t.fill.style.width = '100%'
    t.toast.classList.add('is-done')
    t.percent.textContent = '100%'
    t.speed.textContent = 'Done'
    t.close.style.display = ''
    t.close.onclick = () => _hideDownloadToast(t)
    _dlToastTimer = setTimeout(() => _hideDownloadToast(t), 2500)
  }

  function _errorDownloadToast(t, msg) {
    if (!t.toast) return
    t.title.textContent = 'Download failed'
    t.status.textContent = msg || 'Failed'
    t.status.title = msg || ''
    t.percent.textContent = 'Error'
    t.speed.textContent = '–'
    t.fill.style.width = '100%'
    t.toast.classList.add('is-error')
    t.close.style.display = ''
    t.close.onclick = () => _hideDownloadToast(t)
    _dlToastTimer = setTimeout(() => _hideDownloadToast(t), 4000)
  }

  function _hideDownloadToast(t) {
    if (_dlToastTimer) { clearTimeout(_dlToastTimer); _dlToastTimer = null }
    if (!t.toast) return
    t.toast.style.display = 'none'
    t.fill.style.width = '0%'
    t.toast.classList.remove('is-done', 'is-error')
  }

  // ─── Blob Download Trigger ────────────────────────────────────────
  function _triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }

  // Decrypt the filename and thumbnail shown in the quick-share listing. The
  // server intentionally renders an encrypted filename placeholder; only this
  // browser has the passphrase needed to replace it with the real metadata.
  const _rowThumbUrls = []

  // A few rows at a time: one row is a key derivation, a name decrypt and a
  // thumbnail fetch, and one after another the names filled in row by row.
  const ROW_HYDRATE_POOL = 4

  async function _hydrateTempUploadRows() {
    if (typeof OneGyCrypto === 'undefined') return

    const rows = Array.from(document.querySelectorAll('.temp-browser-row[data-e2e="true"]'))
    let next = 0
    async function worker() {
      while (next < rows.length) await _hydrateTempUploadRow(rows[next++])
    }
    await Promise.all(Array.from({ length: Math.min(ROW_HYDRATE_POOL, rows.length) }, worker))
  }

  async function _hydrateTempUploadRow(row) {
    const fileId = row.dataset.fileId
    if (!fileId || !row.dataset.encryptedFileKey || !row.dataset.fileKeyNonce) return

    try {
      let fileKey = null
      if (row.dataset.fileKeySalt) {
        let passphrase = null
        if (typeof TempKeychain !== 'undefined') passphrase = await TempKeychain.get(fileId)
        if (!passphrase) passphrase = _getPassphrase()
        if (!passphrase) return
        fileKey = await OneGyCrypto.unwrapFileKeyWithPassphrase(
          row.dataset.encryptedFileKey,
          row.dataset.fileKeyNonce,
          row.dataset.fileKeySalt,
          passphrase
        )
      } else if (_hasMasterKey()) {
        const masterKey = await OneGyCrypto.getMasterKeyFromSession()
        if (masterKey) {
          fileKey = await OneGyCrypto.unwrapFileKeyWithMasterKey(
            row.dataset.encryptedFileKey,
            row.dataset.fileKeyNonce,
            masterKey
          )
        }
      }
      if (!fileKey) return

      if (row.dataset.encryptedName && row.dataset.nameNonce) {
        const realName = await OneGyCrypto.decryptFileName(
          row.dataset.encryptedName,
          row.dataset.nameNonce,
          fileKey
        )
        const dot = realName.lastIndexOf('.')
        const base = dot > 0 ? realName.slice(0, dot) : realName
        const suffix = dot > 0 ? realName.slice(dot) : ''
        const extension = suffix ? suffix.slice(1).toLowerCase() : ''
        const nameEl = row.querySelector('.file-name-text')
        if (nameEl) {
          nameEl.textContent = ''
          const baseEl = document.createElement('span')
          baseEl.className = 'file-name-base'
          baseEl.textContent = base
          nameEl.appendChild(baseEl)
          if (suffix) {
            const extEl = document.createElement('span')
            extEl.className = 'file-name-ext'
            extEl.textContent = suffix
            nameEl.appendChild(extEl)
          }
        }
        row.dataset.fileName = realName
        row.dataset.extension = extension
        row.dataset.previewable = [...IMAGE_EXTS, ...TEXT_EXTS, ...AUDIO_EXTS, ...VIDEO_EXTS, ...PDF_EXTS].includes(extension) ? 'true' : 'false'
        const deleteBtn = row.querySelector('.delete-temp-file-btn')
        if (deleteBtn) deleteBtn.dataset.filename = realName
        const downloadBtn = row.querySelector('.action-download')
        if (downloadBtn && !row.dataset.shortCode) {
          // AUDIT FIX F3: NEVER put the decrypted (plaintext) filename into a
          // server URL — /f/<id>/<name> sends the zero-knowledge name to
          // server access logs / proxies / Referer on middle-click, copy-link
          // or direct navigation. The filename path segment is optional
          // server-side (and ignored for file downloads); a normal click is
          // intercepted below by the delegated handler, which decrypts
          // client-side using row.dataset.fileName (DOM-only, never a URL).
          downloadBtn.href = '/f/' + encodeURIComponent(fileId)
        }
      }

      if (row.dataset.encThumbNonce) {
        const response = await fetch('/file/' + encodeURIComponent(fileId) + '/e2e-thumbnail')
        if (response.ok) {
          const decrypted = await OneGyCrypto.decryptThumbnail(
            await response.arrayBuffer(),
            row.dataset.encThumbNonce,
            fileKey
          )
          const url = URL.createObjectURL(new Blob([decrypted], { type: 'image/jpeg' }))
          _rowThumbUrls.push(url)
          const icon = row.querySelector('.file-icon-small')
          if (icon) {
            const img = new Image()
            img.className = 'file-thumbnail'
            img.alt = ''
            img.src = url
            icon.replaceWith(img)
          }
        }
      }
    } catch (e) {
      console.warn('[TEMP LIST] Could not decrypt listing metadata for ' + fileId, e)
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _hydrateTempUploadRows, { once: true })
  } else {
    _hydrateTempUploadRows()
  }
  window.addEventListener('pagehide', () => _rowThumbUrls.forEach(URL.revokeObjectURL), { once: true })

  // ─── E2EE Download (master-key OR passphrase) ──────────────────────
  async function _e2eeDownloadFile(fileId, fileName) {
    const t = _showDownloadToast('Downloading file')
    _updateDownloadToast(t, 'Loading key…', 2, fileName)

    try {
      if (typeof OneGyCrypto === 'undefined') {
        _errorDownloadToast(t, 'CRYPTO NOT AVAILABLE')
        return
      }

      // One unlock for the whole download: the filename and the file share it.
      const unlocked = await _unlockE2EEFile(fileId)
      const ki = unlocked.keyInfo
      if (ki.encrypted_name && ki.name_nonce) {
        try {
          const realName = await OneGyCrypto.decryptFileName(ki.encrypted_name, ki.name_nonce, unlocked.fileKey)
          if (realName) {
            fileName = realName
            _updateDownloadToast(t, 'Loading key…', 2, fileName)
          }
        } catch (e) { /* non-critical */ }
      }

      _updateDownloadToast(t, 'Downloading…', 5, fileName, '–')

      // Fetch encrypted file with XHR for download progress
      const encData = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open('GET', '/f/' + fileId + '/encrypted', true)
        xhr.responseType = 'arraybuffer'
        let lastTime = Date.now(), lastLoaded = 0
        xhr.onprogress = (e) => {
          if (e.lengthComputable) {
            const dlPct = Math.round(5 + (e.loaded / e.total) * 55)
            const now = Date.now()
            const dt = (now - lastTime) / 1000
            let speedText = '–'
            if (dt > 0.2) {
              const bytesPerSec = (e.loaded - lastLoaded) / dt
              speedText = bytesPerSec >= 1048576
                ? (bytesPerSec / 1048576).toFixed(1) + ' MB/s'
                : Math.round(bytesPerSec / 1024) + ' KB/s'
              lastTime = now
              lastLoaded = e.loaded
            }
            const mb = (e.loaded / 1048576).toFixed(1)
            const totalMb = (e.total / 1048576).toFixed(1)
            _updateDownloadToast(t, mb + ' / ' + totalMb + ' MB', dlPct, undefined, speedText)
          }
        }
        xhr.onload = () => {
          if (xhr.status === 200) resolve(xhr.response)
          else reject(new Error('HTTP ' + xhr.status))
        }
        xhr.onerror = () => reject(new Error('NETWORK ERROR'))
        xhr.send()
      })

      _updateDownloadToast(t, 'Decrypting…', 62, undefined, '–')

      const decrypted = await _decryptE2EEFile(fileId, encData, (pct) => {
        const totalPct = Math.round(62 + (pct / 100) * 36)
        _updateDownloadToast(t, 'Decrypting ' + pct + '%', totalPct)
      }, undefined, unlocked)

      _updateDownloadToast(t, 'Saving…', 99)
      const blob = new Blob([decrypted], { type: 'application/octet-stream' })
      _triggerBlobDownload(blob, fileName)

      _completeDownloadToast(t)
    } catch (err) {
      console.error('[TEMP E2EE DOWNLOAD]', err)
      _errorDownloadToast(t, err.message || 'DECRYPTION FAILED')
    }
  }

  // ─── Preview: Open / Close ────────────────────────────────────────
  let _activeEditor = null
  let _previewBlobUrls = []  // Track blob URLs for cleanup
  let _previewGeneration = 0
  let _previewAbort = null
  let _previewDocListeners = []  // document-level listeners owned by the open preview
  const previewModal = document.getElementById('previewModal')
  // E2EE previews are decrypted in memory; refuse anything bigger than this.
  const PREVIEW_MAX_SIZE = 512 * 1024 * 1024

  function _isPreviewCurrent(generation) {
    return generation === _previewGeneration && previewModal && previewModal.classList.contains('preview-visible')
  }

  function _clearPreviewBlobUrls() {
    _previewBlobUrls.forEach(u => URL.revokeObjectURL(u))
    _previewBlobUrls = []
  }

  function _onDocument(type, fn) {
    document.addEventListener(type, fn)
    _previewDocListeners.push([type, fn])
  }

  function _clearPreviewDocListeners() {
    _previewDocListeners.forEach(([type, fn]) => document.removeEventListener(type, fn))
    _previewDocListeners = []
  }

  function _beginPreviewWork() {
    _previewGeneration++
    if (_previewAbort) _previewAbort.abort()
    _previewAbort = new AbortController()
    _activeEditor = null
    _clearPreviewBlobUrls()
    _clearPreviewDocListeners()
    return { generation: _previewGeneration, signal: _previewAbort.signal }
  }

  function _cancelPreviewWork() {
    _previewGeneration++
    if (_previewAbort) _previewAbort.abort()
    _previewAbort = null
  }

  /* ── Custom Video Player ── */
  function _attachCustomVideoPlayer(video, previewBody) {
    video.removeAttribute('controls')
    const wrap = document.createElement('div')
    wrap.className = 'preview-video-wrap'
    video.parentNode.insertBefore(wrap, video)
    wrap.appendChild(video)

    const SVG_PLAY = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>'
    const SVG_PAUSE = '<svg viewBox="0 0 24 24"><path d="M6 19h4V5H6zm8-14v14h4V5z"/></svg>'
    const SVG_VOL = '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>'
    const SVG_MUTE = '<svg viewBox="0 0 24 24"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>'
    const SVG_FS = '<svg viewBox="0 0 24 24"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>'
    const SVG_FS_EXIT = '<svg viewBox="0 0 24 24"><path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>'

    const overlay = document.createElement('div')
    overlay.className = 'pvp-play-overlay'
    overlay.innerHTML = SVG_PLAY
    wrap.appendChild(overlay)
    let _overlayTimer = null
    function flashOverlay(playing) {
      overlay.innerHTML = playing ? SVG_PLAY : SVG_PAUSE
      overlay.classList.add('pvp-flash')
      clearTimeout(_overlayTimer)
      _overlayTimer = setTimeout(() => overlay.classList.remove('pvp-flash'), 400)
    }

    const controls = document.createElement('div')
    controls.className = 'pvp-controls'
    controls.innerHTML = `
      <button class="pvp-btn pvp-play-btn" title="PLAY/PAUSE">${SVG_PLAY}</button>
      <div class="pvp-seek-wrap">
        <div class="pvp-seek-track"><div class="pvp-seek-buffer"></div><div class="pvp-seek-fill"></div></div>
        <div class="pvp-seek-thumb"></div>
      </div>
      <span class="pvp-time">0:00 / 0:00</span>
      <div class="pvp-speed-wrap">
        <button class="pvp-speed-btn" title="PLAYBACK SPEED">1\u00d7</button>
        <div class="pvp-speed-menu"></div>
      </div>
      <div class="pvp-vol-wrap">
        <button class="pvp-btn pvp-vol-btn" title="MUTE/UNMUTE">${SVG_VOL}</button>
        <div class="pvp-vol-slider-wrap"><div class="pvp-vol-track"><div class="pvp-vol-fill"></div></div></div>
      </div>
      <button class="pvp-btn pvp-fs-btn" title="FULLSCREEN">${SVG_FS}</button>
    `
    wrap.appendChild(controls)

    const playBtn = controls.querySelector('.pvp-play-btn')
    const seekWrap = controls.querySelector('.pvp-seek-wrap')
    const seekFill = controls.querySelector('.pvp-seek-fill')
    const seekBuffer = controls.querySelector('.pvp-seek-buffer')
    const seekThumb = controls.querySelector('.pvp-seek-thumb')
    const timeLabel = controls.querySelector('.pvp-time')
    const speedBtn = controls.querySelector('.pvp-speed-btn')
    const speedMenu = controls.querySelector('.pvp-speed-menu')
    const volBtn = controls.querySelector('.pvp-vol-btn')
    const volTrack = controls.querySelector('.pvp-vol-track')
    const volFill = controls.querySelector('.pvp-vol-fill')
    const fsBtn = controls.querySelector('.pvp-fs-btn')

    const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2]
    let _speedIdx = 2
    SPEEDS.forEach((spd, i) => {
      const opt = document.createElement('button')
      opt.className = 'pvp-speed-option' + (i === _speedIdx ? ' pvp-speed-option-active' : '')
      opt.textContent = spd + '\u00d7'
      opt.addEventListener('click', e => {
        e.stopPropagation()
        _speedIdx = i
        video.playbackRate = spd
        speedBtn.textContent = spd + '\u00d7'
        speedBtn.classList.toggle('pvp-speed-active', spd !== 1)
        speedMenu.querySelectorAll('.pvp-speed-option').forEach((el, j) => {
          el.classList.toggle('pvp-speed-option-active', j === i)
        })
        speedMenu.classList.remove('pvp-speed-menu-open')
      })
      speedMenu.appendChild(opt)
    })
    speedBtn.addEventListener('click', e => {
      e.stopPropagation()
      speedMenu.classList.toggle('pvp-speed-menu-open')
    })
    wrap.addEventListener('click', () => speedMenu.classList.remove('pvp-speed-menu-open'))
    wrap.addEventListener('touchstart', e => {
      if (!speedBtn.contains(e.target) && !speedMenu.contains(e.target)) {
        speedMenu.classList.remove('pvp-speed-menu-open')
      }
    }, { passive: true })

    function fmtTime(s) {
      if (!isFinite(s) || s < 0) s = 0
      const m = Math.floor(s / 60)
      const sec = Math.floor(s % 60)
      return m + ':' + (sec < 10 ? '0' : '') + sec
    }

    function togglePlay() { if (video.paused) video.play(); else video.pause() }
    playBtn.addEventListener('click', e => { e.stopPropagation(); togglePlay() })
    video.addEventListener('play', () => { playBtn.innerHTML = SVG_PAUSE })
    video.addEventListener('pause', () => { playBtn.innerHTML = SVG_PLAY })

    function updateSeek() {
      if (!video.duration) return
      const pct = (video.currentTime / video.duration) * 100
      seekFill.style.width = pct + '%'
      seekThumb.style.left = pct + '%'
      timeLabel.textContent = fmtTime(video.currentTime) + ' / ' + fmtTime(video.duration)
    }
    video.addEventListener('timeupdate', updateSeek)
    video.addEventListener('loadedmetadata', updateSeek)
    video.addEventListener('durationchange', updateSeek)

    function updateBuffer() {
      if (!video.duration || !video.buffered.length) return
      const end = video.buffered.end(video.buffered.length - 1)
      seekBuffer.style.width = (end / video.duration * 100) + '%'
    }
    video.addEventListener('progress', updateBuffer)

    let _seeking = false
    function seekTo(e) {
      const rect = seekWrap.getBoundingClientRect()
      let pct = (e.clientX - rect.left) / rect.width
      pct = Math.max(0, Math.min(1, pct))
      if (video.duration) video.currentTime = pct * video.duration
      seekFill.style.width = (pct * 100) + '%'
      seekThumb.style.left = (pct * 100) + '%'
    }
    seekWrap.addEventListener('mousedown', e => { e.stopPropagation(); _seeking = true; seekWrap.classList.add('pvp-seeking'); seekTo(e) })
    _onDocument('mousemove', e => { if (_seeking) seekTo(e) })
    _onDocument('mouseup', () => { if (_seeking) { _seeking = false; seekWrap.classList.remove('pvp-seeking') } })
    seekWrap.addEventListener('touchstart', e => { e.stopPropagation(); _seeking = true; seekWrap.classList.add('pvp-seeking'); seekTo(e.touches[0]) }, { passive: true })
    seekWrap.addEventListener('touchmove', e => { if (_seeking) seekTo(e.touches[0]) }, { passive: true })
    seekWrap.addEventListener('touchend', () => { _seeking = false; seekWrap.classList.remove('pvp-seeking') })

    // Perceptual volume curve with 15% linear baseline for audible low-end
    function pvpVolCurve(x) { return x <= 0 ? 0 : 0.15 * x + 0.85 * x * x }
    let _lastVol = 1       // stores perceptual position (pre-curve)
    let _volPos = 1         // current perceptual position
    volBtn.addEventListener('click', e => {
      e.stopPropagation()
      if (video.muted || video.volume === 0) { video.muted = false; _volPos = _lastVol || 0.5; video.volume = pvpVolCurve(_volPos) }
      else { _lastVol = _volPos; video.muted = true }
      updateVol()
    })
    function updateVol() {
      const v = video.muted ? 0 : _volPos
      volFill.style.width = (v * 100) + '%'
      volBtn.innerHTML = v === 0 ? SVG_MUTE : SVG_VOL
    }
    video.addEventListener('volumechange', updateVol)
    volTrack.addEventListener('click', e => {
      e.stopPropagation()
      const rect = volTrack.getBoundingClientRect()
      _volPos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
      video.volume = pvpVolCurve(_volPos); video.muted = _volPos === 0; updateVol()
    })

    fsBtn.addEventListener('click', e => {
      e.stopPropagation()
      if (document.fullscreenElement === wrap || document.webkitFullscreenElement === wrap) {
        (document.exitFullscreen || document.webkitExitFullscreen).call(document)
      } else {
        (wrap.requestFullscreen || wrap.webkitRequestFullscreen).call(wrap)
      }
    })
    function onFSChange() {
      const isFS = document.fullscreenElement === wrap || document.webkitFullscreenElement === wrap
      fsBtn.innerHTML = isFS ? SVG_FS_EXIT : SVG_FS
    }
    _onDocument('fullscreenchange', onFSChange)
    _onDocument('webkitfullscreenchange', onFSChange)

    video.addEventListener('click', e => { e.stopPropagation(); togglePlay(); flashOverlay(video.paused) })
    video.addEventListener('dblclick', e => {
      e.stopPropagation(); e.preventDefault()
      if (document.fullscreenElement === wrap || document.webkitFullscreenElement === wrap) {
        (document.exitFullscreen || document.webkitExitFullscreen).call(document)
      } else {
        (wrap.requestFullscreen || wrap.webkitRequestFullscreen).call(wrap)
      }
    })

    let _hideTimer = null
    function showControls() {
      controls.classList.remove('pvp-hidden')
      clearTimeout(_hideTimer)
      if (!video.paused) _hideTimer = setTimeout(() => controls.classList.add('pvp-hidden'), 3000)
    }
    wrap.addEventListener('mousemove', showControls)
    wrap.addEventListener('mouseenter', showControls)
    wrap.addEventListener('touchstart', showControls, { passive: true })
    video.addEventListener('play', () => { _hideTimer = setTimeout(() => controls.classList.add('pvp-hidden'), 3000) })
    video.addEventListener('pause', () => { clearTimeout(_hideTimer); controls.classList.remove('pvp-hidden') })
    controls.addEventListener('click', e => e.stopPropagation())
    controls.addEventListener('dblclick', e => e.stopPropagation())

    wrap.setAttribute('tabindex', '0')
    wrap.style.outline = 'none'
    wrap.addEventListener('keydown', e => {
      switch (e.key) {
        case ' ': case 'k': e.preventDefault(); togglePlay(); flashOverlay(video.paused); break
        case 'ArrowLeft': e.preventDefault(); video.currentTime = Math.max(0, video.currentTime - 5); break
        case 'ArrowRight': e.preventDefault(); video.currentTime = Math.min(video.duration || 0, video.currentTime + 5); break
        case 'ArrowUp': e.preventDefault(); _volPos = Math.min(1, _volPos + 0.1); video.volume = pvpVolCurve(_volPos); video.muted = false; updateVol(); break
        case 'ArrowDown': e.preventDefault(); _volPos = Math.max(0, _volPos - 0.1); video.volume = pvpVolCurve(_volPos); updateVol(); break
        case 'f': e.preventDefault()
          if (document.fullscreenElement === wrap || document.webkitFullscreenElement === wrap) (document.exitFullscreen || document.webkitExitFullscreen).call(document)
          else (wrap.requestFullscreen || wrap.webkitRequestFullscreen).call(wrap)
          break
        case 'm': e.preventDefault(); video.muted = !video.muted; updateVol(); break
      }
    })
    wrap.focus()
    return wrap
  }

  /* ── Image Zoom & Pan ── */
  function _attachImageZoom(img, generation) {
    const stage = document.getElementById('previewBody')
    const zoomBadge = document.getElementById('previewZoomBadge')
    let scale = 1, tx = 0, ty = 0
    const MIN_SCALE = 1, MAX_SCALE = 5
    let _baseOffsetX = 0, _baseOffsetY = 0, _offsetCached = false

    function isCurrent() { return _isPreviewCurrent(generation) && img.isConnected }

    function cacheOffset() {
      if (!isCurrent()) return
      if (_offsetCached) return
      const sRect = stage.getBoundingClientRect()
      const iRect = img.getBoundingClientRect()
      _baseOffsetX = iRect.left - sRect.left
      _baseOffsetY = iRect.top - sRect.top
      _offsetCached = true
    }

    function applyTransform() {
      if (!isCurrent()) return
      img.style.transform = scale <= 1.001 ? '' : `translate(${tx}px, ${ty}px) scale(${scale})`
      if (zoomBadge) {
        if (scale > 1.01) { zoomBadge.textContent = scale.toFixed(1) + '\u00d7'; zoomBadge.classList.add('visible') }
        else { zoomBadge.classList.remove('visible') }
      }
      if (scale > 1.01) { img.classList.add('pv-zoomed'); stage.classList.add('pv-zoom-active') }
      else { img.classList.remove('pv-zoomed', 'pv-dragging'); stage.classList.remove('pv-zoom-active') }
    }

    function clampPan() {
      const sW = stage.clientWidth, sH = stage.clientHeight
      const iW = img.offsetWidth * scale, iH = img.offsetHeight * scale
      if (iW <= sW) { tx = (sW - iW) / 2 - _baseOffsetX }
      else { tx = Math.max(sW - iW - _baseOffsetX, Math.min(-_baseOffsetX, tx)) }
      if (iH <= sH) { ty = (sH - iH) / 2 - _baseOffsetY }
      else { ty = Math.max(sH - iH - _baseOffsetY, Math.min(-_baseOffsetY, ty)) }
    }

    function screenToImage(clientX, clientY) {
      const sRect = stage.getBoundingClientRect()
      const ix = (clientX - sRect.left - _baseOffsetX - tx) / scale
      const iy = (clientY - sRect.top - _baseOffsetY - ty) / scale
      return { ix, iy }
    }

    function zoomAt(clientX, clientY, newScale) {
      if (!isCurrent()) return
      cacheOffset()
      const prev = scale
      newScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, newScale))
      if (Math.abs(newScale - prev) < 0.001) return
      const { ix, iy } = screenToImage(clientX, clientY)
      scale = newScale
      const sRect = stage.getBoundingClientRect()
      tx = (clientX - sRect.left) - _baseOffsetX - ix * scale
      ty = (clientY - sRect.top) - _baseOffsetY - iy * scale
      clampPan()
      applyTransform()
    }

    function resetZoom() {
      if (!isCurrent()) return
      scale = 1; tx = 0; ty = 0
      img.style.transform = ''
      img.classList.remove('pv-zoomed', 'pv-dragging')
      stage.classList.remove('pv-zoom-active')
      if (zoomBadge) zoomBadge.classList.remove('visible')
      _offsetCached = false
    }

    img.addEventListener('wheel', e => {
      if (!isCurrent()) return
      e.preventDefault(); cacheOffset()
      zoomAt(e.clientX, e.clientY, scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15))
    }, { passive: false })

    img.addEventListener('dblclick', e => {
      if (!isCurrent()) return
      e.preventDefault(); e.stopPropagation()
      if (scale > 1.05) resetZoom()
      else zoomAt(e.clientX, e.clientY, 2.5)
    })

    let _dragging = false, _dragStartX = 0, _dragStartY = 0, _dragTxStart = 0, _dragTyStart = 0
    img.addEventListener('mousedown', e => {
      if (!isCurrent() || scale <= 1.01) return
      e.preventDefault(); _dragging = true
      _dragStartX = e.clientX; _dragStartY = e.clientY
      _dragTxStart = tx; _dragTyStart = ty
      img.classList.add('pv-dragging')
    })
    _onDocument('mousemove', e => {
      if (!isCurrent() || !_dragging) return
      tx = _dragTxStart + (e.clientX - _dragStartX)
      ty = _dragTyStart + (e.clientY - _dragStartY)
      clampPan(); applyTransform()
    })
    _onDocument('mouseup', () => { if (isCurrent() && _dragging) { _dragging = false; img.classList.remove('pv-dragging') } })

    let _touches = [], _pinchStartDist = 0, _pinchStartScale = 1
    let _touchDragging = false, _tdStartX = 0, _tdStartY = 0, _tdTxStart = 0, _tdTyStart = 0
    function touchDist(t1, t2) { return Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY) }

    img.addEventListener('touchstart', e => {
      if (!isCurrent()) return
      _touches = Array.from(e.touches)
      if (_touches.length === 2) { e.preventDefault(); _pinchStartDist = touchDist(_touches[0], _touches[1]); _pinchStartScale = scale }
      else if (_touches.length === 1 && scale > 1.01) {
        _touchDragging = true; _tdStartX = _touches[0].clientX; _tdStartY = _touches[0].clientY; _tdTxStart = tx; _tdTyStart = ty
        img.classList.add('pv-dragging')
      }
    }, { passive: false })

    img.addEventListener('touchmove', e => {
      if (!isCurrent()) return
      _touches = Array.from(e.touches)
      if (_touches.length === 2) {
        e.preventDefault()
        const dist = touchDist(_touches[0], _touches[1])
        const midX = (_touches[0].clientX + _touches[1].clientX) / 2
        const midY = (_touches[0].clientY + _touches[1].clientY) / 2
        zoomAt(midX, midY, _pinchStartScale * (dist / _pinchStartDist))
      } else if (_touches.length === 1 && _touchDragging) {
        e.preventDefault()
        tx = _tdTxStart + (_touches[0].clientX - _tdStartX)
        ty = _tdTyStart + (_touches[0].clientY - _tdStartY)
        clampPan(); applyTransform()
      }
    }, { passive: false })

    img.addEventListener('touchend', e => {
      if (!isCurrent()) return
      _touches = Array.from(e.touches)
      _touchDragging = false; img.classList.remove('pv-dragging')
      if (e.changedTouches.length === 1 && _touches.length === 0) {
        const now = Date.now()
        if (img._lastTap && now - img._lastTap < 300) {
          e.preventDefault()
          const t = e.changedTouches[0]
          if (scale > 1.05) resetZoom()
          else zoomAt(t.clientX, t.clientY, 2.5)
          img._lastTap = 0
        } else { img._lastTap = now }
      }
    })

    img.addEventListener('click', e => { if (isCurrent() && scale > 1.01) e.stopPropagation() })
    return { resetZoom }
  }

  function openPreview() {
    if (!previewModal) return
    previewModal.classList.remove('preview-hiding')
    previewModal.classList.add('preview-visible')
    window._previewScrollY = window.scrollY
    document.documentElement.classList.add('preview-scroll-lock')
    document.documentElement.style.top = `-${window._previewScrollY}px`
    history.pushState({ preview: true }, '')
  }

  function _closePreviewInternal() {
    if (!previewModal || !previewModal.classList.contains('preview-visible')) return
    _cancelPreviewWork()
    const video = previewModal.querySelector('video')
    const audio = previewModal.querySelector('audio')
    if (video) video.pause()
    if (audio) audio.pause()
    const downloadBtn = document.getElementById('previewDownloadBtn')
    if (downloadBtn) downloadBtn.style.display = ''
    _activeEditor = null
    // Reset zoom state
    const zoomBadge = document.getElementById('previewZoomBadge')
    if (zoomBadge) zoomBadge.classList.remove('visible')
    const stage = document.getElementById('previewBody')
    if (stage) stage.classList.remove('pv-zoom-active')
    // Revoke blob URLs from previous preview to free memory
    _clearPreviewBlobUrls()
    _clearPreviewDocListeners()
    document.documentElement.classList.remove('preview-scroll-lock')
    document.documentElement.style.top = ''
    window.scrollTo(0, window._previewScrollY || 0)
    // preview.css has no closing animation, so waiting for animationend would
    // leave the modal open forever.
    previewModal.classList.remove('preview-visible', 'preview-hiding')
  }

  function closePreview() {
    if (!previewModal || !previewModal.classList.contains('preview-visible')) return
    if (_activeEditor && _activeEditor.isModified()) {
      if (!confirm('YOU HAVE UNSAVED CHANGES. CLOSE WITHOUT SAVING?')) return
    }
    _closePreviewInternal()
    if (history.state && history.state.preview) {
      history.back()
    }
  }

  window.addEventListener('beforeunload', function(e) {
    if (_activeEditor && _activeEditor.isModified()) { e.preventDefault(); e.returnValue = '' }
  })

  // Handle back button closing preview — with the same unsaved-edits guard as
  // the close button (re-push the entry if the user keeps editing).
  window.addEventListener('popstate', function(e) {
    if (!previewModal || !previewModal.classList.contains('preview-visible')) return
    if (_activeEditor && _activeEditor.isModified() && !confirm('YOU HAVE UNSAVED CHANGES. CLOSE WITHOUT SAVING?')) {
      history.pushState({ preview: true }, '')
      return
    }
    _closePreviewInternal()
  })

  // Close button
  document.getElementById('closePreviewModal')?.addEventListener('click', () => {
    closePreview()
  })

  // Click on backdrop / empty stage area / bar gradient closes preview
  if (previewModal) {
    previewModal.addEventListener('click', (e) => {
      if (e.target.closest('.preview-bar-download')) return
      if (e.target === previewModal || e.target.id === 'previewBody'
          || e.target.closest('.preview-bar')) closePreview()
    })
  }

  // Escape key closes preview
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && previewModal && previewModal.classList.contains('preview-visible')) {
      e.preventDefault()
      closePreview()
    }
  })

  // ─── Preview Helpers ──────────────────────────────────────────────
  function _splitNameExt(filename) {
    if (!filename || !filename.includes('.')) return { base: filename || '', ext: '' }
    const parts = filename.split('.')
    const compoundPrefixes = new Set(['tar'])
    if (parts.length >= 3 && compoundPrefixes.has(parts[parts.length - 2].toLowerCase())) {
      const ext = '.' + parts[parts.length - 2] + '.' + parts[parts.length - 1]
      const base = filename.substring(0, filename.length - ext.length)
      return { base, ext }
    }
    const lastDot = filename.lastIndexOf('.')
    return { base: filename.substring(0, lastDot), ext: filename.substring(lastDot) }
  }

  function _esc(s) {
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
  }

  function _setPreviewFileName(el, fileName) {
    const pp = _splitNameExt(fileName)
    if (pp.ext) {
      el.innerHTML = '<span class="file-name-base">' + _esc(pp.base) + '</span><span class="file-name-ext">' + _esc(pp.ext) + '</span>'
    } else {
      el.textContent = fileName
    }
  }

  function getHighlightLanguage(ext) {
    const map = {
      py: 'python', js: 'javascript', ts: 'typescript', tsx: 'typescript', jsx: 'javascript',
      json: 'json', xml: 'xml', html: 'xml', css: 'css', yaml: 'yaml', yml: 'yaml',
      sh: 'bash', bash: 'bash', c: 'c', cpp: 'cpp', h: 'c', hpp: 'cpp',
      lua: 'lua', rb: 'ruby', rs: 'rust', go: 'go', java: 'java',
      kt: 'kotlin', swift: 'swift', php: 'php', pl: 'perl', r: 'r',
      sql: 'sql', md: 'markdown', diff: 'diff', makefile: 'makefile',
      toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini',
      bat: 'dos', ps1: 'powershell', csv: 'plaintext', log: 'plaintext', txt: 'plaintext'
    }
    return map[ext] || 'plaintext'
  }

  function getLanguageDisplayName(ext) {
    const map = {
      py: 'PYTHON', js: 'JAVASCRIPT', ts: 'TYPESCRIPT', tsx: 'TSX', jsx: 'JSX',
      json: 'JSON', xml: 'XML', html: 'HTML', css: 'CSS', yaml: 'YAML', yml: 'YAML',
      sh: 'BASH', bash: 'BASH', c: 'C', cpp: 'C++', h: 'C HEADER', hpp: 'C++ HEADER',
      lua: 'LUA', rb: 'RUBY', rs: 'RUST', go: 'GO', java: 'JAVA',
      kt: 'KOTLIN', swift: 'SWIFT', php: 'PHP', pl: 'PERL', r: 'R',
      sql: 'SQL', md: 'MARKDOWN', diff: 'DIFF', makefile: 'MAKEFILE',
      toml: 'TOML', ini: 'INI', cfg: 'CONFIG', conf: 'CONFIG',
      bat: 'BATCH', ps1: 'POWERSHELL', csv: 'CSV', log: 'LOG', txt: 'TEXT'
    }
    return map[ext] || ext.toUpperCase()
  }

  function formatFileSize(bytes) {
    if (bytes < 1024) return bytes + ' B'
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB'
    return (bytes / 1048576).toFixed(2) + ' MB'
  }

  // ─── Text encoding detection (same logic as preview.js) ──
  // Windows writes many text files (BitLocker keys, Notepad "Unicode") as
  // UTF-16 with a BOM. Hard-coded UTF-8 decoding renders those as garbage
  // (BOM -> replacement chars, NUL "boxes" between characters) even though
  // the stored bytes are pristine. Detect and decode properly; saves
  // re-encode with the SAME encoding + BOM so a round trip never silently
  // converts the file's encoding.
  function decodeTextBytes(bytes) {
    const u8 = new Uint8Array(bytes)
    if (u8.length >= 2 && u8[0] === 0xFF && u8[1] === 0xFE) return decodeText(u8, 'utf-16le', true)
    if (u8.length >= 2 && u8[0] === 0xFE && u8[1] === 0xFF) return decodeText(u8, 'utf-16be', true)
    if (u8.length >= 3 && u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) return decodeText(u8, 'utf-8', true)
    if (u8.length >= 4) {
      const n = Math.min(u8.length - (u8.length % 2), 1024)
      let even = 0, odd = 0
      for (let i = 0; i + 1 < n; i += 2) { if (u8[i] === 0) even++; if (u8[i + 1] === 0) odd++ }
      const pairs = n / 2
      if (pairs > 0 && odd / pairs > 0.7 && even / pairs < 0.1) return decodeText(u8, 'utf-16le', false)
      if (pairs > 0 && even / pairs > 0.7 && odd / pairs < 0.1) return decodeText(u8, 'utf-16be', false)
    }
    return decodeText(u8, 'utf-8', false)
  }
  // Invalid text still displays, but `lossy` keeps it out of the editor: a
  // save would write U+FFFD over the original bytes.
  function decodeText(u8, enc, bom) {
    try { return { text: new TextDecoder(enc, { fatal: true }).decode(u8), enc: enc, bom } } catch (e) {}
    return { text: new TextDecoder(enc).decode(u8), enc: enc, bom, lossy: true }
  }
  // Save writes one EOL style, so pick the majority (ties -> LF).
  function detectEol(text) {
    const crlf = (text.match(/\r\n/g) || []).length
    const lf = (text.match(/\n/g) || []).length - crlf
    const cr = (text.match(/\r/g) || []).length - crlf
    if (crlf > lf && crlf > cr) return '\r\n'
    if (cr > lf && cr > crlf) return '\r'
    return '\n'
  }
  function encodeTextBytes(str, encInfo) {
    if (encInfo && encInfo.eol && encInfo.eol !== '\n') str = String(str).split('\n').join(encInfo.eol)
    const enc = encInfo && encInfo.enc
    if (enc === 'utf-16le' || enc === 'utf-16be') {
      const le = enc === 'utf-16le'
      const bom = encInfo.bom ? 2 : 0
      const out = new Uint8Array(bom + str.length * 2)
      if (bom) { out[0] = le ? 0xFF : 0xFE; out[1] = le ? 0xFE : 0xFF }
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i)
        out[bom + i * 2 + (le ? 0 : 1)] = c & 0xFF
        out[bom + i * 2 + (le ? 1 : 0)] = (c >> 8) & 0xFF
      }
      return out
    }
    const utf8 = new TextEncoder().encode(str)
    if (encInfo && encInfo.bom && enc === 'utf-8') {
      const withBom = new Uint8Array(3 + utf8.length)
      withBom[0] = 0xEF; withBom[1] = 0xBB; withBom[2] = 0xBF
      withBom.set(utf8, 3)
      return withBom
    }
    return utf8
  }

  // ─── Save File Content (non-E2E) ─────────────────────────────────
  async function saveFileContent(fileId, content, encInfo) {
    const encoded = encodeTextBytes(content, encInfo)
    const response = await fetch(`/file/${fileId}/save-content`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Requested-With': 'XMLHttpRequest',
        'X-CSRFToken': getCSRFToken(),
        'X-Expected-Content-Version': encInfo.contentVersion
      },
      body: encoded
    })
    const reply = await response.json()
    if (response.ok === false) return { success: false, error: reply.error || 'Save failed' }
    return reply
  }

  // ─── Save E2E File Content (re-encryption, master-key OR passphrase) ──
  async function saveE2EFileContent(fileId, content, fileName, encInfo) {
    if (typeof OneGyCrypto === 'undefined') {
      return { success: false, error: 'CRYPTO NOT AVAILABLE' }
    }

    // Unlock (and so verify) the CURRENT key before re-wrapping anything: an
    // unverified typed passphrase would re-encrypt the file under a secret no
    // existing share link holds.
    var unlocked
    try {
      unlocked = await _unlockE2EEFile(fileId)
    } catch (e) {
      return { success: false, error: (e && e.message) || 'ENCRYPTION KEYS NOT AVAILABLE' }
    }
    var keyInfo = unlocked.keyInfo
    // The freshly unlocked key may already describe a rename, not the name in the editor.
    if ((keyInfo.name_nonce || '') !== encInfo.nameNonce) return { success: false, error: 'FILE RENAMED. RELOAD BEFORE SAVING.' }
    var masterKey = unlocked.masterKey

    var plainBytes = encodeTextBytes(content, encInfo)
    var formData = new FormData()
    formData.append('expected_name_nonce', encInfo.nameNonce)
    var fileKey = null

    if (keyInfo.file_key_salt) {
      // Passphrase-wrapped: re-encrypt with passphrase
      var result = await OneGyCrypto.encryptFileForGuestUpload(plainBytes, unlocked.passphrase)
      formData.append('file', result.encryptedBlob)
      formData.append('encrypted_file_key', result.encryptedFileKey)
      formData.append('file_key_nonce', result.fileKeyNonce)
      formData.append('file_key_salt', result.fileKeySalt)
      fileKey = result.fileKey
    } else {
      // Master-key-wrapped: re-encrypt with master key
      var result = await OneGyCrypto.encryptFileForUpload(plainBytes, masterKey)
      formData.append('file', result.encryptedBlob)
      formData.append('encrypted_file_key', result.encryptedFileKey)
      formData.append('file_key_nonce', result.fileKeyNonce)
      fileKey = await OneGyCrypto.unwrapFileKeyWithMasterKey(result.encryptedFileKey, result.fileKeyNonce, masterKey)
    }

    if (keyInfo.encrypted_name && keyInfo.name_nonce) {
      var realName = fileName
      try {
        if (!realName || realName.indexOf('encrypted_') === 0) {
          realName = await OneGyCrypto.decryptFileName(keyInfo.encrypted_name, keyInfo.name_nonce, unlocked.fileKey)
        }
        if (!realName || realName.indexOf('encrypted_') === 0) return { success: false, error: 'FILENAME KEY NOT AVAILABLE' }
        var nameResult = await OneGyCrypto.encryptFileName(realName, fileKey)
        formData.append('encrypted_name', nameResult.encryptedName)
        formData.append('name_nonce', nameResult.nameNonce)
      } catch (nameErr) {
        console.error('[TEMP PREVIEW] Filename re-encryption failed:', nameErr)
        return { success: false, error: 'FILENAME ENCRYPTION FAILED' }
      }
    }

    // Same share-link rules as the Files editor (preview.js saveE2E): a
    // link-shared file gets its link wrap even when none was stored yet.
    if (masterKey) {
      try {
        var manageResp = await fetch('/file/' + fileId + '/manage-data', { headers: { 'X-Requested-With': 'XMLHttpRequest' } })
        if (!manageResp.ok) return { success: false, error: 'COULD NOT CHECK SHARE STATUS. NOT SAVING' }
        var manageData = await manageResp.json()
        var needFileLink = !!(manageData.has_file_link_key || keyInfo.link_encrypted_file_key ||
          (manageData.is_link_shared && !manageData.ancestor_share_token && !manageData.has_folder_link_key))
        var needFolderLink = !!(manageData.has_folder_link_key || manageData.ancestor_share_token || keyInfo.folder_link_encrypted_file_key)
        if (needFileLink) {
          var fileLinkInfo = await OneGyCrypto.deriveLinkSecret(masterKey, 'file', fileId)
          if (!fileLinkInfo || !fileLinkInfo.linkKey) return { success: false, error: 'COULD NOT DERIVE THE SHARE-LINK KEY. NOT SAVING' }
          var fileWrap = await OneGyCrypto.wrapFileKeyForLink(fileKey, fileLinkInfo.linkKey)
          formData.append('link_encrypted_file_key', fileWrap.encryptedFileKey)
          formData.append('link_file_key_nonce', fileWrap.nonce)
        }
        if (needFolderLink) {
          if (!manageData.ancestor_share_token) return { success: false, error: 'COULD NOT DERIVE THE FOLDER SHARE-LINK KEY. NOT SAVING' }
          var folderLinkInfo = await OneGyCrypto.deriveLinkSecret(masterKey, 'folder', manageData.ancestor_share_token)
          if (!folderLinkInfo || !folderLinkInfo.linkKey) return { success: false, error: 'COULD NOT DERIVE THE FOLDER SHARE-LINK KEY. NOT SAVING' }
          var folderWrap = await OneGyCrypto.wrapFileKeyForLink(fileKey, folderLinkInfo.linkKey)
          formData.append('folder_link_share_token', manageData.ancestor_share_token)
          formData.append('folder_link_encrypted_file_key', folderWrap.encryptedFileKey)
          formData.append('folder_link_file_key_nonce', folderWrap.nonce)
        }
      } catch (linkErr) {
        console.error('[TEMP PREVIEW] Link key re-wrap failed:', linkErr)
        return { success: false, error: 'LINK KEY ENCRYPTION FAILED' }
      }
    }

    formData.append('original_size', plainBytes.byteLength.toString())

    var response = await fetch('/file/' + fileId + '/save-content', {
      method: 'POST',
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        'X-CSRFToken': getCSRFToken(),
        'X-Expected-Content-Version': encInfo.contentVersion
      },
      body: formData
    })
    const reply = await response.json()
    if (!response.ok) return { success: false, error: reply.error || 'Save failed' }
    if (reply.success === true && reply.content_version === Number(encInfo.contentVersion) + 1) {
      if (nameResult) encInfo.nameNonce = nameResult.nameNonce
      const row = document.querySelector(`.temp-browser-row[data-file-id="${fileId}"]`)
      if (row) {
        row.dataset.encryptedFileKey = result.encryptedFileKey
        row.dataset.fileKeyNonce = result.fileKeyNonce
        if (result.fileKeySalt) row.dataset.fileKeySalt = result.fileKeySalt
        if (nameResult) {
          row.dataset.fileName = realName
          row.dataset.encryptedName = nameResult.encryptedName
          row.dataset.nameNonce = nameResult.nameNonce
        }
      }
    }
    return reply
  }

  // ─── Text Editor ──────────────────────────────────────────────────
  function buildTextEditor(text, extension, fileId, isE2E, fileName, encInfo, generation) {
    // The contenteditable editor only round-trips '\n'; encodeTextBytes() puts
    // the file's own line endings (encInfo.eol) back on save.
    text = text.replace(/\r\n?/g, '\n')
    const els = _buildTextEditorDom(text, getLanguageDisplayName(extension))
    const ed = {
      els,
      lang: getHighlightLanguage(extension),
      fileId, isE2E, fileName, encInfo, generation,
      highlightTimer: null,
      isHighlighting: false,
      // Modified state
      isModified: false,
      editRevision: 0,
      savedRevision: 0,
      saving: false,
      lineNumRaf: 0,
      markModTimer: 0,
      editor: null
    }

    const editor = {
      container: els.container,
      codeEl: els.codeEl,
      getEditorText: () => _editorText(els.codeEl),
      isModified: () => ed.saving || ed.editRevision !== ed.savedRevision,
      _originalText: text
    }
    ed.editor = editor

    _bindTextEditorKeys(ed)
    _bindTextEditorInput(ed)
    els.saveBtn.addEventListener('click', () => _saveTextEditor(ed))

    // Initial render
    _highlightTextEditor(ed)
    _updateEditorLineNumbers(ed)
    _updateEditorCursorInfo(ed)

    _activeEditor = editor

    return els.container
  }

  function _el(tag, className, textContent) {
    const el = document.createElement(tag)
    if (className) el.className = className
    if (textContent !== undefined) el.textContent = textContent
    return el
  }

  function _buildTextEditorDom(text, langName) {
    const els = {}
    els.container = _el('div', 'preview-editor-container')

    const toolbar = _el('div', 'preview-editor-toolbar')
    els.status = _el('span', 'preview-editor-status')
    els.status.appendChild(_el('span', 'preview-editor-status-dot'))
    els.statusText = _el('span', '', 'Ready')
    els.status.appendChild(els.statusText)
    els.saveBtn = _el('button', 'preview-editor-save', 'Save')
    els.saveBtn.type = 'button'
    toolbar.appendChild(_el('span', 'preview-editor-lang', langName))
    toolbar.appendChild(els.status)
    toolbar.appendChild(els.saveBtn)

    const wrapper = _el('div', 'preview-editor-wrapper')
    els.gutter = _el('div', 'preview-editor-gutter')
    els.gutterInner = _el('div', 'preview-editor-gutter-inner')
    els.gutter.appendChild(els.gutterInner)
    els.scrollArea = _el('div', 'preview-editor-scroll')
    const codeWrap = _el('pre', 'preview-editor-code-pre')
    els.codeEl = _buildEditorCodeEl(text)
    codeWrap.appendChild(els.codeEl)
    els.textarea = _el('textarea', 'preview-editor-hidden-textarea')
    els.textarea.tabIndex = -1
    els.textarea.setAttribute('aria-hidden', 'true')
    els.textarea.value = text
    els.scrollArea.appendChild(codeWrap)
    els.scrollArea.appendChild(els.textarea)
    wrapper.appendChild(els.gutter)
    wrapper.appendChild(els.scrollArea)

    const footer = _el('div', 'preview-editor-footer')
    els.cursorInfo = _el('span', '', 'Ln 1, Col 1')
    els.sizeInfo = _el('span', '', formatFileSize(new TextEncoder().encode(text).byteLength))
    footer.appendChild(els.cursorInfo)
    footer.appendChild(_el('span', '', 'UTF-8'))
    footer.appendChild(els.sizeInfo)

    els.container.appendChild(toolbar)
    els.container.appendChild(wrapper)
    els.container.appendChild(footer)
    return els
  }

  function _buildEditorCodeEl(text) {
    const codeEl = _el('code', 'preview-editor-code hljs')
    codeEl.contentEditable = 'true'
    codeEl.spellcheck = false
    codeEl.setAttribute('autocorrect', 'off')
    codeEl.setAttribute('autocapitalize', 'off')
    codeEl.setAttribute('autocomplete', 'off')
    codeEl.setAttribute('data-gramm', 'false')
    // Trailing sentinel newline, as every highlight path writes it:
    // _editorText() strips exactly one, so without it the file's own final
    // newline would be dropped on the first highlight and saved that way.
    codeEl.textContent = text + '\n'
    return codeEl
  }

  // ---- Get text from contenteditable ----
  function _editorText(codeEl) {
    const text = codeEl.innerText
    return text.replace(/\n$/, '')
  }

  // ---- Highlighting ----
  function _setHighlightedHtml(el, html) {
    var template = document.createElement('template')
    template.innerHTML = String(html || '')
    function clean (node) {
      if (node.nodeType === Node.COMMENT_NODE) { node.remove(); return }
      if (node.nodeType !== Node.ELEMENT_NODE) return
      var tag = node.tagName.toLowerCase()
      if (tag !== 'span') {
        var parent = node.parentNode
        if (parent) { while (node.firstChild) parent.insertBefore(node.firstChild, node); node.remove() }
        return
      }
      Array.prototype.slice.call(node.attributes).forEach(function (attr) {
        var name = attr.name.toLowerCase()
        if (name === 'class') {
          var classes = attr.value.split(/\s+/).filter(function (c) { return /^hljs[-a-z0-9]*$/i.test(c) })
          if (classes.length) node.className = classes.join(' ')
          else node.removeAttribute('class')
        } else node.removeAttribute(attr.name)
      })
      Array.prototype.slice.call(node.childNodes).forEach(clean)
    }
    Array.prototype.slice.call(template.content.childNodes).forEach(clean)
    el.replaceChildren()
    el.appendChild(template.content)
    el.appendChild(document.createTextNode('\n'))
  }

  function _highlightTextEditor(ed) {
    if (ed.isHighlighting) return
    ed.isHighlighting = true
    const codeEl = ed.els.codeEl
    const savedSel = _saveEditorSelection(codeEl)
    const code = _editorText(codeEl)
    ed.els.textarea.value = code
    try {
      if (typeof hljs !== 'undefined' && ed.lang !== 'plaintext') {
        const result = hljs.highlight(code, { language: ed.lang, ignoreIllegals: true })
        _setHighlightedHtml(codeEl, result.value)
      } else {
        codeEl.textContent = code + '\n'
      }
    } catch (e) {
      codeEl.textContent = code + '\n'
    }
    _restoreEditorSelection(codeEl, savedSel)
    ed.isHighlighting = false
  }

  function _scheduleTextEditorHighlight(ed) {
    if (ed.highlightTimer) clearTimeout(ed.highlightTimer)
    ed.highlightTimer = setTimeout(() => _highlightTextEditor(ed), HIGHLIGHT_DEBOUNCE_MS)
  }

  // ---- Cursor save/restore ----
  function _saveEditorSelection(containerEl) {
    const sel = window.getSelection()
    if (!sel.rangeCount) return null
    const range = sel.getRangeAt(0)
    const preRange = document.createRange()
    preRange.selectNodeContents(containerEl)
    preRange.setEnd(range.startContainer, range.startOffset)
    const start = preRange.toString().length
    return { start, end: start + range.toString().length }
  }

  function _restoreEditorSelection(containerEl, savedSel) {
    if (!savedSel) return
    const sel = window.getSelection()
    const range = document.createRange()
    let charIndex = 0
    let foundStart = false
    let stop = false
    const nodeStack = [containerEl]
    let node, startNode, startOffset, endNode, endOffset

    while (!stop && (node = nodeStack.pop())) {
      if (node.nodeType === 3) {
        const nextCharIndex = charIndex + node.length
        if (!foundStart && savedSel.start >= charIndex && savedSel.start <= nextCharIndex) {
          startNode = node
          startOffset = savedSel.start - charIndex
          foundStart = true
        }
        if (foundStart && savedSel.end >= charIndex && savedSel.end <= nextCharIndex) {
          endNode = node
          endOffset = savedSel.end - charIndex
          stop = true
        }
        charIndex = nextCharIndex
      } else {
        let i = node.childNodes.length
        while (i--) nodeStack.push(node.childNodes[i])
      }
    }

    if (startNode) {
      try {
        range.setStart(startNode, startOffset)
        range.setEnd(endNode || startNode, endOffset !== undefined ? endOffset : startOffset)
        sel.removeAllRanges()
        sel.addRange(range)
      } catch (e) {
        range.selectNodeContents(containerEl)
        range.collapse(false)
        sel.removeAllRanges()
        sel.addRange(range)
      }
    }
  }

  function _editorCaretOffset(containerEl) {
    const sel = window.getSelection()
    if (!sel.rangeCount) return 0
    const range = sel.getRangeAt(0)
    const preRange = document.createRange()
    preRange.selectNodeContents(containerEl)
    preRange.setEnd(range.startContainer, range.startOffset)
    return preRange.toString().length
  }

  // ---- Line numbers / cursor info ----
  function _updateEditorLineNumbers(ed) {
    const text = _editorText(ed.els.codeEl)
    const lineCount = text.split('\n').length
    let nums = ''
    for (let i = 1; i <= lineCount; i++) {
      nums += i + '\n'
    }
    ed.els.gutterInner.textContent = nums
  }

  function _updateEditorCursorInfo(ed) {
    const pos = _editorCaretOffset(ed.els.codeEl)
    const text = _editorText(ed.els.codeEl)
    const textBefore = text.substring(0, pos)
    const line = textBefore.split('\n').length
    const col = pos - textBefore.lastIndexOf('\n')
    ed.els.cursorInfo.textContent = 'Ln ' + line + ', Col ' + col
  }

  // ---- Modified state ----
  function _setEditorStatus(els, text, modifier) {
    els.statusText.textContent = text
    els.status.className = 'preview-editor-status' + (modifier ? ' ' + modifier : '')
  }

  function _markTextEditorModified(ed) {
    const els = ed.els
    const current = _editorText(els.codeEl)
    els.textarea.value = current
    const nowModified = ed.editRevision !== ed.savedRevision
    if (nowModified !== ed.isModified) {
      ed.isModified = nowModified
      if (ed.isModified) {
        _setEditorStatus(els, 'Modified', 'modified')
        els.saveBtn.classList.add('active')
      } else {
        _setEditorStatus(els, 'Ready')
        els.saveBtn.classList.remove('active')
      }
    }
    els.sizeInfo.textContent = formatFileSize(new TextEncoder().encode(current).byteLength)
  }

  function _bindTextEditorKeys(ed) {
    const codeEl = ed.els.codeEl
    // ---- Tab key handling ----
    codeEl.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault()
        document.execCommand('insertText', false, '  ')
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault()
        _markTextEditorModified(ed)
        if (ed.isModified) ed.els.saveBtn.click()
      }
    })

    // Auto-indent on Enter
    codeEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const pos = _editorCaretOffset(codeEl)
        const text = _editorText(codeEl)
        const lineStart = text.lastIndexOf('\n', pos - 1) + 1
        const currentLine = text.substring(lineStart, pos)
        const indent = currentLine.match(/^(\s*)/)[1]
        if (indent) {
          e.preventDefault()
          document.execCommand('insertText', false, '\n' + indent)
        }
      }
    })

    // Paste handler
    codeEl.addEventListener('paste', (e) => {
      e.preventDefault()
      const text = (e.clipboardData || window.clipboardData).getData('text/plain')
      if (text) {
        document.execCommand('insertText', false, text)
      }
    })
  }

  function _bindTextEditorInput(ed) {
    const els = ed.els
    // Debounced editor helpers to avoid per-keystroke layout/encoding work
    els.codeEl.addEventListener('input', () => {
      ed.editRevision++
      _scheduleTextEditorHighlight(ed)
      if (!ed.lineNumRaf) {
        ed.lineNumRaf = requestAnimationFrame(() => { ed.lineNumRaf = 0; _updateEditorLineNumbers(ed) })
      }
      clearTimeout(ed.markModTimer)
      ed.markModTimer = setTimeout(() => _markTextEditorModified(ed), 150)
    })

    els.scrollArea.addEventListener('scroll', () => { els.gutter.scrollTop = els.scrollArea.scrollTop })
    els.codeEl.addEventListener('click', () => _updateEditorCursorInfo(ed))
    els.codeEl.addEventListener('keyup', () => _updateEditorCursorInfo(ed))
  }

  function _textEditorIsCurrent(ed) {
    return _activeEditor === ed.editor && _isPreviewCurrent(ed.generation) && ed.els.container.isConnected
  }

  // ---- Save handler ----
  async function _saveTextEditor(ed) {
    const els = ed.els
    _markTextEditorModified(ed)
    if (!ed.isModified || ed.saving || !_textEditorIsCurrent(ed)) return

    if (!ed.encInfo.contentVersion) {
      _setEditorStatus(els, 'Missing file version. Reopen the file.', 'error')
      return
    }
    ed.saving = true
    const currentText = _editorText(els.codeEl)
    const submittedRevision = ed.editRevision

    _setEditorStatus(els, 'Saving…', 'saving')
    els.saveBtn.classList.remove('active')
    els.saveBtn.disabled = true

    try {
      let response
      if (ed.isE2E) {
        response = await saveE2EFileContent(ed.fileId, currentText, ed.fileName, ed.encInfo)
      } else {
        response = await saveFileContent(ed.fileId, currentText, ed.encInfo)
      }

      if (response.success === true && response.content_version === Number(ed.encInfo.contentVersion) + 1) {
        ed.encInfo.contentVersion = response.content_version
        ed.savedRevision = submittedRevision
        ed.editor._originalText = currentText
        if (!_textEditorIsCurrent(ed)) return
        _onTextEditorSaved(ed, response, submittedRevision)
      } else {
        if (!_textEditorIsCurrent(ed)) return
        _setEditorStatus(els, response.error || 'Save failed', 'error')
        els.saveBtn.classList.add('active')
      }
    } catch (err) {
      console.error('[TEMP EDITOR] Save failed:', err)
      if (!_textEditorIsCurrent(ed)) return
      _setEditorStatus(els, 'Save failed', 'error')
      els.saveBtn.classList.add('active')
    } finally {
      ed.saving = false
      if (_textEditorIsCurrent(ed)) els.saveBtn.disabled = false
    }
  }

  function _onTextEditorSaved(ed, response, submittedRevision) {
    const els = ed.els
    const downloadBtn = document.getElementById('previewDownloadBtn')
    if (downloadBtn) {
      const bytes = encodeTextBytes(ed.editor._originalText, ed.encInfo)
      const url = URL.createObjectURL(new Blob([bytes], { type: 'text/plain' }))
      _clearPreviewBlobUrls()
      _previewBlobUrls.push(url)
      downloadBtn.href = url
    }
    if (ed.editRevision === submittedRevision) {
      ed.isModified = false
      _setEditorStatus(els, 'Saved', 'saved')
      els.saveBtn.classList.remove('active')
    } else {
      ed.isModified = true
      _setEditorStatus(els, 'Modified', 'modified')
      els.saveBtn.classList.add('active')
    }

    if (response.new_size_formatted) {
      // Update size in the temp file list
      const row = document.querySelector(`.temp-browser-row[data-file-id="${ed.fileId}"]`)
      if (row) {
        const sizeEl = row.querySelector('.col-size')
        if (sizeEl) sizeEl.textContent = response.new_size_formatted
      }
    }

    setTimeout(() => {
      if (_textEditorIsCurrent(ed) && ed.editRevision === submittedRevision && !ed.isModified) {
        _setEditorStatus(els, 'Ready')
      }
    }, 2000)
  }

  // ─── E2E Preview (passphrase-based decryption) ────────────────────
  async function showE2EPreview(fileId, fileName, extension, fileSize, nameNonce) {
    // Route audio to music player (only loaded on some pages; else the modal plays it)
    if (AUDIO_EXTS.includes(extension) && typeof window.MusicPlayer !== 'undefined') {
      window.MusicPlayer.open(fileId, fileName, extension, true)
      return
    }

    const previewWork = _beginPreviewWork()
    const generation = previewWork.generation
    const signal = previewWork.signal

    const previewBody = document.getElementById('previewBody')
    const previewFileName = document.getElementById('previewFileName')
    const downloadBtn = document.getElementById('previewDownloadBtn')
    const resEl = document.getElementById('previewResolution')

    _setPreviewFileName(previewFileName, fileName)
    previewBody.innerHTML = '<div class="preview-loading">DECRYPTING PREVIEW...</div>'
    resEl.textContent = ''
    resEl.classList.remove('visible')
    downloadBtn.removeAttribute('href')
    downloadBtn.removeAttribute('download')
    downloadBtn.style.display = ''

    openPreview()

    if (fileSize > PREVIEW_MAX_SIZE) {
      downloadBtn.style.display = 'none'
      previewBody.innerHTML = '<div class="preview-error">TOO LARGE TO PREVIEW IN THE BROWSER (OVER 512 MB). USE THE DOWNLOAD BUTTON IN THE FILE LIST</div>'
      return
    }

    try {
      if (typeof OneGyCrypto === 'undefined') {
        if (_isPreviewCurrent(generation)) previewBody.innerHTML = '<div class="preview-error">CRYPTO NOT AVAILABLE</div>'
        return
      }

      const encResp = await fetch('/f/' + fileId + '/encrypted?preview=1', { signal })
      if (!_isPreviewCurrent(generation)) return
      if (!encResp.ok) {
        previewBody.innerHTML = '<div class="preview-error">FAILED TO FETCH ENCRYPTED FILE</div>'
        return
      }
      previewBody.innerHTML = '<div class="preview-loading">DECRYPTING...</div>'

      // The body keeps downloading while the key unlocks; each chunk then
      // decrypts as soon as it has arrived.
      const unlocked = await _unlockE2EEFile(fileId, signal)
      if (!_isPreviewCurrent(generation)) return
      const decrypted = await OneGyCrypto.decryptResponse(encResp, unlocked.fileKey)
      if (!_isPreviewCurrent(generation)) return

      if (IMAGE_EXTS.includes(extension)) {
        const mime = IMAGE_MIME[extension] || 'image/jpeg'
        const blob = new Blob([decrypted], { type: mime })
        const blobUrl = URL.createObjectURL(blob)
        _previewBlobUrls.push(blobUrl)
        // A decrypted SVG is attacker-controlled markup: an image/svg+xml blob
        // opened from the download link would render as a same-origin document.
        let downloadUrl = blobUrl
        if (mime === 'image/svg+xml') {
          downloadUrl = URL.createObjectURL(new Blob([decrypted], { type: 'application/octet-stream' }))
          _previewBlobUrls.push(downloadUrl)
        }

        downloadBtn.href = downloadUrl
        downloadBtn.download = fileName

        const img = document.createElement('img')
        img.src = blobUrl
        img.className = 'preview-image'
        img.alt = fileName
        img.onload = () => {
          if (!_isPreviewCurrent(generation)) return
          previewBody.innerHTML = ''
          previewBody.appendChild(img)
          resEl.textContent = `${img.naturalWidth} \u00D7 ${img.naturalHeight}`
          resEl.classList.add('visible')
          _attachImageZoom(img, generation)
        }
        img.onerror = () => {
          if (_isPreviewCurrent(generation)) previewBody.innerHTML = '<div class="preview-error">FAILED TO DISPLAY DECRYPTED IMAGE</div>'
        }

      } else if (TEXT_EXTS.includes(extension)) {
        const textBytes = await decrypted.arrayBuffer()
        if (!_isPreviewCurrent(generation)) return
        const decodedText = decodeTextBytes(textBytes)
        decodedText.contentVersion = encResp.headers.get('X-Content-Version')
        decodedText.nameNonce = nameNonce || ''
        decodedText.eol = detectEol(decodedText.text)
        const text = decodedText.text
        const blob = new Blob([decrypted], { type: 'text/plain' })
        const blobUrl = URL.createObjectURL(blob)
        _previewBlobUrls.push(blobUrl)

        downloadBtn.href = blobUrl
        downloadBtn.download = fileName

        const byteSize = decrypted.size || new TextEncoder().encode(text).byteLength
        const tooBig = byteSize > EDITOR_MAX_SIZE
        previewBody.innerHTML = ''
        if (tooBig || decodedText.lossy) {
          const notice = document.createElement('div')
          notice.className = 'preview-editor-readonly-notice'
          notice.textContent = tooBig ? 'FILE TOO LARGE TO EDIT (READ-ONLY PREVIEW)' : 'INVALID TEXT ENCODING (READ-ONLY PREVIEW)'
          previewBody.appendChild(notice)
          const pre = document.createElement('pre')
          pre.className = 'preview-text'
          pre.textContent = tooBig ? text.substring(0, 50000) : text
          previewBody.appendChild(pre)
        } else {
          const editor = buildTextEditor(text, extension, fileId, true, fileName, decodedText, generation)
          previewBody.appendChild(editor)
        }

      } else if (VIDEO_EXTS.includes(extension)) {
        const blob = new Blob([decrypted], { type: VIDEO_MIME[extension] || 'video/mp4' })
        const blobUrl = URL.createObjectURL(blob)
        _previewBlobUrls.push(blobUrl)

        downloadBtn.href = blobUrl
        downloadBtn.download = fileName

        const video = document.createElement('video')
        video.autoplay = true
        video.className = 'preview-video'
        const source = document.createElement('source')
        source.src = blobUrl
        source.type = VIDEO_MIME[extension] || 'video/mp4'
        video.appendChild(source)
        previewBody.innerHTML = ''
        previewBody.appendChild(video)
        _attachCustomVideoPlayer(video, previewBody)

      } else if (AUDIO_EXTS.includes(extension)) {
        const blob = new Blob([decrypted], { type: AUDIO_MIME[extension] || 'audio/mpeg' })
        const blobUrl = URL.createObjectURL(blob)
        _previewBlobUrls.push(blobUrl)

        downloadBtn.href = blobUrl
        downloadBtn.download = fileName

        const container = document.createElement('div')
        container.className = 'preview-audio-container'
        const icon = document.createElement('div')
        icon.className = 'preview-audio-icon'
        icon.innerHTML = _SVG_AUDIO
        const audioEl = document.createElement('audio')
        audioEl.controls = true
        audioEl.autoplay = true
        audioEl.className = 'preview-audio'
        const source = document.createElement('source')
        source.src = blobUrl
        source.type = AUDIO_MIME[extension] || 'audio/mpeg'
        audioEl.appendChild(source)
        container.appendChild(icon)
        container.appendChild(audioEl)
        previewBody.innerHTML = ''
        previewBody.appendChild(container)

      } else if (PDF_EXTS.includes(extension)) {
        const blob = new Blob([decrypted], { type: 'application/pdf' })
        const blobUrl = URL.createObjectURL(blob)
        _previewBlobUrls.push(blobUrl)

        downloadBtn.href = blobUrl
        downloadBtn.download = fileName

        const iframe = document.createElement('iframe')
        iframe.src = blobUrl
        iframe.className = 'preview-pdf'
        iframe.frameBorder = '0'
        previewBody.innerHTML = ''
        previewBody.appendChild(iframe)

      } else {
        previewBody.innerHTML = '<div class="preview-error">PREVIEW NOT AVAILABLE FOR THIS FILE TYPE</div>'
      }
    } catch (err) {
      if (!_isPreviewCurrent(generation) || (err && err.name === 'AbortError')) return
      console.error('[TEMP E2E PREVIEW]', err)
      previewBody.innerHTML = '<div class="preview-error">DECRYPTION FAILED: ' + _esc(err.message || 'UNKNOWN ERROR') + '</div>'
    }
  }

  // ─── Non-E2E File Preview ─────────────────────────────────────────
  function showFilePreview(fileId, fileName, extension, fileSize) {
    // Route audio to music player (only loaded on some pages; else the modal plays it)
    if (AUDIO_EXTS.includes(extension) && typeof window.MusicPlayer !== 'undefined') {
      window.MusicPlayer.open(fileId, fileName, extension, false)
      return
    }

    const previewWork = _beginPreviewWork()
    const generation = previewWork.generation
    const signal = previewWork.signal

    const previewBody = document.getElementById('previewBody')
    const previewFileName = document.getElementById('previewFileName')
    const downloadBtn = document.getElementById('previewDownloadBtn')
    const resEl = document.getElementById('previewResolution')

    _setPreviewFileName(previewFileName, fileName)
    previewBody.innerHTML = '<div class="preview-loading">LOADING PREVIEW...</div>'
    resEl.textContent = ''
    resEl.classList.remove('visible')

    downloadBtn.style.display = ''
    downloadBtn.href = `/f/${fileId}/${encodeURIComponent(fileName)}`
    downloadBtn.download = fileName

    openPreview()

    const previewUrl = `/file/${fileId}/preview`

    if (IMAGE_EXTS.includes(extension)) {
      const img = document.createElement('img')
      img.src = previewUrl
      img.className = 'preview-image'
      img.alt = fileName
      img.onload = () => {
        if (!_isPreviewCurrent(generation)) return
        previewBody.innerHTML = ''
        previewBody.appendChild(img)
        resEl.textContent = `${img.naturalWidth} \u00D7 ${img.naturalHeight}`
        resEl.classList.add('visible')
        _attachImageZoom(img, generation)
      }
      img.onerror = () => { if (_isPreviewCurrent(generation)) previewBody.innerHTML = '<div class="preview-error">FAILED TO LOAD IMAGE</div>' }
    } else if (VIDEO_EXTS.includes(extension)) {
      const video = document.createElement('video')
      video.autoplay = true
      video.className = 'preview-video'
      const source = document.createElement('source')
      source.src = previewUrl
      source.type = VIDEO_MIME[extension] || 'video/mp4'
      video.appendChild(source)
      previewBody.innerHTML = ''
      previewBody.appendChild(video)
      _attachCustomVideoPlayer(video, previewBody)
    } else if (AUDIO_EXTS.includes(extension)) {
      const container = document.createElement('div')
      container.className = 'preview-audio-container'
      const icon = document.createElement('div')
      icon.className = 'preview-audio-icon'
      icon.innerHTML = _SVG_AUDIO
      const audioEl = document.createElement('audio')
      audioEl.controls = true
      audioEl.autoplay = true
      audioEl.className = 'preview-audio'
      const source = document.createElement('source')
      source.src = previewUrl
      audioEl.appendChild(source)
      container.appendChild(icon)
      container.appendChild(audioEl)
      previewBody.innerHTML = ''
      previewBody.appendChild(container)
      // Track the play as a download (preview endpoint skips Range requests)
      fetch(`/file/${fileId}/track-play`, {
        method: 'POST',
        headers: { 'X-CSRFToken': getCSRFToken() }
      }).catch(() => {})
    } else if (PDF_EXTS.includes(extension)) {
      const iframe = document.createElement('iframe')
      iframe.src = previewUrl
      iframe.className = 'preview-pdf'
      iframe.frameBorder = '0'
      previewBody.innerHTML = ''
      previewBody.appendChild(iframe)
    } else if (TEXT_EXTS.includes(extension) && fileSize > PREVIEW_MAX_SIZE) {
      previewBody.innerHTML = '<div class="preview-error">TOO LARGE TO PREVIEW IN THE BROWSER (OVER 512 MB). USE THE DOWNLOAD BUTTON BELOW</div>'
    } else if (TEXT_EXTS.includes(extension)) {
      fetch(previewUrl, { signal })
        .then(r => {
          // An error page must not be decoded into the editable editor.
          if (!r.ok) throw new Error('HTTP ' + r.status)
          const contentLength = parseInt(r.headers.get('Content-Length') || '0', 10)
          const contentVersion = r.headers.get('X-Content-Version')
          return r.arrayBuffer().then(buf => ({ buf, contentLength, contentVersion }))
        })
        .then(({ buf, contentLength, contentVersion }) => {
          if (!_isPreviewCurrent(generation)) return
          const decodedText = decodeTextBytes(buf)
          decodedText.contentVersion = contentVersion
          decodedText.eol = detectEol(decodedText.text)
          const text = decodedText.text
          const byteSize = contentLength || buf.byteLength
          const tooBig = byteSize > EDITOR_MAX_SIZE
          previewBody.innerHTML = ''
          if (tooBig || decodedText.lossy) {
            const notice = document.createElement('div')
            notice.className = 'preview-editor-readonly-notice'
            notice.textContent = tooBig ? 'FILE TOO LARGE TO EDIT (READ-ONLY PREVIEW)' : 'INVALID TEXT ENCODING (READ-ONLY PREVIEW)'
            previewBody.appendChild(notice)
            const pre = document.createElement('pre')
            pre.className = 'preview-text'
            pre.textContent = tooBig ? text.substring(0, 50000) : text
            previewBody.appendChild(pre)
          } else {
            const editor = buildTextEditor(text, extension, fileId, false, fileName, decodedText, generation)
            previewBody.appendChild(editor)
          }
        })
        .catch((err) => {
          if (_isPreviewCurrent(generation) && (!err || err.name !== 'AbortError')) previewBody.innerHTML = '<div class="preview-error">FAILED TO LOAD FILE</div>'
        })
    } else {
      previewBody.innerHTML = '<div class="preview-error">PREVIEW NOT AVAILABLE</div>'
    }
  }

  // ─── Click Handlers ───────────────────────────────────────────────

  // Intercept download button clicks on temp file rows
  document.addEventListener('click', (e) => {
    const downloadBtn = e.target.closest('.temp-browser-row .action-download')
    if (!downloadBtn) return

    const row = downloadBtn.closest('.temp-browser-row')
    if (!row) return

    // Plain files download through the link itself (streamed by the browser,
    // never buffered in page memory); only E2EE files need in-page decryption.
    if (row.dataset.e2e !== 'true') return

    e.preventDefault()
    e.stopPropagation()

    _e2eeDownloadFile(row.dataset.fileId, row.dataset.fileName)
  })

  // Used by the quick-share manage modal's Download button.
  window.TempPreview = { downloadE2EE: _e2eeDownloadFile }

  // Intercept thumbnail / file icon clicks for preview
  document.addEventListener('click', (e) => {
    const thumb = e.target.closest('.temp-browser-row .file-thumbnail') || e.target.closest('.temp-browser-row .file-icon-preview')
    if (!thumb) return

    const row = thumb.closest('.temp-browser-row')
    if (!row) return
    if (row.dataset.previewable !== 'true') return

    e.preventDefault()
    e.stopPropagation()

    const fileId = row.dataset.fileId
    const fileName = row.dataset.fileName
    const extension = (row.dataset.extension || '').toLowerCase()
    const isE2E = row.dataset.e2e === 'true'
    const fileSize = Number(row.dataset.size) || 0

    if (isE2E) {
      showE2EPreview(fileId, fileName, extension, fileSize, row.dataset.nameNonce)
    } else {
      showFilePreview(fileId, fileName, extension, fileSize)
    }
  })

})()
