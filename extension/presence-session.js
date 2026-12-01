const ACTION_ORDER = Object.freeze([
  'viewStories',
  'reactStories',
  'likePosts',
  'followPeople',
  'acceptRequests',
]);

export const PRESENCE_ACTION_LABELS = Object.freeze({
  viewStories: 'View stories',
  reactStories: 'Like stories',
  likePosts: 'Like posts',
  followPeople: 'Follow people',
  acceptRequests: 'Accept incoming requests',
});

// Live Like Me pacing between actions. Normal keeps the original spacing.
export const PRESENCE_PACES = Object.freeze({
  normal: Object.freeze({ label: 'Normal', minDelayMs: null, maxDelayMs: null }),
  relaxed: Object.freeze({ label: 'Relaxed', minDelayMs: 6_000, maxDelayMs: 15_000 }),
  slow: Object.freeze({ label: 'Slow', minDelayMs: 15_000, maxDelayMs: 45_000 }),
});
// With "Stay under hourly limits" on, Live Like Me keeps each activity under
// an hourly pace so a long run does not trip Instagram action limits. A capped
// activity waits; the others go on.
export const LIVE_HOURLY_CAPS = Object.freeze({
  viewStories: 400, reactStories: 120, likePosts: 120, followPeople: 20, acceptRequests: 40,
});
// A live run skips a target whose result could not be confirmed and goes on;
// this many unconfirmed results in a row still stop it for a look.
const LIVE_UNCERTAIN_LIMIT = 3;
const LIVE_UNCERTAIN_COOLDOWN_MS = 2 * 60_000;
const SESSION_REVIEW_TTL_MS = 15 * 60_000;
const LIVE_REVIEW_TTL_MS = 12 * 60 * 60_000;
const MAX_ACTIONS = 50;
const MAX_LIVE_ACTIONS = 500;
const MIN_ACTIONS = 1;
const reviews = new WeakSet();
const consumed = new WeakSet();

const fail = (reason) => { throw new Error(reason); };
const text = (value) => typeof value === 'string' ? value.trim() : '';
const count = (value, fallback = 10) => {
  const number = Number(value);
  return Number.isInteger(number) && number >= MIN_ACTIONS && number <= MAX_ACTIONS
    ? number : fallback;
};
const boundedInteger = (value, { min, max, fallback }) => {
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
};
const digest = (value) => {
  const source = JSON.stringify(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
};
const clone = (value) => structuredClone(value);

export function normalizePresenceSessionOptions(value = {}) {
  const source = value && typeof value === 'object' ? value : {};
  const actions = Object.fromEntries(ACTION_ORDER.map((action) => [action, source.actions?.[action] === true]));
  if (actions.reactStories) actions.viewStories = true;
  const mode = source.mode === 'live' ? 'live' : 'session';
  const pace = Object.hasOwn(PRESENCE_PACES, source.pace) ? source.pace : 'normal';
  return Object.freeze({
    actions: Object.freeze(actions),
    mode,
    maxActions: mode === 'live'
      ? boundedInteger(source.maxActions, { min: 1, max: MAX_LIVE_ACTIONS, fallback: null })
      : count(source.maxActions),
    liveDurationMinutes: boundedInteger(source.liveDurationMinutes,
      { min: 30, max: 720, fallback: 120 }),
    scheduledBreaks: source.scheduledBreaks === true,
    liveBurstActions: boundedInteger(source.liveBurstActions,
      { min: 1, max: 20, fallback: 5 }),
    quietMinutes: boundedInteger(source.quietMinutes,
      { min: 1, max: 120, fallback: 10 }),
    pace,
    hourlyLimits: source.hourlyLimits === true,
  });
}

export function createPresenceSession({
  nativeActions,
  locks = null,
  now = Date.now,
  random = Math.random,
  wait = null,
  onUpdate = () => {},
  minDelayMs = 2_000,
  maxDelayMs = 5_000,
} = {}) {
  if (typeof nativeActions?.inspectContext !== 'function'
    || typeof nativeActions?.find !== 'function'
    || typeof nativeActions?.execute !== 'function'
    || (locks !== null && typeof locks?.request !== 'function')
    || typeof now !== 'function' || typeof random !== 'function'
    || (wait !== null && typeof wait !== 'function') || typeof onUpdate !== 'function') {
    fail('presence-session-adapter-required');
  }
  if (!Number.isFinite(minDelayMs) || !Number.isFinite(maxDelayMs)
    || minDelayMs < 0 || maxDelayMs < minDelayMs || maxDelayMs > 60_000) {
    fail('presence-session-pacing-invalid');
  }

  let controller = null;
  let pauseGate = null;
  let reviewDeadline = 0;
  let runSequence = 0;
  let state = Object.freeze({
    status: 'idle', reason: null, accountId: null, current: null,
    completed: 0, skipped: 0, uncertain: 0, maxActions: 0,
    mode: 'session', runId: null, enabledActions: Object.freeze([]),
    results: Object.freeze([]), canPause: false,
    canResume: false, canStop: false,
    startedAt: null, expiresAt: null, nextActionAt: null, waitingReason: null,
    counts: Object.freeze({}), pace: 'normal',
  });

  const publish = (patch = {}) => {
    const nextResults = patch.results || state.results;
    const clearWait = patch.status && !['waiting', 'quiet', 'paused'].includes(patch.status)
      ? { nextActionAt: null, waitingReason: null } : {};
    state = Object.freeze({ ...state, ...clearWait, ...patch, results: Object.freeze([...nextResults].slice(0, 50)) });
    onUpdate(snapshot());
    return state;
  };
  const snapshot = () => clone(state);
  const active = () => controller && ['running', 'searching', 'waiting', 'quiet', 'paused', 'stopping'].includes(state.status);
  const context = (accountId) => {
    const value = nativeActions.inspectContext();
    if (value?.accountVerified !== true || value.usable !== true || value.accountId !== accountId
      || value.challenge || value.actionBlocked || value.rateLimited || value.sessionExpired
      || value.frozen || value.discarded) fail('presence-context-changed');
    return value;
  };
  const sleep = async (ms, signal) => {
    if (wait) return wait(ms, signal);
    const deadline = now() + ms;
    while (now() < deadline && state.status !== 'paused') {
      await new Promise((resolve, reject) => {
        let timer = null;
        const done = () => { signal?.removeEventListener?.('abort', abort); if (timer !== null) clearTimeout(timer); resolve(); };
        const abort = () => { if (timer !== null) clearTimeout(timer); reject(new DOMException('Stopped', 'AbortError')); };
        if (signal?.aborted) return abort();
        signal?.addEventListener?.('abort', abort, { once: true });
        timer = setTimeout(done, Math.min(1_000, Math.max(0, deadline - now())));
      });
    }
  };
  const awaitResume = async (signal) => {
    while (state.status === 'paused') {
      await new Promise((resolve, reject) => {
        const abort = () => reject(new DOMException('Stopped', 'AbortError'));
        if (signal.aborted) return abort();
        pauseGate = () => { signal.removeEventListener('abort', abort); pauseGate = null; resolve(); };
        signal.addEventListener('abort', abort, { once: true });
      });
    }
  };

  function createReview({ accountId, options, expiresAt } = {}) {
    const normalized = normalizePresenceSessionOptions(options);
    const enabledActions = ACTION_ORDER.filter((action) => normalized.actions[action]);
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(text(accountId))) fail('presence-account-required');
    if (!enabledActions.length) fail('presence-action-required');
    const ttl = normalized.mode === 'live'
      ? Math.min(LIVE_REVIEW_TTL_MS, normalized.liveDurationMinutes * 60_000)
      : SESSION_REVIEW_TTL_MS;
    const expiry = Math.min(Number(expiresAt) || (now() + ttl), now() + ttl);
    if (expiry <= now()) fail('presence-review-expired');
    const payload = Object.freeze({ accountId: text(accountId), options: normalized,
      enabledActions: Object.freeze(enabledActions), expiresAt: expiry });
    const review = Object.freeze({ version: 1, ...payload,
      reviewedDigest: digest({ ...payload, options: normalized }) });
    reviews.add(review);
    return review;
  }

  async function start(review) {
    if (controller) fail('presence-session-active');
    if (!review || !reviews.has(review) || consumed.has(review)) fail('presence-review-required');
    if (review.expiresAt <= now()) fail('presence-review-expired');
    if (!locks) fail('presence-account-lock-unavailable');
    const initialContext = context(review.accountId);
    const accountKey = text(initialContext.accountKey);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(accountKey)) fail('presence-account-lock-unavailable');
    const lockName = `insta-toolbox:account-activity:${accountKey}`;
    return locks.request(lockName, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
      if (!lock || lock.name !== lockName || lock.mode !== 'exclusive') fail('presence-account-busy');
      context(review.accountId);
      consumed.add(review);
      const runController = new AbortController();
      controller = runController;
      reviewDeadline = review.expiresAt;
      const { signal } = runController;
      // A paused run must release its account lane at the reviewed deadline
      // without requiring a later Resume or Stop click.
      const expiryTimer = setTimeout(() => runController.abort('presence-session-expired'),
        Math.max(0, review.expiresAt - now()));
      const results = [];
      const seen = new Set();
      const unavailableUntil = new Map();
      const emptyAttempts = new Map();
      const runId = `${now()}:${++runSequence}`;
      let resultSequence = 0;
      let cursor = 0;
      let verifiedInBurst = 0;
      let uncertainInRow = 0;
      const live = review.options.mode === 'live';
      const counts = Object.fromEntries(review.enabledActions.map(action => [action, 0]));
      const recent = new Map(review.enabledActions.map(action => [action, []]));
      const paceDelays = PRESENCE_PACES[review.options.pace] || PRESENCE_PACES.normal;
      const delayRange = [paceDelays.minDelayMs ?? minDelayMs, paceDelays.maxDelayMs ?? maxDelayMs];
      // Hourly caps apply to Live Like Me only; a capped activity waits until
      // its oldest action in the last hour ages out.
      const cappedUntil = (action) => {
        if (!live || review.options.hourlyLimits !== true) return 0;
        const cap = LIVE_HOURLY_CAPS[action];
        const times = (recent.get(action) || []).filter(at => at > now() - 60 * 60_000);
        recent.set(action, times);
        return cap && times.length >= cap ? times[0] + 60 * 60_000 : 0;
      };
      // Stay on a surface for a short visit instead of bouncing between feed,
      // stories and notifications after every click. Story reactions follow
      // the story they belong to before advancing to the next story.
      const itinerary = [];
      if (review.options.actions.viewStories) for (let index = 0; index < 3; index += 1) {
        itinerary.push('viewStories');
        if (review.options.actions.reactStories) itinerary.push('reactStories');
      }
      for (const action of review.enabledActions.filter(value => !['viewStories', 'reactStories'].includes(value))) {
        itinerary.push(action, action, action);
      }
      const assertCurrent = () => {
        if (signal.aborted || now() >= review.expiresAt) fail('presence-grant-revoked');
        if (state.status === 'paused') fail('presence-paused');
        context(review.accountId);
        return true;
      };
      const reachedLimit = () => review.options.maxActions !== null
        && state.completed >= review.options.maxActions;
      const waitWithinReview = (ms) => sleep(Math.min(ms, Math.max(0, review.expiresAt - now())), signal);
      publish({
        status: 'running', reason: null, accountId: review.accountId, current: null,
        completed: 0, skipped: 0, uncertain: 0, maxActions: review.options.maxActions,
        mode: review.options.mode, runId, enabledActions: review.enabledActions,
        results, canPause: true, canResume: false, canStop: true,
        startedAt: now(), expiresAt: review.expiresAt,
        counts: Object.freeze({ ...counts }), pace: review.options.pace,
      });
      try {
        while (!signal.aborted && !reachedLimit() && now() < review.expiresAt) {
          await awaitResume(signal);
          if (signal.aborted || now() >= review.expiresAt) break;
          context(review.accountId);
          const action = itinerary[cursor % itinerary.length];
          cursor += 1;
          for (const value of review.enabledActions) {
            const until = cappedUntil(value);
            if (until > (unavailableUntil.get(value) || 0)) unavailableUntil.set(value, until);
          }
          if ((unavailableUntil.get(action) || 0) > now()) {
            // An empty activity must not make every other activity wait for
            // another identical navigation/readiness timeout in this burst.
            if (review.enabledActions.every(value => (unavailableUntil.get(value) || 0) > now())) {
              if (!live) break;
              const next = Math.min(...review.enabledActions.map(value => unavailableUntil.get(value)));
              const capped = review.enabledActions.every(value => cappedUntil(value) > now());
              publish({ status: 'waiting', current: null, waitingReason: capped ? 'hourly-limit' : 'no-activities',
                nextActionAt: Math.min(next, review.expiresAt) });
              await waitWithinReview(next - now());
            }
            continue;
          }
          publish({
            status: 'searching',
            current: { action, id: null, label: PRESENCE_ACTION_LABELS[action] },
          });
          let candidate;
          try {
            candidate = await nativeActions.find(action, Object.freeze({ accountId: review.accountId,
              seen: new Set(seen), signal, assertCurrent }));
          } catch (error) {
            if (signal.aborted) throw error;
            if (error?.message === 'presence-paused') {
              await awaitResume(signal); cursor -= 1; continue;
            }
            fail(error?.message || 'presence-discovery-failed');
          }
          await awaitResume(signal);
          if (signal.aborted || now() >= review.expiresAt) break;
          assertCurrent();
          if (!candidate) {
            const misses = (emptyAttempts.get(action) || 0) + 1;
            emptyAttempts.set(action, misses);
            unavailableUntil.set(action, now() + Math.min(30_000, 2_000 * 2 ** Math.min(misses - 1, 4)));
            continue;
          }
          if (!text(candidate.id) || candidate.action !== action || seen.has(candidate.id)) {
            fail('presence-target-invalid');
          }
          unavailableUntil.delete(action);
          emptyAttempts.delete(action);
          const actionId = `${action}:${candidate.id}`;
          publish({ status: 'running', current: { action, id: candidate.id,
            label: text(candidate.label) || PRESENCE_ACTION_LABELS[action] } });
          let outcome;
          try {
            assertCurrent();
            outcome = await nativeActions.execute(action, candidate, Object.freeze({ signal,
              assertCurrent: () => {
                if (state.status === 'paused') fail('presence-grant-revoked');
                return assertCurrent();
              }, actionId }));
          } catch (error) {
            if (signal.aborted) throw error;
            outcome = { verified: false, uncertain: true, reason: error?.message || 'presence-outcome-uncertain' };
          }
          seen.add(candidate.id);
          if (outcome?.verified === true) {
            if (action === 'viewStories') {
              unavailableUntil.delete('reactStories');
              emptyAttempts.delete('reactStories');
            }
            results.unshift({ action, id: candidate.id, label: text(outcome.label) || text(candidate.label),
              status: 'completed', reason: text(outcome.reason), at: now(),
              eventId: `${runId}:${++resultSequence}` });
            verifiedInBurst += 1;
            uncertainInRow = 0;
            counts[action] = (counts[action] || 0) + 1;
            recent.get(action)?.push(now());
            publish({ completed: state.completed + 1, current: null, results, counts: Object.freeze({ ...counts }) });
          } else if (outcome?.skipped === true && outcome?.uncertain !== true) {
            results.unshift({ action, id: candidate.id, label: text(candidate.label),
              status: 'skipped', reason: text(outcome.reason) || 'No longer available', at: now(),
              eventId: `${runId}:${++resultSequence}` });
            publish({ skipped: state.skipped + 1, current: null, results });
          } else if (live && uncertainInRow + 1 < LIVE_UNCERTAIN_LIMIT) {
            // Live Like Me runs for hours: one unconfirmed result skips that
            // target and rests the activity briefly instead of ending the run.
            // Restrictions still stop it through the context check above.
            uncertainInRow += 1;
            unavailableUntil.set(action, now() + LIVE_UNCERTAIN_COOLDOWN_MS);
            results.unshift({ action, id: candidate.id, label: text(candidate.label),
              status: 'uncertain', reason: text(outcome?.reason) || 'Not confirmed; skipped',
              at: now(), eventId: `${runId}:${++resultSequence}` });
            publish({ uncertain: state.uncertain + 1, current: null, results });
          } else {
            results.unshift({ action, id: candidate.id, label: text(candidate.label),
              status: 'uncertain', reason: text(outcome?.reason) || 'Check Instagram before continuing',
              at: now(), eventId: `${runId}:${++resultSequence}` });
            publish({ status: 'needs-attention', reason: text(outcome?.reason) || 'presence-outcome-uncertain',
              uncertain: state.uncertain + 1, current: null, results,
              canPause: false, canResume: false, canStop: false });
            return snapshot();
          }
          if (reachedLimit()) break;
          if (review.options.mode === 'live'
            && review.options.scheduledBreaks
            && verifiedInBurst >= review.options.liveBurstActions) {
            verifiedInBurst = 0;
            publish({ status: 'quiet', current: null, waitingReason: 'scheduled-break',
              nextActionAt: Math.min(now() + review.options.quietMinutes * 60_000, review.expiresAt) });
            await waitWithinReview(review.options.quietMinutes * 60_000);
            await awaitResume(signal);
            if (!signal.aborted) publish({ status: 'running' });
            continue;
          }
          const delay = Math.round(delayRange[0] + random() * (delayRange[1] - delayRange[0]));
          publish({ status: 'waiting', current: null, waitingReason: 'spacing',
            nextActionAt: Math.min(now() + delay, review.expiresAt) });
          await waitWithinReview(delay);
          if (!signal.aborted && state.status !== 'paused') publish({ status: 'running' });
        }
        if (signal.aborted) throw new DOMException('Stopped', 'AbortError');
        const expired = now() >= review.expiresAt;
        publish({ status: expired ? 'expired' : 'completed',
          reason: expired ? 'presence-session-expired'
            : reachedLimit() ? 'presence-action-limit-reached' : 'presence-no-activities', current: null,
          canPause: false, canResume: false, canStop: false });
        return snapshot();
      } catch (error) {
        if (signal.aborted || error?.name === 'AbortError') {
          const expired = signal.reason === 'presence-session-expired';
          publish({ status: expired ? 'expired' : 'stopped',
            reason: expired ? 'presence-session-expired' : 'presence-session-stopped', current: null,
            canPause: false, canResume: false, canStop: false });
          return snapshot();
        }
        publish({ status: 'needs-attention', reason: error?.message || 'presence-session-failed', current: null,
          canPause: false, canResume: false, canStop: false });
        return snapshot();
      } finally {
        clearTimeout(expiryTimer);
        controller = null;
        reviewDeadline = 0;
        pauseGate = null;
      }
    });
  }

  return Object.freeze({
    createReview,
    start,
    snapshot,
    pause() {
      if (!controller || !['running', 'searching', 'waiting', 'quiet'].includes(state.status)) return false;
      publish({ status: 'paused', canPause: false, canResume: true, canStop: true });
      return true;
    },
    resume() {
      if (!controller || state.status !== 'paused') return false;
      if (now() >= reviewDeadline) {
        controller.abort('presence-session-expired');
        pauseGate?.();
        return false;
      }
      publish({ status: 'running', canPause: true, canResume: false, canStop: true });
      pauseGate?.();
      return true;
    },
    stop() {
      if (!controller || !active()) return false;
      publish({ status: 'stopping', canPause: false, canResume: false, canStop: false });
      controller.abort('Stopped');
      pauseGate?.();
      return true;
    },
  });
}
