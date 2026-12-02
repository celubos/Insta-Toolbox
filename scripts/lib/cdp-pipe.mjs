// Small Chrome DevTools Protocol client over --remote-debugging-pipe, shared
// by acceptance scripts that drive an installed Google Chrome.
import { stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

export function chromeCandidates() {
  const candidates = [process.env.CHROME_BIN].filter(Boolean);
  if (process.platform === 'win32') {
    for (const root of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
      if (root) candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium');
  }
  return [...new Set(candidates)];
}

export async function findChrome() {
  for (const candidate of chromeCandidates()) {
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Try the next known browser location.
    }
  }
  throw new Error('Google Chrome was not found. Set CHROME_BIN to run target-browser acceptance.');
}

export async function waitFor(check, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}.${lastError ? ` ${lastError.message}` : ''}`);
}

export class PipeCdpClient {
  constructor(readable, writable) {
    this.writable = writable;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.buffer = Buffer.alloc(0);
    readable.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      let boundary = this.buffer.indexOf(0);
      while (boundary !== -1) {
        const frame = this.buffer.subarray(0, boundary).toString('utf8');
        this.buffer = this.buffer.subarray(boundary + 1);
        if (frame) this.receive(JSON.parse(frame));
        boundary = this.buffer.indexOf(0);
      }
    });
    readable.on('error', (error) => this.fail(error));
    readable.on('close', () => this.fail(new Error('Chrome DevTools pipe closed.')));
    writable.on('error', (error) => this.fail(error));
  }

  receive(message) {
    if (message.method) {
      for (const listener of this.listeners) listener(message);
      return;
    }
    if (!message.id || !this.pending.has(message.id)) return;
    const pending = this.pending.get(message.id);
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error.message));
    else pending.resolve(message.result || {});
  }

  onEvent(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  fail(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  send(method, params = {}, timeoutMs = 10_000, sessionId = null) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const message = { id, method, params };
      if (sessionId) message.sessionId = sessionId;
      this.writable.write(`${JSON.stringify(message)}\0`);
    });
  }
}

export async function attachToTarget(browser, targetId) {
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  return {
    sessionId,
    send: (method, params = {}, timeoutMs = 10_000) => browser.send(method, params, timeoutMs, sessionId),
  };
}

export async function evaluate(client, expression, { userGesture = false } = {}) {
  const result = await client.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Chrome evaluation failed.');
  }
  return result.result?.value;
}
