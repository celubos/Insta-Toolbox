import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HOST_NAME, WINDOWS_REGISTRY_KEY, buildHostManifest, inspectNativeHost, nativeHostLayout, normalizeExtensionIds,
  planNativeHost, posixLauncherScript, regExePath, registerNativeHost, registryAddArgs, registryDeleteArgs,
  unregisterNativeHost, windowsLauncherScript,
} from '../desktop/native-host-registration.mjs';

const ID = 'abcdefghijklmnopabcdefghijklmnop';
const OTHER_ID = 'ponmlkjihgfedcbaponmlkjihgfedcba';

// In-memory node:fs/promises stand-in: files by path string.
function memoryFs() {
  const files = new Map();
  const modes = new Map();
  const ops = [];
  const missing = (file) => Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
  return {
    files,
    modes,
    ops,
    async mkdir(dir) { ops.push(['mkdir', dir]); },
    async writeFile(file, text, options) {
      ops.push(['writeFile', file]);
      files.set(file, String(text));
      if (options?.mode) modes.set(file, options.mode);
    },
    async rename(from, to) {
      ops.push(['rename', from, to]);
      if (!files.has(from)) throw missing(from);
      files.set(to, files.get(from));
      files.delete(from);
      if (modes.has(from)) { modes.set(to, modes.get(from)); modes.delete(from); }
    },
    async rm(file) { ops.push(['rm', file]); files.delete(file); },
    async chmod(file, mode) { ops.push(['chmod', file, mode]); modes.set(file, mode); },
    async readFile(file) {
      if (!files.has(file)) throw missing(file);
      return files.get(file);
    },
  };
}

function recordingExecFile(failWith = null) {
  const calls = [];
  const execFile = async (file, args, options) => {
    calls.push({ file, args, options });
    if (failWith) throw failWith;
    return { stdout: '', stderr: '' };
  };
  return { calls, execFile };
}

const windowsPaths = {
  userDataRoot: 'C:\\Fake\\AppData\\Roaming\\Insta Toolbox',
  homedir: 'C:\\Fake',
  executablePath: 'C:\\Program Files\\Insta Toolbox 100%\\Insta Toolbox.exe',
  hostScriptPath: 'C:\\Program Files\\Insta Toolbox 100%\\resources\\app.asar.unpacked\\desktop\\native-host.mjs',
  systemRoot: 'C:\\Windows',
};

const macPaths = {
  userDataRoot: '/var/fake-home/Library/Application Support/Insta Toolbox',
  homedir: '/var/fake-home',
  executablePath: "/Applications/Insta Toolbox's.app/Contents/MacOS/Insta Toolbox",
  hostScriptPath: '/Applications/Insta Toolbox.app/Contents/Resources/app.asar.unpacked/desktop/native-host.mjs',
};

test('the host manifest names the host, its launcher, stdio and the allowed extension origins', () => {
  const manifest = buildHostManifest({ launcherPath: 'C:\\Data\\native-host\\insta-toolbox-watch-host.cmd', extensionIds: [ID, OTHER_ID, ID.toUpperCase()] });
  assert.deepEqual(manifest, {
    name: 'com.insta_toolbox.watch',
    description: 'Insta Toolbox Watch desktop mirror',
    path: 'C:\\Data\\native-host\\insta-toolbox-watch-host.cmd',
    type: 'stdio',
    allowed_origins: [`chrome-extension://${ID}/`, `chrome-extension://${OTHER_ID}/`],
  });
  assert.equal(HOST_NAME, manifest.name);
  for (const origin of manifest.allowed_origins) assert.match(origin, /^chrome-extension:\/\/[a-p]{32}\/$/);
});

test('extension IDs must look like Chrome extension IDs', () => {
  assert.deepEqual(normalizeExtensionIds(` ${ID} `), [ID]);
  for (const bad of ['', 'abc', `${ID}q`, 'zbcdefghijklmnopabcdefghijklmnop', `${ID}/../x`, '*']) {
    assert.throws(() => normalizeExtensionIds([bad]));
  }
  assert.throws(() => normalizeExtensionIds([]));
  assert.throws(() => buildHostManifest({ launcherPath: 'relative.cmd', extensionIds: [ID] }));
});

test('the Windows registry value is written with an argument list for HKCU', () => {
  assert.equal(WINDOWS_REGISTRY_KEY, 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.insta_toolbox.watch');
  assert.deepEqual(registryAddArgs('C:\\Data\\native-host\\com.insta_toolbox.watch.json'), [
    'add', WINDOWS_REGISTRY_KEY, '/ve', '/t', 'REG_SZ', '/d', 'C:\\Data\\native-host\\com.insta_toolbox.watch.json', '/f',
  ]);
  assert.deepEqual(registryDeleteArgs(), ['delete', WINDOWS_REGISTRY_KEY, '/f']);
  assert.equal(regExePath('C:\\Windows'), 'C:\\Windows\\System32\\reg.exe');
  assert.throws(() => registryAddArgs('relative.json'));
});

test('the Windows launcher sets ELECTRON_RUN_AS_NODE and quotes both paths for cmd', () => {
  const script = windowsLauncherScript({ executablePath: windowsPaths.executablePath, scriptPath: windowsPaths.hostScriptPath });
  assert.equal(script, [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'set "ELECTRON_RUN_AS_NODE=1"',
    '"C:\\Program Files\\Insta Toolbox 100%%\\Insta Toolbox.exe" "C:\\Program Files\\Insta Toolbox 100%%\\resources\\app.asar.unpacked\\desktop\\native-host.mjs"',
    '',
  ].join('\r\n'));
  assert.doesNotMatch(script, /%\*/, 'arguments from Chrome are not forwarded');
  assert.throws(() => windowsLauncherScript({ executablePath: 'C:\\a"b\\x.exe', scriptPath: windowsPaths.hostScriptPath }));
  assert.throws(() => windowsLauncherScript({ executablePath: 'C:\\a\r\nb\\x.exe', scriptPath: windowsPaths.hostScriptPath }));
  assert.throws(() => windowsLauncherScript({ executablePath: 'x.exe', scriptPath: windowsPaths.hostScriptPath }));
});

test('the macOS launcher quotes paths for sh and execs the app as Node', () => {
  const script = posixLauncherScript({ executablePath: macPaths.executablePath, scriptPath: macPaths.hostScriptPath });
  assert.equal(script, [
    '#!/bin/sh',
    'ELECTRON_RUN_AS_NODE=1',
    'export ELECTRON_RUN_AS_NODE',
    "exec '/Applications/Insta Toolbox'\\''s.app/Contents/MacOS/Insta Toolbox' '/Applications/Insta Toolbox.app/Contents/Resources/app.asar.unpacked/desktop/native-host.mjs'",
    '',
  ].join('\n'));
  assert.throws(() => posixLauncherScript({ executablePath: '/a\nb', scriptPath: macPaths.hostScriptPath }));
});

test('registering on Windows writes the launcher and manifest, then the registry value through reg.exe', async () => {
  const fs = memoryFs();
  const exec = recordingExecFile();
  const result = await registerNativeHost({ platform: 'win32', fs, execFile: exec.execFile, paths: windowsPaths, extensionIds: [ID] });
  const layout = nativeHostLayout({ platform: 'win32', ...windowsPaths });
  assert.equal(result.manifestPath, 'C:\\Fake\\AppData\\Roaming\\Insta Toolbox\\native-host\\com.insta_toolbox.watch.json');
  assert.equal(result.launcherPath, 'C:\\Fake\\AppData\\Roaming\\Insta Toolbox\\native-host\\insta-toolbox-watch-host.cmd');
  assert.deepEqual(result.allowedOrigins, [`chrome-extension://${ID}/`]);
  const manifest = JSON.parse(fs.files.get(layout.manifestPath));
  assert.equal(manifest.path, layout.launcherPath);
  assert.equal(manifest.type, 'stdio');
  assert.match(fs.files.get(layout.launcherPath), /ELECTRON_RUN_AS_NODE=1/);
  assert.deepEqual(exec.calls, [{
    file: 'C:\\Windows\\System32\\reg.exe',
    args: registryAddArgs(layout.manifestPath),
    options: { windowsHide: true },
  }]);
  assert.equal(typeof exec.calls[0].args, 'object', 'an argument list, never a shell string');
  // Files were written to a temporary name and renamed into place.
  assert.ok(fs.ops.some(([op, from, to]) => op === 'rename' && from.endsWith('.tmp') && to === layout.manifestPath));
  assert.equal([...fs.files.keys()].filter((file) => file.endsWith('.tmp')).length, 0);

  const plan = planNativeHost({ platform: 'win32', ...windowsPaths, extensionIds: [ID] });
  assert.deepEqual(await inspectNativeHost({ fs, plan }), { registered: true, extensionIds: [ID], current: true });
  const moved = planNativeHost({ platform: 'win32', ...windowsPaths, executablePath: 'C:\\New\\Insta Toolbox.exe', extensionIds: [ID] });
  assert.equal((await inspectNativeHost({ fs, plan: moved })).current, false);
});

test('unregistering on Windows deletes the registry value and the files, even when the value is already gone', async () => {
  const fs = memoryFs();
  await registerNativeHost({ platform: 'win32', fs, execFile: recordingExecFile().execFile, paths: windowsPaths, extensionIds: [ID] });
  const gone = recordingExecFile(Object.assign(new Error('ERROR: The system was unable to find the specified registry key or value.'), { code: 1 }));
  await unregisterNativeHost({ platform: 'win32', fs, execFile: gone.execFile, paths: windowsPaths });
  assert.deepEqual(gone.calls[0].args, ['delete', WINDOWS_REGISTRY_KEY, '/f']);
  assert.equal(fs.files.size, 0);
  const denied = recordingExecFile(Object.assign(new Error('Access is denied.'), { code: 5 }));
  await assert.rejects(unregisterNativeHost({ platform: 'win32', fs, execFile: denied.execFile, paths: windowsPaths }), /Access is denied/);
});

test('registering on macOS writes the manifest into Chrome\'s NativeMessagingHosts folder and never runs a command', async () => {
  const fs = memoryFs();
  const exec = recordingExecFile();
  const result = await registerNativeHost({ platform: 'darwin', fs, execFile: exec.execFile, paths: macPaths, extensionIds: [ID] });
  assert.equal(result.manifestPath, '/var/fake-home/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.insta_toolbox.watch.json');
  assert.equal(result.launcherPath, '/var/fake-home/Library/Application Support/Insta Toolbox/native-host/insta-toolbox-watch-host.sh');
  assert.equal(result.registryKey, null);
  assert.equal(fs.modes.get(result.launcherPath), 0o755);
  assert.deepEqual(exec.calls, []);
  await unregisterNativeHost({ platform: 'darwin', fs, execFile: exec.execFile, paths: macPaths });
  assert.equal(fs.files.size, 0);
  assert.deepEqual(exec.calls, []);
});
