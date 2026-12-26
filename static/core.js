/* ============================================================================
   ONE.GY REDESIGN — core.js
   Shared behavior for every concept: nav, reveal-on-scroll, stat count-up,
   modal controller. Token/theme-agnostic. Respects prefers-reduced-motion.
   ========================================================================== */
;(function () {
  'use strict'
  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches

  // ---- Nav: scrolled state + mobile drawer -------------------------------
  function initNav () {
    var nav = document.querySelector('.rd-nav')
    var root = document.documentElement
    var toggle = document.querySelector('.rd-nav-toggle')
    if (nav) {
      var scroller = document.querySelector('.rd-scroll')
      var onScroll = function () { nav.classList.toggle('rd-scrolled', window.scrollY > 12 || (!!scroller && scroller.scrollTop > 12)) }
      window.addEventListener('scroll', onScroll, { passive: true })
      if (scroller) scroller.addEventListener('scroll', onScroll, { passive: true })
      // Read on the first frame, after the pages' own DOMContentLoaded rendering:
      // here it would force an extra style and layout pass before it.
      requestAnimationFrame(function () {
        // Keys scroll the focused element's scroller: with nothing focused, hand
        // scroll keys to the page scroller (Tab still starts at the nav).
        if (scroller && getComputedStyle(scroller).overflowY === 'auto') {
          scroller.tabIndex = -1
          var scrollKeys = [' ', 'PageDown', 'PageUp', 'ArrowDown', 'ArrowUp', 'Home', 'End']
          document.addEventListener('keydown', function (e) {
            if (document.activeElement === document.body && scrollKeys.indexOf(e.key) >= 0) scroller.focus({ preventScroll: true })
          }, true)
        }
        onScroll()
      })
    }
    if (toggle) {
      toggle.addEventListener('click', function (e) {
        e.stopPropagation()
        root.classList.toggle('rd-nav-open')
        toggle.setAttribute('aria-expanded', root.classList.contains('rd-nav-open') ? 'true' : 'false')
        if (root.classList.contains('rd-nav-open')) Update.note()
      })
      document.addEventListener('click', function (e) {
        if (!root.classList.contains('rd-nav-open')) return
        var drawer = document.querySelector('.rd-nav-drawer')
        if (drawer && !drawer.contains(e.target) && !toggle.contains(e.target)) {
          root.classList.remove('rd-nav-open')
          toggle.setAttribute('aria-expanded', 'false')
        }
      })
    }

    function closeMenus (except) {
      document.querySelectorAll('.rd-menu.is-open').forEach(function (m) {
        if (m === except) return
        m.classList.remove('is-open')
        var b = m.querySelector('[data-menu-btn]')
        if (b) b.setAttribute('aria-expanded', 'false')
      })
    }
    document.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-menu-btn]')
      if (btn) {
        var m = btn.closest('.rd-menu')
        var open = m.classList.contains('is-open')
        closeMenus(m)
        if (!open) {
          m.classList.add('is-open'); btn.setAttribute('aria-expanded', 'true')
          if (m.querySelector('[data-build-note]')) Update.note()
        }
        else { m.classList.remove('is-open'); btn.setAttribute('aria-expanded', 'false') }
        return
      }
      if (!e.target.closest('.rd-menu-pop')) closeMenus(null)
    })
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return
      closeMenus(null)
      root.classList.remove('rd-nav-open')
      if (toggle) toggle.setAttribute('aria-expanded', 'false')
    })
    // In the player shell (shell-bridge.js) a click on the player never reaches
    // this document: leaving it closes the menus instead
    if (window.__onegyBridge) window.addEventListener('blur', function () {
      closeMenus(null)
      root.classList.remove('rd-nav-open')
      if (toggle) toggle.setAttribute('aria-expanded', 'false')
    })

    var nb = document.getElementById('notesNavBadge')
    if (nb && window.fetch) {
      fetch('/notes/api/unread-count', { headers: { 'X-Requested-With': 'XMLHttpRequest' } })
        .then(function (r) { return r.json() })
        .then(function (d) {
          // Pending (not yet accepted) notes have no accept/reject UI to clear them.
          var n = d.unread || 0
          if (n > 0) { nb.textContent = n; nb.hidden = false }
        })
        .catch(function () {})
    }
  }

  // ---- Admin notification banners (overlay the shared nav on every page) --
  function initNotifs () {
    var host = document.getElementById('rdNotifBanners')
    // data-none: the server has no banner live and no one-shot trigger waiting (_nav.html).
    if (!host || !window.fetch || host.hasAttribute('data-none')) return

    // The banner stack covers the nav; reserve its actual height on wrapped lines.
    var nav = document.querySelector('.rd-nav')
    new ResizeObserver(function () {
      var height = host.offsetHeight
      if (height) document.body.style.setProperty('--nav-h', height + 'px')
      else document.body.style.removeProperty('--nav-h')
      if (nav) nav.inert = height > 0
    }).observe(host)

    var SS_KEY = 'onegy_notif_dismissed_session'
    var LS_KEY = 'onegy_notif_dismissed_always'

    function readIds (storage, key) {
      try {
        var v = JSON.parse(storage.getItem(key) || '[]')
        return Array.isArray(v) ? v : []
      } catch (e) { return [] }
    }
    function addId (storage, key, id) {
      var ids = readIds(storage, key)
      if (ids.indexOf(id) < 0) {
        ids.push(id)
        try { storage.setItem(key, JSON.stringify(ids)) } catch (e) {}
      }
    }
    function rememberDismiss (n) {
      if (!n || n.id == null) return
      if ((n.display_trigger || 'always') === 'always') addId(localStorage, LS_KEY, n.id)
      else addId(sessionStorage, SS_KEY, n.id)
    }

    function esc (s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
      })
    }
    function safeColor (v) {
      return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(v || '')) ? String(v) : ''
    }
    function fgFor (hex) {
      var h = hex.slice(1)
      if (h.length === 3) h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2)
      var lin = [0, 2, 4].map(function (i) {
        var v = parseInt(h.slice(i, i + 2), 16) / 255
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
      })
      var luminance = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
      return (luminance + 0.05) / 0.05 > 1.05 / (luminance + 0.05) ? 'black' : 'white'
    }
    function csrfToken () {
      var m = document.querySelector('meta[name="csrf-token"]')
      return m ? m.getAttribute('content') : ''
    }
    function drop (bar) {
      if (bar && bar.parentNode) bar.parentNode.removeChild(bar)
    }

    function render (list) {
      var sessionDismissed = readIds(sessionStorage, SS_KEY)
      var alwaysDismissed = readIds(localStorage, LS_KEY)
      list.forEach(function (n) {
        if (!n || n.id == null || !n.message) return
        var trigger = n.display_trigger || 'always'
        if (trigger === 'always' && alwaysDismissed.indexOf(n.id) >= 0) return
        if (trigger !== 'always' && sessionDismissed.indexOf(n.id) >= 0) return
        var bar = document.createElement('div')
        bar.className = 'rd-notif'
        var bg = safeColor(n.bg_color)
        if (bg) { bar.style.background = bg; bar.style.color = fgFor(bg) }
        bar.innerHTML = '<div class="rd-notif-inner">' +
          '<div class="rd-notif-copy">' +
            '<p class="rd-notif-msg">' + esc(n.message) + '</p>' +
          '</div>' +
          '<button class="rd-notif-x" type="button" aria-label="Dismiss notification">&times;</button>' +
        '</div>'
        bar.querySelector('.rd-notif-x').addEventListener('click', function () {
          rememberDismiss(n)
          drop(bar)
          fetch('/api/notifications/' + encodeURIComponent(n.id) + '/dismiss', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-CSRFToken': csrfToken() }
          }).catch(function () {})
        })
        host.appendChild(bar)
        var secs = parseInt(n.dismiss_seconds, 10)
        if (n.auto_dismiss && isFinite(secs) && secs > 0) setTimeout(function () { drop(bar) }, secs * 1000)
      })
    }

    fetch('/api/notifications/active', { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Requested-With': 'XMLHttpRequest' } })
      .then(function (r) { return r.ok ? r.json() : [] })
      .then(function (d) { if (Array.isArray(d) && d.length) render(d) })
      .catch(function () {})
  }

  // ---- Reveal on scroll --------------------------------------------------
  function initReveal () {
    var els = document.querySelectorAll('.rd-reveal')
    if (!els.length) return
    if (reduced || !('IntersectionObserver' in window)) {
      els.forEach(function (el) { el.classList.add('rd-in') })
      return
    }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) { entry.target.classList.add('rd-in'); io.unobserve(entry.target) }
      })
    }, { threshold: 0.14, rootMargin: '0px 0px -48px 0px' })
    els.forEach(function (el) { io.observe(el) })
  }

  // ---- Stat count-up -----------------------------------------------------
  function initCountUp () {
    var nums = document.querySelectorAll('.rd-count')
    if (!nums.length || reduced || !('IntersectionObserver' in window)) return
    function animate (el) {
      var finalText = el.getAttribute('data-final') || el.textContent
      var m = finalText.match(/([\d.,]+)/)
      if (!m) return
      var clean = m[1].replace(/,/g, '')
      var target = parseFloat(clean)
      if (!isFinite(target) || target <= 0) return
      var decimals = (clean.split('.')[1] || '').length
      var thousands = m[1].indexOf(',') !== -1
      var DUR = 1400, start = null
      function fmt (v) {
        var s = v.toFixed(decimals)
        if (thousands) s = s.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
        return s
      }
      function tick (ts) {
        if (start === null) start = ts
        var p = Math.min((ts - start) / DUR, 1)
        var eased = 1 - Math.pow(1 - p, 3)
        if (p < 1) { el.textContent = finalText.replace(m[1], fmt(target * eased)); requestAnimationFrame(tick) }
        else { el.textContent = finalText }
      }
      el.textContent = finalText.replace(m[1], fmt(0))
      requestAnimationFrame(tick)
    }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) { animate(entry.target); io.unobserve(entry.target) }
      })
    }, { threshold: 0.5 })
    nums.forEach(function (el) { io.observe(el) })
  }

  async function copyText (text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try { await navigator.clipboard.writeText(text); return } catch (e) {}
    }
    var previous = document.activeElement
    var field = document.createElement('textarea')
    field.value = text
    field.readOnly = true
    field.style.cssText = 'position:fixed;left:-9999px;top:0'
    document.body.appendChild(field)
    try {
      field.select()
      if (!document.execCommand('copy')) throw new Error('Copy failed')
    } finally {
      field.remove()
      if (previous) previous.focus({ preventScroll: true })
    }
  }

  function flashCopied (button) {
    if (!button._copyTimer) button._copyLabel = button.textContent
    clearTimeout(button._copyTimer)
    button.textContent = 'Copied'
    button.classList.add('is-copied')
    button._copyTimer = setTimeout(function () {
      button.textContent = button._copyLabel
      button.classList.remove('is-copied')
      button._copyTimer = null
    }, 1500)
  }

  // ---- Modal controller --------------------------------------------------
  // Each feature owns its close action (history, pending promises, etc.).
  // Track the order of opening, not the order of dialogs in the document.
  var dialogs = []
  function focusTargets (modal) {
    return Array.from(modal.querySelectorAll('button, a[href], input, select, textarea, [tabindex], [contenteditable="true"], audio[controls], video[controls]')).filter(function (el) {
      return el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[hidden], [inert], [aria-hidden="true"]') && el.getClientRects().length && getComputedStyle(el).visibility === 'visible'
    })
  }
  function watchModal (modal) {
    var opener
    function sync () {
      var index = dialogs.indexOf(modal)
      if (modal.matches('.rd-open, .manage-modal-visible, .preview-visible, .ucm-visible')) {
        if (index !== -1) return
        dialogs.push(modal)
        opener = document.activeElement
        var targets = focusTargets(modal)
        var first = targets.find(function (el) { return el.matches('[autofocus], [data-autofocus]') }) || targets[0]
        if (first && !modal.contains(opener)) first.focus({ preventScroll: true })
      } else if (index !== -1) {
        dialogs.splice(index, 1)
        if (index === dialogs.length && opener && opener.isConnected && (modal.contains(document.activeElement) || document.activeElement === document.body)) {
          opener.focus({ preventScroll: true })
        }
        opener = null
      }
    }
    new MutationObserver(sync).observe(modal, { attributes: true, attributeFilter: ['class'] })
    sync()
  }
  function initModals () {
    document.querySelectorAll('.rd-modal[role="dialog"], #manageModal, #previewModal').forEach(watchModal)
    function open (id) {
      var modal = document.getElementById(id)
      if (!modal) return
      modal.classList.add('rd-open')
      modal.setAttribute('aria-hidden', 'false')
      document.documentElement.style.overflow = 'hidden'
    }
    function close (modal) {
      if (!modal) return
      modal.classList.remove('rd-open')
      modal.setAttribute('aria-hidden', 'true')
      document.documentElement.style.overflow = ''
    }
    document.addEventListener('click', function (e) {
      var opener = e.target.closest('[data-rd-modal-open]')
      if (opener) { e.preventDefault(); open(opener.getAttribute('data-rd-modal-open')); return }
      if (e.target.closest('[data-rd-modal-close]') || e.target.classList.contains('rd-modal-overlay')) {
        close(e.target.closest('.rd-modal'))
      }
    })
    document.addEventListener('keydown', function (e) {
      var modal = dialogs[dialogs.length - 1]
      if (!modal || e.key !== 'Escape' || e.defaultPrevented) return
      var dismiss = modal.querySelector('.rd-modal-close, .manage-modal-close, .preview-close, .ucm-btn-cancel')
      if (!dismiss) return
      e.preventDefault()
      e.stopImmediatePropagation()
      dismiss.click()
    }, true)
    document.addEventListener('keydown', function (e) {
      var modal = dialogs[dialogs.length - 1]
      if (!modal || e.key !== 'Tab' || e.defaultPrevented) return
      var targets = focusTargets(modal)
      var index = targets.indexOf(document.activeElement)
      if (index < 0 || index === (e.shiftKey ? 0 : targets.length - 1)) {
        e.preventDefault()
        if (targets.length) targets[e.shiftKey ? targets.length - 1 : 0].focus()
      }
    })
  }

  // ---- Marquee: seamless on ANY screen width -----------------------------
  // The CSS fallback shifts by -50% across two groups, which only loops
  // cleanly when one group is wider than the viewport. On wide screens that
  // leaves a gap. Here we measure one group, clone it until the track fills
  // the viewport plus one group, then shift by exactly one group width — so
  // after each cycle the content is identical (seamless) at any size.
  function initMarquee () {
    var marquees = document.querySelectorAll('.rd-marquee')
    if (!marquees.length) return
    var SPEED = 55 // px per second — constant visual speed regardless of width

    function build (m) {
      var track = m.querySelector('.rd-marquee-track')
      if (!track) return
      var groups = track.querySelectorAll('.rd-marquee-group')
      if (!groups.length) return
      // Reset to a single reference group, then (re)build.
      for (var i = groups.length - 1; i >= 1; i--) groups[i].remove()
      track.classList.remove('rd-marquee-js')
      track.style.animationDuration = ''
      if (reduced) { track.style.animation = 'none'; return }

      var base = track.querySelector('.rd-marquee-group')
      var unit = base.getBoundingClientRect().width
      if (!unit) return
      // Fill the viewport plus one unit (so the viewport is always covered as
      // the leading unit scrolls out), and never fewer than two copies.
      var need = m.getBoundingClientRect().width + unit
      var total = unit, copies = 1
      while (total < need || copies < 2) {
        track.appendChild(base.cloneNode(true))
        total += unit
        copies++
      }
      track.style.setProperty('--rd-marquee-shift', unit + 'px')
      track.style.animationDuration = (unit / SPEED) + 's'
      track.classList.add('rd-marquee-js')
    }

    function buildAll () { marquees.forEach(build) }
    buildAll()
    // Fonts change measured widths — rebuild once they're ready.
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(buildAll)
    var t
    window.addEventListener('resize', function () { clearTimeout(t); t = setTimeout(buildAll, 200) }, { passive: true })
  }

  // ---- New UI build: reload into it at a safe moment ---------------------
  // <meta name="onegy-build"> is the build this page came from; GET /api/build
  // the server's. A new build seen twice a minute apart (a promote that rolls
  // back does not count) is applied at once when the page is hidden or idle
  // and nothing is in progress; else a toast offers it and it waits. A breaking
  // build (old pages break on the new API) reloads once nothing is in
  // progress, even while someone looks. Pages poll at their own phase, so
  // their reloads spread over CHECK_MS by themselves. A build the server has
  // run for STABLE_S is past any rollback and needs no second look, so a page
  // someone comes back to (a phone resuming a frozen tab) reloads at once.
  // The reload keeps the place: scroll positions and what pages add on
  // 'onegy:update' come back as OneGyUpdate.resume.
  var Update = (function () {
    var CHECK_MS = 10 * 60 * 1000, MIN_GAP_MS = 60 * 1000, CONFIRM_MS = 75 * 1000, STABLE_S = 300
    var IDLE_MS = 5 * 60 * 1000, TICK_MS = 30 * 1000, TYPED_MS = 30 * 60 * 1000, BACK_MS = 5000
    var RESUME_KEY = 'onegy_update_resume', RESUME_MS = 60 * 1000, SCROLL_TRIES = 50
    var TEXT = 'textarea, input:not([type=search]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=color])'
    var meta = document.querySelector('meta[name="onegy-build"]')
    var nativeFetch = window.fetch
    var lastCheck = 0, lastInput = Date.now(), seen = null, ready = null, toast = null, tick = null, net = 0
    var typed = null, typedAt = 0, back = 0
    // In the player shell (shell-bridge.js) a reload takes the top window with
    // it (player and page from the same build), never while music plays there
    var shell = null
    try { if (window.__onegyBridge) shell = window.top.OneGyShell } catch (e) {}

    // What the page before an update reload left for this one (same URL, just now).
    var resume = null
    try {
      resume = JSON.parse(sessionStorage.getItem(RESUME_KEY))
      sessionStorage.removeItem(RESUME_KEY)
    } catch (e) {}
    if (!resume || resume.at !== location.pathname + location.search || Date.now() - resume.t > RESUME_MS) resume = null

    function keepPlace () {
      var keep = { at: location.pathname + location.search, t: Date.now(), scroll: {} }
      ;[].forEach.call(document.querySelectorAll('[id]'), function (el) { if (el.scrollTop > 0) keep.scroll[el.id] = el.scrollTop })
      if (window.scrollY > 0) keep.scroll[''] = window.scrollY
      window.dispatchEvent(new CustomEvent('onegy:update', { detail: keep }))
      try { sessionStorage.setItem(RESUME_KEY, JSON.stringify(keep)) } catch (e) {}
    }

    // Lists render after their data arrives: keep trying until each position
    // holds, the tries run out or someone scrolls.
    function restoreScroll (map) {
      var tries = 0, events = ['wheel', 'touchstart', 'keydown', 'pointerdown']
      var stop = function () {
        clearInterval(timer)
        events.forEach(function (t) { document.removeEventListener(t, stop, true) })
      }
      var timer = setInterval(function () {
        Object.keys(map).forEach(function (id) {
          var el = id ? document.getElementById(id) : document.scrollingElement
          if (!el) return
          el.scrollTop = map[id]
          if (Math.abs(el.scrollTop - map[id]) <= 1) delete map[id]
        })
        if (!Object.keys(map).length || ++tries >= SCROLL_TRIES) stop()
      }, 100)
      events.forEach(function (t) { document.addEventListener(t, stop, { capture: true, passive: true }) })
    }

    // Network work in flight: uploads (XHR) and fetches until their body is read.
    function hold (p) {
      net++
      var done = function () { net-- }
      p.then(done, done)
      return p
    }
    if (window.XMLHttpRequest) {
      var send = XMLHttpRequest.prototype.send
      XMLHttpRequest.prototype.send = function () {
        var open = true
        var end = function () { if (open) { open = false; net-- } }
        net++
        this.addEventListener('loadend', end, { once: true })
        try { return send.apply(this, arguments) } catch (e) { end(); throw e }
      }
    }
    if (nativeFetch) {
      window.fetch = function () {
        return hold(nativeFetch.apply(window, arguments)).then(function (r) {
          ['arrayBuffer', 'blob', 'json', 'text', 'formData'].forEach(function (m) {
            var read = r[m]
            if (read) r[m] = function () { return hold(read.apply(r, arguments)) }
          })
          return r
        })
      }
    }

    // The field someone typed in last (a script filling a field in is not typing).
    document.addEventListener('input', function (e) {
      if (e.isTrusted && e.target.matches && e.target.matches(TEXT)) { typed = e.target; typedAt = Date.now() }
    }, true)
    function shown (el) {
      return el.checkVisibility ? el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true }) : el.getClientRects().length > 0
    }

    // What must never be reloaded under its user is marked data-update-hold
    // while it is on screen (the "Preparing download" page, a key shown once,
    // a page that answered a form post).
    function busy () {
      if (net > 0 || [].some.call(document.querySelectorAll('[data-update-hold]'), shown)) return true
      try { if (shell && typeof shell.busy === 'function' && shell.busy()) return true } catch (e) {}
      if (window.OneGyCrypto && OneGyCrypto.busy && OneGyCrypto.busy()) return true
      // Every page's unsaved-work and upload guard is a cancelling beforeunload listener.
      var ev = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(ev)
      if (ev.defaultPrevented) return true
      if ([].some.call(document.querySelectorAll('audio, video'), function (m) { return !m.paused })) return true
      // Text typed a short while ago and still on screen: a form not sent yet.
      return !!typed && Date.now() - typedAt < TYPED_MS && !!typed.value && typed.isConnected && shown(typed)
    }

    function fetchBuild () {
      return nativeFetch('/api/build', { cache: 'no-store', credentials: 'omit' })
        .then(function (r) { return r.ok ? r.json() : null })
        .catch(function () { return null })
    }

    // Never into a server that does not answer (mid-promote: the tab would sit
    // on an error page); back on this page's build (a rollback) there is nothing to do.
    function reload () {
      fetchBuild().then(function (d) {
        if (!d || !d.build) return
        if (d.build !== meta.content) { if (busy()) return; keepPlace(); (shell ? window.top : window).location.reload(); return }
        clearInterval(tick)
        if (toast) toast.remove()
        ready = seen = toast = null
      })
    }

    function showNotice () {
      if (toast && toast.isConnected) return
      var host = document.getElementById('toastContainer')
      if (!host) return
      toast = document.createElement('div')
      toast.className = 'toast-message toast-info'
      toast.setAttribute('role', 'status')
      toast.textContent = ready.breaking ? 'ONE.GY was updated and reloads in a moment' : 'ONE.GY was updated'
      var btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'rd-btn rd-btn-ghost rd-btn-sm'
      btn.textContent = 'Reload'
      btn.addEventListener('click', function () { keepPlace(); (shell ? window.top : window).location.reload() })
      toast.appendChild(btn)
      host.appendChild(toast)
    }

    function apply () {
      if (!ready) return
      var now = Date.now(), returning = now - back < BACK_MS
      var idle = document.hidden || now - lastInput >= IDLE_MS || returning
      // A breaking build waits one tick with its notice up.
      if ((idle || (ready.breaking && toast)) && !busy()) { reload(); return }
      // The page's own refresh on coming back is still in flight.
      if (returning) { setTimeout(apply, 500); return }
      showNotice()
    }

    function check (force) {
      var now = Date.now()
      if (ready || (!force && now - lastCheck < MIN_GAP_MS)) return
      lastCheck = now
      fetchBuild().then(function (d) {
        if (!d || !d.build || ready) return
        if (d.build === meta.content) { seen = null; return }
        if (!(d.age >= STABLE_S)) {
          if (!seen || seen.build !== d.build) {
            seen = { build: d.build, at: now }
            setTimeout(function () { check(true) }, CONFIRM_MS)
            return
          }
          if (now - seen.at < MIN_GAP_MS) return
        }
        ready = { breaking: String(d.breaking) !== meta.getAttribute('data-breaking') }
        tick = setInterval(apply, TICK_MS)
        apply()
      })
    }

    // The account menu's quiet line: the build, and when this browser got it.
    // The date is written when a menu holding the line first opens (initNav):
    // a page's first Intl call costs tens of ms on a slow phone.
    var buildAt = 0
    function buildNote () {
      try {
        if (localStorage.getItem('onegy_build') !== meta.content) {
          localStorage.setItem('onegy_build', meta.content)
          localStorage.setItem('onegy_build_at', Date.now())
        }
        buildAt = +localStorage.getItem('onegy_build_at')
      } catch (e) {}
    }
    function showBuildNote () {
      if (!buildAt) return
      var when = new Date(buildAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      buildAt = 0
      ;[].forEach.call(document.querySelectorAll('[data-build-note]'), function (el) { el.textContent += ' · updated ' + when })
    }

    // After an update reload, say so once someone is looking.
    function sayUpdated () {
      if (document.hidden || !window.showToast) return
      document.removeEventListener('visibilitychange', sayUpdated)
      showToast('ONE.GY was updated', 'info')
    }

    function init () {
      if (resume && resume.scroll) restoreScroll(resume.scroll)
      if (resume) { document.addEventListener('visibilitychange', sayUpdated); sayUpdated() }
      if (meta) buildNote()
      if (!meta || !nativeFetch) return
      var touch = function () { lastInput = Date.now() }
      ;['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll'].forEach(function (t) {
        document.addEventListener(t, touch, { capture: true, passive: true })
      })
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) { apply(); return }
        // Back after a while away: the moment to reload, before the first click.
        if (Date.now() - lastInput >= IDLE_MS) back = Date.now()
        if (ready) apply(); else check()
      })
      window.addEventListener('focus', function () { check() })
      window.addEventListener('pageshow', function (e) { if (e.persisted) check() })
      window.addEventListener('online', function () { check() })
      setInterval(function () { check() }, CHECK_MS)
    }

    return { init: init, busy: busy, hold: hold, resume: resume, note: showBuildNote, keepPlace: keepPlace }
  })()
  // ONE.GY Desktop asks before an update restart (desktop/docs/site-bridge.md).
  // keepPlace: the player shell saves the page's place before it reloads (player-shell.js)
  window.OneGyUpdate = { busy: Update.busy, hold: Update.hold, resume: Update.resume, keepPlace: Update.keepPlace }

  // ---- Remote backup status of a file (backup_status in the file APIs) ---
  // label for lists, text for details, tone as in .rd-pill, icon as SVG. An
  // unknown status gives null: nothing is shown. Only backed_up may ever look
  // like a finished backup.
  var CLOUD = '<path d="M7 18.5a4.5 4.5 0 0 1-.6-9A6 6 0 0 1 18 8.8a4.9 4.9 0 0 1-.4 9.7z"/>'
  var DISK = '<rect x="3.5" y="13" width="17" height="6.5" rx="2"/><path d="m5 13 2.4-6.6A2 2 0 0 1 9.3 5h5.4a2 2 0 0 1 1.9 1.4L19 13"/><path d="M16.5 16.3h.01"/>'
  var BACKUP = {
    guest: { label: 'Local only', text: 'Local only', note: 'Quick shares made without an account are never backed up.', tone: '', icon: DISK },
    size: { label: 'Local only', text: 'Local only, too large for remote backup', note: 'This file is too large for remote backup. Keep another copy.', tone: 'warn', icon: DISK },
    pending: { label: 'Backup pending', text: 'Pending, not backed up yet', note: 'This file is waiting for its remote backup.', tone: '', icon: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>' },
    backed_up: { label: 'Backed up', text: 'Backed up', note: 'A verified copy is stored on a remote server.', tone: 'good', icon: CLOUD + '<path d="m9 13.2 2.2 2.1 4-4.2"/>' },
    failed: { label: 'Backup failed', text: 'Failed, will be tried again', note: 'The remote backup of this file failed. It is tried again automatically. Keep another copy.', tone: 'bad', icon: '<path d="M10.4 4.6 2.6 18a1.8 1.8 0 0 0 1.6 2.7h15.6a1.8 1.8 0 0 0 1.6-2.7L13.6 4.6a1.8 1.8 0 0 0-3.2 0z"/><path d="M12 10v4M12 17.2h.01"/>' },
    unavailable: { label: 'No remote backup', text: 'None, stored on this server only', note: 'This file has no confirmed remote copy, for example because remote backup is turned off. Keep another copy.', tone: '', icon: CLOUD + '<path d="M4 4l16 16"/>' }
  }
  window.OneGyBackup = {
    info: function (status) {
      var b = Object.prototype.hasOwnProperty.call(BACKUP, status) ? BACKUP[status] : null
      return b && {
        label: b.label, text: b.text, note: b.note, tone: b.tone,
        icon: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + b.icon + '</svg>'
      }
    }
  }

    document.addEventListener('submit', function (e) {
      var form = e.target && e.target.closest ? e.target.closest('form.js-logout-form') : null
      if (!form) return
      try { if (window.OneGyCrypto && OneGyCrypto.clearSessionKeys) OneGyCrypto.clearSessionKeys() } catch (err) {}
      try { sessionStorage.clear() } catch (err) {}
      // Signing out ends quick unlock in this browser (quick-unlock.js): the
      // record goes, and its id rides along so the server drops its half too.
      try {
        var quick = JSON.parse(localStorage.getItem('onegy_quick_unlock') || 'null')
        localStorage.removeItem('onegy_quick_unlock')
        if (quick && quick.id) {
          var field = document.createElement('input')
          field.type = 'hidden'; field.name = 'quick_unlock_id'; field.value = quick.id
          form.appendChild(field)
        }
      } catch (err) {}
    })

    function boot () { initNav(); initNotifs(); initReveal(); initCountUp(); initModals(); initMarquee(); Update.init() }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot)
  else boot()

  window.OneGyRedesign = { copyText: copyText, flashCopied: flashCopied, watchModal: watchModal, initNav: initNav, initNotifs: initNotifs, initReveal: initReveal, initCountUp: initCountUp, initModals: initModals, initMarquee: initMarquee, reduced: reduced }
})()
