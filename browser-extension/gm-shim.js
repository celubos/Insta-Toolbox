// Lets the Insta Toolbox userscript run unchanged as this extension's content
// script. It provides the Tampermonkey functions the toolbox uses, backed by
// chrome.storage.local (keys prefixed "gm:"), this tab's sessionStorage (for
// per-tab state) and the worker (for opening and closing tabs).
//
// Tampermonkey's GM_getValue is synchronous, so all stored values are loaded
// once before the toolbox starts; writes update that copy at once and are
// saved in the background. Changes from other tabs arrive through
// chrome.storage.onChanged and reach GM_addValueChangeListener as "remote".
(() => {
  const PREFIX = 'gm:';
  const TAB_KEY = '__instaToolboxTab';
  const cache = new Map();
  const listeners = new Map();
  let nextListener = 1;
  let ready = false;
  let runner = null;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

  const notify = (key, before, after, remote) => {
    for (const entry of listeners.values()) {
      if (entry.key !== key) continue;
      try { entry.callback(key, copy(before), copy(after), remote); } catch { /* a listener error never breaks storage */ }
    }
  };
  const write = (key, value) => {
    const before = cache.get(key);
    if (value === undefined) cache.delete(key); else cache.set(key, copy(value));
    notify(key, before, value, false);
    const stored = PREFIX + key;
    return (value === undefined ? chrome.storage.local.remove(stored) : chrome.storage.local.set({ [stored]: value })).catch(() => {});
  };

  globalThis.GM_getValue = (key, fallback) => (cache.has(key) ? copy(cache.get(key)) : fallback);
  globalThis.GM_setValue = (key, value) => { void write(key, value); };
  globalThis.GM_deleteValue = (key) => { void write(key, undefined); };
  globalThis.GM_listValues = () => [...cache.keys()];
  globalThis.GM_addValueChangeListener = (key, callback) => {
    const id = nextListener;
    nextListener += 1;
    listeners.set(id, { key, callback });
    return id;
  };
  globalThis.GM_removeValueChangeListener = (id) => { listeners.delete(id); };
  globalThis.GM = Object.freeze({
    getValue: async (key, fallback) => globalThis.GM_getValue(key, fallback),
    setValue: (key, value) => write(key, value),
    deleteValue: (key) => write(key, undefined),
    listValues: async () => globalThis.GM_listValues(),
  });
  globalThis.GM_getTab = (callback) => {
    let tab = {};
    try { tab = JSON.parse(sessionStorage.getItem(TAB_KEY) || '{}') || {}; } catch { tab = {}; }
    queueMicrotask(() => callback(tab));
  };
  globalThis.GM_saveTab = (tab) => {
    try { sessionStorage.setItem(TAB_KEY, JSON.stringify(tab || {})); } catch { /* private mode */ }
  };
  globalThis.GM_openInTab = async (url, options = {}) => {
    const answer = await chrome.runtime.sendMessage({ type: 'toolbox:open-tab', url: String(url), active: options.active !== false });
    if (!answer?.ok) return null;
    return {
      closed: false,
      close() {
        this.closed = true;
        return chrome.runtime.sendMessage({ type: 'toolbox:close-tab', tabId: answer.tabId });
      },
    };
  };
  globalThis.__instaToolboxHost = Object.freeze({
    kind: 'extension',
    send: (message) => chrome.runtime.sendMessage(message),
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [stored, change] of Object.entries(changes)) {
      if (!stored.startsWith(PREFIX)) continue;
      const key = stored.slice(PREFIX.length);
      const value = change.newValue;
      if (same(cache.get(key), value)) continue;
      const before = cache.get(key);
      if (value === undefined) cache.delete(key); else cache.set(key, copy(value));
      notify(key, before, value, true);
    }
  });

  const start = () => {
    if (!ready || !runner) return;
    const run = runner;
    runner = null;
    run();
  };
  // The bundled toolbox calls this when it has loaded.
  globalThis.__instaToolboxBoot = (run) => { runner = run; start(); };

  chrome.storage.local.get(null).then((all) => {
    for (const [stored, value] of Object.entries(all || {})) {
      if (stored.startsWith(PREFIX)) cache.set(stored.slice(PREFIX.length), value);
    }
    ready = true;
    start();
  }, () => { ready = true; start(); });
})();
