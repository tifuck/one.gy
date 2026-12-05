// ─── ONE.GY Music Player: Web Audio graph, visualizer and chaos mode ───
// Loaded on first use (mp._loadPart): when the visualizer can show (core's
// _startFx stand-in) or on the first FX button click.
;(function(mp) {
  'use strict'

  const { _lsGet, _lsSet, audio, _setVolume } = mp
  const _FX_MIN_FRAME = 0.012  // s: drawn every frame at 60 Hz, every other one at 120 Hz
  // Band smoothing time constants (s): a rise shows within a frame, a fall glides
  const _FX_ATTACK = 0.012
  const _FX_DECAY = 0.14
  const _FX_FFT = 2048

  // ─── Visualizer State ──────────────────────────────────────────
  let _analyser = null
  let _sourceNode = null
  let _fxRafId = null
  let _fxSmoothed = null  // smoothed band levels for silky animation
  let _fxRgb = [55, 182, 255]  // line colour, refreshed from --accent-rgb on resize
  let _fxHue = 200             // its hue: chaos mode's colours start from it
  // Kept between frames (set on resize): no per-frame allocation or layout read
  let _fxData = null      // analyser bins
  let _fxWave = null      // analyser samples (wave look)
  let _fxYs = null        // horizon points
  let _fxW = 0, _fxH = 0  // canvas size in CSS px
  let _fxFill = null      // horizon fill gradient
  let _fxStroke = ''
  let _fxDim = ''
  let _fxResizeObs = null
  let _fxLastT = 0        // rAF time of the last drawn frame

  // ─── Looks (FX button menu) ────────────────────────────────────
  const _LOOKS = { line: _drawHorizon, bars: _drawBars, dots: _drawDots, wave: _drawWave }
  let _fxLook = _LOOKS[_lsGet('mp_fx_look')] ? _lsGet('mp_fx_look') : 'line'
  const _fxPanel = document.getElementById('mpFxPanel')

  // ─── Chaos Mode State ──────────────────────────────────────────
  let _chaosClickTimes = []
  const _CHAOS_CLICKS = 10
  const _CHAOS_WINDOW = 2500 // ms
  const _SPARK_MAX = 400
  let _chaosPeaks = null       // falling peak cap per column
  let _chaosSparks = []
  let _chaosBurst = false      // opening salvo pending
  let _chaosPrevBass = 0
  let _chaosT = 0
  let _chaosLockedUntil = 0        // timestamp: ignore clicks until this time after activation

  // ─── Audio Visualizer ─────────────────────────────────────────
  // FX button: opens the look menu. Ten rapid clicks start chaos mode; a
  // click while it runs ends it.
  function _toggleFx() {
    // ── Chaos mode cooldown: swallow all clicks for 3s after activation ──
    const now = Date.now()
    if (mp._chaosMode && now < _chaosLockedUntil) return

    // ── Easter egg: rapid-click detection for chaos mode ──
    _chaosClickTimes.push(now)
    if (_chaosClickTimes.length > _CHAOS_CLICKS) _chaosClickTimes.shift()
    if (_chaosClickTimes.length === _CHAOS_CLICKS &&
        now - _chaosClickTimes[0] <= _CHAOS_WINDOW) {
      _chaosClickTimes = []
      _setFxMenu(false)
      _toggleChaosMode()
      return
    }

    if (mp._chaosMode) { _stopChaos(); return }
    _setFxMenu(!(_fxPanel && _fxPanel.classList.contains('mp-fx-visible')))
  }

  function _setFxMenu(open) {
    if (!_fxPanel) return
    if (open) {
      if (mp.playlistPanel) mp.playlistPanel.classList.remove('mp-playlist-visible')
      if (mp.playlistBtn) mp.playlistBtn.classList.remove('mp-btn-active')
      if (mp.devicesPanel) mp.devicesPanel.classList.remove('mp-devices-visible')
      _syncFxMenu()
    }
    _fxPanel.classList.toggle('mp-fx-visible', open)
    if (mp.fxBtn) mp.fxBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
  }

  function _syncFxMenu() {
    const current = mp._fxEnabled ? _fxLook : 'off'
    _fxPanel.querySelectorAll('[data-fx-look]').forEach(function(opt) {
      opt.setAttribute('aria-checked', opt.dataset.fxLook === current ? 'true' : 'false')
    })
  }

  // 'off' or a look; the menu stays open so looks can be compared
  function _setFxLook(look) {
    if (_LOOKS[look]) {
      _fxLook = look
      _lsSet('mp_fx_look', look)
    }
    mp._fxEnabled = look !== 'off'
    _lsSet('mp_fx', mp._fxEnabled ? '1' : '0')
    if (mp.fxBtn) mp.fxBtn.classList.toggle('mp-btn-active', mp._fxEnabled)
    _syncFxMenu()
    if (mp._fxEnabled) {
      _startFx()
      _fxRun()  // paused: redraw the resting state in the new look
    } else {
      _stopFx()
    }
  }

  if (_fxPanel) {
    _fxPanel.addEventListener('click', function(e) {
      const opt = e.target.closest && e.target.closest('[data-fx-look]')
      if (opt) _setFxLook(opt.dataset.fxLook)
    })
    document.addEventListener('click', function(e) {
      if (!_fxPanel.classList.contains('mp-fx-visible')) return
      if (!_fxPanel.contains(e.target) && !(e.target.closest && e.target.closest('#mpFxBtn'))) _setFxMenu(false)
    })
    document.addEventListener('keydown', function(e) {
      if (e.key === 'Escape' && _fxPanel.classList.contains('mp-fx-visible')) _setFxMenu(false)
    })
  }

  function _connectSource() {
    if (mp._fxConnected) return
    if (!mp._ensureAudioContext()) return
    try {
      if (!_analyser) {
        _analyser = mp._audioCtx.createAnalyser()
        _analyser.fftSize = _FX_FFT
        // No smoothing here: it would lag every rise. _fxLoop smooths the fall only.
        _analyser.smoothingTimeConstant = 0
        _analyser.minDecibels = -85
        _analyser.maxDecibels = -20
      }
      if (!_sourceNode) {
        _sourceNode = mp._audioCtx.createMediaElementSource(audio)
        // Once connected, volume is controlled via _gainNode -- keep
        // the element at full volume so the analyser sees full signal.
        audio.volume = 1
      }
      // Route: source -> analyser (full signal) -> gainNode (volume) -> speakers
      _sourceNode.connect(_analyser)
      _analyser.connect(mp._gainNode)
      mp._gainNode.connect(mp._audioCtx.destination)
      mp._fxConnected = true
      _setVolume(mp._desiredVolume)  // volume moves from the element to the gain node
      mp._resumeAudioContext()
    } catch (e) {
      console.warn('[MUSIC PLAYER] Failed to connect audio source:', e)
    }
  }

  // Only where the canvas shows (mp._fxShown), and never for a mirror: its
  // audio is a silent keepalive, if any. Called again on every 'playing'.
  function _startFx() {
    if (!mp._fxShown() || mp._syncPhantomMode || !mp._fxCanvas) return
    _connectSource()
    if (!mp._fxCtx) mp._fxCtx = mp._fxCanvas.getContext('2d')
    if (!mp._fxCtx || !_analyser) return
    if (mp.playerEl && mp.playerEl.classList.contains('mp-fx-active') && _fxFill) { _fxRun(); return }
    if (mp.playerEl) mp.playerEl.classList.add('mp-fx-active')
    // The canvas follows the bar's width and chaos mode's height
    if (!_fxResizeObs && typeof ResizeObserver === 'function') {
      _fxResizeObs = new ResizeObserver(function() { if (mp._fxEnabled) _resizeFxCanvas() })
      _fxResizeObs.observe(mp._fxCanvas)
    }

    // Wait a frame for CSS to apply (canvas needs height from .mp-fx-active)
    requestAnimationFrame(() => {
      _resizeFxCanvas()
      _fxSmoothed = null
      _fxRun()
    })
  }

  // Draw a frame; _fxLoop goes on only while audio plays (and until the line
  // has settled after a pause), never on phantom mode's silent keepalive.
  function _fxRun() {
    if (_fxRafId || !mp._fxShown() || !_analyser || !mp._fxCtx || !mp._fxCanvas) return
    _fxRafId = requestAnimationFrame(_fxLoop)
  }

  function _stopFx() {
    if (mp._chaosMode) _stopChaos()
    if (_fxRafId) {
      cancelAnimationFrame(_fxRafId)
      _fxRafId = null
    }
    if (mp.playerEl) mp.playerEl.classList.remove('mp-fx-active')
    // Clear canvas
    if (mp._fxCtx && mp._fxCanvas) {
      mp._fxCtx.clearRect(0, 0, mp._fxCanvas.width, mp._fxCanvas.height)
    }
  }

  function _stopFxLoop() {
    if (_fxRafId) {
      cancelAnimationFrame(_fxRafId)
      _fxRafId = null
    }
  }

  function _resizeFxCanvas() {
    if (!mp._fxCanvas || !mp._fxCtx) return
    const rect = mp._fxCanvas.getBoundingClientRect()
    const dpr = window.devicePixelRatio || 1
    _fxW = rect.width
    _fxH = rect.height
    mp._fxCanvas.width = rect.width * dpr
    mp._fxCanvas.height = rect.height * dpr
    mp._fxCtx.scale(dpr, dpr)
    // Bars use the theme accent (--accent-rgb, e.g. "55,182,255")
    var rgb = getComputedStyle(mp._fxCanvas).getPropertyValue('--accent-rgb').split(',').map(Number)
    if (rgb.length === 3 && rgb.every(function(n) { return n >= 0 && n <= 255 })) _fxRgb = rgb
    const r = _fxRgb[0], g = _fxRgb[1], b = _fxRgb[2]
    const mx = Math.max(r, g, b), span = mx - Math.min(r, g, b)
    if (span) _fxHue = 60 * (mx === r ? ((g - b) / span + 6) % 6 : mx === g ? (b - r) / span + 2 : (r - g) / span + 4)
    const base = _fxH - 0.75
    _fxFill = mp._fxCtx.createLinearGradient(0, base - Math.min(26, _fxH - 2), 0, base)
    _fxFill.addColorStop(0, 'rgba(' + r + ',' + g + ',' + b + ',0)')
    _fxFill.addColorStop(1, 'rgba(' + r + ',' + g + ',' + b + ',0.22)')
    _fxStroke = 'rgba(' + r + ',' + g + ',' + b + ',0.9)'
    _fxDim = 'rgba(' + r + ',' + g + ',' + b + ',0.3)'
    _fxRun()  // resizing cleared the canvas: a paused bar gets its resting line back
  }

  // Frequency-dependent gain to balance the visualizer so all bars contribute
  // evenly. Music naturally has ~10-15dB more energy in bass than treble, so we
  // compensate by progressively boosting higher frequencies. This is a gentle
  // tilt, not a full A-weighting curve — the goal is a balanced visual, not
  // scientific accuracy.
  // Returns a gain multiplier for a given center frequency (Hz).
  function _freqGain(freqHz) {
    // Log-based tilt: 0.55 at 30Hz, 1.0 at ~1kHz, 1.6 at 18kHz
    // This counteracts the natural spectral slope of music.
    const logPos = Math.log(freqHz / 30) / Math.log(18000 / 30)  // 0..1
    return 0.55 + logPos * 1.05
  }

  function _fxLoop(t) {
    _fxRafId = null
    if (!mp._fxShown() || !_analyser || !mp._fxCtx || !mp._fxCanvas) return
    // After a pause the gap is long: treat it as one slow frame
    const dt = Math.min(0.1, (t - _fxLastT) / 1000)
    if (dt < _FX_MIN_FRAME) { _fxRafId = requestAnimationFrame(_fxLoop); return }
    _fxLastT = t
    if (!_fxFill) _resizeFxCanvas()

    const bufLen = _analyser.frequencyBinCount   // 1024 bins (fftSize 2048)
    if (!_fxData || _fxData.length !== bufLen) _fxData = new Uint8Array(bufLen)
    const data = _fxData
    _analyser.getByteFrequencyData(data)

    const W = _fxW
    const H = _fxH
    mp._fxCtx.clearRect(0, 0, W, H)
    let peak = 0

    const barCount = 48
    if (!_fxSmoothed || _fxSmoothed.length !== barCount) {
      _fxSmoothed = new Float32Array(barCount)
    }

    // Derive bin boundaries from actual sample rate for accurate mapping.
    // fftSize=2048 -> 1024 bins. Each bin = sampleRate / fftSize Hz wide.
    const sampleRate = mp._audioCtx ? mp._audioCtx.sampleRate : 48000
    const binHz = sampleRate / _FX_FFT  // Hz per bin

    // Map bars to frequency range 30 Hz – 18 kHz using exponential (octave-based)
    // scaling. Each bar spans a roughly equal musical interval (~1/5 octave).
    const freqMin = 30
    const freqMax = 18000
    const logMin = Math.log(freqMin)
    const logMax = Math.log(freqMax)
    // Asymmetric smoothing by elapsed time, so it feels the same at any frame rate
    const attack = 1 - Math.exp(-dt / _FX_ATTACK)
    const decay = 1 - Math.exp(-dt / _FX_DECAY)

    for (let i = 0; i < barCount; i++) {
      // Exponential frequency boundaries for this bar
      const fLow  = Math.exp(logMin + (logMax - logMin) * (i / barCount))
      const fHigh = Math.exp(logMin + (logMax - logMin) * ((i + 1) / barCount))
      const fCenter = (fLow + fHigh) / 2

      // Convert frequencies to bin indices
      const binLow  = Math.max(1, Math.floor(fLow / binHz))
      const binHigh = Math.min(bufLen - 1, Math.ceil(fHigh / binHz))

      // Average the FFT bins for this bar (use peak for single-bin bars)
      let sum = 0
      let count = 0
      for (let b = binLow; b <= binHigh; b++) {
        sum += data[b]
        count++
      }
      const rawLinear = count > 0 ? sum / count / 255 : 0

      // Apply frequency-dependent gain to balance bass vs treble visually
      // In chaos mode: flatter bass gain so low-end has more dynamic range
      const gain = mp._chaosMode
        ? (0.85 + (_freqGain(fCenter) - 0.55) * 0.7)  // 0.85 at 30Hz, ~1.3 at 18kHz
        : _freqGain(fCenter)
      // Gentle edge taper on the first 4 bars so the left side doesn't start abruptly
      const edgeTaper = i < 4 ? 0.4 + 0.6 * (i / 4) : 1
      const weighted = rawLinear * gain * edgeTaper

      // No volume scaling — the analyser receives full-strength signal
      // (volume is applied after the analyser via GainNode), so the
      // visualizer reacts identically at any volume level.

      // Noise floor: cut off very low values to prevent jitter on silence
      const noiseFloor = 0.008
      const cleaned = weighted < noiseFloor ? 0 : weighted

      // Compression: chaos mode uses lighter compression to preserve bass dynamics
      const compPow = mp._chaosMode ? 0.92 : 0.85
      const compressed = cleaned > 0 ? Math.pow(cleaned, compPow) : 0
      const clamped = Math.min(1.0, compressed)

      const prev = _fxSmoothed[i]
      _fxSmoothed[i] = clamped > prev
        ? prev + (clamped - prev) * attack
        : prev + (clamped - prev) * decay
      if (_fxSmoothed[i] > peak) peak = _fxSmoothed[i]
    }

    if (mp._chaosMode) _renderChaos(W, H, data, bufLen, dt)
    else _LOOKS[_fxLook](mp._fxCtx, W, H, peak)
    // Paused (or mirroring): run on until the line has settled flat, then stop
    if ((!audio.paused && !mp._syncPhantomMode) || peak > 0.01) {
      if (!_fxRafId) _fxRafId = requestAnimationFrame(_fxLoop)
    }
  }

  // Band level at position 0..1 (0 = bass), interpolated between bands
  function _bandAt(pos) {
    const f = Math.max(0, Math.min(1, pos)) * (_fxSmoothed.length - 1)
    const i = Math.floor(f)
    const next = _fxSmoothed[Math.min(_fxSmoothed.length - 1, i + 1)]
    return _fxSmoothed[i] + (next - _fxSmoothed[i]) * (f - i)
  }

  // Height 0..1 at x 0..1 across the bar: bass in the middle, lower at the ends
  function _levelAt(x) {
    const v = _bandAt(Math.abs(x - 0.5) * 2)
    return v * v * (0.35 + 0.65 * Math.sin(Math.PI * x))
  }

  // Line: the bar's top hairline becomes a spectrum line, rising at most
  // 26px into the page.
  function _drawHorizon(ctx, W, H) {
    const base = H - 0.75
    const amp = Math.min(26, H - 2)
    const n = Math.max(48, Math.floor(W / 6))
    if (!_fxYs || _fxYs.length !== n + 1) _fxYs = new Float64Array(n + 1)
    for (let j = 0; j <= n; j++) _fxYs[j] = base - _levelAt(j / n) * amp
    ctx.beginPath()
    ctx.moveTo(0, base)
    for (let k = 0; k < n; k++) {
      const x0 = k / n * W, x1 = (k + 1) / n * W
      ctx.quadraticCurveTo(x0, _fxYs[k], (x0 + x1) / 2, (_fxYs[k] + _fxYs[k + 1]) / 2)
    }
    ctx.lineTo(W, base)
    ctx.fillStyle = _fxFill   // built in _resizeFxCanvas (height + accent)
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = _fxStroke
    ctx.stroke()
  }

  // Bars: thin columns standing on the bar's top edge
  function _drawBars(ctx, W, H) {
    const amp = Math.min(26, H - 2)
    const pitch = 6, bw = 3
    const n = Math.max(2, Math.floor(W / pitch))
    const left = (W - (n * pitch - (pitch - bw))) / 2
    ctx.beginPath()
    for (let j = 0; j < n; j++) {
      const h = Math.max(1, _levelAt(j / (n - 1)) * amp)
      ctx.rect(left + j * pitch, H - h, bw, h)
    }
    ctx.fillStyle = _fxStroke
    ctx.fill()
  }

  // Dots: a five-row matrix; the bottom row stays lit dimly
  function _drawDots(ctx, W, H) {
    const pitch = 6, rad = 1.5, rows = 5
    const rowH = Math.min(26, H - 2) / rows
    const n = Math.max(2, Math.floor(W / pitch))
    const left = (W - (n - 1) * pitch) / 2
    const dot = function(j, row) {
      const x = left + j * pitch, y = H - rad - 0.5 - row * rowH
      ctx.moveTo(x + rad, y)
      ctx.arc(x, y, rad, 0, Math.PI * 2)
    }
    ctx.beginPath()
    for (let j = 0; j < n; j++) dot(j, 0)
    ctx.fillStyle = _fxDim
    ctx.fill()
    ctx.beginPath()
    for (let j = 0; j < n; j++) {
      const lit = Math.round(_levelAt(j / (n - 1)) * rows)
      for (let row = 0; row < lit; row++) dot(j, row)
    }
    ctx.fillStyle = _fxStroke
    ctx.fill()
  }

  // Wave: the sound itself, as an oscilloscope trace
  function _drawWave(ctx, W, H, peak) {
    if (!_fxWave) _fxWave = new Uint8Array(_FX_FFT)
    _analyser.getByteTimeDomainData(_fxWave)
    const half = _FX_FFT / 2
    // Start at a rising zero crossing so the trace holds still
    let start = 0
    for (let i = 1; i < half; i++) {
      if (_fxWave[i - 1] < 128 && _fxWave[i] >= 128) { start = i; break }
    }
    const amp = Math.min(26, H - 2) / 2
    const mid = H - 1 - amp
    // Paused, the analyser keeps its last samples: sink with the settling bands
    const k = audio.paused ? Math.min(1, peak * 2) : 1
    const n = Math.max(48, Math.min(half, Math.floor(W / 3)))
    ctx.beginPath()
    for (let j = 0; j <= n; j++) {
      const s = (_fxWave[start + Math.floor(j / n * (half - 1))] - 128) / 128
      const y = mid - Math.max(-1, Math.min(1, s * 1.6)) * amp * k
      if (j) ctx.lineTo(j / n * W, y)
      else ctx.moveTo(0, y)
    }
    ctx.lineWidth = 1.5
    ctx.lineJoin = 'round'
    ctx.strokeStyle = _fxStroke
    ctx.stroke()
  }

  // ─── Chaos Mode (Easter Egg) ──────────────────────────────────
  // A light show: the spectrum as a wall of LED columns in shifting colours,
  // peak caps that hang and fall, and confetti thrown off the columns on
  // every bass hit. The gaps between segments keep the page visible.

  function _toggleChaosMode() {
    mp._chaosMode = !mp._chaosMode
    _resetChaos()
    if (mp._chaosMode) {
      // Lock out clicks for 3s so the user doesn't accidentally toggle it off
      _chaosLockedUntil = Date.now() + 3000
      // Force FX on if it wasn't already
      if (!mp._fxEnabled) {
        mp._fxEnabled = true
        _lsSet('mp_fx', '1')
        if (mp.fxBtn) mp.fxBtn.classList.add('mp-btn-active')
      }
      if (mp.playerEl) mp.playerEl.classList.add('mp-fx-chaos')
      if (mp.isVisible) _startFx()
      _chaosBurst = true
    } else {
      if (mp.playerEl) mp.playerEl.classList.remove('mp-fx-chaos')
    }
  }

  function _resetChaos() {
    _chaosPeaks = null
    _chaosSparks = []
    _chaosBurst = false
    _chaosPrevBass = 0
    _chaosT = 0
  }

  function _stopChaos() {
    mp._chaosMode = false
    _resetChaos()
    if (mp.playerEl) mp.playerEl.classList.remove('mp-fx-chaos')
  }

  function _renderChaos(W, H, freqData, bufLen, dt) {
    const ctx = mp._fxCtx
    _chaosT += dt
    const bass = _chaosBass(freqData, bufLen)
    const hit = bass - _chaosPrevBass > 0.12 && bass > 0.3
    _chaosPrevBass = bass

    const pitch = 14, bw = 9
    const n = Math.max(2, Math.floor(W / pitch))
    const left = (W - (n - 1) * pitch) / 2
    const amp = H * 0.6
    if (!_chaosPeaks || _chaosPeaks.length !== n) _chaosPeaks = new Float32Array(n)
    // Column j: height 0..1 (bass in the middle) and hue (drifting, mirrored)
    const level = function(j) {
      const pos = j / (n - 1)
      return Math.min(1, _bandAt(Math.abs(pos - 0.5) * 2) * (0.35 + 0.65 * Math.sin(Math.PI * pos)))
    }
    const hueAt = function(j) {
      return (_fxHue + Math.abs(j / (n - 1) - 0.5) * 400 + _chaosT * 25) % 360
    }

    ctx.save()
    ctx.lineWidth = bw
    ctx.setLineDash([7, 3])  // from the bottom up: segments line up across columns
    for (let j = 0; j < n; j++) {
      const x = left + j * pitch
      const v = level(j)
      const hue = hueAt(j)
      ctx.strokeStyle = 'hsla(' + hue + ',90%,56%,0.85)'
      ctx.beginPath()
      ctx.moveTo(x, H)
      ctx.lineTo(x, H - (Math.ceil(v * amp / 10) * 10 || 10) + 3)  // whole segments only
      ctx.stroke()
      const p = _chaosPeaks[j] = Math.max(v, _chaosPeaks[j] - 0.3 * dt)
      ctx.fillStyle = 'hsla(' + hue + ',95%,74%,0.95)'
      ctx.fillRect(x - bw / 2, H - p * amp - 8, bw, 3)
    }
    ctx.restore()

    // Confetti: off the tall columns on a bass hit, from everywhere at the start
    if (hit || _chaosBurst) {
      const count = _chaosBurst ? 140 : 36
      for (let k = 0; k < count && _chaosSparks.length < _SPARK_MAX; k++) {
        const j = Math.floor(Math.random() * n)
        const v = level(j)
        if (v < 0.15 && !_chaosBurst) continue
        _chaosSparks.push({
          x: left + j * pitch, y: H - v * amp,
          vx: (Math.random() - 0.5) * 300, vy: -(250 + Math.random() * 450) * (0.6 + bass),
          size: 3 + Math.random() * 4, hue: hueAt(j), life: 1,
        })
      }
      _chaosBurst = false
    }
    _chaosSparks = _chaosSparks.filter(function(s) {
      s.vy += 900 * dt
      s.x += s.vx * dt
      s.y += s.vy * dt
      s.life -= dt / 1.4
      if (s.life <= 0 || s.y > H) return false
      ctx.globalAlpha = Math.min(1, s.life * 2)
      ctx.fillStyle = 'hsl(' + s.hue + ',95%,62%)'
      // Narrowing and widening reads as a tumbling piece of paper
      const w = s.size * Math.abs(Math.cos(s.life * 9 + s.hue))
      ctx.fillRect(s.x - w / 2, s.y, w, s.size)
      return true
    })
    ctx.globalAlpha = 1
  }

  // Bass energy 0..1 (30-150 Hz)
  function _chaosBass(freqData, bufLen) {
    const sampleRate = mp._audioCtx ? mp._audioCtx.sampleRate : 48000
    const binHz = sampleRate / _FX_FFT
    const low = Math.max(1, Math.floor(30 / binHz))
    const high = Math.min(bufLen - 1, Math.ceil(150 / binHz))
    let sum = 0
    for (let b = low; b <= high; b++) sum += freqData[b]
    return sum / ((high - low + 1) * 255)
  }

  // The canvas follows the bar through the ResizeObserver (_startFx); the
  // loop stops while paused and core's 'playing' listener (_startFx) picks it up again.
  Object.assign(mp, {
    _toggleFx,
    _startFx,
    _stopFxLoop,
    _stopChaos,
  })
})(window._mpCore)
