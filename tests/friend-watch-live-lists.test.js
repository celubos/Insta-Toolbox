import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { createFriendWatch, describeEvent, emptyWatchState, updateDirectory, observationFromList } from '../extension/friend-watch.js';

// 4.7.0: Friend Watch reads live lists only. Instagram renders the profile
// header counters once per page load, so a follow made elsewhere left the
// header stale until a refresh and the old own-list read (which trusted that
// header) called a correct list partial and reported nothing.

const [labels, source, shell] = await Promise.all([
  readFile(new URL('../extension/action-labels.js', import.meta.url), 'utf8'),
  readFile(new URL('../extension/content-instagram.js', import.meta.url), 'utf8'),
  readFile(new URL('../userscripts/src/toolbox-shell.js', import.meta.url), 'utf8'),
]);

const SELF_ID = '4242424242';
const ok = data => ({ ok: true, status: 200, async json() { return data; } });

function inspector({ pathname = '/explore/', signedIn = true } = {}) {
  const scripts = signedIn ? [
    { textContent: JSON.stringify({ identity: { appScopedIdentity: SELF_ID } }) },
    { textContent: JSON.stringify({ require: [['ScheduledServerJS', 'handle', null,
      [{ __bbox: { define: [['PolarisViewer', [], { data: { username: 'self_name', id: SELF_ID }, id: 'fixture' }, 1]] } }]]] }) },
  ] : [];
  const selectors = [];
  const document = {
    selectors,
    body: { innerText: '' },
    querySelector: selector => { selectors.push(selector); return null; },
    querySelectorAll: selector => { selectors.push(selector); return selector === 'script[type="application/json"]' ? scripts : []; },
  };
  const context = vm.createContext({
    InstaToolboxInstagramViewer: { inspect: () => (signedIn ? { accountVerified: true, accountId: 'self_name' } : { accountVerified: false }) },
    AbortController, URL, clearTimeout, setTimeout, console, crypto: webcrypto, document,
    chrome: { runtime: { onMessage: { addListener() {} } } },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    location: { href: `https://www.instagram.com${pathname}`, origin: 'https://www.instagram.com', pathname },
  });
  vm.runInContext(labels, context);
  vm.runInContext(source, context);
  return Object.assign(Object.create(context.InstaToolboxInstagramInspector), { selectors });
}

test('own lists are read by the signed-in ID on any page, without lookups or the profile header', async () => {
  const requests = [];
  const engine = inspector();
  const result = await engine.fetchOwnRelationshipLists({
    username: 'self_name', sleepImpl: async () => {}, passGapMs: () => 0,
    fetchImpl: async input => {
      const url = new URL(input);
      requests.push(url.pathname);
      if (url.pathname.endsWith('/followers/')) return ok({ users: [{ pk: '1', username: 'fan_one' }, { pk: '2', username: 'fan_two' }], has_more: false });
      return ok({ users: [{ pk: '3', username: 'just_followed' }], has_more: false });
    },
  });
  assert.equal(result.subjectInstagramId, SELF_ID);
  assert.ok(requests.every(path => path.startsWith(`/api/v1/friendships/${SELF_ID}/`)), 'only the list route, by ID');
  assert.equal(result.reasons.followers, 'union-complete');
  assert.deepEqual([...result.following].map(row => row.username), ['just_followed'], 'a new follow is visible without a reload');
  assert.ok(!engine.selectors.some(selector => /header/.test(selector)), 'the profile header is never read');
});

test('a confirmation read asks for one list only and the other can never count as whole', async () => {
  const requests = [];
  const result = await inspector().fetchOwnRelationshipLists({
    username: 'self_name', lists: ['following'], sleepImpl: async () => {}, passGapMs: () => 0,
    fetchImpl: async input => { requests.push(new URL(input).pathname); return ok({ users: [{ pk: '3', username: 'x' }], has_more: false }); },
  });
  assert.deepEqual(requests, [`/api/v1/friendships/${SELF_ID}/following/`]);
  assert.equal(result.reasons.followers, 'not-read');
  const skipped = observationFromList({ subject: { id: SELF_ID, username: 'self_name' }, list: 'followers',
    accounts: result.followers, reason: result.reasons.followers, rows: result.rows.followers });
  assert.equal(skipped.natural, false);
});

test('without a provable signed-in account the own read stops before any request', async () => {
  let requests = 0;
  await assert.rejects(inspector({ signedIn: false }).fetchOwnRelationshipLists({ username: 'self_name',
    fetchImpl: async () => { requests += 1; return ok({ users: [] }); } }), error => ['session-expired', 'owner-unbound'].includes(error.code));
  assert.equal(requests, 0);
});

// 5.0 replaced Friend Watch with Watch; the same guarantees hold: it reads
// live lists by account ID (never the stale profile header) and has its own
// top tab.
test('the userscript wires Watch to live reads by ID, not the header-based comparison', async () => {
  const mount = shell.slice(shell.indexOf('globalThis.InstaToolboxWatchBridge.extension('), shell.indexOf('globalThis.InstaToolboxWatchPanel.mount('));
  assert.ok(mount.length > 100, 'the Watch bridge is wired before the panel mounts');
  assert.doesNotMatch(mount, /fetchFollowerComparison|profileHeader|verifiedProfileHeader/);
  const reader = await readFile(new URL('../extension/watch/list-reader.js', import.meta.url), 'utf8');
  assert.match(reader, /client\.get\(`\/api\/v1\/friendships\/\$\{userId\}\/\$\{list\}\/`/);
  assert.match(shell, /data-view="watch"[^>]*>Watch</, 'Watch has its own top tab');
  assert.doesNotMatch(shell, /friend-watch-section/, 'no longer a dropdown under Mutual Checker');
});

const OWNER = { id: '100', username: 'owner_name' };
const rows = (...pairs) => pairs.map(([username, instagramId]) => ({ username, instagramId }));
const whole = (followers, following = []) => ({ followers: rows(...followers), following: rows(...following),
  reasons: { followers: 'union-complete', following: 'union-complete' },
  rows: { followers: followers.length, following: following.length } });

function controller(sequence) {
  const store = new Map();
  const reads = [];
  const watch = createFriendWatch({
    account: () => ({ verified: true, accountKey: 'key-owner', username: OWNER.username }),
    storage: { read: key => store.get(key) ?? null, write: (key, value) => { store.set(key, structuredClone(value)); } },
    readOwn: async ({ lists }) => {
      reads.push(lists ? lists.join('+') : 'both');
      const next = sequence[Math.min(reads.length - 1, sequence.length - 1)];
      return { username: OWNER.username, subjectInstagramId: OWNER.id, ...next };
    },
    readById: async () => { throw new Error('not used'); },
    withLock: async (_name, task) => task(),
    now: () => 50_000, random: () => 0.5, sleep: async () => {}, setTimer: () => 0, clearTimer: () => {},
  });
  return { watch, reads };
}

test('a missing follower is re-read in the same check and reported at once', async () => {
  const f = controller([
    whole([['alice', '1'], ['bob', '2']], [['bob', '2']]),
    whole([['alice', '1']], [['bob', '2']]),
    whole([['alice', '1']], [['bob', '2']]),
  ]);
  await f.watch.checkNow();
  const result = await f.watch.checkNow();
  assert.deepEqual(f.reads, ['both', 'both', 'followers'], 'one extra read of only the list that changed');
  assert.equal(result.events.length, 1);
  assert.equal(describeEvent(result.events[0], OWNER.id), '@bob no longer follows you');
  assert.equal(result.events[0].note, 'You still follow them');
  assert.deepEqual(f.watch.snapshot().state.pending, {});
});

test('an account back on the confirmation read is never reported', async () => {
  const f = controller([
    whole([['alice', '1'], ['bob', '2']]),
    whole([['alice', '1']]),
    whole([['alice', '1'], ['bob', '2']]),
  ]);
  await f.watch.checkNow();
  const result = await f.watch.checkNow();
  assert.deepEqual(result.events, []);
  assert.deepEqual(f.watch.snapshot().state.pending, {});
});

test('a friend just followed can be added from a partial own read', async () => {
  const partial = { followers: rows(['alice', '1']), following: rows(['brand_new', '9']),
    reasons: { followers: 'union-complete', following: 'union-partial' }, rows: { followers: 1, following: 3 } };
  const f = controller([partial]);
  await f.watch.addWatch('brand_new');
  const state = f.watch.snapshot().state;
  assert.deepEqual(state.watch.map(entry => entry.instagramId), ['9']);
  assert.equal(state.stats[`${OWNER.id}:following`].whole, false, 'the partial list is shown as partial');
  assert.deepEqual(f.watch.suggestions('a').map(entry => entry.username), ['alice']);
});

test('the directory keeps follower and following flags and drops people no longer in either list', () => {
  const subject = OWNER;
  const first = updateDirectory(emptyWatchState('k').directory, [
    observationFromList({ subject, list: 'followers', accounts: rows(['a', '1'], ['b', '2']), reason: 'union-complete' }),
    observationFromList({ subject, list: 'following', accounts: rows(['a', '1']), reason: 'union-complete' }),
  ]);
  assert.deepEqual(first['1'], { username: 'a', follower: true, following: true });
  const second = updateDirectory(first, [observationFromList({ subject, list: 'followers', accounts: rows(['a', '1']), reason: 'union-complete' })]);
  assert.equal(second['2'], undefined);
  assert.equal(second['1'].following, true);
});
