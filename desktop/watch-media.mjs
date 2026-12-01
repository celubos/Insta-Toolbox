// Copies of DM photos and videos, for Watch's "Text plus thumbnail" and
// "Full media copy". While a message's photo is still served, the main
// process fetches it once and keeps a small JPEG preview or the whole file,
// so it survives an unsend. The dashboard asks for a copy with `keptMedia`.
//
// - Only https addresses on Instagram's own media hosts are fetched, with no
//   cookies, and only image answers are kept (the app's pages allow data:
//   images, not data: video).
// - Copies are JSON files (one per message, named by a hash of its ID) in
//   their own folder, with an index so retention can drop old ones.

import { createHash } from 'node:crypto';

export const MEDIA_INDEX_KEY = 'watch5:desktop:media-index';
export const MAX_FULL_BYTES = 15 * 1024 * 1024;
export const THUMB_EDGE = 320;
export const MEDIA_PER_RUN = 10;
const MEDIA_HOST = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/;
const MEDIA_TYPE = /^image\/(?:jpeg|png|webp|gif|heic|heif|avif)$/;
const KEY = /^watch5:desktop:media:[0-9a-f]{64}$/;
const DAY = 24 * 60 * 60_000;

export function isMediaUrl(raw) {
  try {
    const url = new URL(String(raw));
    return url.protocol === 'https:' && MEDIA_HOST.test(url.hostname) && url.port === '' && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function mediaKey(messageId) {
  return `watch5:desktop:media:${createHash('sha256').update(String(messageId)).digest('hex')}`;
}

export function createMediaKeeper({ kv, store, fetchImpl, nativeImage = null, now = Date.now, perRun = MEDIA_PER_RUN }) {
  async function readIndex() {
    const value = await kv.get(MEDIA_INDEX_KEY);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([key, at]) => KEY.test(key) && Number.isFinite(at)));
  }

  async function copyOf(url, keep) {
    if (!isMediaUrl(url)) return null;
    const response = await fetchImpl(url, { credentials: 'omit', cache: 'no-store' });
    if (!response?.ok) return null;
    const type = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!MEDIA_TYPE.test(type)) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (keep === 'thumbnail') {
      if (!nativeImage) return null;
      const image = nativeImage.createFromBuffer(bytes);
      if (image.isEmpty()) return null;
      const { width, height } = image.getSize();
      const scale = Math.min(1, THUMB_EDGE / Math.max(width, height, 1));
      const small = scale < 1
        ? image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good' })
        : image;
      return { type: 'image/jpeg', dataUrl: `data:image/jpeg;base64,${small.toJPEG(80).toString('base64')}` };
    }
    if (bytes.length > MAX_FULL_BYTES) return null;
    return { type, dataUrl: `data:${type};base64,${bytes.toString('base64')}` };
  }

  return Object.freeze({
    // Saves copies for messages that have media and no copy yet (a few per run).
    async keepPending() {
      const meta = await store.read('meta');
      const keep = meta.settings.keep;
      if (keep !== 'thumbnail' && keep !== 'media') return 0;
      const dm = await store.read('dm');
      const pending = [];
      for (const [fbid, thread] of Object.entries(dm.threads || {})) {
        for (const [id, message] of Object.entries(thread.messages || {})) {
          if (message.media?.length && !message.keptAt && !message.keepFailedAt) pending.push({ fbid, id, url: message.media[0] });
        }
      }
      let saved = 0;
      for (const item of pending.slice(0, perRun)) {
        let ok = false;
        try {
          const copy = await copyOf(item.url, keep);
          if (copy) {
            const at = now();
            const key = mediaKey(item.id);
            await kv.set(key, { at, ...copy });
            await kv.set(MEDIA_INDEX_KEY, { ...(await readIndex()), [key]: at });
            ok = true;
            saved += 1;
          }
        } catch { /* a media copy is best effort */ }
        await store.transact(['dm'], ({ dm: draft }) => {
          const message = draft.threads?.[item.fbid]?.messages?.[item.id];
          if (message) message[ok ? 'keptAt' : 'keepFailedAt'] = now();
        });
      }
      return saved;
    },
    async read(messageId) {
      if (typeof messageId !== 'string' || !messageId || messageId.length > 200) return null;
      const value = await kv.get(mediaKey(messageId));
      if (!value || typeof value.dataUrl !== 'string' || !/^data:image\//.test(value.dataUrl)) return null;
      return { at: value.at, type: value.type, dataUrl: value.dataUrl };
    },
    // Drops copies older than the feed's retention ("forever" keeps them).
    async prune({ feedDays, at = now() } = {}) {
      if (!Number.isFinite(feedDays) || feedDays <= 0) return 0;
      const cutoff = at - feedDays * DAY;
      const index = await readIndex();
      const stale = Object.keys(index).filter((key) => index[key] < cutoff);
      for (const key of stale) {
        await kv.remove(key);
        delete index[key];
      }
      if (stale.length) await kv.set(MEDIA_INDEX_KEY, index);
      return stale.length;
    },
    async clear() {
      for (const key of Object.keys(await readIndex())) await kv.remove(key);
      await kv.remove(MEDIA_INDEX_KEY);
    },
  });
}
