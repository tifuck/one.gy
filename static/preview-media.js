// Media types and browser-only fallback shared by Files and Quick Share.
;(function () {
  'use strict'

  const images = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png', apng: 'image/apng',
    gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', ico: 'image/x-icon'
  }
  const extraImages = {
    heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff', psd: 'image/vnd.adobe.photoshop'
  }
  for (const ext of ['raw', 'dng', 'cr2', 'cr3', 'nef', 'arw', 'raf', 'orf', 'rw2']) extraImages[ext] = 'application/octet-stream'
  const videos = {
    mp4: 'video/mp4', webm: 'video/webm', ogg: 'video/ogg', mov: 'video/quicktime', m4v: 'video/x-m4v',
    mkv: 'video/x-matroska', '3gp': 'video/3gpp', avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv',
    flv: 'video/x-flv', mpg: 'video/mpeg', mpeg: 'video/mpeg'
  }
  const audio = {
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
    opus: 'audio/ogg', oga: 'audio/ogg', weba: 'audio/webm', m4b: 'audio/mp4'
  }

  const CONVERT_MAX = 128 * 1024 * 1024

  async function convert (blob, ext, video, signal) {
    const assets = document.getElementById('previewModal').dataset
    const worker = new Worker(assets.mediaWorker)
    let timeout, cancel
    try {
      return await new Promise((resolve, reject) => {
        cancel = () => reject(new Error('Preview stopped'))
        signal.addEventListener('abort', cancel, { once: true })
        timeout = setTimeout(cancel, 120000)
        worker.onerror = cancel
        worker.onmessage = e => e.data && e.data.size ? resolve(e.data) : cancel()
        worker.postMessage({ blob, ext, video, assets: { ...assets } })
      })
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
      worker.terminate()
    }
  }

  async function fetchOriginal (url, signal) {
    const response = await fetch(url, { signal })
    const length = Number(response.headers.get('Content-Length'))
    if (!response.ok || !(length > 0 && length <= CONVERT_MAX)) {
      if (response.body) response.body.cancel()
      throw new Error('Cannot read preview')
    }
    return response.blob()
  }

  function load (element, url, { ext, blob, size, signal, body }) {
    const video = element.tagName === 'VIDEO'
    signal.addEventListener('abort', () => {
      element.onerror = element.onloadeddata = null
      if (video) {
        element.removeAttribute('src')
        element.load()
      }
    }, { once: true })
    const fail = message => {
      if (signal.aborted) return
      const note = document.createElement('div')
      note.className = 'preview-error'
      note.textContent = message || 'No preview available. Download the original to open it on your device.'
      body.replaceChildren(note)
    }
    async function fallback () {
      if (signal.aborted) return
      element.onerror = null
      element.onloadeddata = null
      if (video) {
        element.pause()
        if (element.error && element.error.code < 3) return fail()
        element.removeAttribute('src')
        element.load()
      } else if (!extraImages[ext]) return fail()
      if (size > CONVERT_MAX || (blob && blob.size > CONVERT_MAX)) {
        return fail('Too large to convert on this device (over 128 MB). Download the original instead.')
      }
      const view = body.firstElementChild
      const note = document.createElement('div')
      note.className = 'preview-loading'
      note.setAttribute('role', 'status')
      note.setAttribute('data-update-hold', '')
      note.textContent = 'Preparing a preview on this device…'
      body.replaceChildren(note)
      try {
        // Reuse the decrypted Blob. The download link must keep pointing at it.
        const original = blob || await fetchOriginal(url, signal)
        if (signal.aborted) return
        if (original.size > CONVERT_MAX) return fail()
        const preview = await convert(original, ext, video, signal)
        if (signal.aborted) return
        const local = URL.createObjectURL(preview)
        signal.addEventListener('abort', () => URL.revokeObjectURL(local), { once: true })
        if (video) {
          body.replaceChildren(view)
          view.focus({ preventScroll: true })
        }
        element.onerror = () => fail()
        element.src = local
      } catch (_) { fail() }
    }

    element.onerror = fallback
    // An unsupported video track can still yield playable audio without an error.
    if (video && ext !== 'ogg') element.onloadeddata = () => { if (!element.videoWidth) fallback() }
    // A <source type="video/quicktime"> hint makes Chromium skip even H.264 MOVs.
    element.src = url
  }

  window.OneGyPreviewMedia = { images: { ...images, ...extraImages }, videos, audio, load }
})()
