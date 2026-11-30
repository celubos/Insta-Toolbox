// Friend Watch: scheduled, local relationship-change detection.
//
// Watches the signed-in account and up to five accounts from its own
// Followers or Following ("friends"). Friends are identified only by the
// numeric IDs that Instagram returned in the account's own authenticated list
// rows; usernames are never resolved through retired lookup routes.
//
// Honesty rules:
// - A list contributes changes only when both the previous and the current
//   read ended naturally (no limit flag, no missing cursor, no stall, no cap).
// - A follow is reported as soon as it appears between two natural reads.
// - An unfollow is reported only after the account is missing from two
//   consecutive natural reads, so a single omitted row never becomes a claim.
// - Partial reads keep the previous baseline and pending state untouched.

// Schema 2: stored lists must be proven whole (unreleased schema-1 candidates
// could save shuffled partial reads as baselines). Older state starts fresh.
export const FRIEND_WATCH_SCHEMA = 2;
export const MAX_WATCHED_FRIENDS = 5;
export const MAX_WATCHED_LIST = 5_000;
export const INTERVAL_CHOICES_HOURS = Object.freeze([2, 4, 6, 12, 24]);
export const DEFAULT_INTERVAL_HOURS = 6;
export const MAX_EVENTS = 500;
const MAX_PENDING = 5_000;
// Proven whole: profile totals matched, or union passes covered every served row.
const PROVEN_REASONS = new Set(['pagination-complete', 'union-complete']);
const HOUR = 60 * 60_000;
const MIN_RATE_LIMIT_WAIT = 15 * 60_000;
const DEFAULT_RATE_LIMIT_WAIT = HOUR;
const MAX_RATE_LIMIT_WAIT = 24 * HOUR;
const BUSY_RETRY_MS = 10 * 60_000;
const TICK_MS = 60_000;

const ID = /^[1-9]\d{0,29}$/;
const NAME = /^[a-z0-9._]{1,30}$/;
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

export function intervalMs(hours) {
  return (INTERVAL_CHOICES_HOURS.includes(hours) ? hours : DEFAULT_INTERVAL_HOURS) * HOUR;
}

export function emptyWatchState(accountKey) {
  return {
    schemaVersion: FRIEND_WATCH_SCHEMA,
    accountKey,
    enabled: false,
    intervalHours: DEFAULT_INTERVAL_HOURS,
    notify: false,
    owner: null,
    watch: [],
    lists: {},
    pending: {},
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
  return {
    id: String(value.id || `${at}-${from.id}-${to.id}`).slice(0, 80),
    at, kind, from, to: kind === 'rename' ? { id: '', username: to.username } : to,
    scope: ['you', 'between', 'watched'].includes(value.scope) ? value.scope : 'watched',
    seen: value.seen === true,
  };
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
    if (!/^[1-9]\d{0,29}:(followers|following)$/.test(key)) continue;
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
    intervalHours: INTERVAL_CHOICES_HOURS.includes(value.intervalHours) ? value.intervalHours : DEFAULT_INTERVAL_HOURS,
    notify: value.notify === true,
    owner, watch, lists, pending,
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

export function computeNextRun(now, intervalHours, random = Math.random) {
  const interval = intervalMs(intervalHours);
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
  subjectGapMs = () => 20_000 + Math.floor(random() * 20_000),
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
      const observations = [];
      const notes = [];
      let status = 'complete';
      try {
        progress = `Reading @${viewer.username}'s Followers and Following…`; publish();
        const own = await readOwn({ username: viewer.username, signal: active.signal });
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
        const ownObservations = lists.map(list => observationFromList({ subject: owner, list,
          accounts: own[list], reason: own.reasons?.[list], rows: own.rows?.[list], naturalEnd: own.ends?.[list],
          withheld: own.withheld?.[list] }));
        // The account's own lists can shuffle too (live: 85 rows, 84 unique).
        // Re-read them by the ID bound in this same run until they are whole.
        if (ownObservations.some(item => !item?.natural)) {
          progress = `Re-reading @${viewer.username}'s lists until every row is accounted for…`; publish();
          const whole = await readById({ username: viewer.username, userId: ownerId, signal: active.signal });
          lists.forEach((list, index) => {
            if (ownObservations[index]?.natural) return;
            const candidate = observationFromList({ subject: owner, list, accounts: whole?.[list],
              reason: whole?.reasons?.[list], rows: whole?.rows?.[list], naturalEnd: whole?.ends?.[list],
              withheld: whole?.withheld?.[list] });
            if (candidate?.natural) ownObservations[index] = candidate;
          });
        }
        observations.push(...ownObservations);
        for (const [index, friend] of state.watch.entries()) {
          if (active.signal.aborted) break;
          const check = currentAccount();
          if (!check || check.accountKey !== viewer.accountKey) {
            throw Object.assign(new Error('The signed-in account changed. Friend Watch stopped.'), { code: 'account-changed' });
          }
          await sleep(subjectGapMs(index), active.signal);
          progress = `Reading @${friend.username} (${index + 1} of ${state.watch.length})…`; publish();
          try {
            const result = await readById({ username: friend.username, userId: friend.instagramId, signal: active.signal });
            const subject = { id: friend.instagramId, username: name(result?.username) || friend.username };
            for (const list of ['followers', 'following']) {
              observations.push(observationFromList({ subject, list, accounts: result?.[list], reason: result?.reasons?.[list],
                rows: result?.rows?.[list], naturalEnd: result?.ends?.[list], withheld: result?.withheld?.[list] }));
            }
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
      const partial = observations.filter(item => item && !item.natural)
        .map(item => `@${item.subject.username} ${item.list}`);
      if (partial.length) notes.push(`Partial, no changes taken from: ${partial.join(', ')}`);
      const next = {
        ...applied.state,
        lastRunAt: at,
        nextRunAt: computeNextRun(at, applied.state.intervalHours, random),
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

  return Object.freeze({
    start() { schedule(); void run().catch(() => {}); },
    checkNow: () => run({ manual: true }),
    stop() { controller?.abort(); },
    busy: () => Boolean(controller),
    snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    setEnabled: enabled => update(state => ({ ...state, enabled: enabled === true,
      nextRunAt: enabled === true ? (state.nextRunAt || now()) : state.nextRunAt })),
    setInterval: hours => update(state => ({ ...state,
      intervalHours: INTERVAL_CHOICES_HOURS.includes(hours) ? hours : state.intervalHours,
      nextRunAt: state.lastRunAt ? computeNextRun(state.lastRunAt, INTERVAL_CHOICES_HOURS.includes(hours) ? hours : state.intervalHours, random) : state.nextRunAt })),
    setNotify: enabled => update(state => ({ ...state, notify: enabled === true })),
    async addWatch(username) {
      const handle = name(username);
      if (!handle) throw new Error('Enter an Instagram username.');
      const viewer = currentAccount();
      if (!viewer) throw new Error('Open Instagram while signed in to use Friend Watch.');
      const findFriend = state => (state.owner ? ['followers', 'following']
        .map(list => state.lists[listKey(state.owner.id, list)])
        .flatMap(list => Object.entries(list?.names || {})).find(([, value]) => value === handle) : null);
      // No separate "check first" step: read the account's own lists when they
      // are missing or the friend is newer than the last check.
      const before = load(viewer.accountKey);
      const alreadyWatched = before.watch.some(entry => entry.username === handle);
      if (!controller && !alreadyWatched && handle !== before.owner?.username && (!before.owner || !findFriend(before))) {
        await run({ manual: true });
      }
      return update(state => {
        if (!state.owner) {
          throw new Error(`Friend Watch could not read your Followers and Following yet. ${state.lastResult?.detail || ''}`.trim());
        }
        if (handle === state.owner.username) throw new Error('Your own account is always watched.');
        if (state.watch.length >= MAX_WATCHED_FRIENDS) throw new Error(`Friend Watch follows up to ${MAX_WATCHED_FRIENDS} friends.`);
        if (state.watch.some(entry => entry.username === handle)) throw new Error(`@${handle} is already watched.`);
        const match = findFriend(state);
        if (!match) throw new Error(`@${handle} is not in your Followers or Following.`);
        // Adding the first friend turns automatic checks on; it stays one switch to turn off.
        const turnOn = state.watch.length === 0 && !state.enabled;
        return { ...state, watch: [...state.watch, { instagramId: match[0], username: handle, addedAt: now() }],
          enabled: state.enabled || turnOn,
          nextRunAt: turnOn ? computeNextRun(now(), state.intervalHours, random) : state.nextRunAt };
      });
    },
    removeWatch: instagramId => update(state => ({ ...state,
      watch: state.watch.filter(entry => entry.instagramId !== id(instagramId)),
      lists: Object.fromEntries(Object.entries(state.lists).filter(([key]) => !key.startsWith(`${id(instagramId)}:`))),
      pending: Object.fromEntries(Object.entries(state.pending).filter(([key]) => !key.startsWith(`${id(instagramId)}:`))),
    })),
    markSeen: () => update(state => ({ ...state, events: state.events.map(event => ({ ...event, seen: true })) })),
    dispose() { disposed = true; clearTimer(timer); controller?.abort(); listeners.clear(); },
  });
}
