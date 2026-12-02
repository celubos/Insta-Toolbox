import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

// The patterns package.json uses: exact files and "folder/**/*".
function shipped(file) {
  return packageJson.build.files.some((pattern) => (pattern.endsWith('/**/*')
    ? file.startsWith(pattern.slice(0, -'**/*'.length))
    : file === pattern));
}

const RELATIVE = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;

// Every file the app loads through a relative import, starting from the
// desktop folder and the dashboard page it opens.
async function reachable() {
  const desktop = (await readdir(path.join(root, 'desktop'))).filter((name) => /\.(mjs|cjs|js)$/.test(name)).map((name) => `desktop/${name}`);
  const queue = [...desktop, 'browser-extension/dashboard.js', 'desktop/watch-history.js'];
  const seen = new Set();
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = await readFile(path.join(root, file), 'utf8');
    for (const match of source.matchAll(RELATIVE)) {
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1])));
    }
  }
  return [...seen].sort();
}

test('the app package includes every module the app imports', async () => {
  const files = await reachable();
  assert.ok(files.includes('extension/watch/engine.js'), 'the walk follows imports out of desktop/');
  const missing = files.filter((file) => !shipped(file));
  assert.deepEqual(missing, [], 'add these to build.files in package.json');
});
