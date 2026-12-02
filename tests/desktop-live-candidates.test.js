import assert from 'node:assert/strict';
import test from 'node:test';

import { emptyLiveState, normalizeLiveSettings } from '../extension/live/planner.js';
import { WatchError } from '../extension/watch/errors.js';
import { SOURCE_RETRY_MS, createCandidateSource, normalizeSourcing } from '../desktop/live-candidates.mjs';

const NOW = 1_764_700_000_000;

const profileHtml = (id, followers = 400, following = 300) => `<meta property="og:description" content="${followers} Followers, ${following} Following, 9 Posts - x"><script>{"profilePage_${id}":1}</script>`;

// Two sources; each has followers listed in pages of rows [id, username, private?].
function fakeInstagram({ sources = {}, profiles = {}, errors = {} } = {}) {
  const calls = [];
  return {
    calls,
    async get(path, { params = {} } = {}) {
      const key = params.max_id ? `${path}?${params.max_id}` : path;
      calls.push(key);
      if (errors[key]) throw errors[key];
      const name = path.match(/^\/([a-z0-9._]+)\/$/)?.[1];
      if (name && sources[name]) return { status: 200, text: profileHtml(sources[name].id), json: null, notFound: false };
      if (name && profiles[name]) return { status: 200, text: profileHtml(...profiles[name]), json: null, notFound: false };
      const list = path.match(/^\/api\/v1\/friendships\/(\d+)\/followers\/$/)?.[1];
      const source = Object.values(sources).find((entry) => entry.id === list);
      if (source) {
        const index = params.max_id ? Number(params.max_id) : 0;
        const page = source.pages[index] || [];
        const next = index + 1 < source.pages.length ? String(index + 1) : null;
        return {
          status: 200, text: '', notFound: false,
          json: { status: 'ok', users: page.map(([pk, username, isPrivate]) => ({ pk, username, is_private: isPrivate === true })), next_max_id: next, has_more: Boolean(next) },
        };
      }
      return { status: 404, text: '', json: null, notFound: true };
    },
    async pause() {},
  };
}

const settings = (overrides = {}) => normalizeLiveSettings({ sources: ['src_a', 'src_b'], ...overrides });

test('candidates come from a source\'s followers, with profile counts read only for rows that pass the cheap checks', async () => {
  const state = emptyLiveState();
  state.followed['202'] = { u: 'followed_before', at: 1 };
  state.unfollowed['203'] = { u: 'unfollowed_before', at: 1, reason: 'did not follow back' };
  const client = fakeInstagram({
    sources: { src_a: { id: '11', pages: [[
      ['201', 'private_one', true], ['202', 'followed_before'], ['203', 'unfollowed_before'], ['204', 'you_follow'],
      ['100', 'me'], ['205', 'kept_one'], ['206', 'src_b'], ['207', 'too_big'], ['208', 'just_right'],
    ]] }, src_b: { id: '12', pages: [[]] } },
    profiles: { too_big: ['207', 90_000, 100], just_right: ['208', 400, 300] },
  });
  // random 0.99 keeps the listed order, so src_a comes first.
  const source = createCandidateSource({ client, now: () => NOW, random: () => 0.99 });
  const found = await source.next({ state, settings: settings({ dontUnfollow: ['kept_one'] }), youFollow: new Set(['204']), ownerId: '100' });
  assert.deepEqual(found, { candidate: { id: '208', username: 'just_right', source: 'src_a', isPrivate: false, counts: { followers: 400, following: 300 } } });
  assert.deepEqual(client.calls, ['/src_a/', '/api/v1/friendships/11/followers/', '/too_big/', '/just_right/'],
    'one profile GET per row that passed the cheap checks; none for private, known, followed, you, kept or source rows');
  // Until it is used, the same candidate comes back without another read.
  assert.deepEqual((await source.next({ state, settings: settings(), youFollow: new Set(), ownerId: '100' })).candidate.id, '208');
  assert.equal(client.calls.length, 4);
  // The ID from the source page is kept, the cursor is saved, and turned-down rows are remembered.
  const saved = normalizeSourcing(source.snapshot());
  assert.equal(saved.sources.src_a.id, '11');
  assert.ok(saved.seen.includes('207') && saved.seen.includes('201'));
  assert.equal(saved.pending.id, '208');
});

test('filters off: no private skip, and a profile is still read for counts; a renamed account is skipped', async () => {
  const client = fakeInstagram({
    sources: { src_a: { id: '11', pages: [[['201', 'private_one', true], ['202', 'renamed']]] } },
    profiles: { private_one: ['201', 100, 100], renamed: ['999', 400, 300] },
  });
  const source = createCandidateSource({ client, now: () => NOW, random: () => 0 });
  const open = settings({ sources: ['src_a'], filters: { skipPrivate: false } });
  const first = await source.next({ state: emptyLiveState(), settings: open });
  assert.equal(first.candidate.username, 'private_one');
  assert.equal(first.candidate.isPrivate, true);
  source.consume(first.candidate);
  const second = await source.next({ state: emptyLiveState(), settings: open });
  assert.equal(second.none, true, 'a profile whose ID does not match the row is not followed');
  assert.equal(source.takeSwitch(), false, 'with one source there is no rest between sources');
  assert.ok(client.calls.includes('/renamed/'));
});

test('sources are used in turn: a few follows from one, then the next, with the switch reported once', async () => {
  const rows = (prefix, start) => Array.from({ length: 10 }, (_, index) => [String(start + index), `${prefix}_${index}`]);
  const profiles = Object.fromEntries([...rows('a', 300), ...rows('b', 400)].map(([id, name]) => [name, [id, 400, 300]]));
  const client = fakeInstagram({
    sources: { src_a: { id: '11', pages: [rows('a', 300)] }, src_b: { id: '12', pages: [rows('b', 400)] } },
    profiles,
  });
  const source = createCandidateSource({ client, now: () => NOW, random: () => 0 });
  const both = settings();
  const used = [];
  for (let turn = 0; turn < 9; turn += 1) {
    const found = await source.next({ state: emptyLiveState(), settings: both });
    assert.ok(found.candidate, `turn ${turn}`);
    used.push(found.candidate.source);
    source.consume(found.candidate);
    assert.equal(source.takeSwitch(), turn === 3 || turn === 7, `turn ${turn}: it moves on after every 4 follows`);
  }
  assert.equal(new Set(used.slice(0, 4)).size, 1);
  assert.notEqual(used[4], used[0]);
  // The shuffled order follows the settings: a new source reshuffles.
  const shuffled = createCandidateSource({ client: fakeInstagram(), now: () => NOW, random: () => 0.99 });
  await shuffled.next({ state: emptyLiveState(), settings: settings({ sources: ['src_a', 'src_b', 'src_c'] }) });
  assert.equal(shuffled.snapshot().order.length, 3);
});

test('a source that is missing, used up or unreadable is set aside for a day; limits and sign-outs reach the runner', async () => {
  let now = NOW;
  const client = fakeInstagram({
    sources: { src_b: { id: '12', pages: [[['401', 'b_one']], [['402', 'b_two']]] } },
    profiles: { b_one: ['401', 400, 300], b_two: ['402', 400, 300] },
  });
  const source = createCandidateSource({ client, now: () => now, random: () => 0.99 });
  const both = settings();
  let found = await source.next({ state: emptyLiveState(), settings: both });
  assert.equal(found.candidate.username, 'b_one');
  assert.equal(source.describe(['src_a', 'src_b'])[0].state, 'missing');
  source.consume(found.candidate);
  found = await source.next({ state: emptyLiveState(), settings: both });
  assert.equal(found.candidate.username, 'b_two', 'the second page comes from the saved cursor');
  assert.ok(client.calls.includes('/api/v1/friendships/12/followers/?1'));
  source.consume(found.candidate);
  found = await source.next({ state: emptyLiveState(), settings: both });
  assert.deepEqual(found, { none: true, reason: 'Every source is used up for now. Live Like Me tries them again tomorrow, or add more sources.' });
  const reads = client.calls.length;
  assert.equal((await source.next({ state: emptyLiveState(), settings: both })).none, true);
  assert.equal(client.calls.length, reads, 'no reads while every source is set aside');
  now += SOURCE_RETRY_MS + 1;
  await source.next({ state: emptyLiveState(), settings: both });
  assert.ok(client.calls.length > reads, 'a day later the sources are tried again from the top');

  const unreadable = createCandidateSource({
    client: fakeInstagram({ sources: { src_a: { id: '11', pages: [[]] } }, errors: { '/api/v1/friendships/11/followers/': new WatchError('route-unavailable') } }),
    now: () => NOW, random: () => 0,
  });
  const answer = await unreadable.next({ state: emptyLiveState(), settings: settings({ sources: ['src_a'] }) });
  assert.match(answer.reason, /did not serve your sources' followers/);
  assert.equal(unreadable.describe()[0].state, 'unreadable');

  for (const kind of ['rate-limited', 'signed-out', 'challenge', 'budget']) {
    const stopped = createCandidateSource({
      client: fakeInstagram({ errors: { '/src_a/': new WatchError(kind) } }), now: () => NOW, random: () => 0,
    });
    await assert.rejects(stopped.next({ state: emptyLiveState(), settings: settings({ sources: ['src_a'] }) }), (error) => error.kind === kind);
  }
});

test('reads per search are bounded, so the runner can pace them', async () => {
  const rows = Array.from({ length: 20 }, (_, index) => [String(500 + index), `small_${index}`]);
  const client = fakeInstagram({
    sources: { src_a: { id: '11', pages: [rows] } },
    profiles: Object.fromEntries(rows.map(([id, name]) => [name, [id, 5, 5]])),
  });
  const source = createCandidateSource({ client, now: () => NOW, random: () => 0 });
  const found = await source.next({ state: emptyLiveState(), settings: settings({ sources: ['src_a'] }) });
  assert.deepEqual(found, { none: true, busy: true, reason: 'Looking for people who fit your filters.' });
  assert.equal(client.calls.length, 6);
  assert.equal(normalizeSourcing(source.snapshot()).sources.src_a.buffer.length, 16, 'the rest of the page waits for the next search');
});
