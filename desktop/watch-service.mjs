// Watch in the desktop app's main process.
//
// The same engine the Chrome extension hosts, with desktop pieces:
// - requests go through the Instagram window's session (its sign-in), via
//   Electron's session.fetch;
// - the store is JSON files in <userData>/watch-desktop, written atomically;
// - a timer runs a check every minute while the app runs;
// - alerts are system notifications.
// Screens (the Watch history window) send the extension's command set.

import { describeEvent } from '../extension/watch/change-engine.js';
import { createInstagramClient, createRequestBudget } from '../extension/watch/client.js';
import { createWatchEngine } from '../extension/watch/engine.js';
import { describeError } from '../extension/watch/errors.js';
import { DEFAULT_SETTINGS } from '../extension/watch/scheduler.js';
import { createWatchStore } from '../extension/watch/store.js';
import { createJsonKv } from './json-kv.mjs';
import { tagWatchRequestHeaders } from './watch-window.mjs';

export const STORE_NAMESPACE = 'desktop';
export const TICK_INTERVAL_MS = 60_000;
export const FIRST_TICK_DELAY_MS = 5_000;
export const WATCH_COMMANDS = Object.freeze([
  'snapshot', 'checkNow', 'addPerson', 'removePerson', 'updateSettings', 'completeSetup', 'markSeen', 'pause', 'resume',
]);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SNAPSHOT_EVENTS = 300;
const SNAPSHOT_LOG = 200;

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// fetch for the Instagram client: the Instagram session's fetch, with the
// private tag on GraphQL requests so the session's header rule can find them.
export function createSessionFetch({ session, token }) {
  if (typeof session?.fetch !== 'function') throw new TypeError('createSessionFetch needs an Electron session');
  return (url, init = {}) => session.fetch(String(url), {
    ...init,
    headers: tagWatchRequestHeaders(String(url), init.headers || {}, token),
  });
}

// Settings a screen may change, with the types the engine expects.
export function sanitizeSettingsPatch(patch) {
  if (!isPlainObject(patch)) return {};
  const clean = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(DEFAULT_SETTINGS, key)) continue;
    const fallback = DEFAULT_SETTINGS[key];
    if (Array.isArray(fallback)) {
      if (Array.isArray(value)) clean[key] = value.filter((entry) => typeof entry === 'string' && /^\d{1,40}$/.test(entry)).slice(0, 500);
    } else if (isPlainObject(fallback)) {
      if (!isPlainObject(value)) continue;
      const nested = {};
      for (const [inner, innerValue] of Object.entries(value)) {
        if (!Object.hasOwn(fallback, inner)) continue;
        const innerFallback = fallback[inner];
        const fits = innerFallback === null
          ? (innerValue === null || Number.isFinite(innerValue))
          : (typeof innerValue === typeof innerFallback && (typeof innerValue !== 'number' || Number.isFinite(innerValue)));
        if (fits) nested[inner] = innerValue;
      }
      clean[key] = nested;
    } else if (typeof value === typeof fallback && (typeof value !== 'number' || Number.isFinite(value))) {
      clean[key] = typeof value === 'string' ? value.slice(0, 40) : value;
    }
  }
  return clean;
}

export function desktopStatusText(meta, { now = Date.now(), paused = false } = {}) {
  if (paused) return 'Paused. Resume Watch to check again.';
  const status = meta.status || {};
  const clock = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const when = (at) => {
    if (!at) return '';
    const minutes = Math.max(0, Math.round((at - now) / MINUTE));
    if (minutes < 1) return 'in under a minute';
    if (minutes < 90) return `in ${minutes} min`;
    return `at ${clock(at)}`;
  };
  switch (status.state) {
    case 'checking': return `Checking ${status.detail || ''}.`.replace(' .', '.');
    case 'paused': return `Paused until ${clock(status.wakeAt || now)}: ${status.detail || 'Instagram asked to slow down.'}`;
    case 'needs-you': return `Needs you: ${status.detail || describeError({ kind: 'signed-out' })}`;
    case 'watching': return `Watching. Next check ${when(status.wakeAt) || 'soon'}.`;
    default: return meta.setupDone ? 'Starting.' : 'Setting up.';
  }
}

// Everything the Watch screen needs in one answer (the extension's shape).
export async function buildDesktopSnapshot(store, { now = Date.now(), paused = false } = {}) {
  const [meta, events, log, lists, dm] = await Promise.all([
    store.read('meta'), store.read('events'), store.read('log'), store.read('lists'), store.read('dm'),
  ]);
  const directory = {};
  if (meta.owner) {
    for (const list of ['followers', 'following']) {
      const members = lists[`${meta.owner.id}:${list}`]?.baseline?.members || {};
      for (const [id, member] of Object.entries(members)) {
        directory[id] = { ...(directory[id] || { id, username: member.u }), [list]: true };
      }
    }
  }
  const people = [
    ...(meta.owner ? [{ ...meta.owner, isOwner: true }] : []),
    ...meta.people.map((person) => ({ ...person, isOwner: false })),
  ].map((person) => ({
    ...person,
    status: meta.personStatus[person.id] || null,
    counts: Object.fromEntries(['followers', 'following'].map((list) => [
      list, Object.keys(lists[`${person.id}:${list}`]?.baseline?.members || {}).length || null,
    ])),
  }));
  const threads = Object.entries(dm.threads || {}).map(([fbid, thread]) => ({
    fbid, isGroup: thread.isGroup, users: thread.users, messages: Object.keys(thread.messages || {}).length,
  }));
  return {
    meta: {
      ...meta,
      queries: Object.fromEntries(Object.entries(meta.queries || {}).map(([name, value]) => [name, { learnedAt: value.learnedAt, source: value.source }])),
    },
    people,
    events: events.items.slice(-SNAPSHOT_EVENTS).map((event) => ({ ...event, text: describeEvent(event) })),
    totalEvents: events.items.length,
    log: log.entries.slice(-SNAPSHOT_LOG),
    directory: Object.values(directory).sort((a, b) => a.username.localeCompare(b.username)),
    threads,
    statusText: desktopStatusText(meta, { now, paused }),
    paused,
  };
}

// System notifications for new changes, following the Watch alert settings.
export function createAlerter({ Notification, readSettings, onClick = () => {} }) {
  return async function alert(events) {
    const shown = events.filter((event) => event.status !== 'dropped');
    if (!shown.length || !Notification?.isSupported?.()) return null;
    const settings = await readSettings();
    if (!settings?.alerts?.notification) return null;
    const first = shown[0];
    const extra = shown.length > 1 ? ` (+${shown.length - 1} more)` : '';
    const note = new Notification({
      title: 'Insta Toolbox Watch',
      body: `${describeEvent(first)}${extra}`,
      silent: !settings.alerts.sound,
    });
    note.on?.('click', () => onClick(first));
    note.show();
    return note;
  };
}

export function createWatchService({
  session,
  token,
  dataDir,
  Notification = null,
  now = Date.now,
  random = Math.random,
  timers = { setInterval, clearInterval, setTimeout, clearTimeout },
  paused = false,
  onChange = () => {},
  onPausedChange = () => {},
  onAlertClick = () => {},
  log = (text) => console.error(text),
  kv = createJsonKv({ dir: dataDir }),
}) {
  const store = createWatchStore({ kv, namespace: STORE_NAMESPACE, now });
  const budget = createRequestBudget({ now });
  const client = createInstagramClient({ fetchImpl: createSessionFetch({ session, token }), now, random, budget });
  const alert = createAlerter({
    Notification,
    readSettings: async () => (await store.read('meta')).settings,
    onClick: onAlertClick,
  });
  const engine = createWatchEngine({ client, store, now, onEvents: (events) => alert(events) });
  let interval = null;
  let firstTick = null;
  let controller = null;
  let running = null;
  let started = false;
  let isPaused = paused === true;
  let lastPrune = 0;
  store.subscribe((docs) => { try { onChange(docs); } catch { /* a screen never breaks a save */ } });

  // One engine run. `force` runs it even while paused (Check now).
  function tick({ force = false } = {}) {
    if (!started || (isPaused && !force)) return Promise.resolve({ skipped: isPaused ? 'paused' : 'stopped' });
    if (running) return running;
    const current = (async () => {
      controller = new AbortController();
      try {
        const meta = await store.read('meta');
        budget.setLimit(meta.settings.requestsPerHour);
        if (now() - lastPrune > DAY) {
          lastPrune = now();
          await store.prune({ at: now() });
        }
        return await engine.tick({ maxJobs: 6, maxMs: 4 * MINUTE, signal: controller.signal });
      } catch (error) {
        log(`Watch check failed: ${error?.message || error}`);
        return { error: String(error?.message || error) };
      } finally {
        controller = null;
        running = null;
        try { onChange(['tick']); } catch { /* ignore */ }
      }
    })();
    running = current;
    return current;
  }

  function setPaused(value) {
    isPaused = value;
    if (value) controller?.abort();
    try { onPausedChange(value); } catch { /* ignore */ }
    try { onChange(['paused']); } catch { /* ignore */ }
    if (!value) void tick();
  }

  const commands = {
    snapshot: () => buildDesktopSnapshot(store, { now: now(), paused: isPaused }),
    checkNow: async () => { await engine.checkNow(); void tick({ force: true }); return true; },
    addPerson: async ({ id, username }) => {
      const person = await engine.addPerson({ id: String(id ?? ''), username: String(username ?? '') });
      void tick();
      return person;
    },
    removePerson: async ({ id }) => { await engine.removePerson(String(id ?? '')); return true; },
    updateSettings: async ({ patch }) => { await engine.updateSettings(sanitizeSettingsPatch(patch)); return true; },
    completeSetup: async () => { await engine.completeSetup(); void tick(); return true; },
    markSeen: async ({ ids }) => {
      const only = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string').slice(0, 5_000) : null;
      await engine.markSeen(only);
      return true;
    },
    pause: async () => { setPaused(true); return true; },
    resume: async () => { setPaused(false); return true; },
  };

  return Object.freeze({
    store,
    engine,
    client,
    tick,
    get paused() { return isPaused; },
    start() {
      if (started) return;
      started = true;
      interval = timers.setInterval(() => { void tick(); }, TICK_INTERVAL_MS);
      firstTick = timers.setTimeout(() => { void tick(); }, FIRST_TICK_DELAY_MS);
    },
    stop() {
      started = false;
      if (interval) timers.clearInterval(interval);
      if (firstTick) timers.clearTimeout(firstTick);
      interval = null;
      firstTick = null;
      controller?.abort();
    },
    async run(name, args = {}) {
      if (!WATCH_COMMANDS.includes(name)) throw new Error('Unknown Watch command.');
      return commands[name](isPlainObject(args) ? args : {});
    },
    learnQuery({ name, docId, variables }) {
      return engine.learnQuery(name, { docId, variables, source: 'page' });
    },
    // The feed for the history window, newest first, with plain words.
    async historyEvents() {
      const { items } = await store.read('events');
      return items.map((event) => ({ ...event, text: describeEvent(event) })).reverse();
    },
    async statusText() {
      return desktopStatusText(await store.read('meta'), { now: now(), paused: isPaused });
    },
  });
}
