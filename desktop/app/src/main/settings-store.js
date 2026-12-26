// App-owned settings (window, autostart, theme, server, zoom, updates,
// notifications) in a small JSON file in userData. Engine settings live in the
// engine. Every value from a renderer is validated here; unknown keys are
// dropped. `theme` follows the website's own theme switch (site-preload).
'use strict';

const fs = require('fs');
const path = require('path');
const { ZOOM_LEVELS } = require('./shortcuts');

const DEFAULT_SERVER = 'https://one.gy';
const NOTIFY_KINDS = ['conflict', 'issue', 'mass_delete', 'transfer', 'revoked', 'info'];

const DEFAULTS = Object.freeze({
  server_url: DEFAULT_SERVER,
  saved_servers: Object.freeze([]),
  launch_at_login: true,
  start_minimized: false,
  close_to_tray: true,
  theme: 'frost-dark',
  site_zoom: 1,
  update_channel: 'stable',
  auto_update: true,
  prevent_sleep: true,
  file_manager_integration: true, // status icons and "Open on one.gy" in the file manager (shell-integration.js)
  linux_x11: true, // GNOME on Wayland: run through XWayland so the tray popover can sit under the tray icon (main.js)
  lock_after_minutes: 30, // app lock after this much system idle time (0 = only on start, sleep and screen lock)
  lock_on_hide: false, // also lock when the window is minimized or closed to the tray
  app_lock_seen: false, // this computer was last seen signed in with the app lock on (main.js keeps it, for starts where the engine is slow to answer)
  default_upload_folder: null, // {id, path}: one.gy folder for tray Upload…
  default_download_dir: '', // local folder for manual downloads ('' = ask)
  paused_until: null, // ms timestamp: tray "Pause for 1 hour" resumes then (main.js)
  notify: Object.freeze(Object.fromEntries(NOTIFY_KINDS.map((k) => [k, true]))),
});

const bool = (v) => (typeof v === 'boolean' ? v : undefined);
const oneOf = (...allowed) => (v) => (allowed.includes(v) ? v : undefined);

// Returns the origin of an https URL (no path, no credentials), or undefined.
function normalizeServerUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  let url;
  try { url = new URL(value.trim()); } catch { return undefined; }
  if (url.protocol !== 'https:' || url.username || url.password) return undefined;
  return url.origin;
}

const VALIDATORS = {
  server_url: normalizeServerUrl,
  saved_servers: (items) => {
    if (!Array.isArray(items) || items.length > 64) return undefined;
    const servers = new Map();
    for (const item of items) {
      const url = normalizeServerUrl(item?.url);
      const name = typeof item?.name === 'string' && item.name.trim();
      if (!url || servers.has(url) || !name || name.length > 64) return undefined;
      servers.set(url, { name, url });
    }
    return [...servers.values()];
  },
  launch_at_login: bool,
  start_minimized: bool,
  close_to_tray: bool,
  theme: oneOf('frost', 'frost-dark'),
  site_zoom: oneOf(...ZOOM_LEVELS),
  update_channel: oneOf('stable', 'beta'),
  auto_update: bool,
  prevent_sleep: bool,
  file_manager_integration: bool,
  linux_x11: bool,
  lock_after_minutes: oneOf(0, 5, 15, 30, 60, 240),
  lock_on_hide: bool,
  app_lock_seen: bool,
  default_upload_folder: (v) => {
    if (v === null) return null;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    const idOk = v.id === null || (Number.isSafeInteger(v.id) && v.id > 0);
    const pathOk = typeof v.path === 'string' && v.path.startsWith('/') && v.path.length <= 4096;
    return idOk && pathOk ? { id: v.id, path: v.path } : undefined;
  },
  default_download_dir: (v) => (v === '' || (typeof v === 'string' && v.length <= 4096 && path.isAbsolute(v)) ? v : undefined),
  paused_until: (v) => (v === null || (Number.isSafeInteger(v) && v > 0) ? v : undefined),
  notify: (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    const out = {};
    for (const k of NOTIFY_KINDS) if (typeof v[k] === 'boolean') out[k] = v[k];
    return out;
  },
};

// Applies the valid keys of `patch` on top of `base`; returns { value, errors }.
function applyPatch(base, patch) {
  const value = { ...base, notify: { ...base.notify } };
  const errors = [];
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { value, errors: ['patch must be an object'] };
  }
  for (const [key, raw] of Object.entries(patch)) {
    const validate = VALIDATORS[key];
    const clean = validate ? validate(raw) : undefined;
    if (clean === undefined) { errors.push(`invalid ${key}`); continue; }
    value[key] = key === 'notify' ? { ...value.notify, ...clean } : clean;
  }
  return { value, errors };
}

class SettingsStore {
  constructor(dir) {
    this.file = path.join(dir, 'settings.json');
    this.listeners = new Set();
    this.data = this.load();
  }

  load() {
    let stored = {};
    try {
      stored = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Kept aside: the next save would overwrite it.
        const aside = `${this.file}.corrupt-${Date.now()}`;
        try { fs.renameSync(this.file, aside); } catch { /* unreadable, not movable */ }
        console.error(`[SETTINGS] unreadable ${this.file} (kept as ${aside}), using defaults: ${err.message}`);
      }
    }
    return applyPatch(DEFAULTS, stored).value;
  }

  get() {
    const { saved_servers, notify } = this.data;
    return { ...this.data, saved_servers: saved_servers.map((s) => ({ ...s })), notify: { ...notify } };
  }

  // Validates and persists; returns { settings, errors }.
  set(patch) {
    const { value, errors } = applyPatch(this.data, patch);
    const before = this.data;
    this.save(value); // throws before anything changed
    this.data = value;
    for (const fn of this.listeners) fn(this.get(), before);
    return { settings: this.get(), errors };
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // Atomic write: temp file in the same directory, then rename.
  save(data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* the original error matters */ }
      throw err;
    }
  }
}

module.exports = { SettingsStore, DEFAULTS, DEFAULT_SERVER, NOTIFY_KINDS, normalizeServerUrl, applyPatch };
