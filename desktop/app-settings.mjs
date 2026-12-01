// The desktop app's own settings (desktop-settings.json in the app data
// folder). Separate from the web app's IndexedDB settings and from the Watch
// engine's settings, which live in the Watch store.

import * as nodeFs from 'node:fs/promises';
import path from 'node:path';

import { readJsonFile, writeJsonAtomic } from './json-kv.mjs';

export const APP_SETTINGS_FILE = 'desktop-settings.json';
export const APP_SETTINGS_SCHEMA = 1;
const EXTENSION_ID = /^[a-p]{32}$/;

export function defaultAppSettings() {
  return {
    schema: APP_SETTINGS_SCHEMA,
    // Run Watch in this app (Instagram window, tray, checks every minute).
    watchEnabled: false,
    // Checks stay off until resumed, across restarts.
    watchPaused: false,
    // Start Insta Toolbox when you sign in to the computer. Off by default.
    openAtLogin: false,
    // Chrome extension IDs allowed to use the desktop mirror.
    mirrorExtensionIds: [],
  };
}

export function normalizeAppSettings(value) {
  const base = defaultAppSettings();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return base;
  return {
    schema: APP_SETTINGS_SCHEMA,
    watchEnabled: value.watchEnabled === true,
    watchPaused: value.watchPaused === true,
    openAtLogin: value.openAtLogin === true,
    mirrorExtensionIds: Array.isArray(value.mirrorExtensionIds)
      ? [...new Set(value.mirrorExtensionIds.filter((id) => typeof id === 'string' && EXTENSION_ID.test(id)))].slice(0, 8)
      : [],
  };
}

export function createAppSettings({ userDataRoot, fs = nodeFs }) {
  const file = path.join(userDataRoot, APP_SETTINGS_FILE);
  let current = null;
  let queue = Promise.resolve();

  async function load() {
    if (!current) current = normalizeAppSettings(await readJsonFile(file, { fs }));
    return current;
  }

  return Object.freeze({
    file,
    async read() {
      return { ...(await load()) };
    },
    // Serialized read-modify-write; `patch` keys outside the schema are ignored.
    update(patch) {
      const run = queue.then(async () => {
        const next = normalizeAppSettings({ ...(await load()), ...(patch || {}) });
        await writeJsonAtomic(file, next, { fs });
        current = next;
        return { ...next };
      });
      queue = run.catch(() => {});
      return run;
    },
  });
}
