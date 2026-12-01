// Friend Watch: scheduled, local relationship-change detection.
//
// Watches the signed-in account and up to five accounts from its own
// Followers or Following ("friends"). Friends are identified only by the
// numeric IDs that Instagram returned in the account's own authenticated list
// rows; usernames are never resolved through retired lookup routes.
//
// Every read goes to Instagram's list route. Nothing is taken from the page:
// the profile header counters Instagram renders are fixed at page load and
// stay stale until a refresh, so they are never used here.
//
// Honesty rules:
// - A list contributes changes only when both the previous and the current
//   read are provably whole (Instagram ended the list and every served row is
//   accounted for).
// - A follow is reported as soon as it appears between two whole reads.
// - An unfollow is reported only after the account is missing from two
//   consecutive whole reads. When a check sees someone missing, it re-reads
//   that one list a few seconds later in the same check, so a real unfollow
//   is reported right away and a single omitted row never becomes a claim.
// - Partial reads keep the previous baseline and pending state untouched.

// Schema 2: stored lists must be proven whole (unreleased schema-1 candidates
// could save shuffled partial reads as baselines). Older state starts fresh.
export const FRIEND_WATCH_SCHEMA = 2;
export const MAX_WATCHED_FRIENDS = 5;
export const MAX_WATCHED_LIST = 5_000;
export const INTERVAL_CHOICES_MINUTES = Object.freeze([15, 30, 60, 120, 360, 720]);
export const DEFAULT_INTERVAL_MINUTES = 30;
export const MAX_EVENTS = 500;
const MAX_PENDING = 5_000;
const MAX_DIRECTORY = 10_000;
// Proven whole: profile totals matched, or union passes covered every served row.
const PROVEN_REASONS = new Set(['pagination-complete', 'union-complete']);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MIN_RATE_LIMIT_WAIT = 15 * MINUTE;
const DEFAULT_RATE_LIMIT_WAIT = HOUR;
const MAX_RATE_LIMIT_WAIT = 24 * HOUR;
const BUSY_RETRY_MS = 5 * MINUTE;
const TICK_MS = MINUTE;
// A friend with very large lists costs hundreds of requests per read, so
// automatic checks read them at most every three hours. Check now always reads.
export const LARGE_LIST_ROWS = 1_500;
export const LARGE_LIST_GAP_MS = 3 * HOUR;

const ID = /^[1-9]\d{0,29}$/;
const NAME = /^[a-z0-9._]{1,30}$/;
const LIST_KEY = /^[1-9]\d{0,29}:(followers|following)$/;
const id = value => {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value)
    : typeof value === 'string' ? value.trim() : '';
  return ID.test(text) ? text : '';
};
const name = value => {
  const text = String(value ?? '').trim().replace(/^@/, '').toLowerCase();
  return NAME.test(text) ? text : '';
};
const time = value => (Number.isSafeInteger(value) && value > 0 ? value : null);
const listKey = (subjectId, list) => `${subjectId}:${list}`;
const edgeKey = (fromId, toId) => `${fromId}>${toId}`;

export function intervalMs(minutes) {
  return (INTERVAL_CHOICES_MINUTES.includes(minutes) ? minutes : DEFAULT_INTERVAL_MINUTES) * MINUTE;
}

export function emptyWatchState(accountKey) {
  return {
    schemaVersion: FRIEND_WATCH_SCHEMA,
    accountKey,
    enabled: false,
    intervalMinutes: DEFAULT_INTERVAL_MINUTES,
    notify: false,
    owner: null,
    watch: [],
    lists: {},
    pending: {},
    stats: {},
    directory: {},
    events: [],
    lastRunAt: null,
    nextRunAt: null,
    notBefore: null,
    lastResult: null,
  };
}

function normalizeList(value) {
  if (!value || typeof value !== 'object') return null;
  const ids = [...new Set((Array.isArray(value.ids) ? value.ids : []).map(id).filter(Boolean))].slice(0, MAX_WATCHED_LIST);
  const names = {};
  for (const key of ids) {
    const username = name(value.names?.[key]);
    if (username) names[key] = username;
  }
  return { ids, names, natural: value.natural === true && value.proven === true, proven: value.proven === true, capturedAt: time(value.capturedAt) };
}

function normalizeEvent(value) {
  const kind = ['follow', 'unfollow', 'rename'].includes(value?.kind) ? value.kind : '';
  const from = { id: id(value?.from?.id), username: name(value?.from?.username) };
  const to = { id: id(value?.to?.id), username: name(value?.to?.username) };
  const at = time(value?.at);
  if (!kind || !from.id || !at || (kind !== 'rename' && !to.id)) return null;
  const note = typeof value.note === 'string' ? value.note.trim().slice(0, 80) : '';
  return {
    id: String(value.id || `${at}-${from.id}-${to.id}`).slice(0, 80),
    at, kind, from, to: kind === 'rename' ? { id: '', username: to.username } : to,
    scope: ['you', 'between', 'watched'].includes(value.scope) ? value.scope : 'watched',
    seen: value.seen === true,
    ...(note ? { note } : {}),
  };
}

function normalizeStats(value) {
  const stats = {};
  for (const [key, entry] of Object.entries(value && typeof value === 'object' ? value : {})) {
    if (!LIST_KEY.test(key) || !entry || typeof entry !== 'object') continue;
    const count = Number.isSafeInteger(entry.count) && entry.count >= 0 && entry.count <= 1_000_000 ? entry.count : null;
    if (count === null) continue;
    stats[key] = { count, whole: entry.whole === true, at: time(entry.at), reason: String(entry.reason || '').slice(0, 40) };
  }
  return stats;
}

function normalizeDirectory(value) {
  const directory = {};
  let size = 0;
  for (const [key, entry] of Object.entries(value && typeof value === 'object' ? value : {})) {
    if (size >= MAX_DIRECTORY) break;
    const username = name(entry?.username);
    if (!id(key) || !username) continue;
    directory[key] = { username, follower: entry.follower === true, following: entry.following === true };
    size += 1;
  }
  return directory;
}

export function normalizeWatchState(value, accountKey) {
  const base = emptyWatchState(accountKey);
  if (!value || typeof value !== 'object' || value.schemaVersion !== FRIEND_WATCH_SCHEMA
    || value.accountKey !== accountKey) return base;
  const owner = id(value.owner?.id) && name(value.owner?.username)
    ? { id: id(value.owner.id), username: name(value.owner.username) } : null;
  const watch = [];
  for (const entry of Array.isArray(value.watch) ? value.watch : []) {
    const entryId = id(entry?.instagramId);
    const entryName = name(entry?.username);
    if (!entryId || !entryName || entryId === owner?.id || watch.some(item => item.instagramId === entryId)) continue;
    watch.push({ instagramId: entryId, username: entryName, addedAt: time(entry.addedAt) });
    if (watch.length >= MAX_WATCHED_FRIENDS) break;
  }
  const lists = {};
  for (const [key, list] of Object.entries(value.lists || {})) {
    if (!LIST_KEY.test(key)) continue;
    const normalized = normalizeList(list);
    if (normalized) lists[key] = normalized;
  }
  const pending = {};
  for (const [key, entry] of Object.entries(value.pending || {}).slice(0, MAX_PENDING)) {
    if (!/^[1-9]\d{0,29}:(followers|following)\|[1-9]\d{0,29}$/.test(key)) continue;
    const at = time(entry?.at);
    if (at) pending[key] = { at, username: name(entry.username) };
  }
  return {
    ...base,
    enabled: value.enabled === true,
    // Releases up to 4.6.2 stored hour choices (two to 24 hours); those slow
    // defaults made changes appear hours late, so they move to the new default.
    intervalMinutes: INTERVAL_CHOICES_MINUTES.includes(value.intervalMinutes) ? value.intervalMinutes : DEFAULT_INTERVAL_MINUTES,
    notify: value.notify === true,
    owner, watch, lists, pending,
    stats: normalizeStats(value.stats),
    directory: normalizeDirectory(value.directory),
    events: (Array.isArray(value.events) ? value.events : []).map(normalizeEvent).filter(Boolean).slice(-MAX_EVENTS),
    lastRunAt: time(value.lastRunAt),
    nextRunAt: time(value.nextRunAt),
    notBefore: time(value.notBefore),
    lastResult: value.lastResult && typeof value.lastResult === 'object'
      ? { at: time(value.lastResult.at), status: String(value.lastResult.status || '').slice(0, 40),
        detail: String(value.lastResult.detail || '').slice(0, 300) } : null,
  };
}

// A read is natural only when it is provably whole and every row carries a
// numeric ID. Instagram can serve another account's list in a shifting order
// that repeats some rows and silently omits as many others; such a read ends
// "normally" but is not whole, so a single read counts only when every row it
// served was unique. Instagram can also withhold hidden accounts from a page
// after cutting it; served rows then prove nothing, so such a read never
// counts unless the exact profile total confirmed it.
export function observationFromList({ subject, list, accounts, reason, rows, naturalEnd, withheld = 0 }) {
  const subjectId = id(subject?.id);
  const subjectName = name(subject?.username);
  if (!subjectId || !subjectName || !['followers', 'following'].includes(list)) return null;
  const served = Array.isArray(accounts) ? accounts : [];
  const ids = [];
  const names = {};
  let everyRowIdentified = true;
  for (const row of served) {
    const rowId = id(row?.instagramId);
    const rowName = name(row?.username);
    if (!rowId || !rowName) { everyRowIdentified = false; continue; }
    if (!names[rowId]) ids.push(rowId);
    names[rowId] = rowName;
  }
  return {
    subject: { id: subjectId, username: subjectName },
    list,
    ids,
    names,
    natural: everyRowIdentified && ids.length <= MAX_WATCHED_LIST
      && (reason === 'pagination-complete' || !(Number(withheld) > 0))
      && (PROVEN_REASONS.has(reason)
        || (reason === 'count-unverified' && naturalEnd === true && Number.isSafeInteger(rows) && rows === ids.length)),
    reason: String(reason || ''),
    withheld: Number(withheld) > 0,
  };
}

function scopeOf(fromId, toId, ownerId, watchedIds) {
  if (fromId === ownerId || toId === ownerId) return 'you';
  if (watchedIds.has(fromId) && watchedIds.has(toId)) return 'between';
  return 'watched';
}

// Applies one run's observations to a normalized state and returns the next
// state plus only the events that are new in this run.
export function applyObservations(state, observations, { now }) {
  const next = {
    ...state,
    lists: { ...state.lists },
    pending: { ...state.pending },
    events: [...state.events],
  };
  const ownerId = state.owner?.id || '';
  const watchedIds = new Set([ownerId, ...state.watch.map(entry => entry.instagramId)].filter(Boolean));
  const fresh = [];
  const emittedEdges = new Set();
  let counter = 0;
  const lastKindForEdge = (key) => {
    for (let index = next.events.length - 1; index >= 0; index -= 1) {
      const event = next.events[index];
      if (event.kind !== 'rename' && edgeKey(event.from.id, event.to.id) === key) return event.kind;
    }
    return '';
  };
  const emit = (kind, from, to) => {
    const key = edgeKey(from.id, to.id);
    if (emittedEdges.has(key) || lastKindForEdge(key) === kind) return;
    emittedEdges.add(key);
    counter += 1;
    const event = { id: `${now}-${counter}`, at: now, kind, from, to, scope: scopeOf(from.id, to.id, ownerId, watchedIds), seen: false };
    next.events.push(event);
    fresh.push(event);
  };
  const renamed = new Set();
  for (const observation of observations.filter(Boolean)) {
    const key = listKey(observation.subject.id, observation.list);
    const previous = next.lists[key];
    const subject = observation.subject;
    const party = (otherId, otherName) => ({ id: otherId, username: otherName || '' });
    const edge = otherId => (observation.list === 'followers'
      ? [party(otherId, observation.names[otherId] || previous?.names?.[otherId]), subject]
      : [subject, party(otherId, observation.names[otherId] || previous?.names?.[otherId])]);
    if (!observation.natural) continue; // partial reads never move the baseline
    if (!previous || !previous.natural) {
      next.lists[key] = { ids: observation.ids, names: observation.names, natural: true, proven: true, capturedAt: now };
      continue;
    }
    const current = new Set(observation.ids);
    const before = new Set(previous.ids);
    const baseline = new Set(previous.ids);
    const names = { ...previous.names, ...observation.names };
    for (const otherId of observation.ids) {
      if (previous.names[otherId] && observation.names[otherId] && previous.names[otherId] !== observation.names[otherId]
        && !renamed.has(otherId)) {
        renamed.add(otherId);
        counter += 1;
        const event = { id: `${now}-${counter}`, at: now, kind: 'rename',
          from: { id: otherId, username: previous.names[otherId] }, to: { id: '', username: observation.names[otherId] },
          scope: watchedIds.has(otherId) ? 'between' : 'watched', seen: false };
        next.events.push(event);
        fresh.push(event);
      }
      delete next.pending[`${key}|${otherId}`];
      if (!before.has(otherId)) {
        baseline.add(otherId);
        const [from, to] = edge(otherId);
        emit('follow', from, to);
      }
    }
    for (const otherId of previous.ids) {
      if (current.has(otherId)) continue;
      const pendingKey = `${key}|${otherId}`;
      if (next.pending[pendingKey]) {
        delete next.pending[pendingKey];
        baseline.delete(otherId);
        const [from, to] = edge(otherId);
        emit('unfollow', from, to);
      } else {
        next.pending[pendingKey] = { at: now, username: previous.names[otherId] || '' };
      }
    }
    const ids = [...baseline].slice(0, MAX_WATCHED_LIST);
    const kept = {};
    for (const key2 of ids) if (names[key2]) kept[key2] = names[key2];
    next.lists[key] = { ids, names: kept, natural: true, proven: true, capturedAt: now };
  }
  next.events = next.events.slice(-MAX_EVENTS);
  return { state: next, events: fresh };
}

// Accounts a whole read no longer shows, compared with the stored baseline.
export function missingFromBaseline(state, observation) {
  if (!observation?.natural) return [];
  const previous = state.lists[listKey(observation.subject.id, observation.list)];
  if (!previous?.natural) return [];
  const current = new Set(observation.ids);
  return previous.ids.filter(otherId => !current.has(otherId));
}

// Keeps who follows the account and whom it follows, from its own reads. Any
// row Instagram served proves that relationship, even from a partial read, so
// a friend just followed can be added before a whole read exists.
export function updateDirectory(directory, observations) {
  const next = { ...directory };
  for (const observation of observations.filter(Boolean)) {
    const flag = observation.list === 'followers' ? 'follower' : 'following';
    const present = new Set(observation.ids);
    if (observation.natural) {
      for (const [key, entry] of Object.entries(next)) {
        if (entry[flag] && !present.has(key)) next[key] = { ...entry, [flag]: false };
      }
    }
    for (const otherId of observation.ids) {
      const username = observation.names[otherId];
      if (!username) continue;
      next[otherId] = { follower: false, following: false, ...next[otherId], username, [flag]: true };
    }
  }
  const kept = Object.entries(next).filter(([, entry]) => entry.follower || entry.following);
  return Object.fromEntries(kept.slice(-MAX_DIRECTORY));
}

export function describeEvent(event, ownerId = '') {
  const at = handle => (handle ? `@${handle}` : 'an account');
  if (event.kind === 'rename') return `${at(event.from.username)} is now ${at(event.to.username)}`;
  const from = event.from.id === ownerId ? 'You' : at(event.from.username);
  const to = event.to.id === ownerId ? 'you' : at(event.to.username);
  if (event.kind === 'follow') return `${from} followed ${to}`;
  return `${from} ${event.from.id === ownerId ? 'no longer follow' : 'no longer follows'} ${to}`;
}

export function summarizeEvents(events, ownerId = '', limit = 3) {
  if (!events.length) return '';
  const ordered = [...events].sort((left, right) => (left.scope === 'you' ? -1 : 0) - (right.scope === 'you' ? -1 : 0));
  const lines = ordered.slice(0, limit).map(event => describeEvent(event, ownerId));
  return `${lines.join('; ')}${events.length > limit ? `; +${events.length - limit} more` : ''}`;
}

export function computeNextRun(now, intervalMinutes, random = Math.random) {
  const interval = intervalMs(intervalMinutes);
  const jitter = (Math.max(0, Math.min(0.999999, random())) - 0.5) * 0.2 * interval;
  return Math.round(now + interval + jitter);
}

export function runDecision(state, now) {
  if (!state.enabled) return { due: false, reason: 'disabled' };
  if (state.notBefore && now < state.notBefore) return { due: false, reason: 'cooldown', waitMs: state.notBefore - now };
  if (state.nextRunAt && now < state.nextRunAt) return { due: false, reason: 'scheduled', waitMs: state.nextRunAt - now };
  return { due: true, reason: state.nextRunAt ? 'scheduled-time' : 'first-run' };
}

export function rateLimitUntil(now, retryDelayMs) {
  const wait = Number.isFinite(retryDelayMs) && retryDelayMs > 0 ? retryDelayMs : DEFAULT_RATE_LIMIT_WAIT;
  return now + Math.min(MAX_RATE_LIMIT_WAIT, Math.max(MIN_RATE_LIMIT_WAIT, wait));
}

const STOP_CODES = new Set(['session-expired', 'challenge', 'action-blocked']);
const LIST_LABEL = { followers: 'followers', following: 'following' };

// The controller owns scheduling, locking and storage. Instagram access is
// injected so the same audited read engine is used and tests stay offline.
export function createFriendWatch({
  account,
  storage,
  readOwn,
  readById,
  withLock,
  notify = () => false,
  busy = () => false,
  now = Date.now,
  random = Math.random,
  sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(Object.assign(new Error('stopped'), { code: 'stopped' })); return; }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener?.('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('stopped'), { code: 'stopped' })); }, { once: true });
  }),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  subjectGapMs = () => 4_000 + Math.floor(random() * 6_000),
  confirmGapMs = () => 6_000 + Math.floor(random() * 6_000),
} = {}) {
  for (const [label, value] of Object.entries({ account, storage, readOwn, readById, withLock })) {
    if (!value) throw new Error(`friend-watch-${label}-required`);
  }
  const listeners = new Set();
  let controller = null;
  let progress = '';
  let timer = null;
  let disposed = false;

  const currentAccount = () => {
    const value = account();
    return value?.verified && value.accountKey && name(value.username)
      ? { accountKey: value.accountKey, username: name(value.username) } : null;
  };
  const load = (accountKey) => normalizeWatchState(storage.read(accountKey), accountKey);
  const save = async (state) => { await storage.write(state.accountKey, state); return state; };
  const publish = () => { for (const listener of listeners) { try { listener(snapshot()); } catch { /* listener errors stay local */ } } };
  const setProgress = (text) => { progress = text; publish(); };
  // A list Instagram reshuffles is read more than once; later passes restart
  // their own count, so show the most found so far instead of a count that
  // seems to go backwards.
  let mostFound = new Map();
  const progressFor = (who) => (event) => {
    if (event?.phase !== 'loading' || !LIST_LABEL[event.listType]) return;
    const key = `${who}:${event.listType}`;
    const found = Number(event.found) || 0;
    const most = Math.max(found, mostFound.get(key) || 0);
    mostFound.set(key, most);
    setProgress(found < most
      ? `Re-reading ${who} ${LIST_LABEL[event.listType]} to catch reshuffled accounts · ${most} found`
      : `Reading ${who} ${LIST_LABEL[event.listType]} · ${found} account${found === 1 ? '' : 's'} so far`);
  };

  function snapshot() {
    const viewer = currentAccount();
    const state = viewer ? load(viewer.accountKey) : null;
    return Object.freeze({
      available: Boolean(viewer),
      running: Boolean(controller),
      progress,
      state,
      unseen: state ? state.events.filter(event => !event.seen).length : 0,
      decision: state ? runDecision(state, now()) : null,
    });
  }

  async function update(mutator) {
    const viewer = currentAccount();
    if (!viewer) throw new Error('Open Instagram while signed in to use Friend Watch.');
    const state = load(viewer.accountKey);
    const next = await mutator(state, viewer);
    if (next) await save(next);
    publish();
    return next || state;
  }

  async function run({ manual = false } = {}) {
    if (controller || disposed) return { ran: false, reason: controller ? 'running' : 'disposed' };
    const viewer = currentAccount();
    if (!viewer) return { ran: false, reason: 'account-unverified' };
    if (busy()) {
      if (!manual) await update(state => ({ ...state, nextRunAt: Math.max(state.nextRunAt || 0, now() + BUSY_RETRY_MS) }));
      return { ran: false, reason: 'busy' };
    }
    const lockResult = await withLock(`insta-toolbox:friend-watch:${viewer.accountKey}`, async () => {
      let state = load(viewer.accountKey);
      if (!manual && !runDecision(state, now()).due) return { ran: false, reason: 'not-due' };
      if (manual && state.notBefore && now() < state.notBefore) return { ran: false, reason: 'cooldown' };
      const active = new AbortController();
      controller = active;
      mostFound = new Map();
      const observations = [];
      const notes = [];
      let status = 'complete';
      const observe = (subject, result, list) => observationFromList({ subject, list, accounts: result?.[list],
        reason: result?.reasons?.[list], rows: result?.rows?.[list], naturalEnd: result?.ends?.[list],
        withheld: result?.withheld?.[list] });
      // Someone missing from a whole read is re-read once, a few seconds later,
      // in this same check. Two whole reads in a row confirm the unfollow now
      // instead of one full interval later.
      const confirmMisses = async (subject, found, reread, who) => {
        for (const observation of found) {
          if (active.signal.aborted || !missingFromBaseline(state, observation).length) continue;
          await sleep(confirmGapMs(), active.signal);
          setProgress(`Double-checking ${who} ${LIST_LABEL[observation.list]}…`);
          const again = await reread(observation.list);
          observations.push(observe(subject, again, observation.list));
        }
      };
      try {
        setProgress(`Reading your followers and following…`);
        const own = await readOwn({ username: viewer.username, signal: active.signal, onProgress: progressFor('your') });
        const ownerId = id(own?.subjectInstagramId || own?.userId);
        if (name(own?.username) !== viewer.username || !ownerId) {
          throw Object.assign(new Error('Your own account could not be bound to its numeric ID. Nothing was compared.'), { code: 'owner-unbound' });
        }
        if (state.owner && state.owner.id !== ownerId) {
          throw Object.assign(new Error('The signed-in account changed. Friend Watch stopped.'), { code: 'account-changed' });
        }
        state = { ...state, owner: { id: ownerId, username: viewer.username } };
        const owner = state.owner;
        const lists = ['followers', 'following'];
        const ownObservations = lists.map(list => observe(owner, own, list));
        // Even a partial own read proves who it showed (for adding friends).
        const ownStart = observations.length;
        observations.push(...ownObservations);
        // The account's own lists can shuffle too (live: 85 rows, 84 unique).
        // Re-read them by the ID bound in this same run until they are whole.
        if (ownObservations.some(item => !item?.natural)) {
          setProgress('Re-reading your lists until every account is accounted for…');
          try {
            const whole = await readById({ username: viewer.username, userId: ownerId, signal: active.signal,
              onProgress: progressFor('your') });
            lists.forEach((list, index) => {
              if (ownObservations[index]?.natural) return;
              const candidate = observe(owner, whole, list);
              if (candidate?.natural) { ownObservations[index] = candidate; observations[ownStart + index] = candidate; }
            });
          } catch (error) {
            if (error?.code === 'rate-limited' || STOP_CODES.has(error?.code) || error?.code === 'stopped') throw error;
            notes.push(`Your lists could not be re-read (${String(error?.message || 'unavailable').slice(0, 80)})`);
          }
        }
        await confirmMisses(owner, ownObservations, list => readOwn({ username: viewer.username, signal: active.signal,
          lists: [list], onProgress: progressFor('your') }), 'your');
        for (const [index, friend] of state.watch.entries()) {
          if (active.signal.aborted) break;
          const check = currentAccount();
          if (!check || check.accountKey !== viewer.accountKey) {
            throw Object.assign(new Error('The signed-in account changed. Friend Watch stopped.'), { code: 'account-changed' });
          }
          const sizes = ['followers', 'following'].map(list => state.stats[listKey(friend.instagramId, list)]);
          const rows = sizes.reduce((total, entry) => total + (entry?.count || 0), 0);
          const lastAt = Math.min(...sizes.map(entry => entry?.at || 0));
          if (!manual && rows > LARGE_LIST_ROWS && lastAt && now() - lastAt < LARGE_LIST_GAP_MS) {
            notes.push(`@${friend.username} has large lists and is read every 3 hours`);
            continue;
          }
          await sleep(subjectGapMs(index), active.signal);
          const who = `@${friend.username}'s`;
          setProgress(`Reading ${who} lists (${index + 1} of ${state.watch.length})…`);
          try {
            const result = await readById({ username: friend.username, userId: friend.instagramId, signal: active.signal,
              onProgress: progressFor(who) });
            const subject = { id: friend.instagramId, username: name(result?.username) || friend.username };
            const found = ['followers', 'following'].map(list => observe(subject, result, list));
            observations.push(...found);
            await confirmMisses(subject, found, list => readById({ username: friend.username, userId: friend.instagramId,
              signal: active.signal, lists: [list], onProgress: progressFor(who) }), who);
          } catch (error) {
            if (error?.code === 'rate-limited' || STOP_CODES.has(error?.code) || error?.code === 'stopped') throw error;
            notes.push(`@${friend.username} could not be read (${String(error?.message || 'unavailable').slice(0, 80)})`);
          }
        }
      } catch (error) {
        status = error?.code === 'stopped' ? 'stopped' : error?.code === 'rate-limited' ? 'rate-limited'
          : STOP_CODES.has(error?.code) ? 'restricted' : 'failed';
        notes.push(String(error?.message || 'Friend Watch stopped.').slice(0, 160));
        if (status === 'rate-limited') state = { ...state, notBefore: rateLimitUntil(now(), error?.retryDelayMs) };
      } finally {
        controller = null;
        progress = '';
      }
      const at = now();
      const applied = applyObservations(state, observations, { now: at });
      const ownerId = applied.state.owner?.id || '';
      const ownObservations = observations.filter(item => item && item.subject.id === ownerId);
      const directory = updateDirectory(applied.state.directory, ownObservations);
      // Context the owner cares about: whether they follow the account back.
      for (const event of applied.events) {
        if (event.kind === 'rename' || event.to.id !== ownerId) continue;
        const entry = directory[event.from.id];
        if (event.kind === 'follow') event.note = entry?.following ? 'You follow them too' : "You don't follow them back";
        else if (entry?.following) event.note = 'You still follow them';
      }
      const stats = { ...applied.state.stats };
      for (const observation of observations.filter(Boolean)) {
        if (observation.reason === 'not-read') continue;
        stats[listKey(observation.subject.id, observation.list)] = {
          count: observation.ids.length, whole: observation.natural, at, reason: observation.reason.slice(0, 40),
        };
      }
      const partial = [...new Set(observations.filter(item => item && !item.natural && item.reason !== 'not-read')
        .map(item => `@${item.subject.username} ${item.list}`))];
      if (partial.length) notes.push(`Partial, no changes taken from: ${partial.join(', ')}`);
      const next = {
        ...applied.state,
        stats,
        directory,
        lastRunAt: at,
        nextRunAt: computeNextRun(at, applied.state.intervalMinutes, random),
        lastResult: {
          at,
          status,
          detail: [
            applied.events.length ? `${applied.events.length} change${applied.events.length === 1 ? '' : 's'}` : 'No changes',
            ...notes,
          ].join('. ').slice(0, 300),
        },
      };
      await save(next);
      if (applied.events.length && next.notify) {
        try { notify('Friend Watch', summarizeEvents(applied.events, next.owner?.id)); } catch { /* notification failures stay local */ }
      }
      publish();
      return { ran: true, status, events: applied.events };
    });
    if (lockResult === undefined) return { ran: false, reason: 'locked' };
    return lockResult;
  }

  function schedule() {
    if (disposed) return;
    clearTimer(timer);
    timer = setTimer(async () => {
      try { await run(); } catch { /* the next tick retries */ }
      schedule();
    }, TICK_MS);
  }

  const findFriend = (state, handle) => {
    const fromDirectory = Object.entries(state.directory || {}).find(([, entry]) => entry.username === handle);
    if (fromDirectory) return fromDirectory[0];
    if (!state.owner) return '';
    const fromLists = ['followers', 'following']
      .map(list => state.lists[listKey(state.owner.id, list)])
      .flatMap(list => Object.entries(list?.names || {})).find(([, value]) => value === handle);
    return fromLists ? fromLists[0] : '';
  };

  return Object.freeze({
    start() { schedule(); void run().catch(() => {}); },
    checkNow: () => run({ manual: true }),
    stop() { controller?.abort(); },
    busy: () => Boolean(controller),
    snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async setEnabled(enabled) {
      const next = await update(state => ({ ...state, enabled: enabled === true,
        nextRunAt: enabled === true ? now() : state.nextRunAt }));
      // Turning it on starts the first check now instead of on the next tick.
      if (enabled === true && !controller) void run().catch(() => {});
      return next;
    },
    setInterval: minutes => update(state => {
      const chosen = INTERVAL_CHOICES_MINUTES.includes(minutes) ? minutes : state.intervalMinutes;
      return { ...state, intervalMinutes: chosen,
        nextRunAt: state.lastRunAt ? computeNextRun(state.lastRunAt, chosen, random) : state.nextRunAt };
    }),
    setNotify: enabled => update(state => ({ ...state, notify: enabled === true })),
    // People the account follows or is followed by, for one-click adding.
    suggestions(query = '', limit = 8) {
      const viewer = currentAccount();
      if (!viewer) return [];
      const state = load(viewer.accountKey);
      const watched = new Set(state.watch.map(entry => entry.instagramId));
      const text = String(query || '').trim().replace(/^@/, '').toLowerCase();
      return Object.entries(state.directory)
        .filter(([key, entry]) => !watched.has(key) && key !== state.owner?.id && (!text || entry.username.includes(text)))
        .sort(([, left], [, right]) => {
          const rank = entry => (entry.username.startsWith(text) ? 0 : 1) + (entry.follower && entry.following ? 0 : 0.5);
          return rank(left) - rank(right) || left.username.localeCompare(right.username);
        })
        .slice(0, Math.max(1, Math.min(50, limit)))
        .map(([key, entry]) => ({ instagramId: key, ...entry }));
    },
    async addWatch(username) {
      const handle = name(username);
      if (!handle) throw new Error('Enter an Instagram username.');
      const viewer = currentAccount();
      if (!viewer) throw new Error('Open Instagram while signed in to use Friend Watch.');
      // No separate "check first" step: read the account's own lists when they
      // are missing or the friend is newer than the last check.
      const before = load(viewer.accountKey);
      const alreadyWatched = before.watch.some(entry => entry.username === handle);
      if (!controller && !alreadyWatched && handle !== before.owner?.username && (!before.owner || !findFriend(before, handle))) {
        await run({ manual: true });
      }
      return update(state => {
        if (!state.owner) {
          throw new Error(`Friend Watch could not read your Followers and Following yet. ${state.lastResult?.detail || ''}`.trim());
        }
        if (handle === state.owner.username) throw new Error('Your own account is always watched.');
        if (state.watch.length >= MAX_WATCHED_FRIENDS) throw new Error(`Friend Watch follows up to ${MAX_WATCHED_FRIENDS} friends.`);
        if (state.watch.some(entry => entry.username === handle)) throw new Error(`@${handle} is already watched.`);
        const match = findFriend(state, handle);
        if (!match) throw new Error(`@${handle} is not in your Followers or Following.`);
        // Adding the first friend turns automatic checks on; it stays one switch to turn off.
        const turnOn = state.watch.length === 0 && !state.enabled;
        return { ...state, watch: [...state.watch, { instagramId: match, username: handle, addedAt: now() }],
          enabled: state.enabled || turnOn,
          nextRunAt: turnOn ? computeNextRun(now(), state.intervalMinutes, random) : state.nextRunAt };
      });
    },
    removeWatch: instagramId => update(state => ({ ...state,
      watch: state.watch.filter(entry => entry.instagramId !== id(instagramId)),
      lists: Object.fromEntries(Object.entries(state.lists).filter(([key]) => !key.startsWith(`${id(instagramId)}:`))),
      pending: Object.fromEntries(Object.entries(state.pending).filter(([key]) => !key.startsWith(`${id(instagramId)}:`))),
      stats: Object.fromEntries(Object.entries(state.stats).filter(([key]) => !key.startsWith(`${id(instagramId)}:`))),
    })),
    markSeen: () => update(state => (state.events.some(event => !event.seen)
      ? { ...state, events: state.events.map(event => ({ ...event, seen: true })) } : null)),
    dispose() { disposed = true; clearTimer(timer); controller?.abort(); listeners.clear(); },
  });
}
