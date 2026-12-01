// Where the desktop app keeps Watch data. The native messaging host runs
// outside Electron's `app` (Chrome starts it), so it resolves the same folder
// Electron's `app.getPath('appData')` plus the product directory gives the app.

import os from 'node:os';
import path from 'node:path';

export const PRODUCT_DATA_DIRECTORY = 'Insta Toolbox';
export const MIRROR_DIRECTORY = 'watch-mirror';
export const DESKTOP_WATCH_DIRECTORY = 'watch-desktop';
export const NATIVE_HOST_DIRECTORY = 'native-host';
export const MIRROR_DIR_ENV = 'INSTA_TOOLBOX_WATCH_MIRROR_DIR';

// Electron's appData: %APPDATA% on Windows, ~/Library/Application Support on
// macOS, $XDG_CONFIG_HOME or ~/.config elsewhere.
export function resolveAppDataRoot({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  if (platform === 'win32') return env.APPDATA || join(homedir, 'AppData', 'Roaming');
  if (platform === 'darwin') return join(homedir, 'Library', 'Application Support');
  return env.XDG_CONFIG_HOME || join(homedir, '.config');
}

export function resolveUserDataRoot(options = {}) {
  const platform = options.platform || process.platform;
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  return join(resolveAppDataRoot(options), PRODUCT_DATA_DIRECTORY);
}

// The folder the native host writes and the Watch history window reads.
// Tests point it elsewhere with INSTA_TOOLBOX_WATCH_MIRROR_DIR.
export function resolveMirrorDirectory(options = {}) {
  const env = options.env || process.env;
  const override = String(env[MIRROR_DIR_ENV] || '').trim();
  if (override) return path.resolve(override);
  const platform = options.platform || process.platform;
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  return join(resolveUserDataRoot(options), MIRROR_DIRECTORY);
}
