// The Watch desktop mirror: what the Chrome extension sends the native host,
// how the host keeps it, and how the Watch history window reads it back.
//
// Files in the mirror folder:
//   events.jsonl    one change per line, newest last, at most 50,000 lines
//   events.1.jsonl  the previous events.jsonl, kept when it rotates
//   status.json     the extension's latest Watch status line
//
// Every message is checked field by field and copied into a fresh object, so
// nothing unexpected reaches the disk or the history page. Messages are data
// only: nothing in them is ever run, opened or used as a path.

import * as nodeFs from 'node:fs/promises';
import path from 'node:path';

import { readJsonFile, writeJsonAtomic } from './json-kv.mjs';

export const EVENTS_FILE = 'events.jsonl';
export const ARCHIVE_FILE = 'events.1.jsonl';
export const STATUS_FILE = 'status.json';
export const MAX_EVENT_LINES = 50_000;
export const MAX_EVENTS_PER_MESSAGE = 1_000;
export const MAX_READ_BYTES = 32 * 1024 * 1024;
export const MESSAGE_TYPES = Object.freeze(['hello', 'events', 'status']);

const EVENT_STATUSES = new Set(['confirmed', 'maybe', 'dropped']);
const LISTS = new Set(['followers', 'following']);
const WORD = /^[a-z][a-z0-9-]{0,39}$/;
const EVENT_ID = /^[A-Za-z0-9:_.-]{1,160}$/;
const NUMERIC_ID = /^\d{1,40}$/;
const USERNAME = /^[A-Za-z0-9._]{1,30}$/;
const VERSION = /^[0-9A-Za-z.+-]{0,40}$/;
const MAX_TIME = 8_640_000_000_000_000;

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

// Printable text only, trimmed to `max` characters.
function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x08\x0B-\x1F\x7F]/g, ' ').slice(0, max);
}

function cleanTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < MAX_TIME ? Math.round(value) : null;
}

const cleanNumericId = (value) => {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === 'string' && NUMERIC_ID.test(text) ? text : '';
};
const cleanUsername = (value) => (typeof value === 'string' && USERNAME.test(value) ? value : '');
const cleanWord = (value) => (typeof value === 'string' && WORD.test(value) ? value : '');

function cleanAccount(value) {
  if (!isPlainObject(value)) return null;
  const account = { id: cleanNumericId(value.id), username: cleanUsername(value.username) };
  const previous = cleanUsername(value.previousUsername);
  if (previous) account.previousUsername = previous;
  return account;
}

function cleanSubject(value) {
  if (!isPlainObject(value)) return null;
  return { id: cleanNumericId(value.id), username: cleanUsername(value.username), isOwner: value.isOwner === true };
}

// One change from the extension's feed. Returns null when a required field
// is missing or malformed; optional fields that are malformed are dropped.
export function validateEvent(raw) {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'string' && EVENT_ID.test(raw.id) ? raw.id : '';
  const at = cleanTime(raw.at);
  const type = cleanWord(raw.type);
  const status = EVENT_STATUSES.has(raw.status) ? raw.status : '';
  if (!id || !at || !type || !status) return null;
  const event = {
    id,
    at,
    type,
    change: cleanWord(raw.change),
    status,
    text: cleanText(raw.text, 500),
  };
  const account = cleanAccount(raw.account);
  if (account) event.account = account;
  const subject = cleanSubject(raw.subject);
  if (subject) event.subject = subject;
  if (LISTS.has(raw.list)) event.list = raw.list;
  const classification = cleanWord(raw.classification);
  if (classification) event.classification = classification;
  if (typeof raw.fromYou === 'boolean') event.fromYou = raw.fromYou;
  if (raw.imported === true) event.imported = true;
  for (const field of ['since', 'confirmedAt', 'maybeAt', 'droppedAt']) {
    const value = cleanTime(raw[field]);
    if (value) event[field] = value;
  }
  if (isPlainObject(raw.message)) {
    event.message = {
      id: typeof raw.message.id === 'string' ? cleanText(raw.message.id, 100) : cleanNumericId(raw.message.id),
      ts: cleanTime(raw.message.ts),
      contentType: cleanWord(raw.message.contentType),
      text: typeof raw.message.text === 'string' ? cleanText(raw.message.text, 4_000) : null,
    };
  }
  if (isPlainObject(raw.thread)) {
    event.thread = { fbid: cleanNumericId(raw.thread.fbid), isGroup: raw.thread.isGroup === true };
  }
  if (isPlainObject(raw.story)) {
    const mediaId = typeof raw.story.mediaId === 'string' && /^[0-9_]{1,64}$/.test(raw.story.mediaId) ? raw.story.mediaId : '';
    event.story = { mediaId, takenAt: cleanTime(raw.story.takenAt) };
  }
  if (isPlainObject(raw.posts) && Number.isSafeInteger(raw.posts.before) && Number.isSafeInteger(raw.posts.after)) {
    event.posts = { before: raw.posts.before, after: raw.posts.after };
  }
  return event;
}

export function validateStatus(rawStatus, rawText) {
  if (!isPlainObject(rawStatus)) return null;
  const state = cleanWord(rawStatus.state);
  if (!state) return null;
  return {
    state,
    detail: cleanText(rawStatus.detail, 300),
    wakeAt: cleanTime(rawStatus.wakeAt),
    at: cleanTime(rawStatus.at),
    text: cleanText(rawText, 500),
  };
}

// The whole message from the extension. { ok, message } or { ok: false, error }.
export function validateMessage(raw) {
  if (!isPlainObject(raw)) return { ok: false, error: 'not-an-object' };
  if (!MESSAGE_TYPES.includes(raw.type)) return { ok: false, error: 'unknown-type' };
  if (raw.type === 'hello') {
    const version = raw.version === undefined ? '' : raw.version;
    if (typeof version !== 'string' || !VERSION.test(version)) return { ok: false, error: 'invalid-version' };
    return { ok: true, message: { type: 'hello', version } };
  }
  if (raw.type === 'status') {
    const status = validateStatus(raw.status, raw.text);
    if (!status) return { ok: false, error: 'invalid-status' };
    return { ok: true, message: { type: 'status', status } };
  }
  if (!Array.isArray(raw.events)) return { ok: false, error: 'events-not-a-list' };
  if (raw.events.length > MAX_EVENTS_PER_MESSAGE) return { ok: false, error: 'too-many-events' };
  const events = [];
  let rejected = 0;
  for (const candidate of raw.events) {
    const event = validateEvent(candidate);
    if (event) events.push(event);
    else rejected += 1;
  }
  return { ok: true, message: { type: 'events', events, rejected } };
}

// The same change can arrive twice (a retry, a re-sent batch): those repeats
// are dropped by id. A maybe that is later confirmed or dropped comes back
// with the same id and a new status; that is news, so it is kept as a new
// line and readers show the latest line for each id.
export const eventKey = (event) => `${event.id}|${event.status}|${event.classification || ''}`;

function linesOf(text) {
  return text.split('\n').filter((line) => line.trim());
}

function keyOfLine(line) {
  try {
    const event = validateEvent(JSON.parse(line));
    return event ? eventKey(event) : null;
  } catch {
    return null;
  }
}

async function readText(fs, file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

async function sizeOf(fs, file) {
  try {
    return (await fs.stat(file)).size;
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
}

// Used by the native host: appends events, rotates, writes the status.
export function createMirrorWriter({ dir, fs = nodeFs, now = Date.now, maxLines = MAX_EVENT_LINES } = {}) {
  if (!dir) throw new TypeError('createMirrorWriter needs a directory');
  if (!Number.isSafeInteger(maxLines) || maxLines < 1) throw new TypeError('maxLines must be a positive integer');
  const activeFile = path.join(dir, EVENTS_FILE);
  const archiveFile = path.join(dir, ARCHIVE_FILE);
  const statusFile = path.join(dir, STATUS_FILE);
  let state = null;
  let queue = Promise.resolve();
  let extensionVersion = '';

  const serial = (task) => {
    const run = queue.then(task);
    queue = run.catch(() => {});
    return run;
  };

  async function load() {
    await fs.mkdir(dir, { recursive: true });
    const [active, archive] = await Promise.all([readText(fs, activeFile), readText(fs, archiveFile)]);
    const activeLines = linesOf(active);
    state = {
      activeKeys: new Set(activeLines.map(keyOfLine).filter(Boolean)),
      archiveKeys: new Set(linesOf(archive).map(keyOfLine).filter(Boolean)),
      lines: activeLines.length,
      size: Buffer.byteLength(active),
    };
  }

  async function ensureCurrent() {
    // Another host process (a second Chrome profile) may have written since.
    if (!state || await sizeOf(fs, activeFile) !== state.size) await load();
  }

  async function rotate() {
    try {
      await fs.rename(activeFile, archiveFile);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    state.archiveKeys = state.activeKeys;
    state.activeKeys = new Set();
    state.lines = 0;
    state.size = 0;
  }

  function appendEvents(events) {
    return serial(async () => {
      await ensureCurrent();
      const fresh = [];
      const batch = new Set();
      for (const event of events) {
        const key = eventKey(event);
        if (batch.has(key) || state.activeKeys.has(key) || state.archiveKeys.has(key)) continue;
        batch.add(key);
        fresh.push(event);
      }
      let offset = 0;
      while (offset < fresh.length) {
        if (state.lines >= maxLines) await rotate();
        const take = fresh.slice(offset, offset + (maxLines - state.lines));
        const mirroredAt = now();
        const text = take.map((event) => `${JSON.stringify({ ...event, mirroredAt })}\n`).join('');
        await fs.appendFile(activeFile, text, 'utf8');
        for (const event of take) state.activeKeys.add(eventKey(event));
        state.lines += take.length;
        state.size += Buffer.byteLength(text);
        offset += take.length;
      }
      return { appended: fresh.length, duplicates: events.length - fresh.length };
    });
  }

  // `status` is the output of validateStatus (state, detail, wakeAt, at, text).
  function writeStatus(status) {
    return serial(async () => {
      await writeJsonAtomic(statusFile, { ...status, extensionVersion, updatedAt: now() }, { fs });
    });
  }

  function noteHello(version) {
    extensionVersion = version;
    return serial(async () => {
      const saved = await readJsonFile(statusFile, { fs, now });
      const previous = saved && typeof saved === 'object' ? validateStatus(saved, saved.text) : null;
      await writeJsonAtomic(statusFile, {
        ...(previous || { state: 'connected', detail: '', wakeAt: null, at: null, text: '' }),
        extensionVersion: version,
        connectedAt: now(),
        updatedAt: now(),
      }, { fs });
    });
  }

  return Object.freeze({ appendEvents, writeStatus, noteHello, files: { activeFile, archiveFile, statusFile } });
}

// Reads at most `maxBytes` from the end of a file, starting at a line.
async function readTail(fs, file, maxBytes) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') return { text: '', size: 0, mtimeMs: 0, clipped: false };
    throw error;
  }
  try {
    const info = await handle.stat();
    const start = Math.max(0, info.size - maxBytes);
    const length = info.size - start;
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, start + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    let text = buffer.subarray(0, read).toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return { text, size: info.size, mtimeMs: info.mtimeMs, clipped: start > 0 };
  } finally {
    await handle.close();
  }
}

function searchText(event) {
  return [
    event.text, event.type, event.change, event.list, event.classification,
    event.account?.username, event.account?.previousUsername, event.subject?.username, event.message?.text,
  ].filter(Boolean).join(' ').toLowerCase();
}

export function matchesQuery(event, query) {
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  if (!terms.length) return true;
  const haystack = searchText(event);
  return terms.every((term) => haystack.includes(term.replace(/^@/, '')));
}

// Newest first; one entry per id (its latest line).
export function collapseEvents(lines) {
  const byId = new Map();
  for (const line of lines) {
    let event;
    try { event = validateEvent(JSON.parse(line)); } catch { event = null; }
    if (!event) continue;
    if (byId.has(event.id)) byId.delete(event.id);
    byId.set(event.id, event);
  }
  return [...byId.values()].sort((a, b) => (b.at - a.at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

// Used by the main process for the Watch history window. Parses only when
// the files changed since the last read.
export function createMirrorReader({ dir, fs = nodeFs, maxBytes = MAX_READ_BYTES } = {}) {
  if (!dir) throw new TypeError('createMirrorReader needs a directory');
  let cache = null;

  async function load() {
    const [archive, active] = await Promise.all([
      readTail(fs, path.join(dir, ARCHIVE_FILE), maxBytes),
      readTail(fs, path.join(dir, EVENTS_FILE), maxBytes),
    ]);
    const stamp = `${archive.size}:${archive.mtimeMs}:${active.size}:${active.mtimeMs}`;
    if (cache?.stamp !== stamp) {
      cache = {
        stamp,
        events: collapseEvents([...linesOf(archive.text), ...linesOf(active.text)]),
        clipped: archive.clipped || active.clipped,
      };
    }
    return cache;
  }

  async function readStatus() {
    const saved = await readJsonFile(path.join(dir, STATUS_FILE), { fs });
    if (!saved || typeof saved !== 'object') return null;
    const status = validateStatus(saved, saved.text);
    if (!status) return null;
    return {
      ...status,
      updatedAt: cleanTime(saved.updatedAt),
      connectedAt: cleanTime(saved.connectedAt),
      extensionVersion: typeof saved.extensionVersion === 'string' && VERSION.test(saved.extensionVersion) ? saved.extensionVersion : '',
    };
  }

  return Object.freeze({
    async read({ query = '', limit = 2_000 } = {}) {
      const { events, clipped } = await load();
      const matched = query ? events.filter((event) => matchesQuery(event, query)) : events;
      const cap = Math.max(1, Math.min(Number(limit) || 2_000, 5_000));
      return {
        events: matched.slice(0, cap),
        total: events.length,
        matched: matched.length,
        clipped,
        status: await readStatus(),
      };
    },
  });
}
