import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  MAX_MESSAGE_BYTES, NativeMessageError, createMessageDecoder, encodeMessage,
} from '../desktop/native-messaging.mjs';
import { runNativeHost } from '../desktop/native-host.mjs';
import {
  ARCHIVE_FILE, EVENTS_FILE, STATUS_FILE, collapseEvents, createMirrorReader, createMirrorWriter,
  matchesQuery, validateEvent, validateMessage,
} from '../desktop/watch-mirror.mjs';
import { resolveMirrorDirectory } from '../desktop/watch-paths.mjs';

const hostScript = fileURLToPath(new URL('../desktop/native-host.mjs', import.meta.url));

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'insta-toolbox-watch-mirror-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function decodeAll(buffer) {
  const messages = [];
  const errors = [];
  const decoder = createMessageDecoder({ onMessage: (value) => messages.push(value), onError: (error) => errors.push(error.code) });
  decoder.push(buffer);
  return { messages, errors, pending: decoder.pending() };
}

const sampleEvent = (overrides = {}) => ({
  id: 'removed-1764600000000-1-123456',
  at: 1_764_600_000_000,
  type: 'follow',
  change: 'removed',
  status: 'maybe',
  text: 'Maybe: @sam unfollowed you',
  account: { id: '1234567', username: 'sam' },
  subject: { id: '42', username: 'me', isOwner: true },
  list: 'followers',
  seen: false,
  ...overrides,
});

// --- Framing ---

test('native messaging frames are a little-endian length then UTF-8 JSON', () => {
  const frame = encodeMessage({ type: 'ack', received: 2, note: 'café' });
  const body = Buffer.from(JSON.stringify({ type: 'ack', received: 2, note: 'café' }), 'utf8');
  assert.equal(frame.readUInt32LE(0), body.length);
  assert.deepEqual(frame.subarray(4), body);
  assert.deepEqual(decodeAll(frame).messages, [{ type: 'ack', received: 2, note: 'café' }]);
});

test('native messaging refuses to encode a message over 1 MB', () => {
  assert.equal(MAX_MESSAGE_BYTES, 1024 * 1024);
  assert.throws(() => encodeMessage({ text: 'x'.repeat(MAX_MESSAGE_BYTES) }), (error) => error instanceof NativeMessageError && error.code === 'too-large');
  assert.ok(encodeMessage({ text: 'x'.repeat(MAX_MESSAGE_BYTES - 20) }).length <= MAX_MESSAGE_BYTES + 4);
});

test('native messaging decodes messages split across chunks at every byte', () => {
  const stream = Buffer.concat([encodeMessage({ type: 'hello', version: '5.0.0' }), encodeMessage({ type: 'status', status: { state: 'watching' } })]);
  for (let cut = 1; cut < stream.length; cut += 1) {
    const messages = [];
    const decoder = createMessageDecoder({ onMessage: (value) => messages.push(value) });
    decoder.push(stream.subarray(0, cut));
    decoder.push(stream.subarray(cut));
    assert.equal(messages.length, 2, `cut at ${cut}`);
    assert.equal(decoder.pending(), 0);
  }
  // One byte at a time, including through the length header.
  const messages = [];
  const decoder = createMessageDecoder({ onMessage: (value) => messages.push(value) });
  for (const byte of stream) decoder.push(Buffer.of(byte));
  assert.deepEqual(messages.map((message) => message.type), ['hello', 'status']);
});

test('native messaging skips an oversized incoming message and stays in step', () => {
  const oversized = Buffer.alloc(4);
  oversized.writeUInt32LE(MAX_MESSAGE_BYTES + 1, 0);
  const filler = Buffer.alloc(MAX_MESSAGE_BYTES + 1, 0x61);
  const next = encodeMessage({ type: 'hello', version: '5.0.0' });
  const messages = [];
  const errors = [];
  const decoder = createMessageDecoder({ onMessage: (value) => messages.push(value), onError: (error) => errors.push(error.code) });
  decoder.push(oversized);
  decoder.push(filler.subarray(0, 1000));
  assert.equal(decoder.pending(), MAX_MESSAGE_BYTES + 1 - 1000);
  decoder.push(Buffer.concat([filler.subarray(1000), next]));
  assert.deepEqual(errors, ['too-large']);
  assert.deepEqual(messages, [{ type: 'hello', version: '5.0.0' }]);
});

test('native messaging reports bodies that are not UTF-8 JSON and keeps going', () => {
  const bad = Buffer.from('{not json', 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(bad.length, 0);
  const invalidUtf8 = Buffer.from([0x22, 0xff, 0x22]);
  const header2 = Buffer.alloc(4);
  header2.writeUInt32LE(invalidUtf8.length, 0);
  const result = decodeAll(Buffer.concat([header, bad, header2, invalidUtf8, encodeMessage({ type: 'hello' })]));
  assert.deepEqual(result.errors, ['invalid-json', 'invalid-json']);
  assert.deepEqual(result.messages, [{ type: 'hello' }]);
});

// --- Validation ---

test('message validation accepts the three extension messages and refuses the rest', () => {
  assert.deepEqual(validateMessage({ type: 'hello', version: '5.0.0' }), { ok: true, message: { type: 'hello', version: '5.0.0' } });
  assert.deepEqual(validateMessage({ type: 'hello' }).message, { type: 'hello', version: '' });
  assert.equal(validateMessage({ type: 'hello', version: '5.0.0 && calc' }).ok, false);
  assert.equal(validateMessage(null).ok, false);
  assert.equal(validateMessage([]).ok, false);
  assert.equal(validateMessage('events').ok, false);
  assert.deepEqual(validateMessage({ type: 'run', command: 'calc.exe' }), { ok: false, error: 'unknown-type' });
  assert.deepEqual(validateMessage({ type: 'events', events: 'x' }), { ok: false, error: 'events-not-a-list' });
  assert.deepEqual(validateMessage({ type: 'events', events: Array.from({ length: 1001 }, () => sampleEvent()) }), { ok: false, error: 'too-many-events' });
  assert.deepEqual(validateMessage({ type: 'status', status: { detail: 'x' } }), { ok: false, error: 'invalid-status' });
  const status = validateMessage({ type: 'status', status: { state: 'watching', detail: 'ok', wakeAt: 5, at: 4, extra: 'drop' }, text: 'Watching.' });
  assert.deepEqual(status.message, { type: 'status', status: { state: 'watching', detail: 'ok', wakeAt: 5, at: 4, text: 'Watching.' } });
});

test('event validation keeps known fields, drops unknown ones and refuses broken events', () => {
  const event = validateEvent(sampleEvent({
    message: { id: 'mid.1', ts: 1_764_599_000_000, contentType: 'text', text: 'hi\u0000 there', html: '<b>x</b>' },
    thread: { fbid: '123456789012345678', isGroup: false },
    fromYou: false,
    command: 'rm -rf /',
    path: '../../evil',
    account: { id: '1234567', username: 'sam', avatar: 'https://example.invalid/a.png' },
  }));
  assert.deepEqual(Object.keys(event).sort(), ['account', 'at', 'change', 'fromYou', 'id', 'list', 'message', 'status', 'subject', 'text', 'thread', 'type']);
  assert.deepEqual(event.account, { id: '1234567', username: 'sam' });
  assert.equal(event.message.text, 'hi  there');
  assert.equal('html' in event.message, false);
  for (const broken of [
    sampleEvent({ id: '' }),
    sampleEvent({ id: '../x' }),
    sampleEvent({ at: 'yesterday' }),
    sampleEvent({ at: -1 }),
    sampleEvent({ type: 'Follow<script>' }),
    sampleEvent({ status: 'seen' }),
    'event',
  ]) {
    assert.equal(validateEvent(broken), null);
  }
  const counted = validateMessage({ type: 'events', events: [sampleEvent(), { id: 'x' }, sampleEvent({ id: 'b-1' })] });
  assert.equal(counted.message.events.length, 2);
  assert.equal(counted.message.rejected, 1);
  // Malformed optional fields are dropped, not trusted.
  const cleaned = validateEvent(sampleEvent({ account: { id: 'abc', username: 'Not A Name!' }, list: 'blocked' }));
  assert.deepEqual(cleaned.account, { id: '', username: '' });
  assert.equal('list' in cleaned, false);
});

// --- Mirror storage ---

test('the mirror appends events once by id and keeps a later status change of the same id', async (t) => {
  const dir = await tempDir(t);
  const writer = createMirrorWriter({ dir, now: () => 1_764_600_100_000 });
  const maybe = validateEvent(sampleEvent());
  assert.deepEqual(await writer.appendEvents([maybe, maybe]), { appended: 1, duplicates: 1 });
  assert.deepEqual(await writer.appendEvents([maybe]), { appended: 0, duplicates: 1 });
  const confirmed = { ...maybe, status: 'confirmed', text: '@sam unfollowed you' };
  assert.deepEqual(await writer.appendEvents([confirmed]), { appended: 1, duplicates: 0 });

  // A fresh writer (a new host process) remembers what is on disk.
  const again = createMirrorWriter({ dir });
  assert.deepEqual(await again.appendEvents([maybe, confirmed]), { appended: 0, duplicates: 2 });

  const lines = (await readFile(path.join(dir, EVENTS_FILE), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).mirroredAt, 1_764_600_100_000);
  const history = await createMirrorReader({ dir }).read();
  assert.equal(history.total, 1);
  assert.equal(history.events[0].status, 'confirmed');
});

test('the mirror rotates events.jsonl when it would pass its line limit', async (t) => {
  const dir = await tempDir(t);
  const writer = createMirrorWriter({ dir, maxLines: 3 });
  const event = (n) => validateEvent(sampleEvent({ id: `e-${n}`, at: 1_764_600_000_000 + n, status: 'confirmed' }));
  await writer.appendEvents([event(1), event(2)]);
  await writer.appendEvents([event(3), event(4)]);
  const active = (await readFile(path.join(dir, EVENTS_FILE), 'utf8')).trim().split('\n').map((line) => JSON.parse(line).id);
  const archive = (await readFile(path.join(dir, ARCHIVE_FILE), 'utf8')).trim().split('\n').map((line) => JSON.parse(line).id);
  assert.deepEqual(archive, ['e-1', 'e-2', 'e-3']);
  assert.deepEqual(active, ['e-4']);
  // Events in the kept archive are still known.
  assert.deepEqual(await writer.appendEvents([event(1)]), { appended: 0, duplicates: 1 });
  // A batch larger than the limit still never leaves more than maxLines in a file.
  await writer.appendEvents([5, 6, 7, 8, 9, 10, 11].map(event));
  const lines = (await readFile(path.join(dir, EVENTS_FILE), 'utf8')).trim().split('\n');
  assert.ok(lines.length <= 3);
  const history = await createMirrorReader({ dir }).read();
  assert.equal(history.events[0].id, 'e-11');
});

test('the mirror writes status.json atomically with the extension version', async (t) => {
  const dir = await tempDir(t);
  const writer = createMirrorWriter({ dir, now: () => 1_000 });
  await writer.noteHello('5.0.0');
  await writer.writeStatus({ state: 'watching', detail: '', wakeAt: 2_000, at: 900, text: 'Watching. Next check in 3 min.' });
  const saved = JSON.parse(await readFile(path.join(dir, STATUS_FILE), 'utf8'));
  assert.deepEqual(saved, {
    state: 'watching', detail: '', wakeAt: 2_000, at: 900, text: 'Watching. Next check in 3 min.', extensionVersion: '5.0.0', updatedAt: 1_000,
  });
  const read = await createMirrorReader({ dir }).read();
  assert.equal(read.status.text, 'Watching. Next check in 3 min.');
  assert.equal(read.status.extensionVersion, '5.0.0');
});

test('the history reader collapses by id, sorts newest first, searches and skips damaged lines', async (t) => {
  const dir = await tempDir(t);
  const lines = [
    JSON.stringify(sampleEvent({ id: 'a', at: 10, status: 'maybe', text: 'Maybe: @sam unfollowed you' })),
    '{damaged',
    JSON.stringify({ id: 'evil', at: 30, type: 'follow', status: 'confirmed', text: '<img src=x onerror=alert(1)>', account: { id: '1', username: 'x' } }),
    JSON.stringify(sampleEvent({ id: 'b', at: 20, status: 'confirmed', type: 'dm', change: 'unsent', text: '@kim unsent a message', account: { id: '9', username: 'kim' }, message: { id: 'm', ts: 1, contentType: 'text', text: 'see you at noon' } })),
    JSON.stringify(sampleEvent({ id: 'a', at: 10, status: 'confirmed', text: '@sam unfollowed you' })),
  ];
  await writeFile(path.join(dir, EVENTS_FILE), `${lines.join('\n')}\n`);
  const reader = createMirrorReader({ dir });
  const all = await reader.read();
  assert.deepEqual(all.events.map((event) => event.id), ['evil', 'b', 'a']);
  assert.equal(all.events[2].status, 'confirmed');
  assert.equal(all.events[0].text, '<img src=x onerror=alert(1)>', 'text is data; the page renders it with textContent');
  assert.deepEqual((await reader.read({ query: 'noon' })).events.map((event) => event.id), ['b']);
  assert.deepEqual((await reader.read({ query: '@SAM unfollowed' })).events.map((event) => event.id), ['a']);
  assert.equal((await reader.read({ query: 'nobody' })).matched, 0);
  assert.equal(matchesQuery({ text: 'x' }, ''), true);
  assert.deepEqual(collapseEvents([]), []);
  assert.equal((await reader.read({ limit: 1 })).events.length, 1);
});

// --- The host ---

function hostHarness(t, dir) {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = [];
  const decoder = createMessageDecoder({ onMessage: (value) => replies.push(value) });
  output.on('data', (chunk) => decoder.push(chunk));
  const done = runNativeHost({ input, output, dir, now: () => 5_000, log: () => {} });
  return { input, replies, done };
}

test('the native host stores hello, events and status, acks each, and finishes when stdin closes', async (t) => {
  const dir = await tempDir(t);
  const host = hostHarness(t, dir);
  host.input.write(encodeMessage({ type: 'hello', version: '5.0.0' }));
  const events = encodeMessage({ type: 'events', events: [sampleEvent({ status: 'confirmed' }), sampleEvent({ id: 'second', status: 'confirmed' }), { id: 'broken' }] });
  host.input.write(events.subarray(0, 7));
  host.input.write(events.subarray(7));
  host.input.write(encodeMessage({ type: 'status', status: { state: 'watching', detail: '', wakeAt: null, at: 4_000 }, text: 'Watching.' }));
  host.input.write(encodeMessage({ type: 'exec', command: 'calc.exe' }));
  host.input.end();
  const result = await host.done;
  assert.equal(result.replies, 4);
  assert.deepEqual(host.replies, [
    { type: 'ack', received: 1 },
    { type: 'ack', received: 2, rejected: 1 },
    { type: 'ack', received: 1 },
    { type: 'error', error: 'unknown-type' },
  ]);
  const stored = (await readFile(path.join(dir, EVENTS_FILE), 'utf8')).trim().split('\n');
  assert.equal(stored.length, 2);
  const status = JSON.parse(await readFile(path.join(dir, STATUS_FILE), 'utf8'));
  assert.equal(status.text, 'Watching.');
  assert.equal(status.extensionVersion, '5.0.0');
});

test('the native host answers an oversized message with an error and keeps reading', async (t) => {
  const dir = await tempDir(t);
  const host = hostHarness(t, dir);
  const header = Buffer.alloc(4);
  header.writeUInt32LE(MAX_MESSAGE_BYTES + 10, 0);
  host.input.write(header);
  host.input.write(Buffer.alloc(MAX_MESSAGE_BYTES + 10, 0x20));
  host.input.write(encodeMessage({ type: 'hello', version: '5.0.0' }));
  host.input.end();
  await host.done;
  assert.deepEqual(host.replies, [{ type: 'error', error: 'too-large' }, { type: 'ack', received: 1 }]);
});

test('the native host runs as a script and exits cleanly when stdin closes', async (t) => {
  const dir = await tempDir(t);
  const child = spawn(process.execPath, [hostScript], {
    env: { ...process.env, INSTA_TOOLBOX_WATCH_MIRROR_DIR: dir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const replies = [];
  const decoder = createMessageDecoder({ onMessage: (value) => replies.push(value) });
  child.stdout.on('data', (chunk) => decoder.push(chunk));
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.write(encodeMessage({ type: 'hello', version: '5.0.0' }));
  child.stdin.write(encodeMessage({ type: 'events', events: [sampleEvent({ status: 'confirmed' })] }));
  child.stdin.end();
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 0, stderr);
  assert.equal(decoder.pending(), 0, 'stdout carries only whole frames');
  assert.deepEqual(replies, [{ type: 'ack', received: 1 }, { type: 'ack', received: 1 }]);
  assert.equal((await readFile(path.join(dir, EVENTS_FILE), 'utf8')).trim().split('\n').length, 1);
});

test('the host keeps its data next to the app data and honours the test override', () => {
  assert.equal(
    resolveMirrorDirectory({ platform: 'win32', env: { APPDATA: 'C:\\Roaming' }, homedir: 'C:\\Fake' }),
    'C:\\Roaming\\Insta Toolbox\\watch-mirror',
  );
  assert.equal(
    resolveMirrorDirectory({ platform: 'darwin', env: {}, homedir: '/var/fake-home' }),
    '/var/fake-home/Library/Application Support/Insta Toolbox/watch-mirror',
  );
  assert.equal(
    resolveMirrorDirectory({ platform: 'win32', env: { INSTA_TOOLBOX_WATCH_MIRROR_DIR: path.resolve('mirror-fixture') } }),
    path.resolve('mirror-fixture'),
  );
});

test('the host never runs or opens anything it is sent', async () => {
  const sources = await Promise.all(['native-host.mjs', 'native-messaging.mjs', 'watch-mirror.mjs'].map(
    (name) => readFile(new URL(`../desktop/${name}`, import.meta.url), 'utf8'),
  ));
  for (const source of sources) {
    assert.doesNotMatch(source, /child_process|\beval\s*\(|new Function|import\s*\(/);
    assert.doesNotMatch(source, /console\.log/);
  }
});
