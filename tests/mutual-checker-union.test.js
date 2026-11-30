import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';

// Instagram can serve a list as offset pages ("25", "50", ...) over an order
// that changes on every request (observed live 2026-11-30: 166 rows served per
// traversal, 135-147 unique, union of about five traversals = 166). These
// fixtures model that route and the native dialog's own list request.

const [labels, source] = await Promise.all([
  readFile(new URL('../extension/action-labels.js', import.meta.url), 'utf8'),
  readFile(new URL('../extension/content-instagram.js', import.meta.url), 'utf8'),
]);

const SELF_ID = '4242424242';
const ok = data => ({ ok: true, status: 200, async json() { return data; } });
const retired = () => ({ ok: false, status: 404, async json() { throw new SyntaxError('HTML 404 page'); } });

function prng(seed) {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
}

// Serves `total` accounts in 25-row offset pages. `spread` reshuffles the
// order on every request; 0 keeps it stable.
// `hidden` accounts occupy positions but are dropped from a page after it is
// cut, while the offset cursor still advances by 25 (observed live 2026-11-30).
function listServer({ total, spread = 40, seed = 7, idBase = 1_000, rowsFor = null, hidden = 0, hiddenAtEnd = false }) {
  const rand = prng(seed);
  let traversal = 0;
  return {
    get traversals() { return traversal; },
    respond(url) {
      const offset = Number(url.searchParams.get('max_id') || 0);
      if (offset === 0) traversal += 1;
      const size = rowsFor ? rowsFor(traversal) : total;
      const users = Array.from({ length: size }, (_, i) => ({ pk: String(idBase + i), username: `acct_${idBase + i}` }));
      const order = spread ? users.map((user, index) => ({ user, key: index + (rand() - 0.5) * spread }))
        .sort((a, b) => a.key - b.key).map(entry => entry.user) : users;
      const next = offset + 25 < size ? String(offset + 25) : null;
      const isHidden = user => (hiddenAtEnd ? Number(user.pk) >= idBase + size - hidden : Number(user.pk) < idBase + hidden);
      const page = order.slice(offset, offset + 25).filter(user => !isHidden(user));
      return ok({ users: page, has_more: Boolean(next), should_limit_list_of_followers: false,
        ...(next ? { next_max_id: next } : {}) });
    },
  };
}

function apiInspector({ pathname = '/target_name/', session = false } = {}) {
  const scripts = () => session ? [
    { textContent: JSON.stringify({ identity: { appScopedIdentity: SELF_ID } }) },
    { textContent: JSON.stringify({ require: [['ScheduledServerJS', 'handle', null,
      [{ __bbox: { define: [['PolarisViewer', [], { data: { username: 'self_name', id: SELF_ID }, id: 'fixture' }, 1]] } }]]] }) },
  ] : [];
  const document = { body: { innerText: '' }, querySelector: () => null,
    querySelectorAll: selector => selector === 'script[type="application/json"]' ? scripts() : [] };
  const context = vm.createContext({
    ...(session ? { InstaToolboxInstagramViewer: { inspect: () => ({ accountVerified: true, accountId: 'self_name' }) } } : {}),
    AbortController, URL, clearTimeout, setTimeout, console, crypto: webcrypto, document,
    chrome: { runtime: { onMessage: { addListener() {} } } },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    location: { href: `https://www.instagram.com${pathname}`, origin: 'https://www.instagram.com', pathname },
  });
  vm.runInContext(labels, context);
  vm.runInContext(source, context);
  return context.InstaToolboxInstagramInspector;
}

const lookup = (url, { followers, following }) => {
  if (url.pathname.includes('topsearch')) return ok({ users: [{ user: { pk: '77', username: 'target_name' } }] });
  if (url.pathname.includes('web_profile_info')) {
    return ok({ data: { user: { id: '77', username: 'target_name', edge_followed_by: { count: followers }, edge_follow: { count: following } } } });
  }
  return null;
};

async function readTarget({ followersServer, followingServer = listServer({ total: 3, spread: 0, idBase: 9_000 }),
  counts, options = {}, inspector = apiInspector() }) {
  const progress = [];
  const requests = [];
  const result = await inspector.fetchFollowerComparison({
    username: 'target_name', sleepImpl: async () => {}, onProgress: event => progress.push(event), ...options,
    fetchImpl: async input => {
      const url = new URL(input);
      requests.push(url.pathname + url.search);
      const answer = lookup(url, counts);
      if (answer) return answer;
      return url.pathname.endsWith('/followers/') ? followersServer.respond(url) : followingServer.respond(url);
    },
  });
  return { result, progress, requests };
}

test('a reshuffled list is re-read and unioned until every served row is accounted for', async () => {
  const followersServer = listServer({ total: 166 });
  const { result, progress } = await readTarget({ followersServer, counts: { followers: 166, following: 3 } });
  assert.equal(result.followers.length, 166);
  assert.equal(new Set(result.followers.map(row => row.instagramId)).size, 166);
  assert.equal(result.complete.followers, true);
  assert.equal(result.reasons.followers, 'pagination-complete');
  assert.equal(result.rows.followers, 166);
  assert.equal(result.listed.followers, true);
  assert.ok(result.passes.followers > 1 && result.passes.followers <= 6);
  assert.equal(followersServer.traversals, result.passes.followers);
  assert.equal(result.passes.following, 1, 'a stable list is proved by its first read');
  const rechecks = progress.filter(event => event.phase === 'rechecking' && event.listType === 'followers');
  assert.ok(rechecks.length >= 1);
  assert.ok(rechecks.every(event => event.maxPasses === 6 && event.rows === 166 && event.found <= 166));
  const firstRecheck = progress.findIndex(event => event.phase === 'rechecking');
  assert.ok(!progress.slice(firstRecheck).some(event => event.phase === 'loading' && event.listType === 'followers'),
    'while re-reading, progress shows the union and never drops back to a single read count');
});

test('a stable own list is proved in one read away from the profile without totals', async () => {
  const inspector = apiInspector({ pathname: '/', session: true });
  const server = listServer({ total: 85, spread: 0 });
  const requests = [];
  const result = await inspector.fetchFollowerComparison({
    username: 'self_name', sleepImpl: async () => {},
    fetchImpl: async input => {
      const url = new URL(input);
      requests.push(url.pathname);
      if (!url.pathname.startsWith('/api/v1/friendships/')) return retired();
      return server.respond(url);
    },
  });
  assert.equal(result.identitySource, 'session-actor');
  assert.deepEqual({ ...result.passes }, { followers: 1, following: 1 });
  assert.deepEqual({ ...result.listed }, { followers: true, following: true });
  assert.deepEqual({ ...result.reasons }, { followers: 'count-unverified', following: 'count-unverified' });
  assert.deepEqual({ ...result.complete }, { followers: false, following: false }, 'no profile total: never complete');
  assert.equal(result.rows.followers, result.followers.length);
  assert.equal(result.ends.followers, true);
  assert.equal(requests.filter(path => path.includes('/friendships/')).length, 8, 'four pages per list, no re-reads');
});

test('a reshuffled own list without totals is proved by its served rows and stays labelled unverified', async () => {
  const inspector = apiInspector({ pathname: '/', session: true });
  const server = listServer({ total: 85, spread: 30, seed: 3 });
  const result = await inspector.fetchFollowerComparison({
    username: 'self_name', sleepImpl: async () => {},
    fetchImpl: async input => {
      const url = new URL(input);
      if (!url.pathname.startsWith('/api/v1/friendships/')) return retired();
      return server.respond(url);
    },
  });
  assert.equal(result.followers.length, 85);
  assert.ok(result.passes.followers > 1);
  assert.equal(result.listed.followers, true);
  assert.equal(result.reasons.followers, 'count-unverified');
  assert.equal(result.complete.followers, false);
  const details = inspector.followerComparisonSummary({ ...result, verified: { followers: true, following: true } }).details;
  assert.match(details[0], /Every account Instagram listed \(85\) was read across \d reads\./);
});

test('a counter that includes unlisted accounts stays partial even after every listed account is read', async () => {
  const followersServer = listServer({ total: 165 });
  const { result } = await readTarget({ followersServer, counts: { followers: 166, following: 3 } });
  assert.equal(result.followers.length, 165);
  assert.equal(result.listed.followers, true);
  assert.equal(result.complete.followers, false);
  assert.equal(result.reasons.followers, 'count-mismatch');
  const inspector = apiInspector();
  const details = inspector.followerComparisonSummary({ ...result, verified: { followers: true, following: true } }).details;
  assert.match(details[0], /Every account Instagram listed \(165\) was read.*profile counter can include accounts Instagram does not list/);
});

test('an exhausted read budget ends union-partial with what was found, never complete', async () => {
  const followersServer = listServer({ total: 400, spread: 400, seed: 11 });
  const { result } = await readTarget({ followersServer, counts: { followers: 400, following: 3 }, options: { maxPasses: 2 } });
  assert.equal(result.passes.followers, 2);
  assert.ok(result.followers.length < 400);
  assert.equal(result.listed.followers, false);
  assert.equal(result.complete.followers, false);
  assert.equal(result.reasons.followers, 'union-partial');
  const inspector = apiInspector();
  assert.equal(inspector.normalizeFollowerDiagnostics(result).reasons.followers, 'union-partial');
  const details = inspector.followerComparisonSummary({ ...result, verified: { followers: true, following: true } }).details;
  assert.match(details[0], /repeats some accounts and omits others.*of 400 served rows were accounted for across 2 reads/);
});

test('a served row total that changes between reads is reported as a changed list', async () => {
  const followersServer = listServer({ total: 166, rowsFor: traversal => (traversal === 1 ? 166 : 167) });
  const { result } = await readTarget({ followersServer, counts: { followers: 166, following: 3 } });
  assert.equal(result.passes.followers, 2);
  assert.equal(result.complete.followers, false);
  assert.equal(result.reasons.followers, 'count-changed');
});

test('a re-read that cannot finish before the deadline is not started', async () => {
  let clock = 1_800_000_000_000;
  const followersServer = listServer({ total: 166 });
  const { result } = await readTarget({ followersServer, counts: { followers: 166, following: 3 }, options: {
    maxDurationMs: 60_000,
    now: () => { clock += 2_000; return clock; }, // every request and check costs two seconds
    setTimer: () => 0, clearTimer: () => {},
  } });
  assert.equal(result.passes.followers, 1);
  assert.equal(followersServer.traversals, 1);
  assert.equal(result.reasons.followers, 'union-partial');
  assert.equal(result.complete.followers, false);
});

test('a rate limit during a re-read keeps the first reads; Stop during a re-read still stops', async () => {
  const followersServer = listServer({ total: 166 });
  let limited = false;
  const inspector = apiInspector();
  const result = await inspector.fetchFollowerComparison({
    username: 'target_name', sleepImpl: async () => {},
    fetchImpl: async input => {
      const url = new URL(input);
      const answer = lookup(url, { followers: 166, following: 3 });
      if (answer) return answer;
      if (url.pathname.endsWith('/following/')) return listServer({ total: 3, spread: 0, idBase: 9_000 }).respond(url);
      if (followersServer.traversals >= 1 && !url.searchParams.has('max_id')) {
        limited = true;
        return { ok: false, status: 429, headers: { get: () => null }, async json() { return {}; } };
      }
      return followersServer.respond(url);
    },
  });
  assert.equal(limited, true);
  assert.equal(result.passes.followers, 1);
  assert.equal(result.reasons.followers, 'union-partial');
  assert.equal(result.complete.following, true, 'the other list is kept');

  const controller = new AbortController();
  const server = listServer({ total: 166 });
  await assert.rejects(apiInspector().fetchFollowerComparison({
    username: 'target_name', signal: controller.signal,
    sleepImpl: async (ms, signal) => { if (signal?.aborted) throw Object.assign(new Error('stopped'), { code: 'stopped' }); },
    onProgress: event => { if (event.phase === 'rechecking') controller.abort(); },
    fetchImpl: async input => {
      const url = new URL(input);
      return lookup(url, { followers: 166, following: 3 })
        || (url.pathname.endsWith('/followers/') ? server.respond(url) : listServer({ total: 3, spread: 0 }).respond(url));
    },
  }), { code: 'stopped' });
});

// Native profile fixture with Instagram's own dialog list requests, observed
// through a PerformanceObserver stand-in.
function dialogFixture({ requestIds = { followers: '77', following: '77' }, prefetch = false, counts = { followers: 166, following: 3 },
  viewerSwitchOn = null } = {}) {
  const calls = [];
  const observers = new Set();
  let perfNow = 1_000;
  let viewer = 'fixture_viewer';
  let active = null;
  const node = (text, attrs = {}) => ({ textContent: text, isConnected: true, getAttribute: name => attrs[name] ?? null,
    getClientRects: () => [{}], closest: () => null, querySelectorAll: () => [], querySelector: () => null });
  const emit = (path) => {
    const entry = { name: `https://www.instagram.com${path}?count=12&search_surface=follow_list_page`, startTime: perfNow++ };
    setTimeout(() => observers.forEach(observer => observer.callback({ getEntries: () => [entry] })), 0);
  };
  const identity = node('fixture_owner');
  const controls = ['followers', 'following'].map(type => {
    const control = node(`${counts[type]} ${type}`, { href: `/fixture_owner/${type}/`, role: 'link' });
    control.click = () => {
      calls.push(`open:${type}`);
      const names = Array.from({ length: Math.min(counts[type], 3) }, (_, i) => `row_${type}_${i}`);
      const modal = node(type === 'followers' ? 'Followers' : 'Following', { role: 'dialog' });
      const close = node('', { 'aria-label': 'Close' });
      close.click = () => { calls.push(`close:${type}`); active = null; };
      modal.querySelectorAll = selector => selector === 'a[href^="/"]' ? names.map(n => node(n, { href: `/${n}/` }))
        : selector === 'button, [role="button"]' ? [close] : [];
      active = modal;
      if (requestIds[type]) emit(`/api/v1/friendships/${requestIds[type]}/${type}/`);
    };
    return control;
  });
  const header = node('fixture_owner profile');
  header.contains = element => element === identity || controls.includes(element);
  header.querySelectorAll = selector => selector === 'a[role="link"], a[href="#"]' ? controls : [identity, ...controls];
  const document = { body: { innerText: '' }, querySelector: () => null,
    querySelectorAll: selector => selector === 'main header' ? [header]
      : selector === '[role="dialog"]' ? active ? [active] : []
        : selector === 'a[role="link"], a[href="#"]' ? controls : [] };
  class FakeObserver {
    constructor(callback) { this.callback = callback; }
    observe() {
      observers.add(this);
      if (prefetch) setTimeout(() => this.callback({ getEntries: () => [{ name: 'https://www.instagram.com/api/v1/friendships/55/followers/', startTime: 1 }] }), 0);
    }
    disconnect() { observers.delete(this); }
  }
  const context = vm.createContext({ URL, AbortController, document, clearTimeout, console,
    location: { origin: 'https://www.instagram.com', pathname: '/fixture_owner/', href: 'https://www.instagram.com/fixture_owner/' },
    setTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 1)),
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflowY: 'visible' }),
    PerformanceObserver: FakeObserver,
    performance: { now: () => perfNow },
    InstaToolboxInstagramViewer: { inspect: () => ({ accountVerified: true, accountId: viewer }) },
    chrome: { runtime: { onMessage: { addListener() {} } } } });
  vm.runInContext(labels, context);
  vm.runInContext(source, context);
  const friendships = [];
  const server = { followers: listServer({ total: counts.followers }), following: listServer({ total: counts.following, spread: 0, idBase: 9_000 }) };
  return {
    calls, friendships,
    run: (options = {}) => context.InstaToolboxInstagramInspector.fetchFollowerComparison({
      username: 'fixture_owner', allowNativeListFallback: true, sleepImpl: async () => {},
      setTimer: () => 0, clearTimer: () => {}, // the fixture compresses timers; keep the run deadline out of it
      ...options,
      fetchImpl: async input => {
        const url = new URL(input);
        if (!url.pathname.startsWith('/api/v1/friendships/')) return retired();
        friendships.push(url.pathname);
        if (viewerSwitchOn && friendships.length === viewerSwitchOn) viewer = 'someone_else';
        return server[url.pathname.endsWith('/followers/') ? 'followers' : 'following'].respond(url);
      },
    }),
  };
}

test("another account's ID is bound from the list requests of its own exact dialogs, then read by the list route", async () => {
  const f = dialogFixture();
  const result = await f.run();
  assert.deepEqual(f.calls, ['open:followers', 'close:followers', 'open:following', 'close:following'], 'no rows are scrolled');
  assert.equal(result.source, 'authenticated-instagram-web');
  assert.equal(result.identitySource, 'native-dialog-request');
  assert.equal(result.subjectInstagramId, '77');
  assert.ok(f.friendships.every(path => path.startsWith('/api/v1/friendships/77/')));
  assert.equal(result.followers.length, 166);
  assert.deepEqual({ ...result.complete }, { followers: true, following: true });
  assert.ok(result.passes.followers > 1);
});

test('dialog requests that disagree, are missing, or predate the click never bind an ID', async () => {
  const small = { followers: 3, following: 3 }; // small enough for the fixture's native read fallback
  const mismatch = dialogFixture({ requestIds: { followers: '77', following: '78' }, counts: small });
  const mismatched = await mismatch.run();
  assert.equal(mismatched.source, 'list-dialog');
  assert.equal(mismatch.friendships.length, 0);
  assert.deepEqual(mismatch.calls, ['open:followers', 'close:followers', 'open:following', 'close:following',
    'open:followers', 'close:followers', 'open:following', 'close:following']);

  const missing = dialogFixture({ requestIds: { followers: '', following: '77' }, counts: small });
  const unbound = await missing.run();
  assert.equal(unbound.source, 'list-dialog');
  assert.deepEqual(missing.calls.slice(0, 3), ['open:followers', 'close:followers', 'open:followers'],
    'without a Followers request the Following dialog is not opened just to bind');

  const early = dialogFixture({ requestIds: { followers: '', following: '' }, prefetch: true, counts: small });
  assert.equal((await early.run()).source, 'list-dialog');
  assert.equal(early.friendships.length, 0);
});

test('a signed-in account change during a dialog-bound read stops before results are published', async () => {
  const f = dialogFixture({ viewerSwitchOn: 3 });
  await assert.rejects(f.run(), { code: 'profile-mismatch' });
});

test('rows Instagram withholds after cutting a page never prove a list and never look like a changed list', async () => {
  const followersServer = listServer({ total: 300, hidden: 3, seed: 5 });
  const { result } = await readTarget({ followersServer, counts: { followers: 300, following: 3 } });
  assert.ok(result.withheld.followers > 0);
  assert.equal(result.listed.followers, false, 'served rows cannot prove a list with withheld rows');
  assert.equal(result.complete.followers, false);
  assert.equal(result.reasons.followers, 'instagram-withheld-rows');
  assert.ok(result.followers.length <= 297);
  assert.ok(result.followers.every(row => Number(row.instagramId) >= 1_003), 'hidden accounts are never invented');
  assert.ok(result.passes.followers >= 2);
  const inspector = apiInspector();
  assert.equal(inspector.normalizeFollowerDiagnostics(result).reasons.followers, 'instagram-withheld-rows');
  const details = inspector.followerComparisonSummary({ ...result, verified: { followers: true, following: true } }).details;
  assert.match(details[0], /withheld some rows of this list from you/);
});

test('with withheld rows, re-reading stops once a whole read finds nobody new, and a longer list is a change', async () => {
  const saturated = listServer({ total: 60, hidden: 2, spread: 0 });
  const { result } = await readTarget({ followersServer: saturated, counts: { followers: 60, following: 3 } });
  assert.equal(result.passes.followers, 2, 'a stable list with withheld rows stops after one read adds nothing');
  assert.equal(result.followers.length, 58);
  assert.equal(result.reasons.followers, 'instagram-withheld-rows');

  const growing = listServer({ total: 300, hidden: 3, rowsFor: traversal => (traversal === 1 ? 300 : 330) });
  const changed = await readTarget({ followersServer: growing, counts: { followers: 300, following: 3 } });
  assert.equal(changed.result.reasons.followers, 'count-changed');
});

test('a stable list whose hidden accounts sit on its last page is still proved: each takes exactly one slot', async () => {
  const server = listServer({ total: 60, hidden: 2, hiddenAtEnd: true, spread: 0 });
  const { result } = await readTarget({ followersServer: server, counts: { followers: 60, following: 3 } });
  assert.equal(result.passes.followers, 1);
  assert.equal(result.followers.length, 58);
  assert.equal(result.listed.followers, true, 'all 58 accounts Instagram served were read');
  assert.equal(result.reasons.followers, 'count-mismatch', 'the counter still shows 60, so the list stays partial');
});
