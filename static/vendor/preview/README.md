# Browser preview decoders

These files run in a short-lived, single-threaded Web Worker, not on the server. They are fetched from this origin only after native decoding fails. No CDN or package installer runs in the page.

- `ffmpeg-core.{js,wasm}`: `dist/umd` (non-JSPI) from [@ffmpeg/core 0.13.0](https://registry.npmjs.org/@ffmpeg/core/-/core-0.13.0.tgz). [Source and build recipes](https://github.com/ffmpegwasm/ffmpeg.wasm/tree/v0.13.0), including FFmpeg 9.0.2 with x264 and networking disabled. GPL-2.0-or-later (`COPYING.GPLv2`), wrapper MIT (`LICENSE.ffmpeg-wasm`).
- `libheif.{js,wasm}`: `libheif-wasm` from [libheif-js 1.23.7](https://registry.npmjs.org/libheif-js/-/libheif-js-1.23.7.tgz). [Source and build recipes](https://github.com/catdad-experiments/libheif-js/tree/58e826020e6d52021d9351427a4c037cbc554212). LGPL-3.0 (`LICENSE.libheif`).

To refresh, verify the npm archives against their `dist.integrity`, copy the indicated pairs and licenses, and set the Emscripten virtual user's home to `/tmp/web_user` in both JS files. The Wasm binaries are unmodified; update their exact SHA-256 pins in `publish-to-github.sh` after review.
