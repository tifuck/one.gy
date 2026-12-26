// App lifecycle: single instance, engine supervision, window, tray, autostart,
// close-to-tray, power-save blocker while syncing, the website bridge status
// push, updates and quit.
'use strict';

const fs = require('fs');
const path = require('path');
const {
  app, dialog, Menu, Notification, powerMonitor, powerSaveBlocker, session, shell,
} = require('electron');
const { registerScheme, handleScheme } = require('./protocol');
const { hardenApp } = require('./security');
const { SettingsStore } = require('./settings-store');
const { EngineSupervisor } = require('./engine');
const { MainWindow, BACKGROUND, SETTINGS_SCREENS } = require('./window');
const { registerIpc } = require('./ipc');
const { AppTray } = require('./tray');
const { TrayPopover, isGnomeWayland } = require('./tray-popover');
const { createNotifier } = require('./notify');
const { startUpdater } = require('./updater');
const { watchEnvironment } = require('./environment');
const { SyncStatus, appLocked, sameServer, throttle } = require('./sync-status');
const { isSitePath, resumeSitePath, isLockFreePath, LOCKED_PATH } = require('./site-nav');
const { applyShellIntegration } = require('./shell-integration');
const { pickedFiles } = require('./ui-methods');

const SITE_STATUS_EVERY_MS = 500; // site-bridge.md: at most 2 updates per second
const IDLE_CHECK_MS = 30 * 1000;
const SITE_DECIDE_MAX_MS = 8000; // load the site anyway when the engine says nothing
const RESUME_PANELS = new Set(['syncs', 'transfers', 'issues', 'settings', ...SETTINGS_SCREENS]); // also what the tray popover may open
const MAX_PAUSE_MS = 24 * 60 * 60 * 1000;
const RESUME_RETRY_MIN_MS = 5 * 1000; // a failed resume at the end of a timed pause retries after this, doubling
const RESUME_RETRY_MAX_MS = 5 * 60 * 1000;
const RESIGN_EVERY_MS = 30 * 1000; // device mode: sign a site view that lost its session in again, at most this often
const UPDATE_IDLE_S = 20 * 60; // a ready update restarts a visible window after this long without input
// Wayland gives apps no system idle time (always 0, XWayland too), so there the
// idle lock counts the time since the last input in this app's own windows.
const NO_SYSTEM_IDLE = process.platform === 'linux' && (process.env.XDG_SESSION_TYPE === 'wayland' || Boolean(process.env.WAYLAND_DISPLAY));

const APP_ID = 'gy.one.desktop';
const ENGINE_EXE = process.platform === 'win32' ? 'onegy.exe' : 'onegy';
const DEV = !app.isPackaged;
const parseUrl = (u) => {
  try { return new URL(u); } catch { return null; }
};
const argValue = (name, argv = process.argv) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
// Window bounds from relaunch-state.json, or null.
const cleanBounds = (b) => (b && ['x', 'y', 'width', 'height'].every((k) => Number.isSafeInteger(b[k])) && b.width >= 760 && b.height >= 520
  ? { x: b.x, y: b.y, width: b.width, height: b.height } : null);

// GNOME on Wayland places every window itself, so the tray popover would open
// mid-screen; under XWayland it sits under the tray icon. The display backend
// is chosen before this script runs, so start once more with the switch
// (an explicit --ozone-platform, or the linux_x11 setting off, keeps Wayland).
function relaunchUnderX11() {
  if (!isGnomeWayland(process.env) || process.argv.some((a) => a.startsWith('--ozone-platform'))) return false;
  if (!new SettingsStore(app.getPath('userData')).get().linux_x11) return false;
  app.relaunch({ execPath: process.env.APPIMAGE || process.execPath, args: [...process.argv.slice(1), '--ozone-platform=x11'] });
  app.exit(0);
  return true;
}

registerScheme();
hardenApp();
app.setAppUserModelId(APP_ID);

if (relaunchUnderX11()) {
  // the next process takes over
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  start();
}

function engineCommand() {
  if (DEV && process.argv.includes('--mock-engine')) {
    return {
      command: process.execPath,
      args: [path.join(__dirname, '..', '..', 'dev', 'mock-engine.js')],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }
  // Dev runs use what `npm run build:engine` writes (the same place the installer build copies from).
  const dir = DEV ? path.join(__dirname, '..', '..', 'resources', 'engine') : path.join(process.resourcesPath, 'engine');
  return { command: path.join(dir, ENGINE_EXE), args: ['daemon'], env: {} };
}

// Windows: Run key via Electron. Linux: XDG autostart entry. Dev runs skip it.
function applyAutostart(enabled) {
  if (DEV) return;
  if (process.platform === 'win32') {
    app.setLoginItemSettings({ openAtLogin: enabled, args: ['--hidden'] });
    return;
  }
  if (process.platform !== 'linux') return;
  const file = path.join(app.getPath('appData'), 'autostart', `${APP_ID}.desktop`);
  try {
    if (!enabled) {
      fs.rmSync(file, { force: true });
      return;
    }
    const exe = process.env.APPIMAGE || process.execPath;
    const quoted = `"${exe.replace(/[\\"`$]/g, '\\$&')}"`.replace(/\\/g, '\\\\').replace(/%/g, '%%');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      '[Desktop Entry]',
      'Type=Application',
      'Name=ONE.GY',
      `Exec=${quoted} --hidden`,
      'Terminal=false',
      'X-GNOME-Autostart-enabled=true',
      '',
    ].join('\n'));
  } catch (err) {
    console.error(`[APP] autostart update failed: ${err.message}`);
  }
}

function start() {
  const settings = new SettingsStore(app.getPath('userData'));
  // Written before an update restart (window.snapshot): the window, page and
  // panel come back as they were, hidden in the tray stays hidden.
  // relaunch-hidden is what 0.5.0 and older write.
  const resumeFile = path.join(app.getPath('userData'), 'relaunch-state.json');
  const hiddenMarker = path.join(app.getPath('userData'), 'relaunch-hidden');
  let resume = {};
  try { resume = JSON.parse(fs.readFileSync(resumeFile, 'utf8')) || {}; } catch { /* a normal start */ }
  const relaunchHidden = resume.hidden === true || fs.existsSync(hiddenMarker);
  fs.rmSync(resumeFile, { force: true });
  fs.rmSync(hiddenMarker, { force: true });
  let resumePanel = RESUME_PANELS.has(resume.panel) ? resume.panel : null;
  let pendingItem = argValue('open-item'); // the file manager's "Open on one.gy" started the app
  const devServer = DEV ? argValue('server') : null;
  if (devServer) settings.set({ server_url: devServer });

  const engine = new EngineSupervisor(engineCommand());
  const sync = new SyncStatus(engine, () => settings.get().server_url);
  const state = {
    quitting: false,
    engineStopped: false,
    pauseTimer: null,
    pausedUntil: null,
    blocker: null,
  };
  let lastInput = Date.now();
  if (NO_SYSTEM_IDLE) app.on('web-contents-created', (_e, wc) => wc.on('input-event', () => { lastInput = Date.now(); }));
  let window = null;
  let tray = null;
  let popover = null;
  let updater = null;

  // The sync panel for the account of the site page (else this computer's).
  // From the tray, the keyboard and notifications only once this computer is
  // authorized; the website's Sync entry also reaches the setup (ipc.js).
  const openPanel = (screen) => {
    if (!sync.authorized()) return window.show();
    return window.openPanel({ username: window.siteUser || sync.account.username, screen });
  };

  const showNotification = ({ title, body, kind }) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, silent: kind === 'transfer' });
    const screen = { conflict: 'issues', issue: 'issues', mass_delete: 'issues', transfer: 'transfers', revoked: 'account' }[kind];
    n.on('click', () => (screen ? openPanel(screen) : window.show()));
    n.show();
  };
  const notify = createNotifier({ show: showNotification, isEnabled: (kind) => settings.get().notify[kind] !== false });

  const updatePowerSave = () => {
    const busy = sync.busy && settings.get().prevent_sleep;
    if (busy && state.blocker === null) state.blocker = powerSaveBlocker.start('prevent-app-suspension');
    if (!busy && state.blocker !== null) {
      powerSaveBlocker.stop(state.blocker);
      state.blocker = null;
    }
  };

  // Website onStatus and onSyncs subscribers: throttled, and only when something changed.
  let lastSiteStatus = '';
  let lastSiteSyncs = '';
  const pushSiteStatus = throttle(() => {
    const st = sync.forUser(window.siteUser);
    const key = JSON.stringify([window.siteUser, st]);
    if (key !== lastSiteStatus) {
      lastSiteStatus = key;
      window.sendSiteStatus(st);
    }
    const list = sync.syncsForUser(window.siteUser);
    const listKey = JSON.stringify([window.siteUser, list]);
    if (listKey !== lastSiteSyncs) {
      lastSiteSyncs = listKey;
      window.sendSiteSyncs(list);
    }
  }, SITE_STATUS_EVERY_MS);

  // ---- Site modes and the app lock (engine-ipc.md "App lock") ----
  // locked: no site page, the lock screen (PIN or password) over an empty view.
  // device: this computer is signed in and unlocked: the site is signed in with
  // a one-use device ticket, so the website never asks for the password.
  // plain: not signed in (or no engine): the app's sign-in screen over the
  // site's own sign-in page, which only shows if there is no engine to sign in with.
  let siteMode = null;
  let blindPlain = false; // plain before the engine said anything about the account (slow start, no engine)
  let signingOut = false;
  let lastResign = 0;
  const onAccountServer = () => sameServer(sync.account, settings.get().server_url);
  const deviceSite = () => siteMode === 'device' && onAccountServer();
  const siteModeFor = () => {
    if (appLocked(sync.account)) return 'locked';
    if (sync.account && sync.account.signed_in && !sync.account.app_locked) return 'device';
    if (sync.account || sync.engineState === 'missing') return 'plain';
    return null;
  };
  const applySiteMode = async (force) => {
    const want = force || siteModeFor();
    if (!want) return;
    const signedOut = Boolean(sync.account && !sync.account.signed_in);
    if (want === siteMode) {
      // Plain since before the engine answered, and now it says signed out:
      // the app's sign-in opens as it would have at the start.
      if (blindPlain && sync.account) {
        blindPlain = false;
        if (signedOut) window.openPanel({ username: null, screen: 'signin' });
      }
      return;
    }
    // Signing in, the engine reports the app locked until its first unlock
    // grant arrives (account.Status: no grant yet): part of the sign-in, not a
    // lock. A lock that stays shows in the panel; the site has no session yet.
    // Only an open sign-in/setup panel can handle that transition. A late
    // lock at startup must bring up the prompt even if the site loaded first.
    if (want === 'locked' && siteMode === 'plain' && !blindPlain && window.panelWanted) return;
    const wasLocked = siteMode === 'locked';
    const signedInSite = deviceSite();
    console.log(`[APP] site mode ${siteMode} -> ${want}`);
    siteMode = want;
    blindPlain = want === 'plain' && !sync.account;
    if (want === 'locked') {
      // A signed-in site stays for music; the lock screen covers the rest.
      const at = window.sitePlace();
      if (signedInSite && !window.siteLocked) {
        window.softLockSite();
        if (at && isLockFreePath(at.pathname)) return;
      } else {
        if (at && at.pathname === LOCKED_PATH) window.resumePath = resumeSitePath(at.pathname + at.search);
        await window.lockSite();
        if (siteMode !== 'locked') return;
      }
      // In place: a lock never brings a hidden window up or takes the focus.
      window.openPanel({ username: sync.account.username, screen: 'lock', show: false });
      return;
    }
    if (deviceSite()) {
      try {
        // Locked with the site still there: a lock-free page (music) simply
        // goes on; the lock page opens the page it stood in for.
        const at = wasLocked && !window.siteLocked ? window.sitePlace() : null;
        if (!at || !isLockFreePath(at.pathname)) {
          const next = at ? resumeSitePath(at.pathname + at.search) : undefined;
          const ticket = await engine.call('account.webSession');
          if (!deviceSite()) return;
          window.unlockSite(ticket, next);
        }
        if (wasLocked) window.closePanel(); // else the setup wizard goes on
        if (resumePanel) openPanel(resumePanel);
        resumePanel = null;
        if (pendingItem) openItem(pendingItem);
        pendingItem = null;
        return;
      } catch (err) {
        if (!deviceSite()) return;
        if (err.code === 'app_locked' && sync.account.lock_enabled) return lockNow();
        console.error(`[APP] website sign-in with the device failed: ${err.message}`);
      }
    }
    window.siteLocked = false;
    window.recreateSite(true);
    if (wasLocked) window.closePanel();
    // Signed out: sign in once here; the site then follows (device mode).
    if (signedOut) window.openPanel({ username: null, screen: 'signin' });
  };
  // Device mode and the site lands on its sign-in page (session expired or
  // ended elsewhere): sign it in again with a fresh device ticket and go on
  // to the page that was asked for.
  const onSiteNavigate = (url, wanted) => {
    const at = parseUrl(url);
    // Locked with the site signed in: the lock screen covers every page but
    // the lock-free ones (music), and the rail stays usable.
    if (siteMode === 'locked' && !window.siteLocked) {
      if (at && at.origin === settings.get().server_url && isLockFreePath(at.pathname)) window.closePanel();
      else if (!window.panelWanted || window.panelScreen !== 'lock') window.openPanel({ username: sync.account.username, screen: 'lock', show: false });
      return;
    }
    if (!at || at.origin !== settings.get().server_url || !deviceSite() || signingOut) return;
    // The server can expire the grant before the engine's next refresh.
    // Reconcile through the engine so the native lock covers the placeholder.
    if (at.pathname === LOCKED_PATH) return lockNow();
    if (at.pathname !== '/login' || Date.now() - lastResign < RESIGN_EVERY_MS) return;
    lastResign = Date.now();
    const w = parseUrl(wanted);
    const next = w && w.origin === settings.get().server_url && isSitePath(w.pathname + w.search)
      && !['/login', '/desktop/session'].includes(w.pathname) ? w.pathname + w.search : undefined;
    engine.call('account.webSession')
      .then((ticket) => { if (deviceSite()) window.unlockSite(ticket, next); })
      .catch((err) => {
        if (!deviceSite()) return;
        if (err.code === 'app_locked') lockNow();
        else console.error(`[APP] website sign-in with the device failed: ${err.message}`);
      });
  };
  // The site's "Sign out" (site preload). Signed in here, that is signing out
  // of the app: confirm, end the site session, revoke this computer (syncs
  // stop, local files stay); the sign-in screen follows (plain mode).
  // 'site': nothing to sign out of here, the site logs itself out.
  const signOut = async () => {
    const a = sync.account;
    if (!a || !a.signed_in || !onAccountServer()) return 'site';
    if (signingOut) return 'cancelled';
    signingOut = true; // also one confirmation at a time
    try {
      const { response } = await dialog.showMessageBox(window.win, {
        type: 'question',
        buttons: ['Cancel', 'Sign out'],
        defaultId: 1,
        cancelId: 0,
        noLink: true,
        title: 'Sign out',
        message: 'Sign out of ONE.GY on this computer?',
        detail: `Syncing stops and this computer is removed from ${a.username}'s devices. Files on this computer stay where they are.`,
      });
      if (response !== 1) return 'cancelled';
      await window.clearSiteSession();
      let notRemoved = null;
      try {
        await engine.call('account.signOut', { revoke: true });
      } catch (err) {
        notRemoved = err;
      }
      await sync.loadAccount();
      if (notRemoved) {
        // The engine signs out here even when one.gy could not be told to
        // remove the device (offline): that is not a failed sign-out.
        if (!sync.account || sync.account.signed_in) throw notRemoved;
        console.error(`[APP] signed out, but the device was not removed: ${notRemoved.message}`);
        dialog.showMessageBox(window.win, {
          type: 'warning',
          buttons: ['OK'],
          noLink: true,
          title: 'Sign out',
          message: 'Signed out on this computer',
          detail: `one.gy could not be told to remove this computer from ${a.username}'s devices (${notRemoved.message}). Remove it under Devices on the website.`,
        });
      }
      return 'done';
    } catch (err) {
      console.error(`[APP] sign out failed: ${err.message}`);
      dialog.showErrorBox('Could not sign out', err.message);
      return 'cancelled';
    } finally {
      signingOut = false;
    }
  };
  const lockNow = () => {
    const a = sync.account;
    if (!a || !a.signed_in || !a.lock_enabled || a.app_locked) return;
    engine.call('account.appLock').catch((err) => console.error(`[APP] lock failed: ${err.message}`));
  };

  sync.on('change', () => {
    tray.update({
      authorized: sync.authorized(), status: sync.status, engineState: sync.engineState,
      appLocked: appLocked(sync.account), canLock: Boolean(sync.account && sync.account.lock_enabled),
    });
    // Locked or signed out: the popover's names and numbers wait for the unlock.
    if (!sync.authorized() || appLocked(sync.account)) popover.hide();
    const lockOn = Boolean(sync.authorized() && sync.account.lock_enabled);
    if (sync.account && settings.get().app_lock_seen !== lockOn) {
      try { settings.set({ app_lock_seen: lockOn }); } catch (err) { console.error(`[SETTINGS] saving the lock state failed: ${err.message}`); }
    }
    updatePowerSave();
    pushSiteStatus();
    applySiteMode().catch((err) => console.error(`[APP] site mode: ${err.message}`));
  });
  engine.on('state', (s) => {
    window.send({ type: 'app:engine', data: { state: s } });
    popover.send({ type: 'app:engine', data: { state: s } });
    if (s === 'connected' && state.pausedUntil && state.pausedUntil <= Date.now()) resumeAll(true);
  });
  engine.on('event', (ev) => {
    window.send(ev);
    popover.send(ev);
    if (ev.type === 'notify') notify(ev.data);
  });

  // The engine keeps syncs paused across restarts, so the end of a timed
  // pause is kept in the settings: a restart or a failed resume never turns
  // it into a pause until resumed (the next engine connect resumes it).
  const setPausedUntil = (until) => {
    clearTimeout(state.pauseTimer);
    state.pausedUntil = until;
    if (until) state.pauseTimer = setTimeout(() => resumeAll(true), Math.max(0, until - Date.now()));
    if (settings.get().paused_until !== until) {
      try { settings.set({ paused_until: until }); } catch (err) { console.error(`[APP] saving the pause failed: ${err.message}`); }
    }
    if (tray) tray.update({ pausedUntil: until });
    if (popover) popover.send({ type: 'app:tray', data: { pausedUntil: until } });
  };
  const pauseAll = async (ms) => {
    try {
      await engine.call('syncs.pause', {});
    } catch (err) {
      console.error(`[APP] pause failed: ${err.message}`);
      dialog.showErrorBox('Could not pause syncing', err.message);
      return;
    }
    setPausedUntil(ms ? Date.now() + ms : null);
  };
  // timed: the end of a timed pause (no dialog; retried with backoff, and on
  // the next engine connect, until it works or the user resumes or pauses).
  const resumeAll = async (timed = false, retryMs = RESUME_RETRY_MIN_MS) => {
    clearTimeout(state.pauseTimer);
    try {
      await engine.call('syncs.resume', {});
    } catch (err) {
      console.error(`[APP] resume failed: ${err.message}`);
      if (!timed) {
        dialog.showErrorBox('Could not resume syncing', err.message);
        setPausedUntil(state.pausedUntil);
      } else {
        state.pauseTimer = setTimeout(() => resumeAll(true, Math.min(retryMs * 2, RESUME_RETRY_MAX_MS)), retryMs);
      }
      return;
    }
    setPausedUntil(null);
  };
  const upload = async () => {
    if (!sync.authorized()) return;
    const res = await dialog.showOpenDialog({ title: 'Upload to one.gy', properties: ['openFile', 'multiSelections', 'dontAddToRecent'] });
    if (res.canceled || !res.filePaths.length) return;
    for (const p of res.filePaths) pickedFiles.add(p);
    openPanel('transfers');
    window.send({ type: 'app:action', data: { action: 'upload', paths: res.filePaths } });
  };
  // A sync's local folder, by id (the path comes from the engine, not the popover).
  const openSyncFolder = async (id) => {
    if (typeof id !== 'string') return;
    try {
      const s = (await engine.call('syncs.list')).find((x) => x.id === id);
      if (s) {
        const err = await shell.openPath(s.local_path);
        if (err) console.error(`[APP] opening a sync folder failed: ${err}`);
      }
    } catch (err) {
      console.error(`[APP] opening a sync folder failed: ${err.message}`);
    }
  };

  // The file manager's "Open on one.gy" (--open-item=<path>): the item's
  // one.gy folder in the site view.
  const openItem = async (item) => {
    if (typeof item !== 'string' || !path.isAbsolute(item)) return;
    window.show();
    if (!deviceSite()) return;
    try {
      const { path: sitePath } = await engine.call('files.webPath', { path: item });
      if (!deviceSite() || !isSitePath(sitePath)) return;
      window.closePanel();
      await window.openSitePath(sitePath);
    } catch (err) {
      console.error(`[APP] opening an item on one.gy failed: ${err.message}`);
      dialog.showMessageBox(window.win, {
        type: 'info', buttons: ['OK'], noLink: true, title: 'Open on one.gy', message: 'Can’t open this on one.gy', detail: err.message,
      });
    }
  };

  const quit = () => app.quit();

  app.on('second-instance', (_e, argv) => {
    const item = argValue('open-item', argv);
    if (item) openItem(item);
    else if (window) window.show();
    if (updater) updater.autoCheck();
  });
  app.on('window-all-closed', () => { /* tray keeps the app alive */ });
  app.on('before-quit', (e) => {
    state.quitting = true;
    if (state.engineStopped) return;
    e.preventDefault();
    engine.stop().finally(() => {
      state.engineStopped = true;
      app.quit();
    });
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    handleScheme(session.defaultSession);

    window = new MainWindow({
      settings,
      serverOrigin: () => settings.get().server_url,
      siteStatus: () => sync.forUser(window.siteUser),
      onSiteMutation: () => engine.call('engine.nudge').catch(() => {}),
      onSyncShortcut: () => { if (sync.authorized()) openPanel('syncs'); },
      onSiteNavigate,
    });
    const startHidden = relaunchHidden || (!resume.bounds && (process.argv.includes('--hidden') || settings.get().start_minimized));
    window.resumePath = resumeSitePath(resume.path);
    // The site loads once the engine says whether the app is locked (applySiteMode).
    const win = window.create({
      show: !startHidden, loadSite: false, bounds: cleanBounds(resume.bounds), maximized: resume.maximized === true,
    });
    setTimeout(async () => {
      if (siteMode !== null) return;
      // Last seen with the app lock on: the website session of the run before
      // is not for whoever opens the app while the engine cannot say more.
      if (settings.get().app_lock_seen) await window.clearSiteSession();
      if (siteMode === null) applySiteMode('plain').catch((err) => console.error(`[APP] site mode: ${err.message}`));
    }, SITE_DECIDE_MAX_MS);
    powerMonitor.on('lock-screen', lockNow);
    powerMonitor.on('suspend', lockNow);
    const lockOnHide = () => { if (settings.get().lock_on_hide) lockNow(); };
    win.on('minimize', lockOnHide);
    win.on('hide', lockOnHide);
    setInterval(() => {
      const minutes = settings.get().lock_after_minutes;
      const idleS = NO_SYSTEM_IDLE ? (Date.now() - lastInput) / 1000 : powerMonitor.getSystemIdleTime();
      if (minutes && idleS >= minutes * 60) lockNow();
    }, IDLE_CHECK_MS);
    win.on('close', (e) => {
      if (state.quitting) return;
      if (settings.get().close_to_tray) {
        e.preventDefault();
        win.hide();
      } else {
        app.quit();
      }
    });

    // A ready update asks first (the toast); it restarts by itself only when
    // nobody is at the window (hidden, minimized, screen locked or idle), and
    // never mid-sync or with something in progress on the site.
    updater = startUpdater({
      settings,
      serverOrigin: () => settings.get().server_url,
      onChange: (s) => {
        window.setUpdate(s);
        window.send({ type: 'app:update', data: s });
      },
      canAutoRestart: async () => !win.isDestroyed() && !sync.busy
        // 'unknown' (no idle detection on this desktop) is not idle.
        && (!win.isVisible() || win.isMinimized() || ['idle', 'locked'].includes(powerMonitor.getSystemIdleState(UPDATE_IDLE_S)))
        && !(await window.siteBusy()),
      beforeRestart: async () => {
        try {
          fs.writeFileSync(resumeFile, JSON.stringify(window.snapshot()));
        } catch (err) {
          console.error(`[APP] saving the window for the restart failed: ${err.message}`);
        }
        state.quitting = true;
        await engine.stop();
        state.engineStopped = true;
      },
      // The installer did not start: the app goes on as before.
      restartFailed: () => {
        state.quitting = false;
        state.engineStopped = false;
        engine.stopping = false;
        engine.start();
        fs.rm(resumeFile, { force: true }, () => {});
      },
      relaunch: () => {
        app.relaunch({ args: [] });
        app.quit();
      },
    });

    popover = new TrayPopover({
      background: () => BACKGROUND[window.theme],
      state: () => ({
        theme: window.theme, platform: process.platform, engine: sync.engineState, status: sync.status, pausedUntil: state.pausedUntil,
      }),
      actions: {
        open: () => window.show(),
        panel: (screen) => openPanel(RESUME_PANELS.has(screen) ? screen : 'syncs'),
        folder: openSyncFolder,
        pause: (ms) => pauseAll(Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_PAUSE_MS ? ms : null),
        resume: () => resumeAll(),
        upload,
        close: () => {},
      },
    });

    registerIpc({
      window, engine, settings, sync, updater, lockNow, signOut, popover,
    });
    watchEnvironment({ powerMonitor, engine });

    tray = new AppTray({
      open: () => window.show(),
      showStatus: (bounds) => popover.toggle(bounds),
      lock: lockNow,
      openSync: () => openPanel('syncs'),
      pauseAll,
      resumeAll: () => resumeAll(),
      upload,
      quit,
    });
    setPausedUntil(settings.get().paused_until);

    settings.onChange((next, before) => {
      if (next.server_url !== before.server_url) {
        lastResign = 0;
        window.recreateSite();
      }
      if (next.theme !== before.theme) window.setTheme();
      if (next.launch_at_login !== before.launch_at_login) applyAutostart(next.launch_at_login);
      if (next.prevent_sleep !== before.prevent_sleep) updatePowerSave();
      if (next.file_manager_integration !== before.file_manager_integration) applyShellIntegration(next.file_manager_integration);
      window.send({ type: 'app:settings', data: next });
      popover.send({ type: 'app:settings', data: next });
    });
    applyAutostart(settings.get().launch_at_login);
    applyShellIntegration(settings.get().file_manager_integration);

    engine.start();
  });
}
