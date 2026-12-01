// What Watch reads next, and when. Pure planning; the runner does the reads.
//
// - Your own lists: every 15 minutes (adaptive) or the fixed interval.
// - Each friend: every hour; every 3 hours from 500 accounts in a list, every
//   6 hours from 2,000.
// - DMs: the inbox every few minutes (setting); threads only when they change.
// - Stories: every 2 hours while friends are watched.
// - Removed accounts get one profile check; unavailable ones a daily recheck.
// Due jobs are served oldest-overdue first, so nobody is starved. A limit
// warning from Instagram pauses everything with growing back-off.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const DEFAULT_FRIEND_LIMIT = 10;
// Friends with long lists are read less often: a read costs about one
// request per 25 accounts per pass, and the hourly budget is shared.
export const LARGE_LIST_ROWS = 500;
export const HUGE_LIST_ROWS = 2_000;
export const BACKOFF_STEPS_MS = Object.freeze([15 * MINUTE, HOUR, 3 * HOUR, 6 * HOUR]);
export const BACKOFF_RESET_MS = 6 * HOUR;
export const DM_POLL_CHOICES_MINUTES = Object.freeze([2, 5, 15, 30]);
export const FIXED_INTERVAL_CHOICES_MINUTES = Object.freeze([15, 30, 60, 120, 360]);

export const DEFAULT_SETTINGS = Object.freeze({
  cadence: 'adaptive',
  fixedMinutes: 30,
  track: Object.freeze({ yourLists: true, friendLists: true, dms: true, stories: true, posts: true }),
  dmPollMinutes: 5,
  dmScope: 'all',
  dmChosen: Object.freeze([]),
  keep: 'thumbnail',
  friendLimit: DEFAULT_FRIEND_LIMIT,
  uncapped: false,
  requestsPerHour: 240,
  retention: Object.freeze({ feedDays: null, logDays: 30 }),
  alerts: Object.freeze({ notification: true, badge: true, sound: false, dailySummary: false, summaryHour: 20 }),
  runWhenChromeClosed: false,
  desktopMirror: false,
  updateCheck: true,
});

export function listIntervalMs({ isOwner, largestList = 0 }, settings = DEFAULT_SETTINGS) {
  if (settings.cadence === 'fixed') return Math.max(15, settings.fixedMinutes || 30) * MINUTE;
  if (isOwner) return 15 * MINUTE;
  if (largestList >= HUGE_LIST_ROWS) return 6 * HOUR;
  return largestList >= LARGE_LIST_ROWS ? 3 * HOUR : HOUR;
}

export function canAddFriend(count, settings = DEFAULT_SETTINGS) {
  return settings.uncapped === true || count < (settings.friendLimit || DEFAULT_FRIEND_LIMIT);
}

// Rough request cost of one friend read: two lists of ~25 rows a page.
function listPages(size) {
  return Math.max(1, Math.ceil((size || 100) / 25));
}

// Plain estimate for the "unlimited friends" pop-up: how often each friend
// can be read inside the hourly request budget.
export function estimateFriendCycle(friendSizes, settings = DEFAULT_SETTINGS) {
  const budget = Math.max(30, (settings.requestsPerHour || 240) - 60); // keep room for your lists and DMs
  const perCycle = friendSizes.reduce((sum, size) => sum + 2 * listPages(size), 0);
  const hours = perCycle / budget;
  const floor = friendSizes.some((size) => size >= LARGE_LIST_ROWS) ? 3 : 1;
  return Math.max(floor, Math.ceil(hours * 10) / 10);
}

export function planJobs(state, now) {
  const settings = state.settings || DEFAULT_SETTINGS;
  const jobs = [];
  const last = state.jobs || {};
  const add = (key, type, intervalMs, extra = {}) => {
    const lastRunAt = last[key]?.lastRunAt || 0;
    const manual = last[key]?.manualAt && last[key].manualAt > lastRunAt;
    jobs.push({ key, type, intervalMs, lastRunAt, dueAt: lastRunAt ? lastRunAt + intervalMs : 0, manual: Boolean(manual), ...extra });
  };
  if (!state.owner) return jobs;
  if (settings.track.yourLists) {
    add(`lists:${state.owner.id}`, 'lists', listIntervalMs({ isOwner: true }, settings), { subject: { ...state.owner, isOwner: true } });
  }
  if (settings.track.friendLists) {
    for (const friend of state.people || []) {
      add(`lists:${friend.id}`, 'lists', listIntervalMs({ isOwner: false, largestList: friend.largestList || 0 }, settings),
        { subject: { id: friend.id, username: friend.username, isOwner: false } });
    }
  }
  if (settings.track.dms) add('dm-inbox', 'dm-inbox', Math.max(2, settings.dmPollMinutes || 5) * MINUTE);
  for (const fbid of state.dmQueue || []) add(`dm-thread:${fbid}`, 'dm-thread', 0, { threadFbid: fbid, dueAt: 0 });
  if (settings.track.stories && (state.people || []).length) add('stories', 'stories', 2 * HOUR);
  if (settings.track.posts) {
    for (const friend of state.people || []) {
      add(`profile:${friend.id}`, 'profile', 6 * HOUR, { subject: { id: friend.id, username: friend.username, isOwner: false } });
    }
  }
  for (const pending of state.classify || []) {
    jobs.push({ key: `classify:${pending.eventId}`, type: 'classify', intervalMs: 0, lastRunAt: 0, dueAt: 0, manual: false, pending });
  }
  for (const [id, entry] of Object.entries(state.unavailable || {})) {
    jobs.push({ key: `recheck:${id}`, type: 'recheck', intervalMs: 24 * HOUR, lastRunAt: entry.checkedAt || 0,
      dueAt: (entry.checkedAt || 0) + 24 * HOUR, manual: false, account: { id, username: entry.username } });
  }
  return jobs.map((job) => ({ ...job, dueAt: job.type === 'dm-thread' ? 0 : job.dueAt }));
}

// The next job to run now, or null with the time to wake up.
export function nextJob(jobs, now, backoff = null) {
  if (backoff?.until && backoff.until > now) return { job: null, wakeAt: backoff.until, reason: 'backoff' };
  const due = jobs.filter((job) => job.manual || job.dueAt <= now);
  if (!due.length) {
    const soonest = jobs.length ? Math.min(...jobs.map((job) => job.dueAt)) : null;
    return { job: null, wakeAt: soonest, reason: 'idle' };
  }
  const urgency = (job) => {
    if (job.manual) return 4;
    if (job.type === 'classify') return 3;
    if (job.type === 'dm-thread') return 2;
    return 0;
  };
  due.sort((a, b) => {
    const priority = urgency(b) - urgency(a);
    if (priority) return priority;
    // Overdue relative to its own interval, then whoever waited longest.
    const ratio = (job) => (job.intervalMs ? (now - job.dueAt) / job.intervalMs : 0);
    const byRatio = ratio(b) - ratio(a);
    if (Math.abs(byRatio) > 1e-9) return byRatio;
    return a.lastRunAt - b.lastRunAt;
  });
  return { job: due[0], wakeAt: now, reason: 'due' };
}

export function backoffAfterLimit(previous, now, retryAfterMs = null) {
  const recentlyLimited = Number.isFinite(previous?.lastLimitAt) && now - previous.lastLimitAt < BACKOFF_RESET_MS;
  const level = recentlyLimited ? Math.min((previous.level || 0) + 1, BACKOFF_STEPS_MS.length - 1) : 0;
  const wait = Math.max(BACKOFF_STEPS_MS[level], retryAfterMs || 0);
  return { level, until: now + wait, lastLimitAt: now };
}
