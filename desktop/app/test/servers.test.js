'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SettingsStore } = require('../src/main/settings-store');

// Run the real handlers with no Electron window or network.
const handlers = {};
const register = (name, fn) => { handlers[name] = fn; };
const electron = require.resolve('electron');
require.cache[electron] = { loaded: true, exports: { ipcMain: { handle: register, on: register } } };
const { registerIpc } = require('../src/main/ipc');
delete require.cache[electron];
const frame = { processId: 1, routingId: 2, url: 'app://ui/index.html' };
const event = { sender: { mainFrame: frame, isDestroyed: () => false }, senderFrame: frame };

test('the title bar can reopen General without a website user, but not through the lock', () => {
  const opened = [];
  const window = { siteUser: null, isTitlebarSender: () => true, openPanel: (data) => opened.push(data) };
  const sync = { account: { signed_in: true, lock_enabled: true } };
  registerIpc({ window, sync });
  const open = () => handlers['titlebar:command'](event, 'servers');
  window.siteLocked = true;
  open();
  window.siteLocked = false;
  sync.account.app_locked = true;
  open();
  assert.equal(opened.length, 0);
  sync.account.app_locked = false;
  open();
  assert.deepEqual(opened, [{ username: null, screen: 'general' }]);
});

test('a late server check cannot change the website after the panel closes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onegy-servers-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const settings = new SettingsStore(dir);
  const window = { isPanelSender: () => true, panelWanted: false };
  registerIpc({ window, settings, sync: { account: null } });
  const work = { name: 'Work', url: 'https://work.example' };
  const change = (list = [work]) => handlers['app:settings:set'](event, { server_url: work.url, saved_servers: list });
  assert.equal((await change()).ok, false);
  assert.equal(settings.get().server_url, 'https://one.gy');
  window.panelWanted = true;
  assert.equal((await change([work, work])).ok, false);
  assert.equal(settings.get().server_url, 'https://one.gy');
  assert.deepEqual(settings.get().saved_servers, []);
  assert.equal((await change()).ok, true);
  assert.equal(settings.get().server_url, 'https://work.example');
  assert.deepEqual(new SettingsStore(dir).get().saved_servers, [work]);
});

test('the native panel treats the same user on a different origin as another account', async (t) => {
  globalThis.window = {};
  t.after(() => { delete globalThis.window; });
  const code = fs.readFileSync(path.join(__dirname, '../src/ui/store.js'), 'utf8');
  const { store, onAccountServer } = await import(`data:text/javascript,${encodeURIComponent(code)}`);
  store.account = { username: 'alice', server: 'https://one.gy/' };
  store.panelUser = 'alice';
  store.app = { server_url: 'https://one.gy' };
  assert.equal(onAccountServer(), true);
  store.app.server_url = 'https://one.gy:8443';
  assert.equal(onAccountServer(), false);
  store.app.server_url = 'https://other.example';
  assert.equal(onAccountServer(), false);
});
