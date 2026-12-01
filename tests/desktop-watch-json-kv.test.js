import test from 'node:test';
import assert from 'node:assert/strict';
import * as realFs from 'node:fs/promises';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createAppSettings, defaultAppSettings, normalizeAppSettings } from '../desktop/app-settings.mjs';
import { createJsonKv, fileNameForKey, writeFileAtomic } from '../desktop/json-kv.mjs';

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'insta-toolbox-json-kv-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Real fs, with chosen calls replaced and every call recorded.
function wrappedFs(overrides = {}) {
  const ops = [];
  const fs = {};
  for (const name of ['mkdir', 'writeFile', 'rename', 'rm', 'readFile', 'stat', 'open', 'appendFile', 'chmod']) {
    fs[name] = async (...args) => {
      ops.push([name, ...args.filter((arg) => typeof arg === 'string')]);
      return (overrides[name] || realFs[name])(...args);
    };
  }
  return { fs, ops };
}

test('json-kv keys map to safe file names', () => {
  assert.equal(fileNameForKey('watch5:desktop:meta'), 'watch5.desktop.meta.json');
  for (const bad of ['', '../meta', 'a/b', 'a\\b', 'meta.json', 'x'.repeat(161), 'C:meta ']) {
    assert.throws(() => fileNameForKey(bad));
  }
});

test('json-kv round-trips values, removes them and reports missing keys as undefined', async (t) => {
  const dir = await tempDir(t);
  const kv = createJsonKv({ dir: path.join(dir, 'watch-desktop') });
  assert.equal(await kv.get('watch5:desktop:meta'), undefined);
  await kv.set('watch5:desktop:meta', { schema: 1, people: [{ id: '1', username: 'sam' }] });
  assert.deepEqual(await kv.get('watch5:desktop:meta'), { schema: 1, people: [{ id: '1', username: 'sam' }] });
  await kv.remove('watch5:desktop:meta');
  assert.equal(await kv.get('watch5:desktop:meta'), undefined);
  assert.throws(() => kv.set('watch5:desktop:meta', undefined));
});

test('json-kv writes a temporary file in the same folder and renames it over the document', async (t) => {
  const dir = await tempDir(t);
  const { fs, ops } = wrappedFs();
  const kv = createJsonKv({ dir, fs });
  await kv.set('watch5:desktop:events', { items: [1, 2, 3] });
  const target = path.join(dir, 'watch5.desktop.events.json');
  const write = ops.find(([op]) => op === 'writeFile');
  const rename = ops.find(([op]) => op === 'rename');
  assert.ok(write[1].startsWith(`${target}.`) && write[1].endsWith('.tmp'));
  assert.equal(path.dirname(write[1]), dir);
  assert.deepEqual(rename.slice(1), [write[1], target]);
  assert.ok(ops.indexOf(write) < ops.indexOf(rename));
  assert.deepEqual(await readdir(dir), ['watch5.desktop.events.json']);
});

test('a failed json-kv write leaves the previous document whole and no temporary file', async (t) => {
  const dir = await tempDir(t);
  const kv = createJsonKv({ dir });
  await kv.set('watch5:desktop:meta', { version: 'old' });
  const broken = wrappedFs({
    rename: async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); },
  });
  const failing = createJsonKv({ dir, fs: broken.fs });
  await assert.rejects(failing.set('watch5:desktop:meta', { version: 'new' }), /disk full/);
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'watch5.desktop.meta.json'), 'utf8')), { version: 'old' });
  assert.deepEqual(await readdir(dir), ['watch5.desktop.meta.json']);
});

test('json-kv retries a rename Windows refuses for a moment', async (t) => {
  const dir = await tempDir(t);
  let refusals = 2;
  const flaky = wrappedFs({
    rename: async (from, to) => {
      if (refusals > 0) {
        refusals -= 1;
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
      return realFs.rename(from, to);
    },
  });
  await writeFileAtomic(path.join(dir, 'doc.json'), '{"ok":true}\n', { fs: flaky.fs });
  assert.equal(flaky.ops.filter(([op]) => op === 'rename').length, 3);
  assert.equal(await readFile(path.join(dir, 'doc.json'), 'utf8'), '{"ok":true}\n');
});

test('json-kv keeps writes to one key in call order', async (t) => {
  const dir = await tempDir(t);
  const kv = createJsonKv({ dir });
  await Promise.all(Array.from({ length: 20 }, (_, index) => kv.set('order', { index })));
  assert.deepEqual(await kv.get('order'), { index: 19 });
});

test('a damaged json-kv document is moved aside and read as missing', async (t) => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, 'watch5.desktop.meta.json'), '{"half":');
  const kv = createJsonKv({ dir, now: () => 1234 });
  assert.equal(await kv.get('watch5:desktop:meta'), undefined);
  assert.deepEqual(await readdir(dir), ['watch5.desktop.meta.json.damaged-1234']);
});

test('desktop settings default to Watch off and open at login off, and save atomically', async (t) => {
  const dir = await tempDir(t);
  assert.deepEqual(defaultAppSettings(), { schema: 1, watchEnabled: false, watchPaused: false, openAtLogin: false, mirrorExtensionIds: [] });
  assert.deepEqual(normalizeAppSettings({ watchEnabled: 'yes', openAtLogin: 1, mirrorExtensionIds: ['bad', 'abcdefghijklmnopabcdefghijklmnop'] }), {
    schema: 1, watchEnabled: false, watchPaused: false, openAtLogin: false, mirrorExtensionIds: ['abcdefghijklmnopabcdefghijklmnop'],
  });
  const settings = createAppSettings({ userDataRoot: dir });
  assert.equal((await settings.read()).openAtLogin, false);
  await settings.update({ openAtLogin: true, unexpected: 'ignored' });
  const saved = JSON.parse(await readFile(path.join(dir, 'desktop-settings.json'), 'utf8'));
  assert.equal(saved.openAtLogin, true);
  assert.equal('unexpected' in saved, false);
  assert.equal((await createAppSettings({ userDataRoot: dir }).read()).openAtLogin, true);
});
