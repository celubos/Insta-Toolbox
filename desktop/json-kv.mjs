// A small async key-value store over JSON files, for the Watch store in the
// main process (and the desktop settings file).
//
// Every write goes to a temporary file in the same folder first and is then
// renamed over the real one, so a crash mid-write leaves either the old or
// the new document, never half of one.

import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import path from 'node:path';

const KEY_PATTERN = /^[A-Za-z0-9:_-]{1,160}$/;
const RENAME_ATTEMPTS = 4;
const RENAME_RETRY_MS = 40;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function fileNameForKey(key) {
  const text = String(key ?? '');
  if (!KEY_PATTERN.test(text)) throw new TypeError(`Invalid JSON store key: ${text.slice(0, 40)}`);
  return `${text.replaceAll(':', '.')}.json`;
}

function temporaryName(target) {
  return `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

// Writes `text` to `target` through a temporary file and a rename. Windows
// can refuse a rename for a moment while another process (a virus scanner,
// the history window's reader) has the target open, so it retries briefly.
export async function writeFileAtomic(target, text, { fs = nodeFs, mode } = {}) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = temporaryName(target);
  try {
    await fs.writeFile(temporary, text, { encoding: 'utf8', flush: true, ...(mode ? { mode } : {}) });
    for (let attempt = 1; ; attempt += 1) {
      try {
        await fs.rename(temporary, target);
        return;
      } catch (error) {
        if (attempt >= RENAME_ATTEMPTS || !RETRYABLE_RENAME_CODES.has(error?.code)) throw error;
        await wait(RENAME_RETRY_MS * attempt);
      }
    }
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export function writeJsonAtomic(target, value, options = {}) {
  return writeFileAtomic(target, `${JSON.stringify(value)}\n`, options);
}

// Reads a JSON file. Missing gives `undefined`. A damaged file is moved
// aside (kept for inspection) and also gives `undefined`.
export async function readJsonFile(target, { fs = nodeFs, now = Date.now } = {}) {
  let text;
  try {
    text = await fs.readFile(target, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    await fs.rename(target, `${target}.damaged-${now()}`).catch(() => {});
    return undefined;
  }
}

export function createJsonKv({ dir, fs = nodeFs, now = Date.now } = {}) {
  if (!dir || typeof dir !== 'string') throw new TypeError('createJsonKv needs a directory');
  const root = path.resolve(dir);
  const fileFor = (key) => path.join(root, fileNameForKey(key));
  // One write at a time per key, in call order.
  const queues = new Map();
  const serial = (key, task) => {
    const previous = queues.get(key) || Promise.resolve();
    const run = previous.then(task, task);
    const settled = run.catch(() => {});
    queues.set(key, settled);
    void settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
    return run;
  };

  return Object.freeze({
    dir: root,
    async get(key) {
      const file = fileFor(key);
      await queues.get(key);
      return readJsonFile(file, { fs, now });
    },
    set(key, value) {
      const file = fileFor(key);
      if (value === undefined) throw new TypeError('JSON store values cannot be undefined');
      const text = `${JSON.stringify(value)}\n`;
      return serial(key, () => writeFileAtomic(file, text, { fs }));
    },
    remove(key) {
      const file = fileFor(key);
      return serial(key, () => fs.rm(file, { force: true }));
    },
  });
}
