// Watch storage. One writer (the background worker, or the one tab that runs
// checks in the lite script) owns every write; screens send commands and
// redraw when the store says something changed.
//
// State is split into documents so a busy DM cache or a long log does not
// rewrite everything on each save:
//   meta        owner, people, settings, schedule, status, back-off
//   lists       baseline and maybe state per person and list
//   events      the change feed (append-only, status updates in place)
//   log         one entry per request and per check
//   dm          cached messages per thread
//   stories     story IDs per watched person
//   profiles    last public counts per person
//   checkpoints unfinished list reads, so a restart resumes them
//
// The host supplies `kv` with async get(key), set(key, value), remove(key).

import { DEFAULT_SETTINGS } from './scheduler.js';

export const WATCH_SCHEMA = 1;
export const DOCS = Object.freeze(['meta', 'lists', 'events', 'log', 'dm', 'stories', 'profiles', 'checkpoints']);
export const MAX_EVENTS = 20_000;
export const MAX_LOG = 20_000;
const DAY = 86_400_000;

const clone = (value) => structuredClone(value);

export function defaultSettings() {
  return clone(DEFAULT_SETTINGS);
}

export function emptyDoc(name) {
  switch (name) {
    case 'meta': return {
      schema: WATCH_SCHEMA,
      owner: null,
      people: [],
      settings: defaultSettings(),
      setupDone: false,
      jobs: {},
      backoff: null,
      status: { state: 'setting-up', detail: '', at: null },
      personStatus: {},
      unavailable: {},
      classify: [],
      dmQueue: [],
      queries: {},
      unseen: 0,
    };
    case 'events': return { items: [] };
    case 'log': return { entries: [] };
    case 'dm': return { threads: {} };
    default: return {};
  }
}

// Fills gaps from older or partial saves without throwing anything away.
export function normalizeMeta(value) {
  const base = emptyDoc('meta');
  if (!value || typeof value !== 'object' || value.schema !== WATCH_SCHEMA) return base;
  const settings = { ...base.settings, ...(value.settings || {}) };
  settings.track = { ...base.settings.track, ...(value.settings?.track || {}) };
  settings.retention = { ...base.settings.retention, ...(value.settings?.retention || {}) };
  settings.alerts = { ...base.settings.alerts, ...(value.settings?.alerts || {}) };
  return { ...base, ...value, settings };
}

export function createWatchStore({ kv, namespace, now = Date.now }) {
  if (!kv || typeof kv.get !== 'function' || typeof kv.set !== 'function') throw new TypeError('createWatchStore needs kv');
  if (!/^[A-Za-z0-9:_-]{1,80}$/.test(String(namespace || ''))) throw new TypeError('createWatchStore needs a namespace');
  const cache = new Map();
  const listeners = new Set();
  let queue = Promise.resolve();
  const key = (doc) => `watch5:${namespace}:${doc}`;

  async function load(doc) {
    if (!DOCS.includes(doc)) throw new Error(`Unknown Watch document ${doc}`);
    if (!cache.has(doc)) {
      const stored = await kv.get(key(doc));
      const value = doc === 'meta' ? normalizeMeta(stored) : (stored && typeof stored === 'object' ? stored : emptyDoc(doc));
      cache.set(doc, value);
    }
    return cache.get(doc);
  }

  // Serialized read-modify-write over the named documents. `fn` gets copies;
  // whatever it changes is saved, then listeners hear which documents changed.
  function transact(docs, fn) {
    const run = queue.then(async () => {
      const drafts = {};
      for (const doc of docs) drafts[doc] = clone(await load(doc));
      const result = await fn(drafts);
      const changed = [];
      for (const doc of docs) {
        const before = JSON.stringify(cache.get(doc));
        const after = JSON.stringify(drafts[doc]);
        if (before === after) continue;
        await kv.set(key(doc), drafts[doc]);
        cache.set(doc, drafts[doc]);
        changed.push(doc);
      }
      if (changed.length) for (const listener of listeners) { try { listener(changed); } catch { /* a screen error never breaks a save */ } }
      return result;
    });
    queue = run.catch(() => {});
    return run;
  }

  return Object.freeze({
    namespace,
    async read(doc) { return clone(await load(doc)); },
    transact,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    // Hosts call this when another context changed storage (cross-tab).
    forget(docs = DOCS) { for (const doc of docs) cache.delete(doc); },
    async prune({ at = now() } = {}) {
      return transact(['meta', 'events', 'log'], ({ meta, events, log }) => {
        const { feedDays, logDays } = meta.settings.retention;
        if (Number.isFinite(feedDays) && feedDays > 0) {
          events.items = events.items.filter((item) => item.at >= at - feedDays * DAY);
        }
        if (events.items.length > MAX_EVENTS) events.items = events.items.slice(-MAX_EVENTS);
        const days = Number.isFinite(logDays) && logDays > 0 ? logDays : 30;
        log.entries = log.entries.filter((entry) => entry.at >= at - days * DAY).slice(-MAX_LOG);
      });
    },
    async clearAll() {
      for (const doc of DOCS) {
        cache.delete(doc);
        if (typeof kv.remove === 'function') await kv.remove(key(doc));
      }
      for (const listener of listeners) { try { listener([...DOCS]); } catch { /* ignore */ } }
    },
  });
}

// Event helpers used inside transactions.
export function appendEvents(eventsDoc, events) {
  for (const event of events) eventsDoc.items.push({ ...event, seen: false });
  if (eventsDoc.items.length > MAX_EVENTS) eventsDoc.items = eventsDoc.items.slice(-MAX_EVENTS);
}

export function applyEventUpdates(eventsDoc, updates) {
  if (!updates.length) return;
  const byId = new Map(updates.map((update) => [update.eventId, update]));
  eventsDoc.items = eventsDoc.items.map((item) => {
    const update = byId.get(item.id);
    if (!update) return item;
    const next = { ...item, status: update.status, [`${update.status}At`]: update.at };
    if (update.classification !== undefined) next.classification = update.classification;
    // A dropped maybe stays in the log, not in the feed; a confirmed one is news again.
    if (update.status === 'confirmed') next.seen = false;
    return next;
  });
}

export function unseenCount(eventsDoc) {
  return eventsDoc.items.filter((item) => !item.seen && item.status !== 'dropped').length;
}
