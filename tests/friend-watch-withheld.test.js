import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { observationFromList } from '../extension/friend-watch.js';

// Live 2026-11-30: Instagram drops hidden accounts from a list page after
// cutting it (24 rows while the offset cursor advances 25), so the rows a read
// serves vary and can fall below the visible accounts. Friend Watch must never
// treat such a read as whole: a "whole" list missing a real follower would
// report a false unfollow.

const [labels, source] = await Promise.all([
  readFile(new URL('../extension/action-labels.js', import.meta.url), 'utf8'),
  readFile(new URL('../extension/content-instagram.js', import.meta.url), 'utf8'),
]);

function engine() {
  const document = { body: { innerText: '' }, querySelector: () => null, querySelectorAll: () => [] };
  const context = vm.createContext({ AbortController, URL, clearTimeout, setTimeout, console, crypto: webcrypto, document,
    chrome: { runtime: { onMessage: { addListener() {} } } }, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    location: { href: 'https://www.instagram.com/', origin: 'https://www.instagram.com', pathname: '/' } });
  vm.runInContext(labels, context);
  vm.runInContext(source, context);
  return context.InstaToolboxInstagramInspector;
}

const ok = data => ({ ok: true, status: 200, async json() { return data; } });
const user = name => ({ pk: String({ a: 11, b: 12, c: 13, h: 19 }[name]), username: `acct_${name}` });

// Four positions in pages of two. Each request reshuffles, then drops the
// hidden account `h`. Both pages of a read happen to contain `h`, so the read
// serves 2 rows (a, b) while 3 visible accounts (a, b, c) follow the subject.
function hiddenTwiceServer() {
  const slices = { '': ['h', 'a'], 2: ['b', 'h'] };
  let requests = 0;
  return {
    get requests() { return requests; },
    respond(url) {
      requests += 1;
      const offset = url.searchParams.get('max_id') || '';
      const served = slices[offset].filter(name => name !== 'h').map(user);
      return ok({ users: served, ...(offset === '' ? { next_max_id: '2', has_more: true } : { has_more: false }) });
    },
  };
}

test('Friend Watch never calls a list whole when Instagram withheld rows, even if the rows match', async () => {
  const followers = hiddenTwiceServer();
  const result = await engine().fetchRelationshipListsById({
    userId: '77', username: 'watched_friend', sleepImpl: async () => {}, passGapMs: () => 0, maxPasses: 3,
    fetchImpl: async input => {
      const url = new URL(input);
      return url.pathname.endsWith('/followers/') ? followers.respond(url) : ok({ users: [user('a')], has_more: false });
    },
  });
  assert.deepEqual([...result.followers].map(row => row.username).sort(), ['acct_a', 'acct_b']);
  assert.equal(result.rows.followers, 2);
  assert.ok(result.withheld.followers > 0);
  assert.notEqual(result.reasons.followers, 'union-complete', 'acct_c still follows: this read is not whole');
  assert.equal(result.reasons.followers, 'instagram-withheld-rows');
  assert.equal(result.passes.followers, 2, 'stops once a whole read finds nobody new');
  assert.equal(result.reasons.following, 'union-complete');
  assert.equal(result.withheld.following, 0);
  const observation = observationFromList({ subject: { id: '77', username: 'watched_friend' }, list: 'followers',
    accounts: result.followers, reason: result.reasons.followers, rows: result.rows.followers, withheld: result.withheld.followers });
  assert.equal(observation.natural, false, 'a partial read never moves the baseline, so no false unfollow');
});

test('a single read with withheld rows is never whole unless the exact profile total confirmed it', () => {
  const subject = { id: '77', username: 'watched_friend' };
  const accounts = [{ instagramId: '11', username: 'acct_a' }, { instagramId: '12', username: 'acct_b' }];
  const base = { subject, list: 'followers', accounts, rows: 2, naturalEnd: true };
  assert.equal(observationFromList({ ...base, reason: 'count-unverified' }).natural, true, 'unchanged without withheld rows');
  assert.equal(observationFromList({ ...base, reason: 'count-unverified', withheld: 1 }).natural, false);
  assert.equal(observationFromList({ ...base, reason: 'union-complete', withheld: 2 }).natural, false);
  assert.equal(observationFromList({ ...base, reason: 'pagination-complete', withheld: 1 }).natural, true,
    'an exact profile total match still proves the list');
});
