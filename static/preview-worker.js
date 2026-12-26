// One conversion per worker. Terminating it releases the decoder, its virtual
// filesystem and any plaintext, including when a preview is closed mid-decode.
'use strict'

async function heifPreview (blob, assets) {
  importScripts(assets.heifJs)
  const lib = await libheif({ locateFile: () => assets.heifWasm })
  const images = new lib.HeifDecoder().decode(new Uint8Array(await blob.arrayBuffer()))
  const image = images.find(i => i.is_primary()) || images[0]
  const w = image.get_width(), h = image.get_height()
  if (w * h > 50000000) throw new Error('Image too large')
  const pixels = await new Promise(resolve => image.display(new ImageData(w, h), resolve))
  const canvas = new OffscreenCanvas(w, h)
  canvas.getContext('2d').putImageData(pixels, 0, 0)
  return canvas.convertToBlob({ type: 'image/png' })
}

// Camera RAW files commonly embed both a thumbnail and a larger developed JPEG.
async function rawPreview (blob) {
  const data = new Uint8Array(await blob.arrayBuffer())
  let start = -1, best = null
  for (let i = 0; i < data.length - 1; i++) {
    if (data[i] !== 0xff) continue
    if (data[i + 1] === 0xd8 && data[i + 2] === 0xff) start = i
    if (start >= 0 && data[i + 1] === 0xd9) {
      if (!best || i + 2 - start > best.size) best = blob.slice(start, i + 2, 'image/jpeg')
      start = -1
    }
  }
  return best
}

async function ffmpegPreview (blob, video, assets) {
  importScripts(assets.ffmpegJs)
  const core = await createFFmpegCore({
    mainScriptUrlOrBlob: assets.ffmpegJs + '#' + btoa(JSON.stringify({ wasmURL: assets.ffmpegWasm }))
  })
  // WORKERFS reads the Blob on demand instead of copying the whole input into Wasm.
  core.FS.mkdir('/input')
  core.FS.mount(core.FS.filesystems.WORKERFS, { blobs: [{ name: 'media', data: blob }] }, '/input')
  const output = video ? 'preview.mp4' : 'preview.png'
  const options = video
    ? ['-map', '0:a:0?', '-vf', 'scale=w=min(1280\\,iw):h=min(720\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2']
    : ['-frames:v', '1', '-vf', 'scale=w=min(4096\\,iw):h=min(4096\\,ih):force_original_aspect_ratio=decrease', '-update', '1']
  const maxOutput = 96 * 1024 * 1024
  const result = await core.exec('-v', 'error', '-protocol_whitelist', 'file',
    '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,flv,mpeg,mpegvideo,ogg,psd_pipe,tiff_pipe',
    '-threads', '1', '-max_pixels', '50000000', '-i', '/input/media', '-map', '0:v:0',
    '-map_metadata', '-1', '-map_chapters', '-1', ...options, '-threads', '1', '-fs', String(maxOutput), output)
  if (result !== 0 || core.FS.stat(output).size >= maxOutput) throw new Error('Cannot convert')
  return new Blob([core.FS.readFile(output)], { type: video ? 'video/mp4' : 'image/png' })
}

self.onmessage = async function ({ data: { blob, ext, video, assets } }) {
  try {
    let preview
    if (video || ['psd', 'tif', 'tiff'].includes(ext)) preview = await ffmpegPreview(blob, video, assets)
    else if (ext === 'heic' || ext === 'heif') preview = await heifPreview(blob, assets)
    else preview = await rawPreview(blob)
    self.postMessage(preview)
  } catch (_) {
    self.postMessage(null)
  }
}
