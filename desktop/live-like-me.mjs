// Live Like Me in the desktop app's main process: the routine that runs
// from the tray, within the limits you set (docs/LIVE_LIKE_ME_APP.md).
//
// - The planner (extension/live/planner.js) decides every step: follow,
//   unfollow, like, rest or break. This runner owns the clock, the storage
//   and the waits, and hands clicks to the executor (live-executor.mjs, the
//   Instagram page).
// - Settings are kept once for the app; records and the log are kept per
//   signed-in account ID (Watch's owner), in the app's JSON store.
// - Candidates come from live-candidates.mjs through Watch's Instagram
//   client, so every read shares Watch's hourly request budget. A rate-limit
//   answer pauses both: Live Like Me writes Watch's back-off and waits for it.
// - Who follows you and who you follow come from Watch's own baselines.
//   Unfollowing waits until Watch has read your followers in the last day.
// - Dry run plans and logs every step without calling the executor, with
//   waits of 3 seconds at most.
// - A block stops the routine (for 24 hours), a challenge or sign-out
//   pauses it and brings Instagram forward; each tells you with
//   a notification.

import { describeError, asWatchError } from '../extension/watch/errors.js';
import { backoffAfterLimit } from '../extension/watch/scheduler.js';
import {
  BREAK_EVERY, DEFAULT_LIVE_SETTINGS, LOG_LIMIT, RECOMMENDED_MAX, applyResult, chooseNext, delayFor, describeStatus,
  emptyLiveState, isActiveTime, nextAllowedAt, normalizeLiveSettings, start as startRoutine, stop as stopRoutine, summary,
  takeBreak, validateLiveSettings, warningsFor,
} from '../extension/live/planner.js';
import { createCandidateSource } from './live-candidates.mjs';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const SETTINGS_KEY = 'live:settings';
export const stateKey = (accountId) => `live:state:${accountId}`;
export const LIVE_COMMANDS = Object.freeze([
  'liveSnapshot', 'liveStart', 'liveStop', 'liveResume', 'liveUpdateSettings', 'liveShowWindow', 'liveExportLog',
]);
export const DRY_RUN_MAX_WAIT_MS = 3_000;
export const SNAPSHOT_LOG_ENTRIES = 200;
// Requests per hour Live Like Me leaves to Watch.
export const READ_RESERVE = 60;
export const FOLLOWERS_FRESH_MS = DAY;
export const MAX_SKIP_STREAK = 5;
// A dry run records no actions, so no limit would ever end it; it stops by
// itself after this many planned steps.
export const DRY_RUN_STEPS = 25;
const SLEEP_CHUNK_MS = 30 * MINUTE;
const NO_ENGAGE = Object.freeze({ feedLikes: false, storyViews: false });
const NO_ACCOUNT = 'Watch has not confirmed your Instagram account yet. Sign in in the app\'s Instagram tab and finish setting up Watch.';

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const clock = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

// Engage (feed likes, story views) is not built yet, so it stays off.
export function cleanLiveSettings(value) {
  return { ...normalizeLiveSettings(isPlainObject(value) ? value : {}), engage: { ...NO_ENGAGE } };
}

// A dashboard patch over the current settings: known keys only, nested
// groups merged, then normalised.
export function mergeLiveSettings(current, patch) {
  const next = structuredClone(cleanLiveSettings(current));
  if (!isPlainObject(patch)) return next;
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(DEFAULT_LIVE_SETTINGS, key) || key === 'engage') continue;
    const base = DEFAULT_LIVE_SETTINGS[key];
    if (isPlainObject(base)) {
      if (!isPlainObject(value)) continue;
      for (const [inner, innerValue] of Object.entries(value)) if (Object.hasOwn(base, inner)) next[key][inner] = innerValue;
    } else if (Array.isArray(base)) {
      if (Array.isArray(value)) next[key] = value.slice(0, 2_000);
    } else {
      next[key] = value;
    }
  }
  return cleanLiveSettings(next);
}

// Stored planner state, with gaps filled from an empty one.
export function normalizeLiveState(value) {
  const base = emptyLiveState();
  if (!isPlainObject(value)) return { ...base, skipUnfollow: {}, betweenSourcesUntil: 0 };
  const object = (key) => (isPlainObject(value[key]) ? value[key] : base[key]);
  const status = isPlainObject(value.status) && ['running', 'paused', 'stopped'].includes(value.status.state)
    ? { state: value.status.state, reason: String(value.status.reason || ''), until: Number(value.status.until) || 0 }
    : base.status;
  return {
    followed: object('followed'),
    unfollowed: object('unfollowed'),
    liked: object('liked'),
    viewed: Array.isArray(value.viewed) ? value.viewed : [],
    actions: Array.isArray(value.actions) ? value.actions.filter((action) => isPlainObject(action) && Number.isFinite(action.at)) : [],
    status,
    failureStreak: Number.isSafeInteger(value.failureStreak) ? value.failureStreak : 0,
    sinceBreak: Number.isSafeInteger(value.sinceBreak) ? value.sinceBreak : 0,
    queue: { likes: Array.isArray(value.queue?.likes) ? value.queue.likes.filter(isPlainObject) : [] },
    log: Array.isArray(value.log) ? value.log.filter(isPlainObject).slice(-LOG_LIMIT) : [],
    skipUnfollow: isPlainObject(value.skipUnfollow) ? value.skipUnfollow : {},
    betweenSourcesUntil: Number(value.betweenSourcesUntil) || 0,
  };
}

// Today's use against the limits, for the dashboard's bars.
export function liveCounters(state, settings, now) {
  const count = (kinds, span) => state.actions.filter((action) => kinds.includes(action.kind) && action.at > now - span).length;
  return {
    hour: { used: count(['follow', 'unfollow'], HOUR), limit: settings.limits.actionsPerHour },
    day: { used: count(['follow', 'unfollow'], DAY), limit: settings.limits.actionsPerDay },
    likes: { used: count(['like'], DAY), limit: settings.limits.likesPerDay },
  };
}

// A few of a person's first grid posts, in a random order, not liked before.
export function pickPosts(posts, state, random = Math.random) {
  const codes = [...new Set((Array.isArray(posts) ? posts : []).filter((code) => typeof code === 'string'))]
    .filter((code) => !state.liked[code])
    .slice(0, 6);
  for (let index = codes.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [codes[index], codes[other]] = [codes[other], codes[index]];
  }
  return codes.map((code) => ({ mediaId: code, shortcode: code }));
}

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', done);
      resolve();
    }
    signal?.addEventListener?.('abort', done, { once: true });
  });
}

export function createLiveLikeMe({
  kv,
  store,
  client,
  executor,
  Notification = null,
  now = Date.now,
  random = Math.random,
  sleep = defaultSleep,
  timers = { setTimeout, clearTimeout },
  onChange = () => {},
  onNotificationClick = () => {},
  log = (text) => console.error(text),
}) {
  if (!kv || !store || !client || !executor) throw new TypeError('createLiveLikeMe needs kv, store, client and executor');
  let settings = cleanLiveSettings({});
  let account = null;
  let state = normalizeLiveState(null);
  let source = null;
  let loop = null;
  let restart = null;
  let sleeper = null;
  let search = null;
  let current = null;
  let nextAt = 0;
  let disposed = false;
  let skipStreak = 0;
  let dryRunSteps = 0;
  let queue = Promise.resolve();
  let saving = Promise.resolve();
  const dryPlanned = new Set();

  const serial = (task) => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };
  const changed = () => { try { onChange(); } catch { /* a screen never breaks the routine */ } };
  const running = () => state.status.state === 'running';
  const wait = (step) => delayFor(step, random);
  const short = (ms) => (settings.dryRun ? Math.min(ms, DRY_RUN_MAX_WAIT_MS) : ms);

  function logEntry(entry) {
    state.log.push({ at: now(), kind: 'note', username: '', dryRun: settings.dryRun, outcome: 'done', reason: '', ...entry });
    if (state.log.length > LOG_LIMIT) state.log = state.log.slice(-LOG_LIMIT);
  }

  function notify(title, body) {
    try {
      if (!Notification?.isSupported?.()) return;
      const note = new Notification({ title, body: String(body || '').slice(0, 240) });
      note.on?.('click', () => { try { onNotificationClick(); } catch { /* ignore */ } });
      note.show();
    } catch (error) {
      log(`Live Like Me could not show a notification: ${error?.message || error}`);
    }
  }

  async function save() {
    if (!account) return;
    const cutoff = now() - 2 * DAY;
    state.actions = state.actions.filter((action) => action.at > cutoff);
    const doc = { version: 1, state, sourcing: source ? source.snapshot() : null };
    const id = account.id;
    saving = saving.then(() => kv.set(stateKey(id), doc)).catch((error) => log(`Live Like Me could not save: ${error?.message || error}`));
    await saving;
    changed();
  }

  // --- Account ---

  async function readOwner() {
    const meta = await store.read('meta');
    const owner = meta?.owner;
    return owner && /^\d{1,30}$/.test(String(owner.id || '')) ? { id: String(owner.id), username: String(owner.username || '') } : null;
  }

  async function useAccount(owner) {
    if (account && owner && account.id === owner.id) {
      account = owner;
      return;
    }
    if (account && running()) {
      state = stopRoutine(state, { now: now(), reason: 'The signed-in account changed, so Live Like Me stopped.' });
      await save();
    }
    wake(true);
    search?.abort();
    account = owner;
    dryPlanned.clear();
    skipStreak = 0;
    current = null;
    nextAt = 0;
    if (!owner) {
      state = normalizeLiveState(null);
      source = null;
      return;
    }
    const doc = await kv.get(stateKey(owner.id));
    state = normalizeLiveState(doc?.state);
    source = createCandidateSource({ client, now, random, saved: doc?.sourcing });
  }

  // --- What Watch knows: your followers and following, and its back-off ---

  async function context() {
    const [meta, lists] = await Promise.all([store.read('meta'), store.read('lists')]);
    const id = account?.id || '';
    const followers = lists?.[`${id}:followers`]?.baseline || null;
    const following = lists?.[`${id}:following`]?.baseline || null;
    return {
      followsYou: new Set(Object.keys(followers?.members || {})),
      youFollow: new Set(Object.keys(following?.members || {})),
      followersFresh: Boolean(followers) && now() - (Number(followers.wholeAt) || 0) <= FOLLOWERS_FRESH_MS,
      backoffUntil: Number(meta?.backoff?.until) || 0,
    };
  }

  // The settings the planner sees for this step.
  function effectiveSettings(ctx) {
    const keep = new Set(settings.dontUnfollow);
    for (const entry of Object.values(state.skipUnfollow || {})) if (entry?.skip && entry.u) keep.add(entry.u);
    if (settings.dryRun) for (const name of dryPlanned) keep.add(name);
    return {
      ...settings,
      unfollow: { ...settings.unfollow, enabled: settings.unfollow.enabled && ctx.followersFresh },
      dontUnfollow: [...keep],
    };
  }

  // Would the planner pick a follow now if there were someone to follow?
  function followPossible(planned, at) {
    if (!planned.follow || !running()) return false;
    if (state.status.until && state.status.until > at) return false;
    if (!isActiveTime(at, planned.activeHours) || state.sinceBreak >= BREAK_EVERY) return false;
    if (state.queue.likes.length && nextAllowedAt(state, planned, 'like', at) <= at) return false;
    return nextAllowedAt(state, planned, 'follow', at) <= at;
  }

  // --- Steps ---

  async function rest(until, reason) {
    current = { kind: 'rest', until, reason };
    const last = state.log.at(-1);
    if (!(last && (last.kind === 'rest' || last.kind === 'break') && last.reason === reason && Math.abs((last.until || 0) - until) < MINUTE)) {
      logEntry({ kind: 'rest', outcome: 'rest', reason, until });
    }
    await save();
    return { at: until, kind: 'rest' };
  }

  function noticeStatus(before) {
    const after = state.status;
    if (after.state === before.state && after.reason === before.reason) return;
    if (after.state === 'stopped') {
      executor.setActive(false);
      notify('Live Like Me stopped', after.reason);
    } else if (after.state === 'paused') {
      executor.setActive(false);
      notify('Live Like Me paused', after.reason);
      try { executor.show(); } catch { /* the notification still tells you */ }
    }
  }

  async function readFailed(error) {
    const failed = asWatchError(error);
    if (failed.kind === 'aborted') return null;
    if (failed.kind === 'rate-limited') {
      // Watch and Live Like Me share one back-off.
      await store.transact(['meta'], ({ meta }) => {
        const at = now();
        meta.backoff = backoffAfterLimit(meta.backoff, at, failed.retryAfterMs);
        meta.status = { state: 'paused', detail: describeError(failed), wakeAt: meta.backoff.until, at };
      });
      const meta = await store.read('meta');
      return rest(Number(meta.backoff?.until) || now() + 15 * MINUTE, 'Instagram asked to slow down. Live Like Me waits with Watch.');
    }
    if (failed.kind === 'budget') {
      return rest(now() + (failed.retryAfterMs || 10 * MINUTE), 'The hourly request limit is used up; Live Like Me waits for it to free up.');
    }
    if (['signed-out', 'challenge', 'account-changed'].includes(failed.kind)) {
      const before = state.status;
      state = applyResult(state, settings, { kind: 'read', username: '' },
        { ok: false, kind: failed.kind === 'challenge' ? 'challenge' : 'signed-out', reason: describeError(failed) }, { now: now() });
      await save();
      noticeStatus(before);
      return null;
    }
    logEntry({ kind: 'read', outcome: 'failed', reason: describeError(failed) });
    await save();
    return { at: now() + short(wait('afterFailure')), kind: 'wait' };
  }

  // After an action: a few records the planner does not keep itself.
  function afterResult(step, result) {
    if (settings.dryRun) {
      if (step.kind === 'unfollow') dryPlanned.add(step.username);
      dryRunSteps += 1;
      if (dryRunSteps >= DRY_RUN_STEPS && running()) {
        state = stopRoutine(state, {
          now: now(),
          reason: `Dry run finished: ${DRY_RUN_STEPS} steps planned. Nothing was clicked; the log shows who it would follow.`,
        });
      }
      return;
    }
    if (step.kind === 'unfollow' && !result.ok && (result.kind === 'skipped' || result.kind === 'failed')) {
      // An account that is gone, or already not followed, is not tried again;
      // one that fails twice is set aside too.
      const previous = state.skipUnfollow[step.id] || { u: step.username, tries: 0 };
      const tries = previous.tries + 1;
      state.skipUnfollow[step.id] = {
        u: step.username, at: now(), reason: result.reason || '', tries, skip: result.kind === 'skipped' || tries >= 2,
      };
    }
    skipStreak = !result.ok && result.kind === 'skipped' ? skipStreak + 1 : 0;
    if (skipStreak >= MAX_SKIP_STREAK && running()) {
      state = stopRoutine(state, {
        now: now(),
        reason: `Instagram's pages did not look as expected ${MAX_SKIP_STREAK} times in a row, so Live Like Me stopped to be safe.`,
      });
      skipStreak = 0;
    }
  }

  async function act(step, accountId) {
    const dry = settings.dryRun;
    current = { kind: step.kind, username: step.username || '' };
    nextAt = 0;
    changed();
    let result;
    if (dry) {
      result = { ok: true, posts: [] };
    } else {
      if (!executor.active) executor.setActive(true);
      const settleMs = wait(step.kind === 'like' ? 'openPost' : 'afterProfile');
      try {
        result = await executor[step.kind]({ username: step.username, shortcode: step.shortcode, settleMs });
      } catch (error) {
        if (['rate-limited', 'budget', 'aborted'].includes(error?.kind)) {
          return account?.id === accountId ? readFailed(error) : null;
        }
        result = { ok: false, kind: 'failed', reason: String(error?.message || error).slice(0, 200) };
      }
      if (!result || typeof result !== 'object') result = { ok: false, kind: 'failed', reason: 'No answer from the Instagram page.' };
    }
    if (account?.id !== accountId) return null;
    if (step.kind === 'follow') source.consume(step);
    const before = state.status;
    state = applyResult(state, settings, step, result, { now: now(), likesFor: () => pickPosts(result.posts, state, random) });
    afterResult(step, result);
    await save();
    noticeStatus(before);
    if (!running()) return null;
    if (!result.ok) return { at: now() + short(wait(result.kind === 'failed' ? 'afterFailure' : 'afterProfile')), kind: 'wait' };
    if (step.kind === 'follow' && source.takeSwitch()) {
      state.betweenSourcesUntil = now() + short(wait('betweenSources'));
      return rest(state.betweenSourcesUntil, 'Moving on to the next source.');
    }
    const pause = step.kind === 'follow' ? wait('afterFollow')
      : step.kind === 'unfollow' ? wait('afterUnfollow')
        : wait('afterLike') + wait('afterClosePost');
    return { at: now() + short(pause), kind: 'wait' };
  }

  // One step of the routine. Returns when the next one is due, or null when
  // the routine is no longer running.
  async function iteration() {
    if (!account) {
      if (running()) state = stopRoutine(state, { now: now(), reason: NO_ACCOUNT });
      return null;
    }
    if (!running()) return null;
    const accountId = account.id;
    const ctx = await context();
    if (account?.id !== accountId || !running()) return null;
    const at = now();
    if (ctx.backoffUntil > at) return rest(ctx.backoffUntil, 'Instagram asked to slow down. Live Like Me waits with Watch.');
    if (state.betweenSourcesUntil > at) return rest(state.betweenSourcesUntil, 'Moving on to the next source.');
    const planned = effectiveSettings(ctx);
    let candidate = null;
    let none = null;
    if (followPossible(planned, at)) {
      if (!source.hasPending() && client.budget?.remaining?.() <= READ_RESERVE) {
        none = { reason: 'Leaving room in the hourly request budget for Watch.' };
      } else {
        search = new AbortController();
        let found;
        try {
          found = await source.next({ state, settings: planned, youFollow: ctx.youFollow, ownerId: accountId, signal: search.signal });
        } catch (error) {
          if (account?.id !== accountId) return null;
          return readFailed(error);
        } finally {
          search = null;
        }
        if (account?.id !== accountId || !running()) return null;
        if (found.switched) {
          state.betweenSourcesUntil = now() + short(wait('betweenSources'));
          return rest(state.betweenSourcesUntil, 'Moving on to the next source.');
        }
        candidate = found.candidate || null;
        if (!candidate) none = found;
      }
    }
    const step = chooseNext(state, planned, { now: now(), random, followsYou: ctx.followsYou, nextCandidate: () => candidate });
    if (step.kind === 'stopped') {
      await save();
      return null;
    }
    if (step.kind === 'rest') {
      if (!Number.isFinite(step.until)) return null;
      if (none && /^Nothing to do/.test(step.reason)) {
        if (none.busy) {
          current = { kind: 'search', reason: none.reason };
          await save();
          return { at: now() + short(wait('afterProfile')), kind: 'wait' };
        }
        return rest(step.until, none.reason);
      }
      return rest(step.until, step.reason);
    }
    if (step.kind === 'break') {
      state = takeBreak(state, { now: now() });
      current = { kind: 'rest', until: state.status.until, reason: state.status.reason };
      await save();
      return { at: state.status.until, kind: 'rest' };
    }
    return act(step, accountId);
  }

  async function sleepUntil(at, interruptible) {
    while (!disposed && running()) {
      const remaining = at - now();
      if (remaining <= 0) return;
      const controller = new AbortController();
      sleeper = { controller, interruptible };
      try {
        await sleep(Math.min(remaining, SLEEP_CHUNK_MS), controller.signal);
      } finally {
        if (sleeper?.controller === controller) sleeper = null;
      }
      if (controller.signal.aborted) return;
    }
  }

  // Ends a rest early (settings changed); `all` also ends a delay between
  // actions (stop, dispose).
  function wake(all = false) {
    if (sleeper && (all || sleeper.interruptible)) sleeper.controller.abort();
  }

  async function runLoop() {
    try {
      while (!disposed && running()) {
        let plan;
        try {
          plan = await iteration();
        } catch (error) {
          log(`Live Like Me step failed: ${error?.stack || error}`);
          logEntry({ kind: 'note', outcome: 'failed', reason: String(error?.message || error).slice(0, 200) });
          await save();
          plan = { at: now() + short(wait('afterFailure')), kind: 'wait' };
        }
        if (!plan) break;
        nextAt = plan.at;
        changed();
        await sleepUntil(plan.at, plan.kind === 'rest');
        nextAt = 0;
      }
    } finally {
      nextAt = 0;
      current = null;
      executor.setActive(false);
      changed();
    }
  }

  function ensureLoop() {
    if (loop || disposed) return;
    loop = runLoop().catch((error) => log(`Live Like Me stopped unexpectedly: ${error?.stack || error}`)).finally(() => {
      loop = null;
      // Started again while the last step was finishing.
      if (!disposed && running() && !restart) {
        restart = timers.setTimeout(() => { restart = null; ensureLoop(); }, 1_000);
      }
    });
  }

  // --- Snapshot ---

  async function snapshot() {
    const at = now();
    let followersFresh = false;
    try {
      followersFresh = account ? (await context()).followersFresh : false;
    } catch { /* only a note */ }
    const problems = [...(account ? [] : [NO_ACCOUNT]), ...validateLiveSettings(settings)];
    const isRunning = running();
    const notes = [];
    if (account && settings.unfollow.enabled && !followersFresh) {
      notes.push('Unfollowing waits until Watch has read your followers. Keep "Your follows and followers" on in Watch\'s settings.');
    }
    const blockedUntil = state.status.state === 'stopped' && state.status.until > at ? state.status.until : 0;
    return {
      available: true,
      account,
      settings: structuredClone(settings),
      defaults: DEFAULT_LIVE_SETTINGS,
      recommended: RECOMMENDED_MAX,
      problems,
      warnings: warningsFor(settings),
      notes,
      state: state.status.state,
      running: isRunning,
      reason: state.status.reason,
      statusText: isRunning || state.status.state === 'paused'
        ? describeStatus(state, settings, at, current)
        : (state.status.reason ? describeStatus(state, settings, at) : 'Not running.'),
      blockedUntil,
      next: isRunning && nextAt ? { at: nextAt, kind: current?.kind || 'wait', reason: current?.reason || '' } : null,
      counters: liveCounters(state, settings, at),
      summary: summary(state, at),
      log: state.log.slice(-SNAPSHOT_LOG_ENTRIES).reverse(),
      logTotal: state.log.length,
      sources: source ? source.describe(settings.sources) : settings.sources.map((username) => ({ username, state: 'new', reason: '' })),
      at,
    };
  }

  // --- Commands ---

  async function begin({ resume = false } = {}) {
    if (!account) throw new Error(NO_ACCOUNT);
    const problems = validateLiveSettings(settings);
    if (problems.length) throw new Error(problems[0]);
    if (running()) {
      ensureLoop();
      return snapshot();
    }
    const { status } = state;
    if (resume && status.state !== 'paused') throw new Error('Live Like Me is not paused. Choose Start.');
    if (status.state === 'stopped' && status.until > now()) {
      throw new Error(`Instagram blocked actions. You can start again after ${clock(status.until)} tomorrow.`);
    }
    state = startRoutine(state, { now: now() });
    if (status.state === 'paused') state.log.at(-1).kind = 'resume';
    state.failureStreak = 0;
    skipStreak = 0;
    dryRunSteps = 0;
    dryPlanned.clear();
    current = null;
    await save();
    ensureLoop();
    return snapshot();
  }

  async function end() {
    // A block's 24 hours stay in place; Stop only ends a running or paused routine.
    if (state.status.state !== 'stopped') {
      state = stopRoutine(state, { now: now() });
      await save();
    }
    wake(true);
    search?.abort();
    executor.setActive(false);
    return snapshot();
  }

  return Object.freeze({
    commands: LIVE_COMMANDS,

    async init() {
      return serial(async () => {
        settings = cleanLiveSettings(await kv.get(SETTINGS_KEY));
        await useAccount(await readOwner());
        // A routine that was running when the app closed carries on.
        if (account && running()) {
          logEntry({ kind: 'note', reason: 'Carried on after Insta Toolbox started again.' });
          await save();
          ensureLoop();
        }
        changed();
      });
    },

    // Watch's owner may appear or change (setup, Clear all, another account).
    refreshAccount() {
      return serial(async () => {
        const owner = await readOwner();
        if (owner?.id === account?.id) {
          if (owner) account = owner;
          return;
        }
        await useAccount(owner);
        if (account && running()) ensureLoop();
        changed();
      });
    },

    snapshot,
    start: () => serial(() => begin()),
    resume: () => serial(() => begin({ resume: true })),
    stop: () => serial(() => end()),
    async updateSettings(patch) {
      return serial(async () => {
        settings = mergeLiveSettings(settings, patch);
        await kv.set(SETTINGS_KEY, settings);
        if (!settings.dryRun) dryPlanned.clear();
        wake(false);
        changed();
        return snapshot();
      });
    },
    showWindow() {
      executor.show();
      return true;
    },
    exportLog() {
      return {
        format: 'insta-toolbox-live-log',
        version: 1,
        exportedAt: now(),
        account: account ? { username: account.username } : null,
        summary: summary(state, now()),
        entries: state.log.map((entry) => ({ ...entry })),
      };
    },
    get running() { return running(); },
    get looping() { return Boolean(loop); },
    // Waits for the loop to finish (tests, quitting).
    async settled() {
      while (loop) await loop;
    },
    dispose() {
      disposed = true;
      if (restart) timers.clearTimeout(restart);
      restart = null;
      wake(true);
      search?.abort();
      executor.setActive(false);
    },
  });
}
