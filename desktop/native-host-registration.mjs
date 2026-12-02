// Registers the Watch native messaging host with Google Chrome.
//
// Three pieces:
// - a launcher that runs the Insta Toolbox executable as Node
//   (ELECTRON_RUN_AS_NODE=1) on desktop/native-host.mjs;
// - the host manifest Chrome reads (name, path to the launcher, stdio, and
//   the extension origins allowed to connect);
// - on Windows, the per-user registry value pointing Chrome at the manifest
//   (written with reg.exe and an argument list, never a shell string); on
//   macOS and Linux, the manifest file in Chrome's NativeMessagingHosts folder.
//
// Everything that touches the system goes through the injected `fs`
// (node:fs/promises shape) and `execFile` (promise-returning), so tests never
// touch the real registry or Chrome's folders.

import path from 'node:path';

import { writeFileAtomic } from './json-kv.mjs';
import { NATIVE_HOST_DIRECTORY } from './watch-paths.mjs';

export const HOST_NAME = 'com.insta_toolbox.watch';
export const HOST_DESCRIPTION = 'Insta Toolbox Watch desktop mirror';
export const WINDOWS_REGISTRY_KEY = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`;
export const MANIFEST_FILE = `${HOST_NAME}.json`;
const EXTENSION_ID = /^[a-p]{32}$/;
const MAX_EXTENSION_IDS = 8;

export function normalizeExtensionIds(ids) {
  const list = Array.isArray(ids) ? ids : [ids];
  const clean = [];
  for (const value of list) {
    const id = String(value ?? '').trim().toLowerCase();
    if (!EXTENSION_ID.test(id)) throw new Error('An extension ID is 32 letters from a to p, as chrome://extensions shows it.');
    if (!clean.includes(id)) clean.push(id);
  }
  if (!clean.length) throw new Error('Add the Insta Toolbox extension ID first.');
  if (clean.length > MAX_EXTENSION_IDS) throw new Error(`At most ${MAX_EXTENSION_IDS} extension IDs.`);
  return clean;
}

export const allowedOrigin = (id) => `chrome-extension://${id}/`;

export function buildHostManifest({ launcherPath, extensionIds }) {
  // A Windows or a macOS/Linux launcher, whatever system builds the manifest
  // (CI runs the Windows cases on Linux).
  const absolute = (value) => path.win32.isAbsolute(value) || path.posix.isAbsolute(value);
  if (!launcherPath || !absolute(String(launcherPath))) throw new Error('The host launcher needs an absolute path.');
  return {
    name: HOST_NAME,
    description: HOST_DESCRIPTION,
    path: launcherPath,
    type: 'stdio',
    allowed_origins: normalizeExtensionIds(extensionIds).map(allowedOrigin),
  };
}

function assertLauncherPath(value, label, isAbsolute) {
  const text = String(value ?? '');
  if (!text || !isAbsolute(text)) throw new Error(`${label} must be an absolute path.`);
  if (/["\r\n\0]/.test(text)) throw new Error(`${label} contains characters a launcher cannot quote.`);
  return text;
}

// Inside double quotes cmd.exe still expands %VAR%, so each % is doubled.
// Delayed expansion (!) is switched off explicitly. Windows paths cannot
// contain double quotes, and newlines are refused above.
const cmdQuote = (value) => `"${value.replaceAll('%', '%%')}"`;

export function windowsLauncherScript({ executablePath, scriptPath }) {
  const exe = assertLauncherPath(executablePath, 'The app executable', path.win32.isAbsolute);
  const script = assertLauncherPath(scriptPath, 'The host script', path.win32.isAbsolute);
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'set "ELECTRON_RUN_AS_NODE=1"',
    `${cmdQuote(exe)} ${cmdQuote(script)}`,
    '',
  ].join('\r\n');
}

const shQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

export function posixLauncherScript({ executablePath, scriptPath }) {
  const exe = assertLauncherPath(executablePath, 'The app executable', path.posix.isAbsolute);
  const script = assertLauncherPath(scriptPath, 'The host script', path.posix.isAbsolute);
  return [
    '#!/bin/sh',
    'ELECTRON_RUN_AS_NODE=1',
    'export ELECTRON_RUN_AS_NODE',
    `exec ${shQuote(exe)} ${shQuote(script)}`,
    '',
  ].join('\n');
}

export function registryAddArgs(manifestPath) {
  if (!path.win32.isAbsolute(String(manifestPath || ''))) throw new Error('The manifest path must be absolute.');
  return ['add', WINDOWS_REGISTRY_KEY, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'];
}

export function registryDeleteArgs() {
  return ['delete', WINDOWS_REGISTRY_KEY, '/f'];
}

export function regExePath(systemRoot = process.env.SystemRoot || 'C:\\Windows') {
  return path.win32.join(systemRoot, 'System32', 'reg.exe');
}

// Where each piece lives for a platform.
export function nativeHostLayout({ platform = process.platform, userDataRoot, homedir }) {
  if (!userDataRoot) throw new Error('nativeHostLayout needs the app data folder.');
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const directory = join(userDataRoot, NATIVE_HOST_DIRECTORY);
  if (platform === 'win32') {
    return {
      platform,
      directory,
      launcherPath: join(directory, 'insta-toolbox-watch-host.cmd'),
      manifestPath: join(directory, MANIFEST_FILE),
      registryKey: WINDOWS_REGISTRY_KEY,
    };
  }
  if (!homedir) throw new Error('nativeHostLayout needs the home folder.');
  const chromeFolder = platform === 'darwin'
    ? join(homedir, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts')
    : join(homedir, '.config', 'google-chrome', 'NativeMessagingHosts');
  return {
    platform,
    directory,
    launcherPath: join(directory, 'insta-toolbox-watch-host.sh'),
    manifestPath: join(chromeFolder, MANIFEST_FILE),
    registryKey: null,
  };
}

// What registration would write, without writing it.
export function planNativeHost({ platform = process.platform, userDataRoot, homedir, executablePath, hostScriptPath, extensionIds }) {
  const layout = nativeHostLayout({ platform, userDataRoot, homedir });
  const launcher = platform === 'win32'
    ? windowsLauncherScript({ executablePath, scriptPath: hostScriptPath })
    : posixLauncherScript({ executablePath, scriptPath: hostScriptPath });
  const manifest = buildHostManifest({ launcherPath: layout.launcherPath, extensionIds });
  return { ...layout, launcher, manifest, manifestText: `${JSON.stringify(manifest, null, 2)}\n` };
}

async function readOptional(fs, file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

// What is registered now: { registered, extensionIds, current } where
// `current` says the files match what `plan` would write.
export async function inspectNativeHost({ fs, plan }) {
  const [manifestText, launcher] = await Promise.all([readOptional(fs, plan.manifestPath), readOptional(fs, plan.launcherPath)]);
  let extensionIds = [];
  try {
    const manifest = manifestText ? JSON.parse(manifestText) : null;
    extensionIds = (manifest?.allowed_origins || [])
      .map((origin) => /^chrome-extension:\/\/([a-p]{32})\/$/.exec(String(origin))?.[1])
      .filter(Boolean);
  } catch {
    extensionIds = [];
  }
  return {
    registered: Boolean(manifestText),
    extensionIds,
    current: manifestText === plan.manifestText && launcher === plan.launcher,
  };
}

export async function registerNativeHost({
  platform = process.platform,
  fs,
  execFile,
  paths,
  extensionIds,
}) {
  if (!fs || typeof execFile !== 'function') throw new Error('registerNativeHost needs fs and execFile.');
  const plan = planNativeHost({ platform, ...paths, extensionIds });
  await fs.mkdir(plan.directory, { recursive: true });
  await writeFileAtomic(plan.launcherPath, plan.launcher, { fs, ...(platform === 'win32' ? {} : { mode: 0o755 }) });
  if (platform !== 'win32') await fs.chmod(plan.launcherPath, 0o755);
  await writeFileAtomic(plan.manifestPath, plan.manifestText, { fs });
  if (platform === 'win32') {
    await execFile(regExePath(paths.systemRoot), registryAddArgs(plan.manifestPath), { windowsHide: true });
  }
  return {
    manifestPath: plan.manifestPath,
    launcherPath: plan.launcherPath,
    registryKey: plan.registryKey,
    allowedOrigins: plan.manifest.allowed_origins,
  };
}

export async function unregisterNativeHost({ platform = process.platform, fs, execFile, paths }) {
  const layout = nativeHostLayout({ platform, ...paths });
  if (platform === 'win32') {
    try {
      await execFile(regExePath(paths.systemRoot), registryDeleteArgs(), { windowsHide: true });
    } catch (error) {
      // reg.exe exits 1 when the key is already gone.
      if (error?.code !== 1) throw error;
    }
  }
  await fs.rm(layout.manifestPath, { force: true });
  await fs.rm(layout.launcherPath, { force: true });
  return { manifestPath: layout.manifestPath, launcherPath: layout.launcherPath, registryKey: layout.registryKey };
}
