import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createJsonKv } from '../desktop/json-kv.mjs';
import { MEDIA_INDEX_KEY, createMediaKeeper, isMediaUrl, mediaKey } from '../desktop/watch-media.mjs';
import { createWatchStore } from '../extension/watch/store.js';

const DAY = 24 * 60 * 60_000;
const NOW = 1_764_600_000_000;
const PHOTO = 'https://scontent.cdninstagram.com/v/photo.jpg';

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'insta-toolbox-watch-media-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function answer(type, bytes = Buffer.from('fake-image')) {
  return { ok: true, headers: { get: (name) => (name === 'content-type' ? type : null) }, arrayBuffer: async () => bytes };
}

// nativeImage stand-in: reports a size, resizes and encodes to a marker.
const fakeNativeImage = {
  createFromBuffer: (bytes) => ({
    isEmpty: () => bytes.length === 0,
    getSize: () => ({ width: 1080, height: 720 }),
    resize: (size) => ({ toJPEG: () => Buffer.from(`thumb ${size.width}x${size.height}`) }),
    toJPEG: () => Buffer.from('full'),
  }),
};

async function setup(t, { keep = 'thumbnail', messages, fetchImpl } = {}) {
  const dir = await tempDir(t);
  let clock = NOW;
  const now = () => clock;
  const store = createWatchStore({ kv: createJsonKv({ dir: path.join(dir, 'store') }), namespace: 'desktop', now });
  await store.transact(['meta', 'dm'], ({ meta, dm }) => {
    meta.settings.keep = keep;
    dm.threads = { 1: { isGroup: false, users: [], messages } };
  });
  const fetched = [];
  const keeper = createMediaKeeper({
    kv: createJsonKv({ dir: path.join(dir, 'media') }),
    store,
    nativeImage: fakeNativeImage,
    now,
    fetchImpl: fetchImpl || (async (url, init) => { fetched.push([url, init]); return answer('image/jpeg'); }),
  });
  return { dir, store, keeper, fetched, setClock: (value) => { clock = value; } };
}

test('a thumbnail is kept while the photo is still served, once per message', async (t) => {
  const { store, keeper, fetched, dir } = await setup(t, { messages: {
    m1: { ts: 1, media: [PHOTO] },
    m2: { ts: 2, media: ['https://evil.example/photo.jpg'] },
    m3: { ts: 3, text: 'no media' },
  } });
  assert.equal(await keeper.keepPending(), 1);
  assert.deepEqual(fetched, [[PHOTO, { credentials: 'omit', cache: 'no-store' }]], 'only Instagram media hosts are fetched');
  const kept = await keeper.read('m1');
  assert.equal(kept.type, 'image/jpeg');
  assert.equal(kept.dataUrl, `data:image/jpeg;base64,${Buffer.from('thumb 320x213').toString('base64')}`);
  const messages = (await store.read('dm')).threads[1].messages;
  assert.equal(messages.m1.keptAt, NOW);
  assert.equal(messages.m2.keepFailedAt, NOW);
  assert.equal(messages.m3.keptAt, undefined);
  assert.equal(await keeper.keepPending(), 0, 'nothing is fetched twice');
  assert.equal(fetched.length, 1);
  const files = await readdir(path.join(dir, 'media'));
  assert.ok(files.includes(`${mediaKey('m1').replaceAll(':', '.')}.json`), 'one file per message, named by a hash');
  assert.equal(await keeper.read('missing'), null);
  assert.equal(await keeper.read({ toString: () => 'm1' }), null);
});

test('full copies keep the photo up to the size limit, and never videos', async (t) => {
  const answers = { [PHOTO]: answer('image/png', Buffer.from('png-bytes')), 'https://video.fbcdn.net/v.mp4': answer('video/mp4') };
  const { keeper } = await setup(t, {
    keep: 'media',
    messages: { p: { ts: 1, media: [PHOTO] }, v: { ts: 2, media: ['https://video.fbcdn.net/v.mp4'] } },
    fetchImpl: async (url) => answers[url],
  });
  assert.equal(await keeper.keepPending(), 1);
  assert.equal((await keeper.read('p')).dataUrl, `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`);
  assert.equal(await keeper.read('v'), null);
});

test('text and record modes keep no media, and failures are best effort', async (t) => {
  const text = await setup(t, { keep: 'text', messages: { m1: { ts: 1, media: [PHOTO] } } });
  assert.equal(await text.keeper.keepPending(), 0);
  assert.equal(text.fetched.length, 0);
  const broken = await setup(t, { messages: { m1: { ts: 1, media: [PHOTO] } }, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(await broken.keeper.keepPending(), 0);
  assert.equal((await broken.store.read('dm')).threads[1].messages.m1.keepFailedAt, NOW);
  assert.equal(isMediaUrl('https://scontent-lhr8-1.cdninstagram.com/x.jpg'), true);
  assert.equal(isMediaUrl('http://scontent.cdninstagram.com/x.jpg'), false);
  assert.equal(isMediaUrl('https://cdninstagram.com.evil.example/x.jpg'), false);
  assert.equal(isMediaUrl('https://scontent.cdninstagram.com:8443/x.jpg'), false);
});

test('retention drops old copies, and clearing removes them all', async (t) => {
  const { keeper, setClock } = await setup(t, { messages: { m1: { ts: 1, media: [PHOTO] }, m2: { ts: 2, media: [`${PHOTO}?2`] } } });
  await keeper.keepPending();
  assert.equal(await keeper.prune({ feedDays: null, at: NOW + 400 * DAY }), 0, 'forever keeps them');
  assert.equal(await keeper.prune({ feedDays: 30, at: NOW + 10 * DAY }), 0);
  setClock(NOW + 40 * DAY);
  assert.equal(await keeper.prune({ feedDays: 30 }), 2);
  assert.equal(await keeper.read('m1'), null);
  assert.equal(await keeper.prune({ feedDays: 30 }), 0);

  const again = await setup(t, { messages: { m1: { ts: 1, media: [PHOTO] } } });
  await again.keeper.keepPending();
  assert.ok(await again.keeper.read('m1'));
  await again.keeper.clear();
  assert.equal(await again.keeper.read('m1'), null);
  assert.deepEqual(await readdir(path.join(again.dir, 'media')), []);
  assert.equal(MEDIA_INDEX_KEY, 'watch5:desktop:media-index');
});
