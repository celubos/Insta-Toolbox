// How the in-page Watch tab reaches Watch.
//
// - In the Insta Toolbox extension, Watch runs in the background worker; the
//   tab sends commands as messages and redraws when Watch's storage changes.
// - In the Tampermonkey script (lite), Watch runs in this tab: the same
//   engine, saving into userscript storage, one tab at a time. Lite has no
//   way to learn Instagram's DM query IDs, so DM tracking stays off there.

import { createInstagramClient } from './watch/client.js';
import { createWatchEngine } from './watch/engine.js';
import { estimateFriendCycle } from './watch/scheduler.js';
import { buildSnapshot } from './watch/snapshot.js';
import { DOCS, createWatchStore } from './watch/store.js';

const MINUTE = 60_000;
export const LITE_NAMESPACE = 'lite';
export const LITE_TICK_MS = MINUTE;
const LITE_LOCK = 'insta-toolbox-watch-lite';

export function createExtensionWatchBridge({ send, chromeApi = globalThis.chrome }) {
  const listeners = new Set();
  const command = async (name, args = {}) => {
    const answer = await send({ type: 'watch:command', command: name, args });
    if (!answer?.ok) throw new Error(answer?.error || 'Watch is not answering. Reload this page.');
    return answer.value;
  };
  const onChanged = (changes, area) => {
    if (area !== 'local' || !Object.keys(changes).some((key) => key.startsWith('watch5:'))) return;
    for (const listener of listeners) { try { listener(); } catch { /* ignore */ } }
  };
  chromeApi?.storage?.onChanged?.addListener?.(onChanged);
  return Object.freeze({
    kind: 'extension',
    snapshot: () => command('snapshot'),
    command,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    busy: () => false,
    stop() {},
    openDashboard: (hash = '') => send({ type: 'toolbox:open-dashboard', hash }),
    dispose() { listeners.clear(); chromeApi?.storage?.onChanged?.removeListener?.(onChanged); },
  });
}

// `storage` is the userscript's value store: get(key), set(key, value),
// remove(key), listen(key, callback(value, remote)) -> id, unlisten(id).
export function createLiteWatchBridge({
  storage,
  fetchImpl,
  withLock = (name, task) => task(),
  notify = () => {},
  now = Date.now,
  setTimer = setInterval,
  clearTimer = clearInterval,
  busyElsewhere = () => false,
}) {
  const kv = {
    get: async (key) => storage.get(key),
    set: async (key, value) => storage.set(key, value),
    remove: async (key) => storage.remove(key),
  };
  const store = createWatchStore({ kv, namespace: LITE_NAMESPACE, now });
  const client = createInstagramClient({ fetchImpl, now });
  const engine = createWatchEngine({ client, store, now, onEvents: (events) => notify(events) });
  const listeners = new Set();
  const emit = () => { for (const listener of listeners) { try { listener(); } catch { /* ignore */ } } };
  const unsubscribeStore = store.subscribe(emit);
  // Another tab ran a check: forget cached copies and redraw.
  const listenIds = DOCS.map((doc) => storage.listen(`watch5:${LITE_NAMESPACE}:${doc}`, (_value, remote) => {
    if (!remote) return;
    store.forget([doc]);
    emit();
  }));
  let controller = new AbortController();
  let disposed = false;

  let ticking = null;
  function tick() {
    if (disposed || busyElsewhere()) return Promise.resolve(null);
    if (!ticking) {
      ticking = Promise.resolve(withLock(LITE_LOCK, () => engine.tick({ maxJobs: 3, maxMs: 3 * MINUTE, signal: controller.signal })))
        .finally(() => { ticking = null; });
    }
    return ticking;
  }
  const timer = setTimer(() => { void tick(); }, LITE_TICK_MS);
  const startTimer = setTimeout(() => { void tick(); }, 5_000);

  const commands = {
    snapshot: () => buildSnapshot(store, { now: now() }),
    checkNow: async () => { await engine.checkNow(); void tick(); return true; },
    addPerson: async ({ id, username }) => { const person = await engine.addPerson({ id, username }); void tick(); return person; },
    removePerson: ({ id }) => engine.removePerson(id),
    updateSettings: ({ patch }) => engine.updateSettings({ ...patch, track: { ...(patch?.track || {}), dms: false } }),
    completeSetup: async () => {
      await engine.updateSettings({ track: { dms: false } });
      await engine.completeSetup();
      void tick();
      return true;
    },
    markSeen: ({ ids } = {}) => engine.markSeen(ids || null),
    estimateCycle: async ({ count }) => {
      const meta = await store.read('meta');
      const sizes = meta.people.map((person) => person.largestList || 300);
      while (sizes.length < (Number(count) || sizes.length)) sizes.push(300);
      return { hours: estimateFriendCycle(sizes, meta.settings) };
    },
  };

  return Object.freeze({
    kind: 'lite',
    engine,
    store,
    snapshot: () => commands.snapshot(),
    async command(name, args = {}) {
      const run = commands[name];
      if (!run) throw new Error('That is only available in the Insta Toolbox extension.');
      return run(args);
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    busy: () => engine.isRunning(),
    // A Mutual Checker run takes priority: stop the in-tab read; its
    // checkpoint lets the next tick resume where it stopped.
    stop() { controller.abort(); controller = new AbortController(); },
    tick,
    openDashboard: null,
    dispose() {
      disposed = true;
      controller.abort();
      clearTimer(timer);
      clearTimeout(startTimer);
      unsubscribeStore();
      for (const id of listenIds) { try { storage.unlisten(id); } catch { /* ignore */ } }
      listeners.clear();
    },
  });
}
