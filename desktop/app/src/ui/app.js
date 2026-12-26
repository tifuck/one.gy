// Native sync panel shell. The panel opens over the website's content area,
// right of the site's rail (desktop/docs/site-bridge.md), for the account the
// site page is signed in as, and looks like a page of the site: the admin
// console layout (sidebar, page head, panels) with the vendored site CSS. Two
// modes, by the sidebar they show: sync (Syncs / Transfers / Issues /
// Settings, from the rail's Sync) and app settings (General / Account /
// Security / Updates / About, from the rail's gear). Sync
// shows only what fits this computer's state: the app's sign-in when it is
// signed out, the setup for a website user, a switch-account guard when it
// syncs someone else, else the sections. App settings work in any state but
// the lock; Account and Security get the switch-account guard.
// Sign-in, lock and message screens are "solo": centred, no sidebar, over
// the whole window below the title bar.
// Screens are modules exporting mount(container, params) -> unmount().
import { h, icon, svg, clear, field } from './components/dom.js';
import { ICONS } from './components/icons.js';
import { openDialog, confirmDialog } from './components/dialog.js';
import { toastError } from './components/toast.js';
import { manualUpload } from './components/manual.js';
import {
  api, rpc, bridge, appSettings, store, on, handleEvent, refreshAll, issueCount, activeTransferCount, sameUser, onAccountServer,
} from './store.js';
import * as syncsScreen from './screens/syncs.js';
import * as transfersScreen from './screens/transfers.js';
import * as issuesScreen from './screens/issues.js';
import * as settingsScreen from './screens/settings.js';
import * as wizardScreen from './screens/wizard.js';
import * as lockScreen from './screens/lock.js';
import * as signinScreen from './screens/signin.js';

const SCREENS = {
  syncs: syncsScreen, transfers: transfersScreen, issues: issuesScreen, settings: settingsScreen, wizard: wizardScreen, lock: lockScreen,
  signin: signinScreen,
};
// The window title per screen (main/window.js shows it in the title bar).
const TITLES = { signin: 'Sign in', lock: 'Locked', starting: 'Starting', missing: 'Sync' };
const SECTIONS = [
  { id: 'syncs', label: 'Syncs', icon: 'sync' },
  { id: 'transfers', label: 'Transfers', icon: 'transfers', count: activeTransferCount },
  { id: 'issues', label: 'Issues', icon: 'alert', count: issueCount },
  { id: 'settings', label: 'Settings', icon: 'sliders' },
];
// account: this computer's account, so not for another website user. Same ids as main/window.js SETTINGS_SCREENS.
const APP_SECTIONS = [
  { id: 'general', label: 'General', icon: 'settings' },
  { id: 'account', label: 'Account', icon: 'user', account: true },
  { id: 'security', label: 'Security', icon: 'shield', account: true },
  { id: 'updates', label: 'Updates', icon: 'download' },
  { id: 'about', label: 'About', icon: 'info' },
];
for (const { id } of APP_SECTIONS) SCREENS[id] = { mount: (el, params) => settingsScreen.mountApp(el, { ...params, section: id }) };
const SIDE_HEADS = { sync: 'Sync on this computer', app: 'App settings' };

// The site's page switch (core.css ::view-transition-old/new(root)): the page
// going away fades out, the one coming in fades in, the nav stays. Played
// across the site and panel views by fading the panel over the live site, and
// inside the panel by document.startViewTransition (go).
const VT_OUT = { duration: 140, easing: 'cubic-bezier(.4,0,1,1)' };
const VT_IN = { duration: 220, easing: 'cubic-bezier(0,0,.2,1)' };
const stillMotion = matchMedia('(prefers-reduced-motion: reduce)');

function fade(el, from, to, timing) {
  el.style.opacity = String(to);
  return el.animate({ opacity: [from, to] }, { ...timing, duration: stillMotion.matches ? 0 : timing.duration })
    .finished.catch(() => {});
}

// The canvas paints the scrollbar gutter (core.css scrollbar-gutter:stable):
// opaque while the panel rests on screen, else the site's scrollbar shows through.
function paintGutter(on) {
  document.documentElement.style.backgroundColor = on ? getComputedStyle(els.panel).backgroundColor : '';
}

const els = {
  panel: document.getElementById('panel'),
  main: document.getElementById('main'),
  side: document.getElementById('side'),
  sideHead: document.getElementById('sideHead'),
  content: document.getElementById('admPanel'),
  notice: document.getElementById('notice'),
  screen: document.getElementById('screen'),
};
let current = null; // mounted screen
let mode = 'sync'; // sync | app: which sidebar shows
let mountedGate = null;
let unmount = null;
let screenLife = new AbortController();
let wanted = 'syncs'; // the section to show once the panel may show sections
let shown = false; // the panel is on screen (faded in)
let showing = 0; // bumped by every open and close, so a stale one stops

// ready (sections) | setup (sign in / authorize this computer) | lock (app locked) | other (another account) | starting | missing
function gate() {
  if (store.engine === 'missing') return 'missing';
  const a = store.account;
  if (store.engine !== 'connected' || !a) return 'starting';
  if (!a.signed_in) return 'setup';
  if (a.lock_enabled && a.app_locked) return 'lock';
  if (!onAccountServer() || (store.panelUser && !sameUser(a.username, store.panelUser))) return 'other';
  return 'ready';
}

// ---- Router ----------------------------------------------------------------
// On screen, switches crossfade like the site's pages (nav and sidebar stay).
function go(screen, params = {}) {
  screenLife.abort();
  screenLife = new AbortController();
  const { signal } = screenLife;
  const mount = () => { if (!signal.aborted) mountScreen(screen, { ...params, signal }); };
  if (shown && document.startViewTransition) document.startViewTransition(mount);
  else mount();
}

function mountScreen(screen, params) {
  const g = gate();
  const appSection = APP_SECTIONS.find((s) => s.id === screen);
  let target = screen;
  if (g === 'lock') target = 'lock';
  else if (appSection) target = appSection.account && g === 'other' ? 'other' : screen;
  // Opened by the app (no website user): its own sign-in; from the site's Sync entry: the setup for that user.
  else if (g === 'setup') target = store.panelUser ? 'wizard' : 'signin';
  else if (g !== 'ready') target = g;
  else if (!SCREENS[target]) target = 'syncs';
  if (appSection || SECTIONS.some((s) => s.id === target)) wanted = appSection ? screen : target;
  if (unmount) { unmount(); unmount = null; }
  current = target;
  mode = appSection ? 'app' : 'sync';
  mountedGate = g;
  els.panel.classList.toggle('dk-solo', target === 'lock' || (!appSection && g !== 'ready') || Boolean(params.onboarding));
  document.title = params.onboarding ? 'Welcome' : TITLES[target] || (appSection ? 'Settings' : 'Sync');
  clear(els.screen);
  const mount = SCREENS[target] ? SCREENS[target].mount : MESSAGES[target];
  unmount = mount(els.screen, { ...params, username: store.panelUser }) || null;
  window.scrollTo(0, 0);
  els.content.parentElement.scrollTop = 0;
  if (!els.screen.contains(document.activeElement)) els.content.focus({ preventScroll: true });
  renderSide();
}

// Account or engine changed: leave screens that no longer apply.
function regate() {
  const g = gate();
  // The sign-in moves on by itself once this computer is signed in (signin.js).
  if (current === 'signin' && g !== 'setup') {
    renderSide();
    return;
  }
  // Authorizing in the setup wizard: it goes on to the first sync.
  if (g === mountedGate || (mountedGate === 'setup' && g === 'ready' && current === 'wizard')) {
    mountedGate = g;
    renderSide();
    return;
  }
  go(wanted);
}

// Back to the site: the panel fades out over the site page under it.
// siteReady: the bridge call loading another site page (openSite); the
// panel's content fades out meanwhile, the rest once the page is there.
// Only unlocking leaves the lock screen and only signing in the sign-in
// (force: the sign-in's way to the website without sync).
async function close(siteReady, force) {
  if (gate() === 'lock' || (current === 'signin' && !force)) return;
  screenLife.abort();
  const n = ++showing;
  const was = shown;
  shown = false;
  paintGutter(false);
  if (was) fade(els.main, 1, 0, VT_OUT);
  if (siteReady) await siteReady.catch(toastError);
  if (was) await fade(els.panel, 1, 0, VT_IN);
  if (n !== showing) return;
  els.panel.hidden = true;
  api.closePanel();
}

// ---- Screens that are only a message -------------------------------------------
const message = (iconName, title, text, ...actions) => h('div', { class: 'rd-empty' },
  h('span', { class: 'rd-empty-icon' }, icon(iconName)),
  h('h2', { class: 'rd-empty-title' }, title),
  h('p', { class: 'rd-empty-text' }, text),
  actions.length ? h('div', { class: 'dk-btn-row dk-empty-actions' }, actions) : null);

const MESSAGES = {
  starting: (el) => el.append(message('sync', 'Starting the sync engine…', 'This takes a moment after the app starts.')),
  missing: (el) => el.append(message('alert', 'Sync engine not found', 'Reinstall ONE.GY to fix this.')),
  other: (el) => {
    const mine = store.account.username;
    const otherServer = !onAccountServer();
    el.append(message('lock', `This computer syncs ${mine}'s files`,
      otherServer
        ? `Sync uses ${store.account.server}. Switch back to that server to manage your files, or sign out of sync to set up another account.`
        : `You are signed in on the website as ${store.panelUser}. A computer syncs one account at a time. To sync ${store.panelUser}'s files here, sign out of sync on this computer first. Files on this computer stay where they are.`,
      otherServer
        ? h('button', { type: 'button', class: 'rd-btn rd-btn-primary', onclick: () => go('general') }, 'Switch server')
        : h('button', { type: 'button', class: 'rd-btn rd-btn-ghost', onclick: () => close() }, 'Cancel'),
      h('button', {
        type: 'button', class: 'rd-btn rd-btn-danger',
        onclick: async () => {
          const ok = await confirmDialog({
            title: `Sign out of ${mine}'s sync?`,
            message: `All syncs stop, this computer is removed from ${mine}'s devices and its keys are deleted. Local files are kept.`,
            confirmLabel: 'Sign out of sync', danger: true,
          });
          if (ok) await settingsScreen.signOutOfSync();
        },
      }, 'Sign out of sync on this computer')));
  },
};

// ---- Sidebar -------------------------------------------------------------------
// The admin console's sidebar (admin.html .adm-side), built once and updated
// in place: status events arrive up to once a second.
const navLink = (group) => (s) => {
  const badge = h('span', { class: 'rd-badge', hidden: true });
  const button = h('button', {
    type: 'button', role: 'tab', class: 'adm-nav-link', 'aria-controls': 'admPanel', onclick: () => go(s.id),
  }, svg(ICONS[s.icon]), s.label, badge);
  els.side.append(button);
  return {
    s, button, badge, group,
  };
};
const sections = [...SECTIONS.map(navLink('sync')), ...APP_SECTIONS.map(navLink('app'))];
els.notice.append(h('div', { class: 'rd-callout is-warn dk-banner' }, icon('lock'),
  h('div', null, 'Sync is locked. Enter your password to start syncing.'),
  h('button', { type: 'button', class: 'rd-btn rd-btn-primary rd-btn-sm', onclick: () => unlockDialog() }, 'Unlock')));

function renderSide() {
  const ready = mountedGate === 'ready';
  const active = current === 'wizard' ? 'syncs' : current;
  els.sideHead.textContent = SIDE_HEADS[mode];
  for (const {
    s, button, badge, group,
  } of sections) {
    // App settings stay reachable while sync is not set up; only the lock closes them.
    const usable = group === 'app' ? mountedGate !== 'lock' : ready;
    const selected = usable && active === s.id;
    const n = ready && s.count ? s.count() : 0;
    button.hidden = group !== mode;
    button.classList.toggle('is-active', selected);
    button.setAttribute('aria-selected', String(selected));
    button.disabled = !usable;
    badge.hidden = !n;
    badge.textContent = n > 99 ? '99+' : String(n);
  }
  els.notice.hidden = !(ready && ((store.account && store.account.locked) || (store.status && store.status.state === 'locked')));
}

// ---- Global actions ----------------------------------------------------------------
function unlockDialog() {
  const input = h('input', { type: 'password', class: 'form-input', autocomplete: 'current-password' });
  const dlg = openDialog({
    title: 'Unlock sync',
    body: [h('p', null, 'This computer keeps your key in memory only, so it needs your account password after every start.'), field('Password', input)],
    actions: [
      { label: 'Cancel', kind: 'ghost' },
      {
        label: 'Unlock',
        kind: 'primary',
        run: async () => {
          if (!input.value) throw new Error('Enter your password.');
          try {
            store.account = await rpc('account.unlock', { password: input.value });
          } finally {
            input.value = '';
          }
          renderSide();
        },
      },
    ],
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') dlg.buttons[1].click(); });
  input.focus();
}

// The site's theme (site preload -> app settings), set before the panel shows.
function applyTheme(theme) {
  const t = theme === 'frost' ? 'frost' : 'frost-dark';
  document.documentElement.dataset.theme = t;
  if (shown) paintGutter(true);
}

// ---- Boot ----------------------------------------------------------------------------
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented || els.panel.hidden || document.querySelector('dialog[open], .rd-cmenu')) return;
  close();
});

on('status', renderSide);
on('issues', renderSide);
on('transfers', renderSide);
on('syncs', renderSide);
on('account', regate);
on('engine', regate);
on('app', () => applyTheme(store.app && store.app.theme));
// screen 'close' with a path: open that site page and leave the panel.
on('app:navigate', (d) => (d.screen === 'close' ? close(d.path ? bridge('openSite', d.path) : null, d.force) : go(d.screen, d)));
on('app:panel', async (d) => {
  store.panelUser = typeof d.username === 'string' ? d.username : null;
  if (d.theme) applyTheme(d.theme);
  if (shown) {
    go(d.screen || 'syncs');
    api.panelReady();
    return;
  }
  // Rendered while transparent; main shows the view on panelReady, then it fades in.
  const n = ++showing;
  els.panel.style.opacity = '0';
  els.panel.hidden = false;
  go(d.screen || 'syncs');
  await api.panelReady();
  if (n !== showing) return;
  shown = true;
  await Promise.all([fade(els.panel, 0, 1, VT_OUT), fade(els.main, 0, 1, VT_IN)]);
  if (n === showing) paintGutter(true);
});
on('app:action', (d) => {
  if (d.action === 'upload' && gate() === 'ready') manualUpload(d.paths, { useDefault: true });
});

// Dropping files anywhere must never navigate the UI.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

async function boot() {
  api.onEvent(handleEvent);
  try {
    [store.version, store.app, store.engine] = await Promise.all([bridge('version'), appSettings.get(), bridge('engineState')]);
  } catch (err) {
    toastError(err);
  }
  applyTheme(store.app && store.app.theme);
  if (store.engine === 'connected') await refreshAll();
  go(wanted);
}

boot();
