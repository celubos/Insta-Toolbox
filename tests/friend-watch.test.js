import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_WATCHED_FRIENDS, applyObservations, computeNextRun, createFriendWatch, describeEvent, emptyWatchState,
  intervalMs, normalizeWatchState, observationFromList, rateLimitUntil, runDecision, summarizeEvents,
} from '../extension/friend-watch.js';
import { mountFriendWatchPanel, statusLine } from '../extension/friend-watch-panel.js';

const OWNER = { id: '100', username: 'owner_name' };
const rows = (...pairs) => pairs.map(([username, instagramId]) => ({ username, instagramId }));
const observe = (subject, list, accounts, reason = 'count-unverified', rows = accounts.length, naturalEnd = true) => observationFromList({ subject, list, accounts, reason, rows, naturalEnd });
const stateWith = (overrides = {}) => ({ ...emptyWatchState('key-owner'), owner: OWNER, ...overrides });

test('a list is natural only when Instagram ended it and every row has an exact ID', () => {
  assert.equal(observe(OWNER, 'followers', rows(['a', '1'])).natural, true);
  assert.equal(observe(OWNER, 'followers', rows(['a', '1']), 'pagination-complete').natural, true);
  assert.equal(observe(OWNER, 'followers', rows(['a', '1']), 'union-complete').natural, true);
  // Live 2026-11-30: one traversal served 166 rows but only 135 unique IDs.
  assert.equal(observe(OWNER, 'followers', rows(['a', '1'], ['b', '2']), 'count-unverified', 3).natural, false,
    'a repeated row means another row was omitted');
  assert.equal(observe(OWNER, 'followers', rows(['a', '1']), 'count-unverified', null).natural, false,
    'an unknown served-row total cannot prove the read whole');
  assert.equal(observe(OWNER, 'followers', rows(['a', '1']), 'union-partial').natural, false);
  assert.equal(observe(OWNER, 'followers', rows(['a', '1']), 'count-changed').natural, false);
  // A read the stall guard stopped (for example after empty pages that still
  // carried a cursor) is not finished, even when every counted row is unique.
  assert.equal(observe(OWNER, 'followers', rows(['a', '1']), 'count-unverified', 1, false).natural, false);
  assert.equal(observe(OWNER, 'followers', rows(['a', '1']), 'count-unverified', 1, null).natural, false);
  for (const reason of ['cursor-missing', 'instagram-limited-list', 'count-mismatch', 'page-limit', 'account-limit', 'native-list-complete', '']) {
    assert.equal(observe(OWNER, 'followers', rows(['a', '1']), reason).natural, false, reason);
  }
  assert.equal(observe(OWNER, 'followers', [{ username: 'native_row' }]).natural, false, 'native rows without IDs cannot be compared');
  assert.equal(observe({ id: 'x', username: 'owner_name' }, 'followers', []), null);
  assert.equal(observe(OWNER, 'likes', []), null);
});

test('the first natural read is a silent baseline; later additions are follows', () => {
  let state = stateWith();
  let result = applyObservations(state, [observe(OWNER, 'followers', rows(['alice', '1']))], { now: 1 });
  assert.deepEqual(result.events, []);
  state = result.state;
  result = applyObservations(state, [observe(OWNER, 'followers', rows(['alice', '1'], ['bob', '2']))], { now: 2 });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].kind, 'follow');
  assert.deepEqual(result.events[0].from, { id: '2', username: 'bob' });
  assert.equal(result.events[0].to.id, OWNER.id);
  assert.equal(result.events[0].scope, 'you');
  assert.equal(describeEvent(result.events[0], OWNER.id), '@bob followed you');
});

test('an unfollow needs two consecutive natural misses and a reappearance cancels it', () => {
  let { state } = applyObservations(stateWith(), [observe(OWNER, 'followers', rows(['alice', '1'], ['bob', '2']))], { now: 1 });
  let result = applyObservations(state, [observe(OWNER, 'followers', rows(['alice', '1']))], { now: 2 });
  assert.deepEqual(result.events, [], 'one miss is only pending');
  assert.ok(result.state.pending[`${OWNER.id}:followers|2`]);
  assert.ok(result.state.lists[`${OWNER.id}:followers`].ids.includes('2'), 'baseline keeps the pending account');
  const back = applyObservations(result.state, [observe(OWNER, 'followers', rows(['alice', '1'], ['bob', '2']))], { now: 3 });
  assert.deepEqual(back.events, [], 'reappearing clears the pending miss silently');
  assert.equal(back.state.pending[`${OWNER.id}:followers|2`], undefined);
  result = applyObservations(result.state, [observe(OWNER, 'followers', rows(['alice', '1']))], { now: 3 });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].kind, 'unfollow');
  assert.equal(describeEvent(result.events[0], OWNER.id), '@bob no longer follows you');
  assert.ok(!result.state.lists[`${OWNER.id}:followers`].ids.includes('2'));
});

test('partial reads never move the baseline, confirm a pending miss, or create events', () => {
  let { state } = applyObservations(stateWith(), [observe(OWNER, 'followers', rows(['alice', '1'], ['bob', '2']))], { now: 1 });
  ({ state } = applyObservations(state, [observe(OWNER, 'followers', rows(['alice', '1']))], { now: 2 }));
  const before = JSON.stringify(state);
  const partial = applyObservations(state, [observe(OWNER, 'followers', rows(['alice', '1'], ['carol', '3']), 'cursor-missing')], { now: 3 });
  assert.deepEqual(partial.events, []);
  assert.equal(JSON.stringify({ ...partial.state }), before);
});

test('one relationship seen from both watched accounts is reported once, also across runs', () => {
  const friend = { id: '200', username: 'friend_one' };
  let state = stateWith({ watch: [{ instagramId: '200', username: 'friend_one', addedAt: 1 }] });
  ({ state } = applyObservations(state, [
    observe(OWNER, 'following', rows(['friend_one', '200'])),
    observe(friend, 'followers', rows(['owner_name', '100'])),
  ], { now: 1 }));
  // Run 2: both sides miss once.
  ({ state } = applyObservations(state, [observe(OWNER, 'following', []), observe(friend, 'followers', [])], { now: 2 }));
  // Run 3: both confirm in the same run -> one event.
  const run3 = applyObservations(state, [observe(OWNER, 'following', []), observe(friend, 'followers', [])], { now: 3 });
  assert.equal(run3.events.length, 1);
  assert.equal(describeEvent(run3.events[0], OWNER.id), 'You no longer follow @friend_one');
  assert.equal(run3.events[0].scope, 'you');
  // A side that was partial earlier confirming later does not duplicate it.
  let staggered = stateWith({ watch: [{ instagramId: '200', username: 'friend_one', addedAt: 1 }] });
  ({ state: staggered } = applyObservations(staggered, [
    observe(OWNER, 'following', rows(['friend_one', '200'])), observe(friend, 'followers', rows(['owner_name', '100'])),
  ], { now: 1 }));
  ({ state: staggered } = applyObservations(staggered, [observe(OWNER, 'following', []), observe(friend, 'followers', [], 'cursor-missing')], { now: 2 }));
  const first = applyObservations(staggered, [observe(OWNER, 'following', []), observe(friend, 'followers', [])], { now: 3 });
  assert.equal(first.events.length, 1);
  const later = applyObservations(first.state, [observe(OWNER, 'following', []), observe(friend, 'followers', [])], { now: 4 });
  assert.deepEqual(later.events, [], 'the second side confirming later is not a new event');
});

test('between, watched and rename events are tagged and worded precisely', () => {
  const a = { id: '200', username: 'friend_a' };
  let state = stateWith({ watch: [
    { instagramId: '200', username: 'friend_a', addedAt: 1 }, { instagramId: '300', username: 'friend_b', addedAt: 1 },
  ] });
  ({ state } = applyObservations(state, [observe(a, 'following', rows(['stranger', '900']))], { now: 1 }));
  const result = applyObservations(state, [observe(a, 'following', rows(['stranger_new', '900'], ['friend_b', '300']))], { now: 2 });
  const byKind = Object.fromEntries(result.events.map(event => [event.kind, event]));
  assert.equal(byKind.follow.scope, 'between');
  assert.equal(describeEvent(byKind.follow, OWNER.id), '@friend_a followed @friend_b');
  assert.equal(describeEvent(byKind.rename), '@stranger is now @stranger_new');
  assert.match(summarizeEvents(result.events, OWNER.id), /@friend_a followed @friend_b/);
});

test('stored state is validated, capped and bound to the account key', () => {
  assert.deepEqual(normalizeWatchState({ schemaVersion: 2, accountKey: 'other' }, 'key-owner'), emptyWatchState('key-owner'));
  const watch = Array.from({ length: 9 }, (_, index) => ({ instagramId: String(200 + index), username: `friend_${index}` }));
  const state = normalizeWatchState({ schemaVersion: 2, accountKey: 'key-owner', owner: OWNER,
    watch: [{ instagramId: '100', username: 'owner_name' }, ...watch, { instagramId: '201', username: 'dupe' }, { instagramId: 'x', username: 'bad' }],
    intervalMinutes: 7, enabled: 'yes', lists: { 'bad-key': {}, '100:followers': { ids: ['1', 'x'], names: { 1: 'Alice' }, natural: true, proven: true } },
    pending: { '100:followers|1': { at: 5 }, nonsense: { at: 5 } } }, 'key-owner');
  assert.equal(state.watch.length, MAX_WATCHED_FRIENDS);
  assert.ok(!state.watch.some(entry => entry.instagramId === OWNER.id));
  assert.equal(state.intervalMinutes, 30, 'unknown intervals fall back to the 30-minute default');
  assert.equal(normalizeWatchState({ schemaVersion: 2, accountKey: 'key-owner', intervalHours: 24 }, 'key-owner').intervalMinutes, 30,
    'the slow hour choices of 4.6.x move to the new default');
  assert.equal(state.enabled, false);
  assert.deepEqual(Object.keys(state.lists), ['100:followers']);
  assert.deepEqual(state.lists['100:followers'].ids, ['1']);
  assert.equal(state.lists['100:followers'].names['1'], 'alice');
  assert.deepEqual(Object.keys(state.pending), ['100:followers|1']);
});

test('schedule honours interval jitter, Instagram cooldowns and the disabled switch', () => {
  const now = 1_000_000;
  for (const random of [() => 0, () => 0.5, () => 0.999999]) {
    const next = computeNextRun(now, 30, random);
    assert.ok(next >= now + intervalMs(30) * 0.9 && next <= now + intervalMs(30) * 1.1);
  }
  assert.equal(runDecision({ ...emptyWatchState('k'), enabled: false }, now).due, false);
  assert.equal(runDecision({ ...emptyWatchState('k'), enabled: true }, now).due, true);
  assert.equal(runDecision({ ...emptyWatchState('k'), enabled: true, notBefore: now + 5 }, now).reason, 'cooldown');
  assert.equal(runDecision({ ...emptyWatchState('k'), enabled: true, nextRunAt: now + 5 }, now).reason, 'scheduled');
  assert.equal(rateLimitUntil(now, 1_000) - now, 15 * 60_000, 'short waits are raised to a polite minimum');
  assert.equal(rateLimitUntil(now, undefined) - now, 60 * 60_000);
  assert.equal(rateLimitUntil(now, 10 * 24 * 60 * 60_000) - now, 24 * 60 * 60_000);
});

function controllerFixture({ ownSequence, friendSequences = {}, busy = () => false, lockFree = true } = {}) {
  const store = new Map();
  const notifications = [];
  let clock = 10_000;
  let viewer = { verified: true, accountKey: 'key-owner', username: 'owner_name' };
  const calls = { own: 0, friends: [] };
  const watch = createFriendWatch({
    account: () => viewer,
    storage: { read: key => store.get(key) ?? null, write: (key, value) => { store.set(key, JSON.parse(JSON.stringify(value))); } },
    readOwn: async ({ username }) => {
      const next = ownSequence[Math.min(calls.own, ownSequence.length - 1)];
      calls.own += 1;
      if (next instanceof Error) throw next;
      return { username, subjectInstagramId: OWNER.id, ...next };
    },
    readById: async ({ username, userId }) => {
      calls.friends.push(username);
      const sequence = friendSequences[username] || [];
      const index = calls.friends.filter(name => name === username).length - 1;
      const next = sequence[Math.min(index, sequence.length - 1)];
      if (next instanceof Error) throw next;
      if (typeof next === 'function') return next();
      return { username, userId, ...next };
    },
    withLock: async (_name, task) => (lockFree ? task() : undefined),
    notify: (title, body) => { notifications.push(body); return true; },
    busy,
    now: () => clock,
    random: () => 0.5,
    sleep: async () => {},
    setTimer: () => 0,
    clearTimer: () => {},
  });
  return { watch, store, notifications, calls,
    advance: ms => { clock += ms; }, setViewer: value => { viewer = value; } };
}

const own = (followers, following = [], reason = 'count-unverified') => ({
  followers: rows(...followers), following: rows(...following), reasons: { followers: reason, following: reason },
  rows: { followers: followers.length, following: following.length },
  ends: { followers: true, following: true },
});

test('controller: baseline, friend validation, detection and notification', async () => {
  const f = controllerFixture({
    ownSequence: [own([['alice', '1'], ['friend_one', '200']], [['friend_one', '200']]),
      own([['alice', '1'], ['friend_one', '200'], ['newbie', '7']], [['friend_one', '200']])],
    friendSequences: { friend_one: [own([['owner_name', '100']], [['x1', '901']]), own([['owner_name', '100']], [['x1', '901'], ['x2', '902']])] },
  });
  // No separate "check first" step: adding reads the own lists automatically.
  await assert.rejects(f.watch.addWatch('stranger'), /not in your Followers or Following/);
  assert.equal(f.calls.own, 1, 'the own lists were read as part of adding');
  let result;
  await assert.rejects(f.watch.addWatch('owner_name'), /always watched/);
  assert.equal(f.watch.snapshot().state.enabled, false);
  await f.watch.addWatch('@Friend_One');
  assert.equal(f.calls.own, 1, 'a friend already in the last read needs no extra read');
  assert.equal(f.watch.snapshot().state.enabled, true, 'the first friend turns automatic checks on');
  await assert.rejects(f.watch.addWatch('friend_one'), /already watched/);
  await f.watch.setNotify(true);
  result = await f.watch.checkNow();
  assert.deepEqual(result.events.map(event => describeEvent(event, OWNER.id)), ['@newbie followed you'],
    'a newly watched friend starts with a silent baseline');
  result = await f.watch.checkNow();
  assert.deepEqual(result.events.map(event => describeEvent(event, OWNER.id)), ['@friend_one followed @x2']);
  assert.equal(f.notifications.length, 2);
  assert.match(f.notifications[0], /@newbie followed you/);
  assert.equal(f.watch.snapshot().unseen, 2);
  await f.watch.markSeen();
  assert.equal(f.watch.snapshot().unseen, 0);
});

test('controller: rate limits pause every tab and skip the remaining friends', async () => {
  const limited = Object.assign(new Error('Instagram asked this session to wait.'), { code: 'rate-limited', retryDelayMs: 2 * 60 * 60_000 });
  const f = controllerFixture({
    ownSequence: [own([['friend_one', '200'], ['friend_two', '300']])],
    friendSequences: { friend_one: [own([]), limited], friend_two: [own([])] },
  });
  await f.watch.checkNow();
  await f.watch.addWatch('friend_one');
  await f.watch.addWatch('friend_two');
  await f.watch.checkNow();
  const before = f.calls.friends.length;
  const result = await f.watch.checkNow();
  assert.equal(result.status, 'rate-limited');
  assert.deepEqual(f.calls.friends.slice(before), ['friend_one'], 'no request after the rate limit');
  const state = f.watch.snapshot().state;
  assert.ok(state.notBefore >= 10_000 + 2 * 60 * 60_000);
  assert.equal((await f.watch.checkNow()).reason, 'cooldown', 'manual checks respect the pause too');
});

test('controller: restrictions and account changes stop the run without inventing changes', async () => {
  const challenge = Object.assign(new Error('Instagram opened a security challenge.'), { code: 'challenge' });
  const f = controllerFixture({ ownSequence: [own([['friend_one', '200']]), challenge] });
  await f.watch.checkNow();
  const result = await f.watch.checkNow();
  assert.equal(result.status, 'restricted');
  assert.deepEqual(result.events, []);
  assert.match(f.watch.snapshot().state.lastResult.detail, /security challenge/);

  const g = controllerFixture({
    ownSequence: [own([['friend_one', '200']])],
    friendSequences: { friend_one: [own([])] },
  });
  await g.watch.checkNow();
  await g.watch.addWatch('friend_one');
  g.setViewer({ verified: true, accountKey: 'key-other', username: 'someone_else' });
  assert.equal(g.watch.snapshot().state.accountKey, 'key-other', 'each account has its own watch state');
  assert.equal(g.watch.snapshot().state.watch.length, 0);
  g.setViewer({ verified: false });
  assert.equal((await g.watch.checkNow()).reason, 'account-unverified');
});

test('controller: busy toolbox work and a held lock defer automatic checks', async () => {
  let busy = true;
  const f = controllerFixture({ ownSequence: [own([])], busy: () => busy });
  await f.watch.setEnabled(true);
  f.advance(1);
  assert.equal((await f.watch.checkNow()).reason, 'busy');
  busy = false;
  const locked = controllerFixture({ ownSequence: [own([])], lockFree: false });
  assert.equal((await locked.watch.checkNow()).reason, 'locked');
  assert.equal(locked.calls.own, 0);
});

test('controller: removing a friend forgets its lists and pending misses', async () => {
  const f = controllerFixture({
    ownSequence: [own([['friend_one', '200']])],
    // The same-check confirmation read stops early, so the miss stays pending.
    friendSequences: { friend_one: [own([['a', '1']]), own([]), own([], [], 'cursor-missing')] },
  });
  await f.watch.checkNow();
  await f.watch.addWatch('friend_one');
  await f.watch.checkNow();
  await f.watch.checkNow();
  let state = f.watch.snapshot().state;
  assert.ok(Object.keys(state.pending).some(key => key.startsWith('200:')));
  await f.watch.removeWatch('200');
  state = f.watch.snapshot().state;
  assert.equal(state.watch.length, 0);
  assert.ok(!Object.keys(state.lists).some(key => key.startsWith('200:')));
  assert.ok(!Object.keys(state.pending).some(key => key.startsWith('200:')));
});

class Node {
  constructor(tag) {
    Object.assign(this, { tagName: tag, children: [], listeners: new Map(), dataset: {}, attributes: new Map(),
      hidden: false, disabled: false, checked: false, className: '', id: '', title: '' });
    this.ownValue = '';
  }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return (this.text || '') + this.children.map(child => child.textContent).join(''); }
  set value(value) { this.ownValue = String(value); }
  get value() { return this.ownValue; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.text = ''; this.children = [...nodes]; }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  all() { return this.children.flatMap(child => [child, ...(child.all ? child.all() : [])]); }
  fire(type, event = {}) { return this.listeners.get(type)?.(event); }
  click() { return this.fire('click'); }
}

test('panel shows schedule, friends and honest wording, and asks before notifications', async () => {
  const f = controllerFixture({
    ownSequence: [own([['friend_one', '200']]), own([['friend_one', '200'], ['newbie', '7']])],
    friendSequences: { friend_one: [own([])] },
  });
  const document = { createElement: tag => new Node(tag), createTextNode: text => { const node = new Node('#text'); node.textContent = text; return node; } };
  const container = new Node('div');
  const messages = [];
  let permission = 'default';
  const panel = mountFriendWatchPanel({ container, document, watch: f.watch, onStatus: message => messages.push(message),
    notificationPermission: () => permission, requestNotificationPermission: async () => { permission = 'denied'; return permission; },
    now: () => 10_000 });
  try {
    const role = name => container.all().find(node => node.dataset?.role === name);
    assert.match(role('friend-watch-status').textContent, /Automatic checks are off. Not checked yet/);
    await role('friend-watch-check').fire('click');
    role('friend-watch-add-input').value = 'friend_one';
    await role('friend-watch-add').fire('click');
    assert.match(role('friend-watch-list').textContent, /@friend_one/);
    await f.watch.checkNow();
    assert.match(role('friend-watch-feed').textContent, /New · @newbie followed you/);
    role('friend-watch-notify').checked = true;
    await role('friend-watch-notify').fire('change');
    assert.equal(role('friend-watch-notify').checked, false, 'a denied permission keeps notifications off');
    assert.match(messages.at(-1), /Notifications are blocked/);
    role('friend-watch-enabled').checked = true;
    await role('friend-watch-enabled').fire('change');
    assert.equal(f.watch.snapshot().state.enabled, true);
    // Turning it on starts the first automatic check right away.
    for (let turn = 0; turn < 20 && f.watch.snapshot().running; turn += 1) await new Promise(resolve => setImmediate(resolve));
    assert.match(statusLine(f.watch.snapshot(), 10_000), /Next check in/);
    const station = container.all().find(node => node.tagName === 'details');
    assert.match(station.textContent, /Always keep these sites active/);
    assert.match(container.textContent, /nothing leaves this device/);
  } finally {
    panel.dispose();
  }
});

test('a run whose friend list repeats rows reports nothing from that list', async () => {
  const shuffled = { followers: rows(['a', '1'], ['b', '2']), following: rows(),
    reasons: { followers: 'count-unverified', following: 'count-unverified' }, rows: { followers: 3, following: 0 } };
  const f = controllerFixture({
    ownSequence: [own([['friend_one', '200']])],
    friendSequences: { friend_one: [own([['a', '1']]), shuffled] },
  });
  await f.watch.checkNow();
  await f.watch.addWatch('friend_one');
  await f.watch.checkNow();
  const result = await f.watch.checkNow();
  assert.deepEqual(result.events, [], 'an incomplete read never becomes a follow');
  assert.match(f.watch.snapshot().state.lastResult.detail, /Partial, no changes taken from: @friend_one followers/);
});

test('state from the unreleased schema-1 candidate starts fresh instead of trusting its baselines', () => {
  const old = { schemaVersion: 1, accountKey: 'key-owner', owner: OWNER, enabled: true,
    lists: { '100:followers': { ids: ['1'], names: { 1: 'a' }, natural: true } },
    events: [{ id: 'x', at: 5, kind: 'follow', from: { id: '1', username: 'a' }, to: { id: '100', username: 'owner_name' } }] };
  assert.deepEqual(normalizeWatchState(old, 'key-owner'), emptyWatchState('key-owner'));
  const unproven = normalizeWatchState({ ...old, schemaVersion: 2 }, 'key-owner');
  assert.equal(unproven.lists['100:followers'].natural, false, 'a list without proof is re-read as a silent baseline');
});

test('own lists that repeat rows are re-read by the bound ID until whole', async () => {
  const shuffledOwn = { followers: rows(['a', '1']), following: rows(['friend_one', '200']),
    reasons: { followers: 'count-unverified', following: 'count-unverified' }, rows: { followers: 1, following: 2 } };
  const wholeOwn = { followers: rows(['a', '1']), following: rows(['friend_one', '200'], ['b', '2']),
    reasons: { followers: 'union-complete', following: 'union-complete' }, rows: { followers: 1, following: 2 } };
  const f = controllerFixture({ ownSequence: [shuffledOwn], friendSequences: { owner_name: [wholeOwn] } });
  await f.watch.checkNow();
  assert.deepEqual(f.calls.friends, ['owner_name'], 'one union re-read of the signed-in account');
  const state = f.watch.snapshot().state;
  assert.deepEqual([...state.lists['100:following'].ids].sort(), ['2', '200']);
  assert.doesNotMatch(state.lastResult.detail, /Partial/);
});

test('the Friend Watch panel adds no second live region', () => {
  const document = { createElement: tag => new Node(tag), createTextNode: text => { const node = new Node('#text'); node.textContent = text; return node; } };
  const container = new Node('div');
  const f = controllerFixture({ ownSequence: [own([])] });
  const panel = mountFriendWatchPanel({ container, document, watch: f.watch });
  try {
    assert.ok(!container.all().some(node => node.attributes?.has?.('aria-live')), 'the toolbox keeps exactly one live region');
  } finally { panel.dispose(); }
});
