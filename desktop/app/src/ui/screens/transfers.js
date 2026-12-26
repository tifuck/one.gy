// Transfers (plan 10.4): tabs Active / Queued / Completed / Failed, per-item
// pause/resume and cancel (manual transfers only), global pause and clear.
// Events arrive many times a second while files move, so the tabs, toolbar
// and rows are built once and updated in place: a node replaced between
// mousedown and mouseup would swallow the click. Rows are one line high and
// never change height, and nothing a row shows may change more often than a
// person can read (HOLD, LINGER, keepSlots).
import {
  h, icon, append, fill, pageHead,
} from '../components/dom.js';
import { toastError } from '../components/toast.js';
import { openMenu } from '../components/menu.js';
import { manualUpload, manualDownload } from '../components/manual.js';
import {
  bytes, count, percent, speed, basename, ago, transferStatus, transferWaits, keepSlots, backupInfo,
} from '../components/format.js';
import {
  rpc, store, on, loadTransfers, plannedWork,
} from '../store.js';

const PAGE = 50;
const HOLD = 400; // ms a row's status text stays before the next one replaces it
const SETTLE = 1000; // ms a transfer runs before its row shows speed, time left, percent and the bar
const STILL = 1000; // ms the Queued, Completed and Failed lists keep their rows while files stream through
const LINGER = 900; // ms a transfer that ended stays in Active, showing how it ended
const TABS = [
  { id: 'active', label: 'Active', empty: ['Nothing transferring', 'Files you sync, upload or download show up here while they move.'], match: (t) => t.state === 'active' || t.state === 'paused' },
  { id: 'queued', label: 'Queued', empty: ['Nothing waiting', 'Files line up here until it is their turn.'], match: (t) => t.state === 'queued' },
  // A cancelled sync transfer was stopped by a pause or a new plan, not a failure; the sync plans it again.
  { id: 'done', label: 'Completed', empty: ['No completed transfers', 'The last 500 finished transfers are kept here.'], match: (t) => t.state === 'done' || t.state === 'cancelled' },
  { id: 'failed', label: 'Failed', empty: ['No failed transfers', 'A transfer that could not finish is listed here with the reason.'], match: (t) => t.state === 'failed' },
];
// Ties (same second, or not started yet) keep the engine's order, newest first.
const seq = (t) => Number(String(t.id).replace(/\D/g, '')) || 0;
const SORTS = {
  recent: { label: 'Newest', by: (a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')) || seq(b) - seq(a) },
  name: { label: 'Name', by: (a, b) => a.path.localeCompare(b.path) || seq(a) - seq(b) },
  size: { label: 'Largest', by: (a, b) => (b.size || 0) - (a.size || 0) || seq(a) - seq(b) },
};

const act = (method, params) => rpc(method, params).catch(toastError);
const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
// Writing the same text again would still replace the text node (and a selection in it).
const set = (el, text) => { if (el.textContent !== text) el.textContent = text; };
const dirIcon = (direction) => icon(direction === 'up' ? 'upload' : 'download', `dk-tr-dir is-${direction}`);

function statusOf(t) {
  if (t.state === 'failed') return t.error || 'Failed';
  if (t.state === 'done') {
    const backup = backupInfo(t);
    return [t.direction === 'up' ? 'Uploaded' : 'Downloaded', backup && backup.label, ago(t.finished_at)].filter(Boolean).join(' · ');
  }
  if (t.state === 'cancelled') return t.manual ? 'Cancelled' : 'Stopped, the sync will retry';
  return transferStatus(t);
}

// Where the file belongs: its sync and folder.
function whereOf(t) {
  const sync = t.sync_id ? store.syncs.get(t.sync_id) : null;
  if (!t.sync_id) return 'Started by you';
  return [sync ? sync.name : 'Removed sync', ...t.path.split(/[\\/]/).filter(Boolean).slice(0, -1)].join('/');
}

function actionsOf(t) {
  const out = [];
  const name = basename(t.path);
  const btn = (label, ic, method) => h('button', { type: 'button', class: 'rd-icon-btn', title: label, 'aria-label': `${label} ${name}`, onclick: () => act(method, { id: t.id }) }, icon(ic));
  if (t.state === 'active' || t.state === 'queued') out.push(btn('Pause', 'pause', 'transfers.pause'));
  if (t.state === 'paused') out.push(btn('Resume', 'play', 'transfers.resume'));
  if (t.manual && ['active', 'queued', 'paused'].includes(t.state)) out.push(btn('Cancel', 'x', 'transfers.cancel'));
  return out;
}

// One line: direction, name, where, status, amount, buttons; the progress bar is the row's bottom edge.
function rowEl(direction, cls) {
  const name = h('span', { class: 'dk-tr-name' });
  const where = h('span', { class: 'dk-tr-where' });
  const status = h('span', { class: 'dk-tr-status' });
  const amount = h('span', { class: 'dk-tr-amount' });
  const actions = h('div', { class: 'dk-tr-actions' });
  const bar = h('i');
  const el = h('div', { class: `dk-tr-row${cls ? ` ${cls}` : ''}`, role: 'listitem' },
    dirIcon(direction), h('div', { class: 'dk-tr-file' }, name, where), status, amount, actions, h('div', { class: 'dk-tr-bar' }, bar));
  return {
    el, name, where, status, amount, actions, bar,
  };
}

// A row that updates in place; its buttons are only rebuilt when they change.
// wake(ms) asks for another render, for what had to wait. Most files are small
// and through in well under a second, so a row starts plain ("Uploading" and
// the size) and only a transfer still running after SETTLE gets its numbers;
// settled: the row is drawn with the list (a new tab), not for a file that just started.
function transferRow(t, wake, settled) {
  const r = rowEl(t.direction);
  let actKey = null;
  let shown = { text: null, state: null, at: 0 };
  let born = settled ? -Infinity : null; // when the row first showed the transfer running
  let ended = null; // when a transfer this row showed running was first seen finished
  function update(v) {
    const now = performance.now();
    const live = v.state === 'active' || v.state === 'paused';
    const pct = percent(v.done, v.size);
    if (v.state === 'active' && born === null) born = now;
    const young = born !== null && now - born < SETTLE;
    if (young) wake(SETTLE - (now - born));
    const plain = young && v.state === 'active' && !transferWaits(v);
    r.el.classList.toggle('is-young', plain);
    set(r.name, basename(v.path));
    if (r.name.title !== v.path) r.name.title = v.path;
    set(r.where, whereOf(v));
    set(r.amount, live && !plain ? `${Math.floor(pct)}% of ${bytes(v.size)}` : bytes(v.size));
    r.bar.style.transform = `scaleX(${v.state === 'done' ? 1 : pct / 100})`;
    // What the row says (text, colour, bar colour) changes at most once per
    // HOLD; the latest follows then. Pause and resume are the user's own click
    // and show at once.
    const text = plain ? (v.direction === 'up' ? 'Uploading' : 'Downloading') : statusOf(v);
    if (text !== shown.text || v.state !== shown.state) {
      const clicked = v.state === 'paused' || shown.state === 'paused';
      // How it ended waits a full HOLD of its own: in Active the next file usually takes the row first.
      if (v.finished_at && shown.text !== null && ended === null) ended = now;
      const since = Math.max(shown.at, v.finished_at ? ended : 0);
      if (shown.text !== null && !clicked && now - since < HOLD) wake(HOLD - (now - since));
      else {
        set(r.status, text);
        // The engine has the status from when the upload finished, not a live one.
        const backup = backupInfo(v);
        r.status.title = v.state === 'failed' ? text : backup ? `Remote backup when the upload finished: ${backup.text}` : '';
        r.el.dataset.backup = backup ? backup.status : '';
        r.el.dataset.state = v.state;
        r.el.classList.toggle('is-waiting', transferWaits(v));
        shown = { text, state: v.state, at: now };
      }
    }
    const key = `${v.state}|${v.manual}`;
    if (key !== actKey) {
      actKey = key;
      fill(r.actions, actionsOf(v));
    }
  }
  update(t);
  return { el: r.el, update };
}

// Files of one sync still to go in one direction, as a single row: those it
// has yet to start (it hands the pool a few at a time) and those in the pool's queue.
function planRow(w) {
  const r = rowEl(w.direction, 'is-plan');
  r.status.textContent = `Waiting to ${w.direction === 'up' ? 'upload' : 'download'}`;
  function update(v) {
    set(r.name, `${count(v.count)} file${v.count === 1 ? '' : 's'}`);
    set(r.where, v.sync.name);
  }
  update(w);
  return { el: r.el, update };
}

// Puts rows in order, moving only the nodes that are out of place.
function place(box, els) {
  els.forEach((el, i) => {
    if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null);
  });
  while (box.children.length > els.length) box.lastElementChild.remove();
}

export function mount(container, params = {}) {
  let tab = params.tab || 'active';
  let query = '';
  let sort = 'recent';
  let page = 0;
  let loaded = store.transfers.size > 0;
  let slots = []; // ids in Active, in the order they are shown
  let still = { key: '' }; // the other lists' rows, kept for STILL ms: { key, map, at, ids }
  let drawn = ''; // the tab and page the rows on screen were built for
  let wasLive = new Set();
  const leaving = new Map(); // id of a transfer that just ended -> when its row goes
  const rows = new Map(); // transfer id -> row on the current page
  const plans = new Map(); // `${sync id}|${direction}` -> summary row

  const tabs = h('div', { class: 'rd-tabs', role: 'tablist', 'aria-label': 'Transfer lists' });
  const tabEls = TABS.map((t) => {
    const n = h('span', { class: 'rd-count', hidden: true });
    const btn = h('button', {
      type: 'button', role: 'tab', class: 'rd-tab', onclick: () => show(t.id),
    }, t.label, n);
    append(tabs, btn);
    return { t, btn, n };
  });
  tabs.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = tabEls[(TABS.findIndex((t) => t.id === tab) + step + TABS.length) % TABS.length];
    show(next.t.id);
    next.btn.focus();
  });

  const list = h('div', { class: 'dk-tr-list', role: 'list' });
  const footText = h('span', { class: 'dk-tr-foot-text' });
  const clearBtn = h('button', { type: 'button', class: 'rd-btn rd-btn-ghost rd-btn-sm', hidden: true, onclick: () => act('transfers.clearCompleted').then(loadTransfers) }, 'Clear history');
  const prev = h('button', { type: 'button', class: 'rd-icon-btn dk-tr-prev', title: 'Previous page', 'aria-label': 'Previous page', onclick: () => turn(-1) }, icon('chevronRight'));
  const next = h('button', { type: 'button', class: 'rd-icon-btn', title: 'Next page', 'aria-label': 'Next page', onclick: () => turn(1) }, icon('chevronRight'));
  const pager = h('div', { class: 'dk-tr-pager', hidden: true }, prev, next);
  const panel = h('section', { class: 'rd-panel dk-tr-panel', hidden: true }, list, h('footer', { class: 'dk-tr-foot' }, footText, clearBtn, pager));
  const emptyTitle = h('h2', { class: 'rd-empty-title' });
  const emptyText = h('p', { class: 'rd-empty-text' });
  const empty = h('div', { class: 'rd-empty', hidden: true }, h('span', { class: 'rd-empty-icon' }, icon('transfers')), emptyTitle, emptyText);
  const view = h('div', null, panel, empty);

  // A new tab or page starts at the top and fades in; live updates never animate.
  function fresh() {
    list.scrollTop = 0;
    render();
    if (!calm.matches) view.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' });
  }
  function show(id) {
    if (id === tab) return;
    tab = id;
    page = 0;
    fresh();
  }
  function turn(step) {
    page += step;
    fresh();
  }

  // A paused direction holds queued transfers too, which stay "queued".
  const allPaused = () => Boolean(store.status && (store.status.paused_up || store.status.paused_down))
    || [...store.transfers.values()].some((t) => t.state === 'paused');

  // Pause and resume for everything at once: one button, the directions in its menu.
  const globalBar = h('div', { class: 'dk-btn-row' });
  let globalKey = null;
  function renderGlobal() {
    const paused = allPaused();
    const key = String(paused);
    if (key === globalKey) return;
    globalKey = key;
    fill(globalBar,
      paused
        ? h('button', { type: 'button', class: 'rd-btn rd-btn-ghost', onclick: () => act('transfers.resume', {}) }, icon('play'), 'Resume all')
        : h('button', {
          type: 'button', class: 'rd-btn rd-btn-ghost', 'aria-haspopup': 'menu',
          onclick: (e) => openMenu(e.currentTarget, [
            { label: 'Pause all', icon: 'pause', run: () => act('transfers.pause', {}) },
            { label: 'Pause uploads', icon: 'upload', run: () => act('transfers.pause', { direction: 'up' }) },
            { label: 'Pause downloads', icon: 'download', run: () => act('transfers.pause', { direction: 'down' }) },
          ]),
        }, icon('pause'), 'Pause', icon('chevronDown', 'dk-caret')));
  }

  const sortLabel = h('span', null, SORTS[sort].label);
  const sortBtn = h('button', {
    type: 'button', class: 'rd-btn rd-btn-ghost', 'aria-haspopup': 'menu', 'aria-label': 'Sort',
    onclick: (e) => openMenu(e.currentTarget, Object.entries(SORTS).map(([id, s]) => ({
      label: s.label,
      checked: id === sort,
      run: () => { sort = id; sortLabel.textContent = s.label; page = 0; fresh(); },
    }))),
  }, sortLabel, icon('chevronDown', 'dk-caret'));

  const toolbar = h('div', { class: 'dk-toolbar' },
    tabs,
    h('div', { class: 'dk-toolbar-right' },
      h('input', {
        type: 'search', class: 'form-input dk-search', placeholder: 'Search', 'aria-label': 'Search transfers',
        oninput: (e) => { query = e.target.value.trim().toLowerCase(); page = 0; render(); },
      }),
      sortBtn,
      globalBar));

  let timer = 0;
  let due = Infinity;
  let pending = false;
  const schedule = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; render(); });
  };
  // One more render in ms, for what changes without an event (HOLD, LINGER).
  function wake(ms) {
    const at = performance.now() + ms;
    if (at >= due) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(() => { due = Infinity; schedule(); }, ms + 5);
  }

  function render() {
    const all = [...store.transfers.values()];
    const planned = plannedWork();
    const plannedN = planned.reduce((n, w) => n + w.count, 0);
    for (const { t, btn, n } of tabEls) {
      const c = all.filter(t.match).length + (t.id === 'queued' ? plannedN : 0);
      btn.setAttribute('aria-selected', String(tab === t.id));
      btn.tabIndex = tab === t.id ? 0 : -1;
      set(n, count(c));
      n.hidden = !c;
    }
    const current = TABS.find((t) => t.id === tab);
    let items = all.filter(current.match);
    const liveN = items.length;

    // Active: a transfer that just ended keeps its row for a moment.
    if (tab === 'active') {
      const now = performance.now();
      for (const id of wasLive) {
        const t = store.transfers.get(id);
        if (t && t.finished_at && !leaving.has(id)) leaving.set(id, now + LINGER);
      }
      wasLive = new Set(items.map((t) => t.id));
      // A file that starts takes such a row over at once, so the list keeps its length.
      let fresh = items.filter((t) => !slots.includes(t.id)).length;
      for (const [id, until] of leaving) {
        const t = store.transfers.get(id);
        if (!t || until <= now || current.match(t) || fresh-- > 0) leaving.delete(id);
        else items.push(t);
      }
      if (leaving.size) wake(Math.min(...leaving.values()) - now);
    } else {
      leaving.clear();
      wasLive = new Set();
    }

    // Queued: what a sync still has to start is one row per direction, and its
    // files already in the pool's queue count there: each would only show for a blink.
    const folded = new Map();
    if (tab === 'queued' && !query) {
      for (const w of planned) folded.set(`${w.sync.id}|${w.direction}`, { ...w });
      items = items.filter((t) => {
        const w = folded.get(`${t.sync_id}|${t.direction}`);
        if (w) w.count++;
        return !w;
      });
    }

    items = items.filter((t) => !query || t.path.toLowerCase().includes(query)).sort(SORTS[sort].by);
    // Active rows stay where they are: a new file takes the place of one that left.
    if (tab === 'active' && sort === 'recent' && !query) {
      const byId = new Map(items.map((t) => [t.id, t]));
      slots = keepSlots(slots, items.map((t) => t.id));
      items = slots.map((id) => byId.get(id));
    } else slots = [];
    // The other lists take in what came and went once per STILL, not file by
    // file: during a big sync rows would rush through them. Rows that stay still
    // update in place, and a reload of the list (Clear history) shows at once.
    if (tab !== 'active') {
      const now = performance.now();
      const key = `${tab}|${query}|${sort}`;
      if (key === still.key && store.transfers === still.map && now - still.at < STILL) {
        items = still.ids.map((id) => store.transfers.get(id)).filter(Boolean);
        wake(STILL - (now - still.at));
      } else {
        still = {
          key, map: store.transfers, at: now, ids: items.map((t) => t.id),
        };
      }
    }

    const pages = Math.max(1, Math.ceil(items.length / PAGE));
    page = Math.min(Math.max(page, 0), pages - 1);
    const shown = items.slice(page * PAGE, (page + 1) * PAGE);
    const keep = new Set(shown.map((t) => t.id));
    for (const id of rows.keys()) if (!keep.has(id)) rows.delete(id);
    for (const key of plans.keys()) if (!folded.has(key)) plans.delete(key);
    const els = [];
    if (page === 0) {
      for (const [key, w] of folded) {
        let r = plans.get(key);
        if (r) r.update(w);
        else plans.set(key, r = planRow(w));
        els.push(r.el);
      }
    }
    for (const t of shown) {
      let r = rows.get(t.id);
      if (r) r.update(t);
      else rows.set(t.id, r = transferRow(t, wake, drawn !== `${tab}|${page}`));
      els.push(r.el);
    }
    drawn = `${tab}|${page}`;
    place(list, els);
    panel.dataset.tab = tab;
    panel.hidden = els.length === 0;
    // Not before the first answer: an empty list would flash "nothing here".
    empty.hidden = els.length > 0 || !loaded;
    set(emptyTitle, query ? 'No matching transfers' : current.empty[0]);
    set(emptyText, query ? 'Nothing in this list has that in its name or folder.' : current.empty[1]);

    const total = items.length + [...folded.values()].reduce((n, w) => n + w.count, 0);
    const bps = all.reduce((n, t) => n + (t.state === 'active' ? t.bps || 0 : 0), 0);
    let text = `${count(total)} file${total === 1 ? '' : 's'}`;
    if (pages > 1) text = `${count(page * PAGE + 1)}–${count(page * PAGE + shown.length)} of ${count(items.length)}`;
    else if (tab === 'active' && !query) text = [`${count(liveN)} active`, speed(bps)].filter(Boolean).join(' · ');
    set(footText, text);
    clearBtn.hidden = tab !== 'done' && tab !== 'failed';
    pager.hidden = pages < 2;
    prev.disabled = page === 0;
    next.disabled = page >= pages - 1;
    renderGlobal();
  }

  append(container,
    pageHead('Transfers', 'Uploads and downloads on this computer.',
      h('button', { type: 'button', class: 'rd-btn rd-btn-ghost', onclick: () => manualDownload() }, icon('download'), 'Download…'),
      h('button', { type: 'button', class: 'rd-btn rd-btn-primary', onclick: () => manualUpload() }, icon('upload'), 'Upload…')),
    toolbar, view);

  render();
  loadTransfers().catch(toastError).finally(() => { loaded = true; render(); });
  // Events can be missed (the engine drops them when its queue is full): while
  // anything runs, read the list again so no row stays behind.
  const resync = setInterval(() => {
    if ([...store.transfers.values()].some((t) => !t.finished_at)) loadTransfers().catch(() => {});
  }, 5000);
  const offs = [on('transfers', schedule), on('syncs', schedule), on('status', renderGlobal)];
  return () => { clearInterval(resync); clearTimeout(timer); offs.forEach((off) => off()); };
}
