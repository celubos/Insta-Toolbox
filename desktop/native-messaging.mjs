// Chrome native messaging framing: each message is a 32-bit length in the
// machine's byte order (little-endian on every platform Insta Toolbox ships
// for), then that many bytes of UTF-8 JSON.
//
// Messages over 1 MB are refused in both directions. An oversized incoming
// message is skipped byte for byte, so the stream stays in step and the next
// message still decodes.

export const MAX_MESSAGE_BYTES = 1024 * 1024;
const HEADER_BYTES = 4;

export class NativeMessageError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'NativeMessageError';
    this.code = code;
  }
}

export function encodeMessage(value, { maxBytes = MAX_MESSAGE_BYTES } = {}) {
  const json = JSON.stringify(value);
  if (typeof json !== 'string') throw new NativeMessageError('not-serializable', 'The message is not JSON.');
  const body = Buffer.from(json, 'utf8');
  if (body.length > maxBytes) throw new NativeMessageError('too-large', `The message is ${body.length} bytes; the limit is ${maxBytes}.`);
  const frame = Buffer.allocUnsafe(HEADER_BYTES + body.length);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, HEADER_BYTES);
  return frame;
}

// Feeds chunks in; calls onMessage(value) per whole message and
// onError(NativeMessageError) per refused one. Chunks may split anywhere,
// including inside the length header.
export function createMessageDecoder({ onMessage, onError = () => {}, maxBytes = MAX_MESSAGE_BYTES } = {}) {
  if (typeof onMessage !== 'function') throw new TypeError('createMessageDecoder needs onMessage');
  let buffered = Buffer.alloc(0);
  let skipping = 0;

  function push(chunk) {
    let data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (skipping) {
      const dropped = Math.min(skipping, data.length);
      skipping -= dropped;
      data = data.subarray(dropped);
      if (!data.length) return;
    }
    buffered = buffered.length ? Buffer.concat([buffered, data]) : data;
    while (buffered.length >= HEADER_BYTES) {
      const length = buffered.readUInt32LE(0);
      if (length > maxBytes) {
        onError(new NativeMessageError('too-large', `An incoming message of ${length} bytes is over the ${maxBytes}-byte limit.`));
        const available = buffered.length - HEADER_BYTES;
        if (available >= length) {
          buffered = buffered.subarray(HEADER_BYTES + length);
          continue;
        }
        skipping = length - available;
        buffered = Buffer.alloc(0);
        return;
      }
      if (buffered.length < HEADER_BYTES + length) return;
      const body = buffered.subarray(HEADER_BYTES, HEADER_BYTES + length);
      buffered = buffered.subarray(HEADER_BYTES + length);
      let value;
      try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
      } catch {
        onError(new NativeMessageError('invalid-json', 'An incoming message was not UTF-8 JSON.'));
        continue;
      }
      onMessage(value);
    }
    // Keep only the unread tail, not the chunk it was cut from.
    if (buffered.length) buffered = Buffer.from(buffered);
  }

  return Object.freeze({
    push,
    // Bytes held for an unfinished message (0 when the stream ended cleanly).
    pending: () => buffered.length + skipping,
  });
}
