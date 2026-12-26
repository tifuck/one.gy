'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { SyncStatus } = require('../src/main/sync-status');
const { needsBuild, required } = require('../scripts/release-assets');

test('a tag, draft or interrupted upload does not count as a complete desktop release', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const check = (status, assets, draft = false) => {
    globalThis.fetch = async () => ({ status, ok: status === 200, json: async () => ({ assets, draft }) });
    return needsBuild('unused');
  };
  const assets = required.map((name) => ({ name, state: 'uploaded', size: 123 }));
  assert.equal(await check(404), true);
  await assert.rejects(check(503), /503/);
  assert.equal(await check(200, assets, true), true);
  assert.equal(await check(200, assets.slice(1)), true);
  assert.equal(await check(200, assets), false);
  assets[0].size = 0;
  assert.equal(await check(200, assets), true);
  assets[0].size = 123;
  assets[0].state = 'starter';
  assert.equal(await check(200, assets), true);
});

test('issues and paused syncs do not hide busy work from the power and restart guards', () => {
  const sync = new SyncStatus(new EventEmitter());
  for (const state of ['issues', 'paused']) {
    sync.status = { state, busy: true };
    assert.equal(sync.busy, true);
    sync.status = { state, busy: false };
    assert.equal(sync.busy, false);
  }
});

// Load the panel's ES modules with a minimal DOM and controllable engine calls.
const ui = (name) => fs.readFileSync(path.join(__dirname, '../src/ui', name), 'utf8');
const url = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const tick = () => new Promise((resolve) => setImmediate(resolve));
function load(name) {
  const stub = url(`export const { h, append, clear, fill, store } = globalThis.panel;
    export const rpc = (...args) => globalThis.panel.rpc(...args);
    export const syncFilter = (options) => { globalThis.panel.filter = options; return { el: h('div') }; };
    export const icon = h, field = h, row = h, callout = h, pageHead = h, switchInput = h, select = h,
      treePicker = h, pinFields = h, pinRules = h, pinSummary = h, navigate = h, toast = h, bridge = h,
      sameUser = h, loadAccount = h, loadSyncs = async () => {}, promptDialog = h, openDialog = h;`);
  const source = ui(name).replace(/from '([^']+)'/g, (_, from) => {
    const file = path.basename(from);
    const dep = ['format.js', 'rules.js', 'sync-options.js'].includes(file)
      ? url(ui(`components/${file}`).replace("'./dom.js'", JSON.stringify(stub))) : stub;
    return `from ${JSON.stringify(dep)}`;
  });
  return import(url(source));
}
const buttons = [];
const append = (el, ...children) => el.children.push(...children);
const clear = (el) => { el.children = []; };
function h(tag, attrs, ...children) {
  const el = { children, ...attrs, append(...items) { append(el, ...items); }, contains: () => false, focus() {} };
  if (tag === 'button') buttons.push(el);
  return el;
}
globalThis.document = {};
globalThis.panel = { h, append, clear, fill: (el, ...children) => { el.children = children; },
  store: { account: { signed_in: true }, syncs: new Map() } };

test('navigation invalidates the previous folder immediately, including on failure', async () => {
  const { treePicker } = await load('components/tree-picker.js');
  const pending = [];
  globalThis.panel.rpc = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
  const changes = [];
  const picker = treePicker({ onChange: (value) => changes.push(value) });
  assert.equal(picker.selection(), null);
  pending.shift().resolve({ folders: [{ id: 7, name: 'Work' }] });
  await tick();
  assert.equal(changes.at(-1).path, '/');
  buttons.find((b) => b['aria-label'] === 'Open Work').onclick();
  assert.equal(changes.at(-1), null);
  pending.shift().reject(new Error('offline'));
  await tick();
  assert.equal(picker.selection(), null);
  assert.equal(changes.at(-1), null);
  buttons.find((b) => b.children[0] === 'Retry').onclick();
  pending.shift().resolve({ folders: [] });
  await tick();
  assert.deepEqual(changes.at(-1), { id: 7, path: '/Work' });
});

test('wizard fetches defaults before setup and sends only explicit rule edits', async () => {
  const { mount } = await load('screens/wizard.js');
  for (const edited of [false, true]) {
    buttons.length = 0;
    const calls = [];
    const original = '-:*.private\n';
    globalThis.panel.rpc = async (method, p) => {
      calls.push([method, p]);
      if (method === 'settings.get') return { defaults: { thumbnails: false, debris_days: 0, conflict_policy: 'ask' } };
      if (method === 'syncs.validate') return { ok: true, ignore_rules: original };
      return {};
    };
    const cleanup = mount(h('div'), { type: 'full', localPath: '/data' });
    await tick();
    assert.equal(calls[0][0], 'settings.get');
    assert.equal(calls[1][1].include_ignore_rules, true);
    const next = buttons.find((b) => b.children[0] === 'Continue');
    await next.onclick();
    assert.equal(globalThis.panel.filter.text, original);
    if (edited) globalThis.panel.filter.onChange('');
    await next.onclick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(next.disabled, false);
    await next.onclick();
    for (const method of ['syncs.preview', 'syncs.create']) {
      const { config } = calls.find(([m]) => m === method)[1];
      assert.equal(config.thumbnails, false);
      assert.equal(config.debris_days, 0);
      assert.equal(config.conflict_policy, 'ask');
      assert.equal(config.ignore_rules, edited ? '' : undefined);
      assert.equal(config.original_ignore_rules, edited ? original : undefined);
    }
    cleanup();
  }
});
