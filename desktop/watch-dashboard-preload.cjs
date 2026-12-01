// Preload for the Watch window (sandboxed, context-isolated).
// The dashboard talks to the app the way it talks to the extension's worker,
// through one object and nothing else from Electron:
//   instaToolboxDesktop.kind                         'desktop'
//   instaToolboxDesktop.runtime.sendMessage(message)  a { type: 'watch:command' } message,
//                                                      checked again in the main process
//   instaToolboxDesktop.storage.onChanged.addListener(callback)
//                                                      called when Watch data changes
//   instaToolboxDesktop.onShowSection(callback)       called with a section name when
//                                                      the app asks for that section

const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Set();
const sectionListeners = new Set();
const SECTION = /^[a-z]{1,20}$/;

ipcRenderer.on('watch-dashboard:show-section', (_event, section) => {
  if (typeof section !== 'string' || !SECTION.test(section)) return;
  for (const listener of sectionListeners) {
    try {
      listener(section);
    } catch { /* one listener's error never stops the others */ }
  }
});

ipcRenderer.on('watch-dashboard:changed', () => {
  for (const listener of listeners) {
    try {
      listener({ 'watch5:desktop:meta': {} }, 'local');
    } catch { /* one listener's error never stops the others */ }
  }
});

contextBridge.exposeInMainWorld('instaToolboxDesktop', Object.freeze({
  kind: 'desktop',
  runtime: Object.freeze({
    sendMessage(message) {
      if (!message || typeof message !== 'object' || message.type !== 'watch:command' || typeof message.command !== 'string') {
        return Promise.resolve({ ok: false, error: 'Unknown message.' });
      }
      const args = message.args && typeof message.args === 'object' && !Array.isArray(message.args) ? message.args : {};
      return ipcRenderer.invoke('watch-dashboard:message', { type: 'watch:command', command: message.command, args });
    },
  }),
  onShowSection(callback) {
    if (typeof callback === 'function') sectionListeners.add(callback);
  },
  storage: Object.freeze({
    onChanged: Object.freeze({
      addListener(callback) {
        if (typeof callback === 'function') listeners.add(callback);
      },
    }),
  }),
}));
