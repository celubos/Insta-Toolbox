import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { SUMMARY_KEY, createWatchService, summaryDue, summaryMessage } from '../desktop/watch-service.mjs';

const HOUR = 60 * 60_000;
const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

test('the daily summary is due once the chosen hour has passed since the last one', () => {
  const alerts = { dailySummary: true, summaryHour: 20 };
  assert.equal(summaryDue({ alerts, lastAt: at(1, 19), now: at(1, 20, 1) }), true);
  assert.equal(summaryDue({ alerts, lastAt: at(1, 20, 1), now: at(1, 23) }), false);
  assert.equal(summaryDue({ alerts, lastAt: at(1, 20, 1), now: at(2, 19, 59) }), false);
  assert.equal(summaryDue({ alerts, lastAt: at(1, 20, 1), now: at(2, 20) }), true);
  assert.equal(summaryDue({ alerts, lastAt: at(1, 10), now: at(2, 9) }), true, 'a summary missed while the computer was off goes out late');
  assert.equal(summaryDue({ alerts: { ...alerts, dailySummary: false }, lastAt: at(1, 10), now: at(2, 21) }), false);
  assert.equal(summaryDue({ alerts, lastAt: 0, now: at(2, 21) }), false, 'the first run only starts the clock');
  assert.equal(summaryDue({ alerts: { dailySummary: true, summaryHour: 99 }, lastAt: at(1, 19), now: at(1, 20, 5) }), true, 'a bad hour falls back to 8 pm');

  const now = at(2, 20);
  const items = [
    { at: now - 30 * HOUR, type: 'follow', change: 'added', status: 'confirmed', subject: { isOwner: true }, list: 'followers', account: { username: 'old' } },
    { at: now - HOUR, type: 'follow', change: 'removed', status: 'confirmed', subject: { isOwner: true }, list: 'followers', account: { username: 'sam' } },
    { at: now - HOUR, type: 'follow', change: 'removed', status: 'dropped', subject: { isOwner: true }, list: 'followers', account: { username: 'kim' } },
  ];
  assert.deepEqual(summaryMessage(items, now), { title: 'Watch: 1 change today', body: '@sam unfollowed you' });
  assert.deepEqual(summaryMessage([], now), { title: 'Watch: 0 changes today', body: 'No changes in the last 24 hours.' });
});

test('the service sends the summary after a check, at most once a day', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'insta-toolbox-watch-summary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const shown = [];
  class FakeNotification {
    static isSupported() { return true; }
    constructor(options) { this.options = options; }
    on() {}
    show() { shown.push(this.options); }
  }
  let clock = at(1, 9);
  const values = new Map();
  const kv = {
    get: async (key) => values.get(key),
    set: async (key, value) => { values.set(key, value); },
    remove: async (key) => { values.delete(key); },
  };
  const followUps = [];
  const service = createWatchService({
    session: { fetch: async () => ({ status: 200, url: 'https://www.instagram.com/', headers: { get: () => null }, text: async () => '' }) },
    token: 'c'.repeat(48),
    dataDir: dir,
    kv,
    Notification: FakeNotification,
    now: () => clock,
    timers: { setInterval: () => ({}), clearInterval: () => {}, setTimeout: () => ({}), clearTimeout: () => {} },
    afterTick: async () => { followUps.push(clock); },
    log: () => {},
  });
  service.start();
  await service.run('updateSettings', { patch: { alerts: { dailySummary: true, summaryHour: 20 } } });
  await service.tick();
  assert.equal(values.get(SUMMARY_KEY), at(1, 9), 'the first run starts the clock');
  assert.equal(shown.length, 0);
  clock = at(1, 20, 1);
  await service.tick();
  assert.equal(shown.length, 1);
  assert.equal(shown[0].title, 'Watch: 0 changes today');
  assert.equal(shown[0].silent, true);
  clock = at(1, 21);
  await service.tick();
  assert.equal(shown.length, 1);
  assert.deepEqual(followUps, [at(1, 9), at(1, 20, 1), at(1, 21)], 'the follow-up hook runs after every check');
  await service.run('pause');
  clock = at(2, 21);
  await service.tick();
  assert.equal(shown.length, 1, 'paused means no checks and no summary');
  service.stop();
});
