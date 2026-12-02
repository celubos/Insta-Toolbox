import assert from 'node:assert/strict';
import test from 'node:test';

import { emptyLiveState } from '../extension/live/planner.js';
import { WatchError } from '../extension/watch/errors.js';
import { createWatchStore } from '../extension/watch/store.js';
import {
  DRY_RUN_MAX_WAIT_MS, DRY_RUN_STEPS, SETTINGS_KEY, cleanLiveSettings, createLiveLikeMe, liveCounters, mergeLiveSettings, pickPosts, stateKey,
} from '../desktop/live-like-me.mjs';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Local noon, so active hours behave the same in every time zone.
const NOW = new Date(2026, 11, 2, 12, 0).getTime();
const OWNER = Object.freeze({ id: '100', username: 'me' });

// --- Fakes ---

function memoryKv() {
  const map = new Map();
  return {
    map,
    async get(key) { return map.has(key) ? structuredClone(map.get(key)) : undefined; },
    async set(key, value) { map.set(key, structuredClone(value)); },
    async remove(key) { map.delete(key); },
  };
}

const profileHtml = (id, followers = 400, following = 300) => `<html><head><meta property="og:description" content="${followers} Followers, ${following} Following, 12 Posts - photos"></head><body><script>{"profilePage_${id}":1}</script></body></html>`;

function friendships(users, next = null) {
  return {
    json: {
      status: 'ok',
      users: users.map(([pk, username, isPrivate = false]) => ({ pk, username, is_private: isPrivate })),
      next_max_id: next,
      has_more: Boolean(next),
    },
  };
}

// A source with followers fan_1 ... fan_n (IDs 201...), each a public profile that fits the filters.
function sourceClient({ fans = 6, fail = null } = {}) {
  const calls = [];
  let remaining = 200;
  const names = Array.from({ length: fans }, (_, index) => [String(201 + index), `fan_${index + 1}`]);
  return {
    calls,
    budget: { remaining: () => remaining, set: (value) => { remaining = value; } },
    async get(path, { params = {} } = {}) {
      calls.push(path);
      const failure = fail?.(path);
      if (failure) throw failure;
      if (path === '/src_a/') return { status: 200, text: profileHtml('111'), json: null, notFound: false };
      if (path === '/api/v1/friendships/111/followers/') return { status: 200, text: '', notFound: false, ...friendships(names) };
      const fan = names.find(([, name]) => path === `/${name}/`);
      if (fan) return { status: 200, text: profileHtml(fan[0]), json: null, notFound: false };
      return { status: 404, text: '', json: null, notFound: true, params };
    },
    async pause() {},
  };
}

function fakeExecutor(answers = {}) {
  const calls = [];
  const executor = {
    calls,
    active: false,
    actives: [],
    shown: 0,
    setActive(value) { executor.active = value; executor.actives.push(value); },
    show() { executor.shown += 1; },
  };
  for (const kind of ['follow', 'unfollow', 'like']) {
    executor[kind] = async (args) => {
      calls.push([kind, args]);
      const answer = answers[kind];
      return typeof answer === 'function' ? answer(args, calls) : (answer || { ok: true, state: 'done', posts: [] });
    };
  }
  return executor;
}

// The routine's waits, finished one at a time by the test.
function manualSleep(clock) {
  const pending = [];
  const asked = [];
  return {
    pending,
    asked,
    sleep(ms, signal) {
      asked.push(ms);
      return new Promise((resolve) => {
        const entry = { ms, resolve };
        pending.push(entry);
        signal?.addEventListener?.('abort', () => {
          const index = pending.indexOf(entry);
          if (index >= 0) pending.splice(index, 1);
          resolve();
        }, { once: true });
      });
    },
    finish() {
      const entry = pending.shift();
      if (!entry) return false;
      clock.now += entry.ms;
      entry.resolve();
      return true;
    },
  };
}

const members = (entries) => Object.fromEntries(Object.entries(entries).map(([id, u]) => [id, { u, first: NOW - DAY, last: NOW - DAY }]));

async function harness(t, {
  settings = {}, client = sourceClient(), executor = fakeExecutor(), owner = OWNER, followers = {}, following = {},
  followersAt = NOW - HOUR, kv = memoryKv(), saved = null, watchKv = memoryKv(), clock = { now: NOW }, rand = { value: 0.5 },
} = {}) {
  const store = createWatchStore({ kv: watchKv, namespace: 'desktop', now: () => clock.now });
  await store.transact(['meta', 'lists'], ({ meta, lists }) => {
    meta.owner = owner;
    if (!owner) return;
    if (followers) lists[`${owner.id}:followers`] = { baseline: { wholeAt: followersAt, members: members(followers) }, maybe: {}, lastRead: null };
    lists[`${owner.id}:following`] = { baseline: { wholeAt: followersAt, members: members(following) }, maybe: {}, lastRead: null };
  });
  if (saved) await kv.set(stateKey(owner.id), saved);
  const sleeps = manualSleep(clock);
  const notes = [];
  class FakeNotification {
    static isSupported() { return true; }
    constructor(options) { notes.push(options); }
    on() {}
    show() {}
  }
  const runner = createLiveLikeMe({
    kv,
    store,
    client,
    executor,
    Notification: FakeNotification,
    now: () => clock.now,
    random: () => rand.value,
    sleep: sleeps.sleep,
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
    log: () => {},
  });
  t.after(() => runner.dispose());
  await runner.init();
  await runner.updateSettings({ activeHours: { start: 0, end: 24 }, sources: ['src_a'], ...settings });
  return { runner, clock, sleeps, notes, store, kv, executor, client, rand };
}

// Let the routine run until it waits (or stops).
async function idle(h) {
  for (let turn = 0; turn < 2_000; turn += 1) {
    if (h.sleeps.pending.length || !h.runner.looping) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('The routine never reached a wait.');
}

// Finish the current wait and run to the next one.
async function next(h) {
  await idle(h);
  h.sleeps.finish();
  await idle(h);
}

async function untilCalls(h, count, limit = 200) {
  for (let turn = 0; turn < limit && h.executor.calls.length < count; turn += 1) await next(h);
  assert.equal(h.executor.calls.length, count);
}

const steps = (executor) => executor.calls.map(([kind, args]) => `${kind} ${args.shortcode ? `${args.username}/${args.shortcode}` : args.username}`);

// --- The loop ---

test('it follows a source\'s follower, likes a few of their posts next, and rests at the hourly limit', async (t) => {
  // Each person has their own grid.
  const grid = (username) => ['AAAAA', 'BBBBB', 'CCCCC'].map((code) => `${code}${username.slice(-1)}`);
  const executor = fakeExecutor({ follow: ({ username }) => ({ ok: true, state: 'following', posts: grid(username) }) });
  const h = await harness(t, { executor, settings: { limits: { actionsPerHour: 2, actionsPerDay: 30 }, likesPerUser: 2 } });
  const started = await h.runner.start();
  assert.equal(started.running, true);
  await idle(h);
  assert.deepEqual(steps(executor), ['follow fan_1']);
  const settle = executor.calls[0][1].settleMs;
  assert.ok(settle >= 2_000 && settle <= 8_000, 'the profile settles 2 to 4 s, times 1 to 2');
  assert.equal(executor.active, true, 'background throttling is off while it runs');
  let snapshot = await h.runner.snapshot();
  assert.equal(snapshot.statusText, 'Following @fan_1 (1 of 30 follows today)');
  assert.ok(snapshot.next.at - h.clock.now >= 30_000 && snapshot.next.at - h.clock.now <= 120_000, 'a follow is followed by 30 to 60 s, times 1 to 2');

  await untilCalls(h, 6);
  assert.deepEqual(steps(executor).map((step) => step.replace(/\/\w+$/, '/post')), [
    'follow fan_1', 'like fan_1/post', 'like fan_1/post', 'follow fan_2', 'like fan_2/post', 'like fan_2/post',
  ]);
  for (const [, args] of executor.calls.filter(([kind]) => kind === 'like')) {
    assert.ok(grid(args.username).includes(args.shortcode), `a post from @${args.username}'s own grid: ${args.shortcode}`);
  }
  await next(h);
  snapshot = await h.runner.snapshot();
  assert.match(snapshot.statusText, /^Resting until .+: Hourly follow and unfollow limit reached\.$/);
  const firstFollow = Object.values(snapshot.log).filter((entry) => entry.kind === 'follow').at(-1).at;
  assert.equal(snapshot.next.at, firstFollow + HOUR + 1_000, 'it sleeps to the exact moment the hour frees up');
  assert.deepEqual(snapshot.counters.hour, { used: 2, limit: 2 });
  assert.deepEqual(snapshot.counters.likes, { used: 4, limit: 100 });
  assert.deepEqual(snapshot.summary.today, { follows: 2, unfollows: 0, likes: 4 });
  assert.equal(snapshot.log[0].kind, 'rest', 'the newest entry comes first');
  // Reads: the source once, its followers once, one profile per person followed, nobody else.
  assert.deepEqual(h.client.calls, ['/src_a/', '/api/v1/friendships/111/followers/', '/fan_1/', '/fan_2/']);
  // Records are kept per account.
  const saved = h.kv.map.get(stateKey('100'));
  assert.equal(saved.state.followed['201'].u, 'fan_1');
  assert.equal(saved.state.followed['201'].source, 'src_a');
  assert.equal(Object.keys(saved.state.liked).length, 4);
  assert.equal(saved.sourcing.sources.src_a.id, '111');

  await h.runner.stop();
  await h.runner.settled();
  assert.equal(executor.active, false, 'throttling comes back when it stops');
  snapshot = await h.runner.snapshot();
  assert.equal(snapshot.statusText, 'Stopped by you.');
  assert.ok(snapshot.log.length >= 9, 'the log stays');
});

test('follows and unfollows are interleaved, and it only unfollows its own follows after the wait', async (t) => {
  const saved = { version: 1, state: { ...emptyLiveState(), followed: {
    301: { u: 'old_one', at: NOW - 6 * DAY, source: 'src_a' },
    302: { u: 'follows_back', at: NOW - 6 * DAY, source: 'src_a' },
    303: { u: 'kept_one', at: NOW - 6 * DAY, source: 'src_a' },
    304: { u: 'too_recent', at: NOW - 2 * DAY, source: 'src_a' },
  } } };
  const rand = { value: 0.1 };
  const h = await harness(t, { saved, rand, followers: { 302: 'follows_back', 900: 'old_friend' }, following: { 901: 'mine' }, settings: { dontUnfollow: ['kept_one'] } });
  await h.runner.start();
  await idle(h);
  assert.deepEqual(steps(h.executor), ['unfollow old_one']);
  rand.value = 0.9;
  await untilCalls(h, 2);
  assert.deepEqual(steps(h.executor), ['unfollow old_one', 'follow fan_1']);
  const snapshot = await h.runner.snapshot();
  assert.equal(snapshot.summary.total.unfollows, 1);
  assert.equal(h.kv.map.get(stateKey('100')).state.unfollowed['301'].reason, 'did not follow back');
  rand.value = 0.1;
  await untilCalls(h, 3);
  assert.equal(steps(h.executor)[2], 'follow fan_2', 'nobody else qualifies: follows_back, kept_one and too_recent stay');
});

test('unfollowing waits for a fresh followers list, and an account it can no longer unfollow is set aside', async (t) => {
  const saved = { version: 1, state: { ...emptyLiveState(), followed: {
    301: { u: 'gone_one', at: NOW - 6 * DAY, source: 'src_a' },
    302: { u: 'old_two', at: NOW - 7 * DAY, source: 'src_a' },
  } } };
  const stale = await harness(t, { saved, rand: { value: 0.1 }, followersAt: NOW - 3 * DAY });
  await stale.runner.start();
  await idle(stale);
  assert.deepEqual(steps(stale.executor), ['follow fan_1'], 'without a fresh followers list it never unfollows');
  assert.match((await stale.runner.snapshot()).notes.join(' '), /Unfollowing waits until Watch has read your followers/);
  await stale.runner.stop();

  const executor = fakeExecutor({
    unfollow: ({ username }) => (username === 'old_two' ? { ok: false, kind: 'skipped', reason: 'The profile is not available.' } : { ok: true, posts: [] }),
  });
  const h = await harness(t, { saved, executor, rand: { value: 0.1 } });
  await h.runner.start();
  await untilCalls(h, 3);
  assert.deepEqual(steps(executor), ['unfollow old_two', 'unfollow gone_one', 'follow fan_1'], 'old_two is not tried again');
  assert.equal(h.kv.map.get(stateKey('100')).state.skipUnfollow['302'].skip, true);
});

test('a block stops the routine for a day and tells you', async (t) => {
  const executor = fakeExecutor({ follow: () => ({ ok: false, kind: 'blocked', reason: 'Instagram said "try again later".' }) });
  const h = await harness(t, { executor });
  await h.runner.start();
  await h.runner.settled();
  const snapshot = await h.runner.snapshot();
  assert.equal(snapshot.state, 'stopped');
  assert.equal(snapshot.running, false);
  assert.match(snapshot.statusText, /Instagram blocked actions/);
  assert.equal(snapshot.blockedUntil, NOW + DAY);
  assert.deepEqual(h.notes.map((note) => note.title), ['Live Like Me stopped']);
  assert.equal(executor.active, false);
  assert.equal(executor.calls.length, 1, 'nothing more is tried');
  await assert.rejects(h.runner.start(), /blocked actions/);
  await h.runner.stop();
  assert.equal((await h.runner.snapshot()).blockedUntil, NOW + DAY, 'Stop does not shorten the 24 hours');
  h.clock.now += DAY + MINUTE;
  assert.equal((await h.runner.start()).running, true, 'after a day it can start again');
});

test('a challenge pauses, brings the Instagram window forward, and waits for Resume', async (t) => {
  let challenged = true;
  const executor = fakeExecutor({
    follow: () => (challenged ? { ok: false, kind: 'challenge', reason: 'Instagram asked you to confirm your account.' } : { ok: true, posts: [] }),
  });
  const h = await harness(t, { executor });
  await h.runner.start();
  await h.runner.settled();
  let snapshot = await h.runner.snapshot();
  assert.equal(snapshot.state, 'paused');
  assert.match(snapshot.statusText, /^Paused: Instagram wants you to confirm your account/);
  assert.equal(executor.shown, 1, 'the Instagram window comes forward');
  assert.deepEqual(h.notes.map((note) => note.title), ['Live Like Me paused']);
  h.clock.now += DAY;
  assert.equal(h.runner.looping, false, 'it never resumes by itself');
  challenged = false;
  snapshot = await h.runner.resume();
  assert.equal(snapshot.state, 'running');
  await idle(h);
  assert.deepEqual(steps(executor), ['follow fan_1', 'follow fan_2']);
  assert.equal(snapshot.log[0].kind, 'resume');
  await h.runner.stop();
  await assert.rejects(h.runner.resume(), /not paused/);
});

test('three actions in a row that do not go through stop it', async (t) => {
  const executor = fakeExecutor({ follow: () => ({ ok: false, kind: 'failed', reason: 'Instagram did not confirm the follow.' }) });
  const h = await harness(t, { executor });
  await h.runner.start();
  await untilCalls(h, 3);
  await h.runner.settled();
  const snapshot = await h.runner.snapshot();
  assert.equal(snapshot.state, 'stopped');
  assert.match(snapshot.statusText, /3 actions in a row did not go through/);
  assert.ok(h.sleeps.asked.slice(0, 2).every((ms) => ms >= MINUTE && ms <= 4 * MINUTE), 'it waits 1 to 2 minutes (times 1 to 2) after a failure');
  assert.equal(h.kv.map.get(stateKey('100')).state.followed['201'].failed, true, 'a failed follow is never retried');
});

test('dry run plans and logs without clicking, with waits of 3 seconds at most', async (t) => {
  const h = await harness(t, { client: sourceClient({ fans: 40 }), settings: { dryRun: true } });
  await h.runner.start();
  for (let turn = 0; turn < 12; turn += 1) await next(h);
  await h.runner.stop();
  await h.runner.settled();
  assert.equal(h.executor.calls.length, 0, 'nothing is clicked');
  assert.deepEqual(h.executor.actives.filter(Boolean), [], 'the Instagram window is left alone');
  assert.ok(h.sleeps.asked.length >= 10);
  assert.ok(h.sleeps.asked.every((ms) => ms <= DRY_RUN_MAX_WAIT_MS), `waits: ${h.sleeps.asked.join(', ')}`);
  const snapshot = await h.runner.snapshot();
  const planned = snapshot.log.filter((entry) => entry.kind === 'follow');
  assert.ok(planned.length >= 4);
  assert.ok(planned.every((entry) => entry.dryRun === true && entry.outcome === 'done'));
  assert.equal(new Set(planned.map((entry) => entry.username)).size, planned.length, 'each person is planned once');
  assert.deepEqual(snapshot.summary.total, { follows: 0, unfollows: 0, likes: 0 }, 'nothing is recorded as done');
  assert.ok(h.client.calls.includes('/fan_1/'), 'targets are still read, so you can check them');
});

test('a dry run stops by itself after its planned steps', async (t) => {
  // Live 2026-12-01: a dry run records no actions, so no limit ended it.
  const h = await harness(t, { client: sourceClient({ fans: 80 }), settings: { dryRun: true } });
  await h.runner.start();
  for (let turn = 0; turn < 200 && h.runner.looping; turn += 1) await next(h);
  await h.runner.settled();
  const snapshot = await h.runner.snapshot();
  assert.equal(snapshot.state, 'stopped');
  assert.match(snapshot.statusText, /Dry run finished: 25 steps planned/);
  assert.equal(snapshot.log.filter((entry) => entry.dryRun === true).length, DRY_RUN_STEPS);
  assert.equal(h.executor.calls.length, 0, 'nothing is clicked');
});

test('a rate-limit answer pauses Watch and Live Like Me together', async (t) => {
  let limited = true;
  const client = sourceClient({ fail: (path) => (limited && path.startsWith('/api/') ? new WatchError('rate-limited', 'slow down', { retryAfterMs: 2 * HOUR }) : null) });
  const h = await harness(t, { client });
  await h.runner.start();
  await idle(h);
  const meta = await h.store.read('meta');
  assert.equal(meta.backoff.until, NOW + 2 * HOUR, 'Watch\'s back-off is set');
  assert.equal(meta.status.state, 'paused');
  const snapshot = await h.runner.snapshot();
  assert.match(snapshot.statusText, /Instagram asked to slow down/);
  assert.equal(snapshot.next.at, NOW + 2 * HOUR);
  assert.equal(h.executor.calls.length, 0);
  const reads = h.client.calls.length;
  limited = false;
  await next(h);
  assert.equal(h.client.calls.length, reads, 'no reads while the back-off lasts');
  await untilCalls(h, 1);
  assert.deepEqual(steps(h.executor), ['follow fan_1']);
});

test('a rate limit met by the account check waits with Watch and is not a failed action', async (t) => {
  let limited = true;
  const executor = fakeExecutor({
    follow: () => {
      if (limited) throw new WatchError('rate-limited', 'slow down', { retryAfterMs: HOUR });
      return { ok: true, state: 'following', posts: [] };
    },
  });
  const h = await harness(t, { executor });
  await h.runner.start();
  await untilCalls(h, 1);
  await idle(h);
  const meta = await h.store.read('meta');
  assert.equal(meta.backoff.until, NOW + HOUR, 'Watch\'s back-off is set');
  let snapshot = await h.runner.snapshot();
  assert.equal(snapshot.state, 'running');
  assert.match(snapshot.statusText, /Instagram asked to slow down/);
  assert.equal(h.kv.map.get(stateKey('100')).state.followed['201'], undefined, 'the follow is not recorded, failed or done');
  limited = false;
  await untilCalls(h, 2);
  await idle(h);
  snapshot = await h.runner.snapshot();
  assert.deepEqual(steps(h.executor), ['follow fan_1', 'follow fan_1'], 'the same person is tried again after the wait');
  assert.equal(snapshot.summary.total.follows, 1);
});

test('a sign-out while reading pauses it; Watch keeps a budget reserve', async (t) => {
  const client = sourceClient({ fail: (path) => (path === '/src_a/' ? new WatchError('signed-out') : null) });
  const h = await harness(t, { client });
  await h.runner.start();
  await h.runner.settled();
  const snapshot = await h.runner.snapshot();
  assert.equal(snapshot.state, 'paused');
  assert.match(snapshot.statusText, /Signed out of Instagram/);
  assert.equal(h.executor.shown, 1);

  const low = sourceClient();
  low.budget.set(40);
  const reserve = await harness(t, { client: low });
  await reserve.runner.start();
  await idle(reserve);
  assert.deepEqual(low.calls, [], 'no reads when only Watch\'s share of the budget is left');
  assert.match((await reserve.runner.snapshot()).statusText, /Leaving room in the hourly request budget for Watch/);
});

test('settings are checked before Start, merged by patch, and Engage stays off', async (t) => {
  const h = await harness(t, { settings: { sources: [] } });
  let snapshot = await h.runner.snapshot();
  assert.match(snapshot.problems.join(' '), /Add at least one source/);
  await assert.rejects(h.runner.start(), /Add at least one source/);
  snapshot = await h.runner.updateSettings({ sources: ['@Src_A', 'bad name!'], limits: { actionsPerHour: 5 }, engage: { feedLikes: true } });
  assert.deepEqual(snapshot.settings.sources, ['src_a']);
  assert.equal(snapshot.settings.limits.actionsPerDay, 150, 'a nested patch keeps the other limits');
  assert.match(snapshot.problems.join(' '), /hourly limit \(5\) is too low/);
  assert.deepEqual(snapshot.settings.engage, { feedLikes: false, storyViews: false });
  assert.deepEqual(snapshot.warnings.map((warning) => warning.key), ['sources']);
  assert.deepEqual(h.kv.map.get(SETTINGS_KEY).limits.actionsPerHour, 5, 'settings are saved for the app');
  await assert.rejects(h.runner.start(), /hourly limit/);
  snapshot = await h.runner.updateSettings({ limits: { actionsPerHour: 40 } });
  assert.deepEqual(snapshot.problems, []);
  assert.deepEqual(snapshot.warnings.map((warning) => warning.key).sort(), ['actionsPerHour', 'sources']);

  const nobody = await harness(t, { owner: null });
  snapshot = await nobody.runner.snapshot();
  assert.match(snapshot.problems[0], /Watch has not confirmed your Instagram account/);
  await assert.rejects(nobody.runner.start(), /Watch has not confirmed/);
});

test('records survive a restart, and a routine that was running carries on', async (t) => {
  const kv = memoryKv();
  const watchKv = memoryKv();
  const clock = { now: NOW };
  const first = await harness(t, { kv, watchKv, clock });
  await first.runner.start();
  await idle(first);
  assert.deepEqual(steps(first.executor), ['follow fan_1']);
  first.runner.dispose();
  await first.sleeps.pending.shift()?.resolve();
  await first.runner.settled();

  const second = await harness(t, { kv, watchKv, clock });
  assert.equal(second.runner.looping, true, 'it carries on after the app starts again');
  await idle(second);
  const snapshot = await second.runner.snapshot();
  assert.equal(snapshot.summary.total.follows >= 1, true);
  assert.ok(snapshot.log.some((entry) => /Carried on/.test(entry.reason)));
  assert.equal(steps(second.executor).includes('follow fan_1'), false, 'someone followed before is never followed again');

  // Another account signs in: the routine stops, and that account starts fresh.
  await second.store.transact(['meta'], ({ meta }) => { meta.owner = { id: '555', username: 'other' }; });
  await second.runner.refreshAccount();
  await second.runner.settled();
  const other = await second.runner.snapshot();
  assert.equal(other.account.id, '555');
  assert.equal(other.summary.total.follows, 0);
  assert.equal(kv.map.get(stateKey('100')).state.status.state, 'stopped');
});

test('helpers: counters, posts to like and settings merge', () => {
  const state = { ...emptyLiveState(), actions: [
    { kind: 'follow', at: NOW - 10 * MINUTE }, { kind: 'unfollow', at: NOW - 2 * HOUR }, { kind: 'like', at: NOW - 3 * HOUR }, { kind: 'follow', at: NOW - 2 * DAY },
  ], liked: { BBBBB2: { u: 'x', at: 1 } } };
  const settings = cleanLiveSettings({});
  assert.deepEqual(liveCounters(state, settings, NOW), {
    hour: { used: 1, limit: 20 }, day: { used: 2, limit: 150 }, likes: { used: 1, limit: 100 },
  });
  const posts = pickPosts(['AAAAA1', 'BBBBB2', 'CCCCC3', 'AAAAA1'], state, () => 0);
  assert.deepEqual(posts.map((post) => post.shortcode).sort(), ['AAAAA1', 'CCCCC3'], 'liked before and repeated posts are dropped');
  assert.deepEqual(posts[0], { mediaId: posts[0].shortcode, shortcode: posts[0].shortcode });
  const merged = mergeLiveSettings(settings, { filters: { followersMin: 50 }, unknown: true, dryRun: true });
  assert.equal(merged.filters.followersMin, 50);
  assert.equal(merged.filters.followersMax, 5_000);
  assert.equal(merged.dryRun, true);
  assert.equal('unknown' in merged, false);
});
