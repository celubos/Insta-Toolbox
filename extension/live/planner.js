// Live Like Me (app) planner: pure functions that decide what happens next.
// Behaviour follows docs/LIVE_LIKE_ME_APP.md. The app's main process owns the
// clock and storage; the Instagram window performs the clicks.
//
// - Limits are rolling windows over recorded timestamps (60 min, 24 h);
//   follows and unfollows count together.
// - Follows, unfollows and likes are interleaved, never run in blocks.
// - A limit means resting until the exact moment the window frees up.
// - An action block stops the routine for 24 hours; a challenge pauses it
//   until the user resumes; three failed actions in a row stop it.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const BREAK_EVERY = 10;
export const BREAK_MS = 10 * MINUTE;
export const BLOCK_PAUSE_MS = DAY;
export const MAX_FAILURE_STREAK = 3;
export const LOG_LIMIT = 5_000;

export const DEFAULT_LIVE_SETTINGS = Object.freeze({
  sources: Object.freeze([]),
  follow: true,
  likesPerUser: 2,
  unfollow: Object.freeze({ enabled: true, afterDays: 5 }),
  engage: Object.freeze({ feedLikes: false, storyViews: false }),
  filters: Object.freeze({ skipPrivate: true, followersMin: 30, followersMax: 5_000, followingMin: 10, followingMax: 7_500, ratioMin: 0.2, ratioMax: 4 }),
  limits: Object.freeze({ actionsPerHour: 20, actionsPerDay: 150, likesPerDay: 100, storyViewsPerDay: 300 }),
  activeHours: Object.freeze({ start: 9, end: 22 }),
  dontUnfollow: Object.freeze([]),
  dryRun: false,
});

export const RECOMMENDED_MAX = Object.freeze({ actionsPerHour: 30, actionsPerDay: 200, likesPerDay: 200, likesPerUser: 3, storyViewsPerDay: 500 });

// Base delays in ms; each is multiplied by a random 1 to 2.
export const DELAYS = Object.freeze({
  afterFollow: [30_000, 60_000],
  afterProfile: [2_000, 4_000],
  openPost: [3_000, 6_000],
  afterLike: [3_000, 6_000],
  afterClosePost: [5_000, 10_000],
  afterUnfollow: [15_000, 30_000],
  betweenSources: [10 * MINUTE, 20 * MINUTE],
  afterFailure: [MINUTE, 2 * MINUTE],
});

export function delayFor(step, random = Math.random) {
  const [min, max] = DELAYS[step] || [1_000, 2_000];
  const base = min + (max - min) * random();
  return Math.round(base * (1 + random()));
}

const clean = (value) => String(value ?? '').trim().replace(/^@+/, '').toLowerCase();
const isName = (value) => /^[a-z0-9._]{1,30}$/.test(value);
const int = (value, fallback) => (Number.isFinite(Number(value)) ? Math.round(Number(value)) : fallback);

export function normalizeLiveSettings(value = {}) {
  const base = DEFAULT_LIVE_SETTINGS;
  const pick = (object, key, fallback) => (object && object[key] !== undefined ? object[key] : fallback);
  const sources = [...new Set((Array.isArray(value.sources) ? value.sources : []).map(clean).filter(isName))].slice(0, 50);
  const dontUnfollow = [...new Set((Array.isArray(value.dontUnfollow) ? value.dontUnfollow : []).map(clean).filter(isName))].slice(0, 2_000);
  return {
    sources,
    follow: pick(value, 'follow', base.follow) !== false,
    likesPerUser: Math.min(3, Math.max(0, int(pick(value, 'likesPerUser', base.likesPerUser), base.likesPerUser))),
    unfollow: {
      enabled: pick(value.unfollow, 'enabled', base.unfollow.enabled) !== false,
      afterDays: Math.min(90, Math.max(1, int(pick(value.unfollow, 'afterDays', base.unfollow.afterDays), base.unfollow.afterDays))),
    },
    engage: {
      feedLikes: pick(value.engage, 'feedLikes', base.engage.feedLikes) === true,
      storyViews: pick(value.engage, 'storyViews', base.engage.storyViews) === true,
    },
    filters: Object.fromEntries(Object.entries(base.filters).map(([key, fallback]) => [key,
      typeof fallback === 'boolean' ? pick(value.filters, key, fallback) !== false : Math.max(0, Number(pick(value.filters, key, fallback)) || 0)])),
    limits: Object.fromEntries(Object.entries(base.limits).map(([key, fallback]) => [key, Math.max(0, int(pick(value.limits, key, fallback), fallback))])),
    activeHours: {
      start: Math.min(23, Math.max(0, int(pick(value.activeHours, 'start', base.activeHours.start), base.activeHours.start))),
      end: Math.min(24, Math.max(1, int(pick(value.activeHours, 'end', base.activeHours.end), base.activeHours.end))),
    },
    dontUnfollow,
    dryRun: pick(value, 'dryRun', base.dryRun) === true,
  };
}

// Plain-language problems; empty means the settings can run.
export function validateLiveSettings(settings) {
  const problems = [];
  const { limits, activeHours, filters } = settings;
  if (limits.actionsPerHour * 16 < limits.actionsPerDay) {
    problems.push(`The hourly limit (${limits.actionsPerHour}) is too low for ${limits.actionsPerDay} a day. Raise it to at least ${Math.ceil(limits.actionsPerDay / 16)}.`);
  }
  if (activeHours.end <= activeHours.start) problems.push('Active hours must end after they start.');
  if (filters.followersMin > filters.followersMax) problems.push('Followers: the minimum is above the maximum.');
  if (filters.followingMin > filters.followingMax) problems.push('Following: the minimum is above the maximum.');
  if (filters.ratioMin > filters.ratioMax) problems.push('Ratio: the minimum is above the maximum.');
  if (settings.follow && !settings.sources.length) problems.push('Add at least one source account to follow from (five or more works best).');
  return problems;
}

export function warningsFor(settings) {
  const warnings = [];
  for (const key of ['actionsPerHour', 'actionsPerDay', 'likesPerDay', 'storyViewsPerDay']) {
    if (settings.limits[key] > RECOMMENDED_MAX[key]) warnings.push({ key, text: `Above ${RECOMMENDED_MAX[key]} makes it more likely Instagram blocks actions.` });
  }
  if (settings.likesPerUser > RECOMMENDED_MAX.likesPerUser) warnings.push({ key: 'likesPerUser', text: 'More than three likes per person looks automated.' });
  if (settings.follow && settings.sources.length > 0 && settings.sources.length < 5) {
    warnings.push({ key: 'sources', text: 'Five or more sources spreads follows more naturally.' });
  }
  return warnings;
}

// --- Records and windows ---

export function emptyLiveState() {
  return {
    followed: {},      // id -> { u, at, source, failed? }
    unfollowed: {},    // id -> { u, at, reason }
    liked: {},         // mediaId -> { u, at }
    viewed: [],        // timestamps of story views
    actions: [],       // { kind: 'follow' | 'unfollow' | 'like' | 'view', at } for the rolling windows
    status: { state: 'stopped', reason: '', until: 0 },
    failureStreak: 0,
    sinceBreak: 0,
    queue: { likes: [] },
    log: [],
  };
}

function countSince(actions, kinds, since) {
  let count = 0;
  for (const action of actions) if (action.at > since && kinds.includes(action.kind)) count += 1;
  return count;
}

// When the next action of a kind is allowed, given its rolling limits.
export function nextAllowedAt(state, settings, kind, now) {
  const limits = settings.limits;
  const kinds = kind === 'like' ? ['like'] : kind === 'view' ? ['view'] : ['follow', 'unfollow'];
  const windows = kind === 'like' ? [[DAY, limits.likesPerDay]]
    : kind === 'view' ? [[DAY, limits.storyViewsPerDay]]
      : [[HOUR, limits.actionsPerHour], [DAY, limits.actionsPerDay]];
  let allowed = now;
  for (const [span, cap] of windows) {
    if (cap <= 0) return Infinity;
    const inWindow = state.actions.filter((action) => kinds.includes(action.kind) && action.at > now - span).map((action) => action.at).sort((a, b) => a - b);
    if (inWindow.length >= cap) allowed = Math.max(allowed, inWindow[inWindow.length - cap] + span + 1_000);
  }
  return allowed;
}

export function isActiveTime(now, activeHours) {
  const hour = new Date(now).getHours() + new Date(now).getMinutes() / 60;
  return hour >= activeHours.start && hour < activeHours.end;
}

export function nextActiveStart(now, activeHours, random = Math.random) {
  const date = new Date(now);
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), activeHours.start, 0, 0, 0).getTime();
  // Up to 20 minutes of randomness so no two days start at the same minute.
  const jitter = Math.round(random() * 20 * MINUTE);
  return (now < start ? start : start + DAY) + jitter;
}

// Who to unfollow: followed by Live Like Me long enough ago, not following
// back, not protected, not already unfollowed. Never anyone it did not follow.
export function unfollowCandidates(state, settings, { followsYou, now }) {
  if (!settings.unfollow.enabled) return [];
  const cutoff = now - settings.unfollow.afterDays * DAY;
  const keep = new Set(settings.dontUnfollow);
  return Object.entries(state.followed)
    .filter(([id, record]) => !record.failed && record.at <= cutoff && !state.unfollowed[id] && !followsYou.has(id) && !keep.has(record.u))
    .sort((a, b) => a[1].at - b[1].at)
    .map(([id, record]) => ({ id, username: record.u }));
}

// Cheap row checks first; profile counts are checked only when present.
export function passesFilters(candidate, settings, { youFollow }) {
  const filters = settings.filters;
  if (!candidate?.id || !candidate.username) return { ok: false, reason: 'invalid' };
  if (youFollow.has(candidate.id)) return { ok: false, reason: 'already following' };
  if (filters.skipPrivate && candidate.isPrivate) return { ok: false, reason: 'private' };
  const counts = candidate.counts;
  if (!counts) return { ok: true, needsProfile: true };
  const { followers, following } = counts;
  if (!Number.isFinite(followers) || !Number.isFinite(following)) return { ok: false, reason: 'counts unknown' };
  if (followers < filters.followersMin || followers > filters.followersMax) return { ok: false, reason: 'followers out of range' };
  if (following < filters.followingMin || following > filters.followingMax) return { ok: false, reason: 'following out of range' };
  const ratio = following > 0 ? followers / following : Infinity;
  if (ratio < filters.ratioMin || ratio > filters.ratioMax) return { ok: false, reason: 'ratio out of range' };
  return { ok: true };
}

export function alreadyKnown(state, id) {
  return Boolean(state.followed[id] || state.unfollowed[id]);
}

// --- Choosing the next step ---

// `context`: { now, random, followsYou: Set, youFollow: Set, nextCandidate: () => candidate | null }
// Returns { kind: 'follow' | 'unfollow' | 'like' | 'rest' | 'stopped', ... }.
export function chooseNext(state, settings, { now, random = Math.random, followsYou = new Set(), nextCandidate = () => null }) {
  const status = state.status;
  if (status.state === 'stopped') return { kind: 'stopped', reason: status.reason };
  if (status.state === 'paused') return { kind: 'rest', until: Infinity, reason: status.reason || 'Paused.' };
  if (status.until && status.until > now) return { kind: 'rest', until: status.until, reason: status.reason };
  if (!isActiveTime(now, settings.activeHours)) {
    return { kind: 'rest', until: nextActiveStart(now, settings.activeHours, random), reason: 'Outside active hours.' };
  }
  if (state.sinceBreak >= BREAK_EVERY) return { kind: 'break', until: now + BREAK_MS, reason: `Short break after ${BREAK_EVERY} actions.` };

  // Likes for someone just followed come first (that is how people browse).
  const like = state.queue.likes[0];
  if (like) {
    const at = nextAllowedAt(state, settings, 'like', now);
    if (at <= now) return { kind: 'like', ...like };
  }

  const actionAt = nextAllowedAt(state, settings, 'follow', now);
  if (actionAt > now) {
    return { kind: 'rest', until: actionAt, reason: actionAt - now > HOUR ? 'Daily follow and unfollow limit reached.' : 'Hourly follow and unfollow limit reached.' };
  }
  const unfollows = unfollowCandidates(state, settings, { followsYou, now });
  const wantUnfollow = unfollows.length > 0 && (!settings.follow || random() < 0.4);
  if (wantUnfollow) return { kind: 'unfollow', ...unfollows[0] };
  if (settings.follow) {
    const candidate = nextCandidate();
    if (candidate) return { kind: 'follow', ...candidate };
  }
  if (unfollows.length) return { kind: 'unfollow', ...unfollows[0] };
  return { kind: 'rest', until: now + 30 * MINUTE, reason: 'Nothing to do right now; looking again soon.' };
}

// --- Applying results ---

function log(state, entry) {
  state.log.push(entry);
  if (state.log.length > LOG_LIMIT) state.log = state.log.slice(-LOG_LIMIT);
}

// `result`: { ok: true } | { ok: false, kind: 'failed' | 'blocked' | 'challenge' | 'signed-out' | 'skipped', reason }
export function applyResult(previous, settings, step, result, { now, likesFor = () => [] }) {
  const state = structuredClone(previous);
  const entry = { at: now, kind: step.kind, username: step.username || '', dryRun: settings.dryRun, outcome: result.ok ? 'done' : result.kind, reason: result.reason || '' };
  if (result.ok) {
    state.failureStreak = 0;
    if (!settings.dryRun) {
      if (step.kind === 'follow') {
        state.followed[step.id] = { u: step.username, at: now, source: step.source || '' };
        state.actions.push({ kind: 'follow', at: now });
        state.sinceBreak += 1;
        state.queue.likes.push(...likesFor(step).slice(0, settings.likesPerUser).map((post) => ({ mediaId: post.mediaId, shortcode: post.shortcode, username: step.username })));
      } else if (step.kind === 'unfollow') {
        state.unfollowed[step.id] = { u: step.username, at: now, reason: 'did not follow back' };
        state.actions.push({ kind: 'unfollow', at: now });
        state.sinceBreak += 1;
      } else if (step.kind === 'like') {
        state.liked[step.mediaId] = { u: step.username, at: now };
        state.actions.push({ kind: 'like', at: now });
        state.queue.likes = state.queue.likes.filter((item) => item.mediaId !== step.mediaId);
      }
    } else if (step.kind === 'like') {
      state.queue.likes = state.queue.likes.filter((item) => item.mediaId !== step.mediaId);
    }
  } else if (result.kind === 'blocked') {
    state.status = { state: 'stopped', reason: 'Instagram blocked actions. Live Like Me stopped; try again tomorrow.', until: now + BLOCK_PAUSE_MS };
  } else if (result.kind === 'challenge') {
    state.status = { state: 'paused', reason: 'Instagram wants you to confirm your account. Do that in the Instagram window, then choose Resume.', until: 0 };
  } else if (result.kind === 'signed-out') {
    state.status = { state: 'paused', reason: 'Signed out of Instagram. Sign in in the Instagram window, then choose Resume.', until: 0 };
  } else if (result.kind === 'failed') {
    state.failureStreak += 1;
    if (step.kind === 'follow') state.followed[step.id] = { u: step.username, at: now, source: step.source || '', failed: true };
    if (step.kind === 'like') state.queue.likes = state.queue.likes.filter((item) => item.mediaId !== step.mediaId);
    if (state.failureStreak >= MAX_FAILURE_STREAK) {
      state.status = { state: 'stopped', reason: `${MAX_FAILURE_STREAK} actions in a row did not go through. Live Like Me stopped to be safe.`, until: 0 };
    }
  } else if (result.kind === 'skipped' && step.kind === 'like') {
    state.queue.likes = state.queue.likes.filter((item) => item.mediaId !== step.mediaId);
  }
  log(state, entry);
  return state;
}

export function takeBreak(previous, { now }) {
  const state = structuredClone(previous);
  state.sinceBreak = 0;
  state.status = { ...state.status, until: now + BREAK_MS, reason: `Short break after ${BREAK_EVERY} actions.` };
  log(state, { at: now, kind: 'break', outcome: 'rest', reason: state.status.reason });
  return state;
}

export function start(previous, { now }) {
  const state = structuredClone(previous);
  state.status = { state: 'running', reason: '', until: 0 };
  state.failureStreak = 0;
  log(state, { at: now, kind: 'start', outcome: 'done', reason: '' });
  return state;
}

export function stop(previous, { now, reason = 'Stopped by you.' }) {
  const state = structuredClone(previous);
  state.status = { state: 'stopped', reason, until: 0 };
  log(state, { at: now, kind: 'stop', outcome: 'done', reason });
  return state;
}

export function summary(state, now) {
  const since = now - DAY;
  const today = (kind) => countSince(state.actions, [kind], since);
  return {
    today: { follows: today('follow'), unfollows: today('unfollow'), likes: today('like') },
    total: {
      follows: Object.values(state.followed).filter((record) => !record.failed).length,
      unfollows: Object.keys(state.unfollowed).length,
      likes: Object.keys(state.liked).length,
    },
  };
}

export function describeStatus(state, settings, now, next = null) {
  const { status } = state;
  const clock = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = summary(state, now).today;
  if (status.state === 'stopped') return status.reason || 'Stopped.';
  if (status.state === 'paused') return `Paused: ${status.reason}`;
  if (next?.kind === 'rest' || next?.kind === 'break') {
    return Number.isFinite(next.until) ? `Resting until ${clock(next.until)}: ${next.reason}` : `Paused: ${next.reason}`;
  }
  const verb = { follow: 'Following', unfollow: 'Unfollowing', like: 'Liking a post from' }[next?.kind] || 'Running';
  const who = next?.username ? ` @${next.username}` : '';
  return `${settings.dryRun ? 'Dry run: ' : ''}${verb}${who} (${day.follows} of ${settings.limits.actionsPerDay} follows today)`;
}
