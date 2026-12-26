'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SettingsStore, DEFAULTS, normalizeServerUrl } = require('../src/main/settings-store');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'onegy-settings-'));

test('defaults when no file exists', () => {
  const s = new SettingsStore(tmpDir());
  assert.deepEqual(s.get(), { ...DEFAULTS, notify: { ...DEFAULTS.notify } });
});

test('server URL must be https and is reduced to its origin', () => {
  assert.equal(normalizeServerUrl('https://example.org/files?x=1'), 'https://example.org');
  assert.equal(normalizeServerUrl(' https://example.org:8443 '), 'https://example.org:8443');
  assert.equal(normalizeServerUrl('http://example.org'), undefined);
  assert.equal(normalizeServerUrl('https://user:pw@example.org'), undefined);
  assert.equal(normalizeServerUrl('javascript:alert(1)'), undefined);
  assert.equal(normalizeServerUrl(42), undefined);
});

test('legacy settings keep the current server; saved servers survive switching and reload', () => {
  const dir = tmpDir();
  const home = 'https://home.example:8443';
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ server_url: home }));
  const store = new SettingsStore(dir);
  assert.equal(store.get().server_url, home);
  assert.deepEqual(store.get().saved_servers, []);
  const other = 'https://other.example';
  const saved = [{ name: 'Home', url: home }, { name: 'Work', url: other }];
  const { errors } = store.set({ server_url: other, saved_servers: [
    saved[0], { name: ' Work ', url: `${other}/files?folder=1`, extra: true },
  ] });
  assert.deepEqual(errors, []);
  const restored = new SettingsStore(dir);
  assert.equal(restored.get().server_url, other);
  assert.deepEqual(restored.get().saved_servers, saved);
  restored.set({ server_url: home, saved_servers: [saved[0]] });
  assert.deepEqual(new SettingsStore(dir).get().saved_servers, [saved[0]]);
});

test('invalid saved servers cannot replace the last valid list', () => {
  const store = new SettingsStore(tmpDir());
  const item = { name: 'Home', url: 'https://home.example' };
  store.set({ saved_servers: [item] });
  const many = Array.from({ length: 65 }, (_, i) => ({ name: `Site ${i}`, url: `https://${i}.example` }));
  for (const saved_servers of [null, {}, [null], many, [{ ...item, name: ' ' }],
    [{ ...item, name: 'x'.repeat(65) }], [{ ...item, url: 'http://home.example' }],
    [{ ...item, url: 'https://user@home.example' }], [item, { ...item, url: 'https://HOME.example:443/files' }]]) {
    assert.deepEqual(store.set({ saved_servers }).errors, ['invalid saved_servers']);
    assert.deepEqual(store.get().saved_servers, [item]);
  }
});

test('set validates, persists atomically and reloads', () => {
  const dir = tmpDir();
  const s = new SettingsStore(dir);
  const { settings, errors } = s.set({
    theme: 'frost', close_to_tray: false, notify: { transfer: false, bogus: true },
    server_url: 'ftp://nope', unknown_key: 1, launch_at_login: 'yes',
  });
  assert.equal(settings.theme, 'frost');
  assert.equal(settings.close_to_tray, false);
  assert.equal(settings.notify.transfer, false);
  assert.equal(settings.notify.conflict, true);
  assert.equal(settings.server_url, DEFAULTS.server_url);
  assert.equal(settings.launch_at_login, true);
  assert.deepEqual(errors.sort(), ['invalid launch_at_login', 'invalid server_url', 'invalid unknown_key']);
  assert.deepEqual(fs.readdirSync(dir), ['settings.json']);
  assert.deepEqual(new SettingsStore(dir).get(), settings);
});

test('a corrupt file falls back to defaults and is kept aside', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'settings.json'), '{not json');
  const s = new SettingsStore(dir);
  assert.equal(s.get().theme, DEFAULTS.theme);
  s.set({ theme: 'frost' });
  const aside = fs.readdirSync(dir).find((f) => f.startsWith('settings.json.corrupt-'));
  assert.ok(aside);
  assert.equal(fs.readFileSync(path.join(dir, aside), 'utf8'), '{not json');
});

test('a failed save changes nothing', () => {
  const dir = tmpDir();
  const s = new SettingsStore(dir);
  let fired = false;
  s.onChange(() => { fired = true; });
  fs.mkdirSync(path.join(dir, `settings.json.${process.pid}.tmp`)); // the temp file cannot be written
  assert.throws(() => s.set({ theme: 'frost' }), { code: 'EISDIR' });
  assert.equal(s.get().theme, DEFAULTS.theme);
  assert.equal(fired, false);
});

test('onChange gets the new and previous values', () => {
  const s = new SettingsStore(tmpDir());
  const seen = [];
  s.onChange((next, before) => seen.push([before.theme, next.theme]));
  s.set({ theme: 'frost' });
  assert.deepEqual(seen, [['frost-dark', 'frost']]);
});
