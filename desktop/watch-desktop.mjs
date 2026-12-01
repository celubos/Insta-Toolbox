// Wires the desktop Watch pieces into the app: the Watch menu, the Watch
// history window and its IPC, the Instagram window, the tray, the Watch
// engine (only when "Run Watch in this app" is on), open at login, and the
// Chrome mirror registration.
//
// The main window is not touched: it keeps its own session rules, and when
// Watch is off nothing here creates a session, a timer or a tray icon.

import { execFile as execFileCallback } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { watch as watchFolder } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { createAppSettings } from './app-settings.mjs';
import {
  inspectNativeHost, normalizeExtensionIds, planNativeHost, registerNativeHost, unregisterNativeHost,
} from './native-host-registration.mjs';
import { createMirrorReader, matchesQuery, validateEvent } from './watch-mirror.mjs';
import { DESKTOP_WATCH_DIRECTORY, MIRROR_DIRECTORY } from './watch-paths.mjs';
import {
  INSTAGRAM_PARTITION, allowInstagramNavigation, configureInstagramSession, createHistoryWindow,
  createInstagramWindow, isHistoryPageUrl,
} from './watch-window.mjs';

export const DEFAULT_EXTENSION_IDS = Object.freeze(['finkfnpkhbghbbngmlljfiealdfjalgo']);

export const LOGIN_FLAG = '--watch-background';
export const APP_USER_MODEL_ID = 'com.slaveofsolace.instatoolbox';
export const ENGINE_COMMANDS = Object.freeze([
  'snapshot', 'checkNow', 'addPerson', 'removePerson', 'updateSettings', 'completeSetup', 'markSeen', 'pause', 'resume',
]);
export const DESKTOP_COMMANDS = Object.freeze(['setWatchEnabled', 'setOpenAtLogin', 'registerMirror', 'unregisterMirror', 'openInstagram']);
const HISTORY_LIMIT = 2_000;
const CHANGE_DEBOUNCE_MS = 300;

// Chrome mirror events and this app's own Watch feed, newest first.
export function mergeHistory({ mirrorEvents = [], appEvents = [], query = '', limit = HISTORY_LIMIT }) {
  const app = appEvents.map(validateEvent).filter((event) => event && matchesQuery(event, query));
  return [
    ...mirrorEvents.map((event) => ({ ...event, source: 'chrome' })),
    ...app.map((event) => ({ ...event, source: 'app' })),
  ].sort((a, b) => b.at - a.at).slice(0, limit);
}

// IPC from anything but the history page's own top frame is refused.
export function isFromHistoryPage(event, historyWindow) {
  if (!historyWindow || historyWindow.isDestroyed?.()) return false;
  if (event?.sender !== historyWindow.webContents) return false;
  const frame = event.senderFrame;
  return Boolean(frame) && !frame.parent && isHistoryPageUrl(frame.url);
}

export function historyOptions(raw) {
  const query = typeof raw?.query === 'string' ? raw.query.slice(0, 200) : '';
  const limit = Number.isSafeInteger(raw?.limit) ? Math.min(Math.max(raw.limit, 1), 5_000) : HISTORY_LIMIT;
  return { query, limit };
}

export async function installWatchDesktop({
  electron,
  userDataRoot,
  appRoot,
  iconPath,
  openMainWindow = () => {},
  platform = process.platform,
  homedir = os.homedir(),
  argv = process.argv,
  fs = nodeFs,
  execFile = promisify(execFileCallback),
  log = (text) => console.error(text),
}) {
  const { app, BrowserWindow, Menu, MenuItem, Tray, nativeImage, Notification, ipcMain, session, shell } = electron;
  const settings = createAppSettings({ userDataRoot, fs });
  let current = await settings.read();
  const mirrorDir = path.join(userDataRoot, MIRROR_DIRECTORY);
  const reader = createMirrorReader({ dir: mirrorDir, fs });
  const preloadPath = path.join(appRoot, 'desktop', 'watch-history-preload.cjs');
  let token = null;
  let instagramSession = null;
  let instagramWindow = null;
  let historyWindow = null;
  let folderWatcher = null;
  let changeTimer = null;
  let service = null;
  let starting = null;
  let tray = null;
  let quitting = false;
  const pendingQueries = new Map();
  const learnedDocIds = new Map();

  app.on('before-quit', () => {
    quitting = true;
    service?.stop();
  });

  // --- Instagram ---

  function learn(query) {
    if (learnedDocIds.get(query.name) === query.docId) return;
    if (!service) {
      pendingQueries.set(query.name, query);
      return;
    }
    learnedDocIds.set(query.name, query.docId);
    void Promise.resolve(service.learnQuery(query)).catch((error) => log(`Watch could not keep a query ID: ${error.message}`));
  }

  function ensureInstagramSession() {
    if (instagramSession) return instagramSession;
    token = randomBytes(24).toString('hex');
    instagramSession = configureInstagramSession(session.fromPartition(INSTAGRAM_PARTITION), {
      token,
      appName: app.getName(),
      onQuery: learn,
      log,
    });
    return instagramSession;
  }

  function reveal(window) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  function openInstagramWindow(url) {
    ensureInstagramSession();
    if (instagramWindow && !instagramWindow.isDestroyed()) {
      if (url && allowInstagramNavigation(url)) void instagramWindow.loadURL(url);
      reveal(instagramWindow);
      return instagramWindow;
    }
    instagramWindow = createInstagramWindow({
      BrowserWindow,
      shell,
      iconPath,
      url,
      hideOnClose: () => Boolean(service) && !quitting,
    });
    instagramWindow.on('session-end', () => { quitting = true; });
    instagramWindow.on('closed', () => { instagramWindow = null; });
    return instagramWindow;
  }

  // --- Watch history window ---

  function announceChange() {
    if (changeTimer) return;
    changeTimer = setTimeout(() => {
      changeTimer = null;
      if (historyWindow && !historyWindow.isDestroyed()) historyWindow.webContents.send('watch-history:changed');
    }, CHANGE_DEBOUNCE_MS);
  }

  async function watchMirrorFolder() {
    try {
      await fs.mkdir(mirrorDir, { recursive: true });
      if (!historyWindow || folderWatcher) return;
      folderWatcher = watchFolder(mirrorDir, { persistent: false }, () => announceChange());
      folderWatcher.on('error', () => {
        folderWatcher?.close();
        folderWatcher = null;
      });
    } catch (error) {
      log(`Watch history cannot follow the mirror folder: ${error.message}`);
    }
  }

  function openHistoryWindow() {
    if (historyWindow && !historyWindow.isDestroyed()) {
      reveal(historyWindow);
      return historyWindow;
    }
    historyWindow = createHistoryWindow({
      BrowserWindow,
      iconPath,
      preloadPath,
      openInstagramUrl: (url) => openInstagramWindow(url),
    });
    historyWindow.on('closed', () => {
      historyWindow = null;
      folderWatcher?.close();
      folderWatcher = null;
    });
    void watchMirrorFolder();
    return historyWindow;
  }

  // --- Watch engine, tray ---

  function trayTemplate() {
    const paused = Boolean(service?.paused);
    return [
      { label: 'Open Instagram window', click: () => openInstagramWindow() },
      { label: 'Watch history', click: () => openHistoryWindow() },
      { label: 'Open Insta Toolbox', click: () => openMainWindow() },
      { type: 'separator' },
      { label: 'Check now', enabled: Boolean(service), click: () => { void service?.run('checkNow').catch((error) => log(error.message)); } },
      { label: paused ? 'Resume Watch' : 'Pause Watch', enabled: Boolean(service), click: () => { void service?.run(paused ? 'resume' : 'pause'); } },
      { type: 'separator' },
      { label: 'Quit Insta Toolbox', click: () => { quitting = true; app.quit(); } },
    ];
  }

  function refreshTray() {
    if (!tray || tray.isDestroyed()) return;
    tray.setContextMenu(Menu.buildFromTemplate(trayTemplate()));
  }

  async function refreshTrayStatus() {
    if (!tray || tray.isDestroyed() || !service) return;
    try {
      tray.setToolTip(`Insta Toolbox Watch\n${await service.statusText()}`.slice(0, 127));
    } catch { /* the tooltip is a nicety */ }
  }

  function createTray() {
    if (tray && !tray.isDestroyed()) return;
    const image = nativeImage.createFromPath(iconPath);
    const size = platform === 'darwin' ? 18 : 16;
    tray = new Tray(image.isEmpty() ? image : image.resize({ width: size, height: size, quality: 'best' }));
    tray.setToolTip('Insta Toolbox Watch');
    if (platform !== 'darwin') tray.on('click', () => openHistoryWindow());
    refreshTray();
  }

  async function startWatch() {
    if (service) return service;
    if (starting) return starting;
    starting = (async () => {
      const { createWatchService } = await import('./watch-service.mjs');
      const ses = ensureInstagramSession();
      if (platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);
      const created = createWatchService({
        session: ses,
        token,
        dataDir: path.join(userDataRoot, DESKTOP_WATCH_DIRECTORY),
        Notification,
        paused: current.watchPaused,
        onChange: (docs) => {
          announceChange();
          if (docs.includes('tick') || docs.includes('paused')) void refreshTrayStatus();
        },
        onPausedChange: (value) => {
          void settings.update({ watchPaused: value }).then((next) => { current = next; }, (error) => log(error.message));
          refreshTray();
        },
        onAlertClick: () => openHistoryWindow(),
        log,
      });
      service = created;
      for (const query of pendingQueries.values()) learn(query);
      pendingQueries.clear();
      created.start();
      createTray();
      return created;
    })();
    try {
      return await starting;
    } finally {
      starting = null;
    }
  }

  function stopWatch() {
    service?.stop();
    service = null;
    if (tray && !tray.isDestroyed()) tray.destroy();
    tray = null;
  }

  // --- Settings: Watch on/off, open at login ---

  function loginItemOptions(openAtLogin) {
    const args = app.isPackaged ? [LOGIN_FLAG] : [appRoot, LOGIN_FLAG];
    return { openAtLogin, ...(platform === 'win32' ? { args } : {}) };
  }

  function syncMenu() {
    const menu = Menu.getApplicationMenu();
    const enabled = menu?.getMenuItemById('watch-enabled');
    if (enabled) enabled.checked = current.watchEnabled;
    const login = menu?.getMenuItemById('watch-open-at-login');
    if (login) login.checked = current.openAtLogin;
  }

  async function setWatchEnabled(enabled) {
    current = await settings.update({ watchEnabled: enabled });
    syncMenu();
    if (enabled) {
      await startWatch();
      openInstagramWindow();
    } else {
      stopWatch();
    }
    announceChange();
  }

  async function setOpenAtLogin(enabled) {
    current = await settings.update({ openAtLogin: enabled });
    app.setLoginItemSettings(loginItemOptions(enabled));
    syncMenu();
    announceChange();
  }

  // --- Chrome mirror registration ---

  function hostPaths() {
    const unpacked = app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked') : appRoot;
    return {
      userDataRoot,
      homedir,
      executablePath: process.execPath,
      hostScriptPath: path.join(unpacked, 'desktop', 'native-host.mjs'),
      systemRoot: process.env.SystemRoot,
    };
  }

  async function registerMirror(ids) {
    // The Insta Toolbox extension has a fixed ID (its manifest key).
    const extensionIds = normalizeExtensionIds(Array.isArray(ids) && ids.length ? ids : DEFAULT_EXTENSION_IDS);
    const result = await registerNativeHost({ platform, fs, execFile, paths: hostPaths(), extensionIds });
    current = await settings.update({ mirrorExtensionIds: extensionIds });
    announceChange();
    return { allowedOrigins: result.allowedOrigins };
  }

  async function unregisterMirror() {
    await unregisterNativeHost({ platform, fs, execFile, paths: hostPaths() });
    current = await settings.update({ mirrorExtensionIds: [] });
    announceChange();
    return true;
  }

  // After an update the executable or script may have moved: rewrite the
  // launcher and manifest when they no longer match.
  async function refreshMirrorRegistration() {
    if (!current.mirrorExtensionIds.length) return;
    try {
      const plan = planNativeHost({ platform, ...hostPaths(), extensionIds: current.mirrorExtensionIds });
      const state = await inspectNativeHost({ fs, plan });
      if (!state.current) await registerNativeHost({ platform, fs, execFile, paths: hostPaths(), extensionIds: current.mirrorExtensionIds });
    } catch (error) {
      log(`Watch mirror registration could not be refreshed: ${error.message}`);
    }
  }

  // --- IPC for the history page ---

  const desktopCommands = {
    setWatchEnabled: async ({ enabled }) => { await setWatchEnabled(enabled === true); return true; },
    setOpenAtLogin: async ({ enabled }) => { await setOpenAtLogin(enabled === true); return true; },
    registerMirror: ({ extensionIds }) => registerMirror(extensionIds),
    unregisterMirror: () => unregisterMirror(),
    openInstagram: async () => { openInstagramWindow(); return true; },
  };

  ipcMain.removeHandler('watch-history:get');
  ipcMain.handle('watch-history:get', async (event, raw) => {
    if (!isFromHistoryPage(event, historyWindow)) throw new Error('Not allowed.');
    const { query, limit } = historyOptions(raw);
    const mirror = await reader.read({ query, limit });
    const appEvents = service ? await service.historyEvents() : [];
    return {
      events: mergeHistory({ mirrorEvents: mirror.events, appEvents, query, limit }),
      total: mirror.total + appEvents.length,
      mirror: {
        status: mirror.status,
        total: mirror.total,
        clipped: mirror.clipped,
        extensionIds: current.mirrorExtensionIds,
      },
      app: {
        watchEnabled: current.watchEnabled,
        running: Boolean(service),
        paused: service ? service.paused : current.watchPaused,
        statusText: service ? await service.statusText() : '',
        total: appEvents.length,
      },
      settings: { openAtLogin: current.openAtLogin, watchEnabled: current.watchEnabled },
    };
  });

  ipcMain.removeHandler('watch-history:command');
  ipcMain.handle('watch-history:command', async (event, request) => {
    if (!isFromHistoryPage(event, historyWindow)) return { ok: false, error: 'Not allowed.' };
    const name = typeof request?.name === 'string' ? request.name : '';
    const args = request?.args && typeof request.args === 'object' && !Array.isArray(request.args) ? request.args : {};
    try {
      if (ENGINE_COMMANDS.includes(name)) {
        if (!service) throw new Error('Turn on "Run Watch in this app" first.');
        return { ok: true, value: await service.run(name, args) };
      }
      if (DESKTOP_COMMANDS.includes(name)) return { ok: true, value: await desktopCommands[name](args) };
      return { ok: false, error: 'Unknown command.' };
    } catch (error) {
      return { ok: false, error: String(error?.message || error).slice(0, 300) };
    }
  });

  // --- Menu ---

  function installMenu() {
    const watchMenu = new MenuItem({
      label: 'Watch',
      id: 'watch-menu',
      submenu: [
        { label: 'Watch history', id: 'watch-history', accelerator: 'CmdOrCtrl+Shift+H', click: () => openHistoryWindow() },
        { label: 'Instagram window', id: 'watch-instagram', click: () => openInstagramWindow() },
        { type: 'separator' },
        {
          label: 'Run Watch in this app',
          id: 'watch-enabled',
          type: 'checkbox',
          checked: current.watchEnabled,
          click: (item) => { void setWatchEnabled(item.checked).catch((error) => log(error.message)); },
        },
        {
          label: 'Open at login',
          id: 'watch-open-at-login',
          type: 'checkbox',
          checked: current.openAtLogin,
          click: (item) => { void setOpenAtLogin(item.checked).catch((error) => log(error.message)); },
        },
      ],
    });
    const menu = Menu.getApplicationMenu();
    if (!menu) {
      Menu.setApplicationMenu(Menu.buildFromTemplate([watchMenu]));
      return;
    }
    const before = menu.items.findIndex((item) => ['windowmenu', 'help'].includes(String(item.role || '').toLowerCase()));
    if (before >= 0) menu.insert(before, watchMenu);
    else menu.append(watchMenu);
    Menu.setApplicationMenu(menu);
  }

  // --- Start ---

  installMenu();
  if (current.openAtLogin) {
    try {
      app.setLoginItemSettings(loginItemOptions(true));
    } catch (error) {
      log(`Open at login could not be refreshed: ${error.message}`);
    }
  }
  void refreshMirrorRegistration();
  // Windows passes LOGIN_FLAG from the login item; macOS login items carry no
  // arguments, so there the app opens its main window at sign-in.
  const openedAtLogin = argv.includes(LOGIN_FLAG);
  if (current.watchEnabled) {
    try {
      await startWatch();
    } catch (error) {
      log(`Watch could not start: ${error.message}`);
    }
  }

  return Object.freeze({
    // Started at login with Watch on: stay in the tray, no main window.
    startHidden: openedAtLogin && Boolean(service),
    keepsAppRunning: () => Boolean(service) && !quitting,
    openHistoryWindow,
    openInstagramWindow,
  });
}
