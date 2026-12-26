'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const {
  SyncStatus, bridgeStatus, bridgeSyncs, sameUser, sameServer, mayUnlock, throttle,
} = require('../src/main/sync-status');

const HOME = 'https://one.gy';
const alice = { signed_in: true, locked: false, username: 'alice', server: HOME };

test('device sign-in requires the same server origin, including the port', () => {
  assert.equal(sameServer({ ...alice, server: HOME + '/files' }, HOME), true);
  assert.equal(sameServer(alice, HOME + ':8443'), false);
  assert.equal(sameServer(alice, 'https://other.example'), false);
  assert.equal(sameServer(null, HOME), false);
});

const base = { engineState: 'connected', account: alice, status: { state: 'up_to_date', pending: 0 }, issueCount: 0 };

test('only a page of this computer\'s account gets the key', () => {
  assert.equal(mayUnlock(alice, 'alice', HOME), true);
  assert.equal(mayUnlock(alice, 'ALICE', HOME), true);
  assert.equal(mayUnlock(alice, 'bob', HOME), false);
  assert.equal(mayUnlock(alice, null, HOME), false); // anonymous page
  assert.equal(mayUnlock({ signed_in: false, username: 'alice', server: HOME }, 'alice', HOME), false);
  assert.equal(mayUnlock(null, 'alice', HOME), false);
});

test('a page on another server than the account\'s gets no key, status or syncs', () => {
  const other = 'https://evil.example';
  assert.equal(mayUnlock(alice, 'alice', other), false);
  assert.equal(mayUnlock(alice, 'alice', undefined), false);
  assert.equal(mayUnlock({ ...alice, server: 'not a url' }, 'alice', HOME), false);
  assert.equal(mayUnlock({ ...alice, server: `${HOME}/` }, 'alice', HOME), true);
  const state = { ...base, status: { state: 'syncing', pending: 7 }, issueCount: 2, syncs: new Map([['a', { id: 'a', remote_folder_id: 12, type: 'backup' }]]) };
  assert.deepEqual(bridgeStatus(state, 'alice', other), { state: 'other_account', pending: 0, issues: 0 });
  assert.deepEqual(bridgeSyncs(state, 'alice', other), []);
  assert.equal(bridgeStatus(state, 'alice', HOME).state, 'syncing');
  assert.equal(bridgeSyncs(state, 'alice', HOME).length, 1);
});

test('bridge states follow the contract', () => {
  assert.deepEqual(bridgeStatus(base, 'alice'), { state: 'up_to_date', pending: 0, issues: 0 });
  assert.equal(bridgeStatus({ ...base, engineState: 'connecting' }, 'alice').state, 'offline');
  assert.equal(bridgeStatus({ ...base, account: null }, 'alice').state, 'offline');
  assert.equal(bridgeStatus({ ...base, account: { signed_in: false } }, 'alice').state, 'not_set_up');
  assert.equal(bridgeStatus({ ...base, status: { state: 'signed_out' } }, 'alice').state, 'not_set_up');
  assert.equal(bridgeStatus({ ...base, account: { ...alice, locked: true } }, 'alice').state, 'locked');
  for (const s of ['syncing', 'paused', 'offline', 'issues', 'locked']) {
    assert.equal(bridgeStatus({ ...base, status: { state: s } }, 'alice').state, s);
  }
  assert.deepEqual(bridgeStatus({ ...base, status: { state: 'syncing', pending: 7 }, issueCount: 2 }, 'alice'),
    { state: 'syncing', pending: 7, issues: 2 });
});

test('the website gets each sync\'s one.gy folder and state, nothing local', () => {
  const sync = (id, extra) => ({
    id, name: 'Work', local_path: '/Users/a/Work', remote_folder_id: 12, type: 'backup', state: 'up_to_date', paused: false,
    stats: { pending_up: 2, pending_down: 1, issues: 0 }, ...extra,
  });
  const syncs = new Map([
    ['a', sync('a')], ['b', sync('b', { type: 'full', remote_folder_id: null, state: 'scanning' })],
    ['c', sync('c', { paused: true, stats: { issues: 3 } })], ['d', sync('d', { stats: { issues: 1 } })],
    ['e', sync('e', { state: 'root_missing' })], ['f', sync('f', { state: 'offline' })],
  ]);
  const list = bridgeSyncs({ ...base, syncs }, 'Alice');
  assert.deepEqual(list[0], {
    id: 'a', folder_id: 12, type: 'backup', state: 'up_to_date', pending: 3, issues: 0,
  });
  assert.deepEqual(list.map((s) => s.state), ['up_to_date', 'syncing', 'paused', 'issues', 'error', 'offline']);
  assert.equal(list[1].folder_id, null);
  assert.ok(!JSON.stringify(list).includes('/Users/a'));
  assert.ok(bridgeSyncs({ ...base, syncs, account: { ...alice, locked: true } }, 'alice').every((s) => s.state === 'locked'));
  assert.deepEqual(bridgeSyncs({ ...base, syncs }, 'bob'), []);
  assert.deepEqual(bridgeSyncs({ ...base, syncs }, null), []);
  assert.deepEqual(bridgeSyncs({ ...base, syncs, engineState: 'connecting' }, 'alice'), []);
  assert.deepEqual(bridgeSyncs({ ...base, syncs, account: { signed_in: false } }, 'alice'), []);
});

test('another account never sees this computer\'s numbers', () => {
  const st = bridgeStatus({ ...base, status: { state: 'syncing', pending: 7 }, issueCount: 2 }, 'bob');
  assert.deepEqual(st, { state: 'other_account', pending: 0, issues: 0 });
  assert.equal(bridgeStatus(base, 'ALICE').state, 'up_to_date');
  assert.equal(bridgeStatus(base, null).state, 'up_to_date');
  assert.equal(sameUser('Alice', 'alice'), true);
  assert.equal(sameUser(null, 'alice'), false);
});

test('SyncStatus tracks account, status and issues from engine events', async () => {
  const engine = new EventEmitter();
  engine.state = 'connecting';
  let account = { signed_in: false };
  let issues = [];
  engine.call = async (method) => (method === 'account.status' ? account : issues);
  const s = new SyncStatus(engine);
  let changes = 0;
  s.on('change', () => { changes += 1; });

  engine.state = 'connected';
  engine.emit('state', 'connected');
  await new Promise((r) => setImmediate(r));
  assert.equal(s.forUser('alice').state, 'not_set_up');
  assert.equal(s.authorized(), false);

  account = alice;
  issues = [{ id: 1 }, { id: 2 }];
  engine.emit('event', { type: 'status', data: { state: 'issues', pending: 3 } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(s.forUser('alice'), { state: 'issues', pending: 3, issues: 2 });
  assert.equal(s.authorized(), true);

  engine.emit('event', { type: 'issue', data: { id: 1, resolved: true } });
  assert.equal(s.forUser('alice').issues, 1);
  engine.emit('event', { type: 'issue', data: { id: 9 } });
  assert.equal(s.forUser('alice').issues, 2);
  assert.ok(changes >= 4);
});

test('throttle runs at most once per window, with the last state', async () => {
  let calls = 0;
  const t = throttle(() => { calls += 1; }, 40);
  t(); t(); t();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 1);
  t(); t();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls, 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls, 2);
});

test('appLocked needs a signed-in device with the lock on and no grant', () => {
  const { appLocked } = require('../src/main/sync-status');
  assert.equal(appLocked({ signed_in: true, lock_enabled: true, app_locked: true }), true);
  assert.equal(appLocked({ signed_in: true, lock_enabled: false, app_locked: true }), false); // device from before the lock
  assert.equal(appLocked({ signed_in: true, lock_enabled: true, app_locked: false }), false);
  assert.equal(appLocked({ signed_in: false, app_locked: true }), false);
  assert.equal(appLocked(null), false);
});
