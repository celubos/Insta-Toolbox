import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BREAK_EVERY, DEFAULT_LIVE_SETTINGS, applyResult, chooseNext, delayFor, describeStatus, emptyLiveState, isActiveTime,
  nextActiveStart, nextAllowedAt, normalizeLiveSettings, passesFilters, start, stop, summary, takeBreak, unfollowCandidates,
  validateLiveSettings, warningsFor,
} from '../extension/live/planner.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const noon = new Date(2026, 11, 2, 12, 0, 0).getTime();
const settings = (overrides = {}) => normalizeLiveSettings({ ...DEFAULT_LIVE_SETTINGS, sources: ['src_one', 'src_two', 'a', 'b', 'c'], ...overrides });
const running = () => start(emptyLiveState(), { now: noon - HOUR });

test('settings are normalised and checked in plain words', () => {
  const normal = normalizeLiveSettings({ sources: ['@Some.Account', 'bad name!', 'some.account'], likesPerUser: 9, unfollow: { afterDays: 0 } });
  assert.deepEqual(normal.sources, ['some.account']);
  assert.equal(normal.likesPerUser, 3);
  assert.equal(normal.unfollow.afterDays, 1);
  assert.deepEqual(validateLiveSettings(settings()), []);
  assert.match(validateLiveSettings(settings({ limits: { actionsPerHour: 5, actionsPerDay: 150 } }))[0], /at least 10/);
  assert.match(validateLiveSettings(settings({ sources: [] })).join(' '), /at least one source/);
  assert.match(validateLiveSettings(settings({ activeHours: { start: 22, end: 9 } })).join(' '), /end after they start/);
  const warnings = warningsFor(settings({ limits: { actionsPerHour: 40, actionsPerDay: 150 }, sources: ['one'] }));
  assert.deepEqual(warnings.map((warning) => warning.key).sort(), ['actionsPerHour', 'sources']);
});

test('delays are the base times scaled by a random 1 to 2', () => {
  assert.equal(delayFor('afterFollow', () => 0), 30_000);
  assert.equal(delayFor('afterFollow', () => 0.999999), Math.round(60_000 * 1.999999 - 0.03));
});

test('rolling limits: follows and unfollows share the hourly and daily windows', () => {
  const state = running();
  const s = settings({ limits: { actionsPerHour: 3, actionsPerDay: 5, likesPerDay: 2, storyViewsPerDay: 1 } });
  state.actions = [
    { kind: 'follow', at: noon - 50 * MINUTE }, { kind: 'unfollow', at: noon - 40 * MINUTE }, { kind: 'follow', at: noon - 10 * MINUTE },
  ];
  assert.equal(nextAllowedAt(state, s, 'follow', noon), noon - 50 * MINUTE + HOUR + 1_000, 'waits for the oldest action to leave the hour');
  state.actions.unshift({ kind: 'follow', at: noon - 5 * HOUR }, { kind: 'follow', at: noon - 6 * HOUR });
  assert.equal(nextAllowedAt(state, s, 'follow', noon), noon - 6 * HOUR + DAY + 1_000, 'the daily window binds');
  assert.equal(nextAllowedAt(state, s, 'like', noon), noon, 'likes have their own limit');
});

test('active hours: outside them it rests until the next start', () => {
  const s = settings();
  assert.equal(isActiveTime(noon, s.activeHours), true);
  const late = new Date(2026, 11, 2, 23, 30).getTime();
  assert.equal(isActiveTime(late, s.activeHours), false);
  assert.equal(nextActiveStart(late, s.activeHours, () => 0), new Date(2026, 11, 3, 9, 0).getTime());
  const next = chooseNext(running(), s, { now: late, random: () => 0 });
  assert.equal(next.kind, 'rest');
  assert.equal(next.reason, 'Outside active hours.');
});

test('it only ever unfollows people it followed, after the wait, who did not follow back', () => {
  const state = running();
  state.followed = {
    1: { u: 'old_no_back', at: noon - 6 * DAY },
    2: { u: 'old_follows_back', at: noon - 6 * DAY },
    3: { u: 'too_recent', at: noon - 2 * DAY },
    4: { u: 'protected_one', at: noon - 9 * DAY },
    5: { u: 'failed_one', at: noon - 9 * DAY, failed: true },
  };
  state.unfollowed = {};
  const s = settings({ dontUnfollow: ['protected_one'] });
  assert.deepEqual(unfollowCandidates(state, s, { followsYou: new Set(['2']), now: noon }).map((entry) => entry.username), ['old_no_back']);
  assert.deepEqual(unfollowCandidates(state, settings({ unfollow: { enabled: false } }), { followsYou: new Set(), now: noon }), []);
});

test('filters: cheap row checks first, then profile counts', () => {
  const s = settings();
  const youFollow = new Set(['9']);
  assert.deepEqual(passesFilters({ id: '9', username: 'x' }, s, { youFollow }), { ok: false, reason: 'already following' });
  assert.deepEqual(passesFilters({ id: '1', username: 'x', isPrivate: true }, s, { youFollow }), { ok: false, reason: 'private' });
  assert.deepEqual(passesFilters({ id: '1', username: 'x' }, s, { youFollow }), { ok: true, needsProfile: true });
  assert.equal(passesFilters({ id: '1', username: 'x', counts: { followers: 10, following: 50 } }, s, { youFollow }).reason, 'followers out of range');
  assert.equal(passesFilters({ id: '1', username: 'x', counts: { followers: 4_000, following: 100 } }, s, { youFollow }).reason, 'ratio out of range');
  assert.deepEqual(passesFilters({ id: '1', username: 'x', counts: { followers: 400, following: 300 } }, s, { youFollow }), { ok: true });
});

test('a follow queues a few likes of that person, which come next', () => {
  const s = settings({ likesPerUser: 2 });
  let state = running();
  const step = chooseNext(state, s, { now: noon, random: () => 0.9, nextCandidate: () => ({ id: '7', username: 'new_person', source: 'src_one' }) });
  assert.equal(step.kind, 'follow');
  state = applyResult(state, s, step, { ok: true }, { now: noon, likesFor: () => [{ mediaId: 'm1' }, { mediaId: 'm2' }, { mediaId: 'm3' }] });
  assert.equal(state.followed['7'].source, 'src_one');
  assert.equal(state.queue.likes.length, 2);
  const like = chooseNext(state, s, { now: noon + MINUTE, random: () => 0.9 });
  assert.equal(like.kind, 'like');
  state = applyResult(state, s, like, { ok: true }, { now: noon + MINUTE });
  assert.equal(state.queue.likes.length, 1);
  assert.deepEqual(summary(state, noon + 2 * MINUTE).today, { follows: 1, unfollows: 0, likes: 1 });
});

test('follows and unfollows are interleaved, not run in blocks', () => {
  const state = running();
  state.followed = { 1: { u: 'old', at: noon - 7 * DAY } };
  const s = settings();
  const candidate = () => ({ id: '8', username: 'fresh' });
  assert.equal(chooseNext(state, s, { now: noon, random: () => 0.1, nextCandidate: candidate }).kind, 'unfollow');
  assert.equal(chooseNext(state, s, { now: noon, random: () => 0.9, nextCandidate: candidate }).kind, 'follow');
});

test('a block stops for a day, a challenge pauses until resumed, three failures stop', () => {
  const s = settings();
  const follow = { kind: 'follow', id: '5', username: 'p' };
  const blocked = applyResult(running(), s, follow, { ok: false, kind: 'blocked', reason: 'Try again later' }, { now: noon });
  assert.equal(blocked.status.state, 'stopped');
  assert.equal(blocked.status.until, noon + DAY);
  assert.match(describeStatus(blocked, s, noon), /blocked actions/);
  const challenged = applyResult(running(), s, follow, { ok: false, kind: 'challenge' }, { now: noon });
  assert.equal(chooseNext(challenged, s, { now: noon + DAY }).until, Infinity);
  let state = running();
  for (let index = 0; index < 3; index += 1) state = applyResult(state, s, { ...follow, id: String(index) }, { ok: false, kind: 'failed' }, { now: noon + index });
  assert.equal(state.status.state, 'stopped');
  assert.equal(state.followed['0'].failed, true, 'a failed follow is never retried');
});

test('dry run plans and logs without recording actions', () => {
  const s = settings({ dryRun: true });
  const state = applyResult(running(), s, { kind: 'follow', id: '5', username: 'p' }, { ok: true }, { now: noon });
  assert.deepEqual(state.followed, {});
  assert.equal(state.actions.length, 0);
  assert.equal(state.log.at(-1).dryRun, true);
  assert.match(describeStatus(state, s, noon, { kind: 'follow', username: 'p' }), /^Dry run: Following @p/);
});

test('a short break every ten actions, and stop keeps the log', () => {
  const s = settings();
  let state = running();
  state.sinceBreak = BREAK_EVERY;
  assert.equal(chooseNext(state, s, { now: noon }).kind, 'break');
  state = takeBreak(state, { now: noon });
  assert.equal(state.sinceBreak, 0);
  assert.equal(chooseNext(state, s, { now: noon + MINUTE }).kind, 'rest');
  state = stop(state, { now: noon + 2 * MINUTE });
  assert.equal(chooseNext(state, s, { now: noon + 3 * MINUTE }).kind, 'stopped');
  assert.ok(state.log.length >= 3);
});
