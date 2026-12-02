// Preload for the Watch history window (sandboxed, context-isolated).
// The page gets three functions and nothing else from Electron:
//   getHistory({ query, limit })  the feed, newest first, plus status lines
//   onHistoryChanged(callback)     called when the feed changes; returns an unsubscribe
//   command(name, args)            Watch and desktop commands, checked again in the main process

const { contextBridge, ipcRenderer } = require('electron');

const COMMANDS = new Set([
  'snapshot', 'checkNow', 'addPerson', 'removePerson', 'updateSettings', 'completeSetup', 'markSeen', 'pause', 'resume',
  'setWatchEnabled', 'setOpenAtLogin', 'registerMirror', 'unregisterMirror', 'openInstagram',
]);

contextBridge.exposeInMainWorld('instaToolboxWatch', Object.freeze({
  getHistory(options) {
    const query = typeof options?.query === 'string' ? options.query.slice(0, 200) : '';
    const limit = Number.isSafeInteger(options?.limit) ? options.limit : 2000;
    return ipcRenderer.invoke('watch-history:get', { query, limit });
  },
  onHistoryChanged(callback) {
    if (typeof callback !== 'function') return () => {};
    const listener = () => { callback(); };
    ipcRenderer.on('watch-history:changed', listener);
    return () => { ipcRenderer.removeListener('watch-history:changed', listener); };
  },
  command(name, args) {
    if (!COMMANDS.has(name)) return Promise.resolve({ ok: false, error: 'Unknown command.' });
    return ipcRenderer.invoke('watch-history:command', { name, args: args && typeof args === 'object' ? args : {} });
  },
}));
