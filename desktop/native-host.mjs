// Insta Toolbox Watch native messaging host (com.insta_toolbox.watch).
//
// Chrome starts this when the extension's "desktop mirror" is on. It runs
// under the Insta Toolbox executable with ELECTRON_RUN_AS_NODE=1 (or plain
// node), reads framed JSON from stdin and keeps a copy of the Watch feed in
// the app's data folder for the Watch history window:
//
//   hello   -> remembers the extension version
//   events  -> appends new changes to watch-mirror/events.jsonl
//   status  -> replaces watch-mirror/status.json
//
// Every message is answered with { type: 'ack', received: n } or
// { type: 'error', error }. Messages are only ever stored: nothing they
// contain is run, opened, fetched or used as a path. Only framed replies go
// to stdout; the host exits when Chrome closes stdin.

import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMessageDecoder, encodeMessage } from './native-messaging.mjs';
import { createMirrorWriter, validateMessage } from './watch-mirror.mjs';
import { resolveMirrorDirectory } from './watch-paths.mjs';

export const HOST_NAME = 'com.insta_toolbox.watch';

export function runNativeHost({
  input = process.stdin,
  output = process.stdout,
  dir = resolveMirrorDirectory(),
  fs,
  now,
  maxLines,
  log = (text) => { try { process.stderr.write(`${text}\n`); } catch { /* nowhere to report */ } },
} = {}) {
  const writer = createMirrorWriter({ dir, fs, now, maxLines });
  let work = Promise.resolve();
  let replies = 0;
  let outputOpen = true;
  output.on?.('error', () => { outputOpen = false; });

  const reply = (message) => {
    if (!outputOpen) return;
    try {
      output.write(encodeMessage(message));
      replies += 1;
    } catch (error) {
      log(`Insta Toolbox Watch host could not reply: ${error.message}`);
    }
  };

  async function handle(raw) {
    const verdict = validateMessage(raw);
    if (!verdict.ok) {
      reply({ type: 'error', error: verdict.error });
      return;
    }
    const { message } = verdict;
    if (message.type === 'hello') {
      await writer.noteHello(message.version);
      reply({ type: 'ack', received: 1 });
      return;
    }
    if (message.type === 'status') {
      await writer.writeStatus(message.status);
      reply({ type: 'ack', received: 1 });
      return;
    }
    if (message.events.length) await writer.appendEvents(message.events);
    reply({ type: 'ack', received: message.events.length, ...(message.rejected ? { rejected: message.rejected } : {}) });
  }

  const enqueue = (task) => {
    work = work.then(task).catch((error) => {
      log(`Insta Toolbox Watch host could not save a message: ${error?.message || error}`);
      reply({ type: 'error', error: 'save-failed' });
    });
  };

  const decoder = createMessageDecoder({
    onMessage: (raw) => enqueue(() => handle(raw)),
    onError: (error) => enqueue(() => reply({ type: 'error', error: error.code })),
  });

  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      void work.then(() => resolve({ replies, unfinishedBytes: decoder.pending() }));
    };
    input.on('data', (chunk) => {
      try {
        decoder.push(chunk);
      } catch (error) {
        log(`Insta Toolbox Watch host could not read a message: ${error.message}`);
      }
    });
    input.on('end', finish);
    input.on('close', finish);
    input.on('error', finish);
  });
}

function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const self = fileURLToPath(import.meta.url);
    const target = realpathSync.native(path.resolve(entry));
    return process.platform === 'win32' ? self.toLowerCase() === target.toLowerCase() : self === target;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const done = await runNativeHost();
  if (done.unfinishedBytes) process.stderr.write('Insta Toolbox Watch host: Chrome closed the stream mid-message.\n');
  process.exitCode = 0;
  // Chrome closed stdin, so nothing else will arrive; do not linger.
  setTimeout(() => process.exit(0), 2_000).unref();
}
