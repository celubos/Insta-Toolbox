// Watch in the desktop app's main process.
//
// The same engine the Chrome extension hosts, with desktop pieces:
// - requests go through the Instagram window's session (its sign-in), via
//   Electron's session.fetch;
// - the store is JSON files in <userData>/watch-desktop, written atomically;
// - a timer runs a check every minute while the app runs;
// - alerts are system notifications, plus the optional daily summary.
// The Watch window (the dashboard) adds its own commands on top of these in
// watch-dashboard.mjs.

import { describeEvent } from '../extension/watch/change-engine.js';
import { createInstagramClient, createRequestBudget } from '../extension/watch/client.js';
import { createWatchEngine } from '../extension/watch/engine.js';
import { describeError } from '../extension/watch/errors.js';
import { DEFAULT_SETTINGS } from '../extension/watch/scheduler.js';
import { buildSnapshot } from '../extension/watch/snapshot.js';
import { createWatchStore } from '../extension/watch/store.js';
import { createJsonKv } from './json-kv.mjs';
import { tagWatchRequestHeaders } from './watch-window.mjs';

export const STORE_NAMESPACE = 'desktop';
export const TICK_INTERVAL_MS = 60_000;
export const FIRST_TICK_DELAY_MS = 5_000;
export const WATCH_COMMANDS = Object.freeze([
  'snapshot', 'checkNow', 'addPerson', 'removePerson', 'updateSettings', 'completeSetup', 'markSeen', 'pause', 'resume',
]);
// When the last daily summary went out (a plain number, outside the store's documents).
export const SUMMARY_KEY = `watch5:${STORE_NAMESPACE}-host:summaryAt`;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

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

// Everything the Watch screen needs in one answer: the shared snapshot every
// host draws from, plus whether checks are paused.
export async function buildDesktopSnapshot(store, { now = Date.now(), paused = false } = {}) {
  const snapshot = await buildSnapshot(store, { now });
  return {
    ...snapshot,
    statusText: paused ? desktopStatusText(snapshot.meta, { now, paused }) : snapshot.statusText,
    paused,
  };
}

// The daily summary is due once the summary hour has passed since the last
// one. With no record yet nothing is due (the first run only starts the clock).
export function summaryDue({ alerts, lastAt, now }) {
  if (!alerts?.dailySummary || !Number.isFinite(lastAt) || lastAt <= 0) return false;
  const hour = Number.isInteger(alerts.summaryHour) && alerts.summaryHour >= 0 && alerts.summaryHour <= 23 ? alerts.summaryHour : 20;
  const slot = new Date(now);
  slot.setHours(hour, 0, 0, 0);
  if (slot.getTime() > now) slot.setDate(slot.getDate() - 1);
  return lastAt < slot.getTime();
}

// The words of the daily summary, as the extension writes them.
export function summaryMessage(items, now) {
  const since = now - DAY;
  const recent = (items || []).filter((event) => event.at >= since && event.status !== 'dropped');
  const body = recent.length
    ? recent.slice(-4).map((event) => describeEvent(event)).join('\n') + (recent.length > 4 ? `\n+${recent.length - 4} more` : '')
    : 'No changes in the last 24 hours.';
  return { title: `Watch: ${recent.length} change${recent.length === 1 ? '' : 's'} today`, body };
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
  // Runs after each engine run (the Watch window keeps media copies here).
  afterTick = async () => {},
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

  // One notification a day with the last 24 hours, at the hour the user chose.
  async function sendDailySummary() {
    if (!Notification?.isSupported?.()) return false;
    const lastAt = Number(await kv.get(SUMMARY_KEY)) || 0;
    if (!lastAt) {
      await kv.set(SUMMARY_KEY, now());
      return false;
    }
    const meta = await store.read('meta');
    if (!summaryDue({ alerts: meta.settings.alerts, lastAt, now: now() })) return false;
    await kv.set(SUMMARY_KEY, now());
    const { title, body } = summaryMessage((await store.read('events')).items, now());
    const note = new Notification({ title, body, silent: !meta.settings.alerts.sound });
    note.on?.('click', () => onAlertClick(null));
    note.show();
    return true;
  }

  async function followUp(signal) {
    try { await sendDailySummary(); } catch (error) { log(`Watch summary failed: ${error?.message || error}`); }
    try { await afterTick({ signal }); } catch (error) { log(`Watch follow-up failed: ${error?.message || error}`); }
  }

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
        const { signal } = controller;
        const result = await engine.tick({ maxJobs: 6, maxMs: 4 * MINUTE, signal });
        if (!signal.aborted) await followUp(signal);
        return result;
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
