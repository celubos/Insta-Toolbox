import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  DESKTOP_COMMANDS, ENGINE_COMMANDS, historyOptions, isFromHistoryPage, mergeHistory,
} from '../desktop/watch-desktop.mjs';
import {
  TICK_INTERVAL_MS, WATCH_COMMANDS, createAlerter, createSessionFetch, createWatchService, desktopStatusText,
  sanitizeSettingsPatch,
} from '../desktop/watch-service.mjs';
import { HISTORY_PAGE_URL, WATCH_TAG_HEADER } from '../desktop/watch-window.mjs';

const TOKEN = 'a'.repeat(48);

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'insta-toolbox-watch-desktop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function response(status, text, url = '') {
  return { status, url, headers: { get: () => null }, text: async () => text };
}

function fakeSession(answer) {
  const requests = [];
  return {
    requests,
    fetch: async (url, init) => {
      requests.push({ url, init });
      return answer(url, init);
    },
  };
}

function fakeTimers() {
  const scheduled = [];
  return {
    scheduled,
    timers: {
      setInterval: (fn, ms) => { scheduled.push(['interval', ms]); return { fn }; },
      clearInterval: () => scheduled.push(['clearInterval']),
      setTimeout: (fn, ms) => { scheduled.push(['timeout', ms]); return { fn }; },
      clearTimeout: () => scheduled.push(['clearTimeout']),
    },
  };
}

test('the desktop fetch goes through the Instagram session and tags only GraphQL requests', async () => {
  const session = fakeSession(() => response(200, '{}'));
  const fetchImpl = createSessionFetch({ session, token: TOKEN });
  await fetchImpl('https://www.instagram.com/api/graphql', { method: 'POST', headers: { 'X-FB-LSD': 'x' }, credentials: 'include', body: 'a=1' });
  await fetchImpl('https://www.instagram.com/api/v1/feed/reels_tray/', { method: 'GET', headers: { 'X-IG-App-ID': '1' } });
  assert.equal(session.requests[0].init.headers[WATCH_TAG_HEADER], TOKEN);
  assert.equal(session.requests[0].init.credentials, 'include');
  assert.equal(session.requests[0].init.body, 'a=1');
  assert.deepEqual(session.requests[1].init.headers, { 'X-IG-App-ID': '1' });
  assert.throws(() => createSessionFetch({ session: {}, token: TOKEN }));
});

test('settings from the screen are limited to known keys and types', () => {
  assert.deepEqual(sanitizeSettingsPatch({
    alerts: { notification: false, sound: 'loud', unknown: true },
    track: { dms: false },
    retention: { feedDays: null, logDays: 14 },
    dmScope: 'one-to-one',
    dmChosen: ['123', 'x', 4],
    requestsPerHour: Number.NaN,
    __proto__: { polluted: true },
    shell: 'calc.exe',
  }), {
    alerts: { notification: false },
    track: { dms: false },
    retention: { feedDays: null, logDays: 14 },
    dmScope: 'one-to-one',
    dmChosen: ['123'],
  });
  assert.deepEqual(sanitizeSettingsPatch(null), {});
  assert.deepEqual(sanitizeSettingsPatch(['x']), {});
  assert.equal({}.polluted, undefined);
});

test('alerts follow the notification setting and skip dropped changes', async () => {
  const shown = [];
  class FakeNotification {
    static isSupported() { return true; }
    constructor(options) { this.options = options; this.handlers = {}; }
    on(name, handler) { this.handlers[name] = handler; }
    show() { shown.push(this); }
  }
  const clicked = [];
  let settings = { alerts: { notification: true, sound: false } };
  const alert = createAlerter({ Notification: FakeNotification, readSettings: async () => settings, onClick: (event) => clicked.push(event.id) });
  const events = [
    { id: 'a', status: 'confirmed', type: 'follow', change: 'removed', list: 'followers', subject: { isOwner: true }, account: { username: 'sam' } },
    { id: 'b', status: 'maybe', type: 'story', change: 'deleted', account: { username: 'kim' } },
  ];
  await alert(events);
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].options, { title: 'Insta Toolbox Watch', body: '@sam unfollowed you (+1 more)', silent: true });
  shown[0].handlers.click();
  assert.deepEqual(clicked, ['a']);
  assert.equal(await alert([{ id: 'c', status: 'dropped', type: 'follow' }]), null);
  settings = { alerts: { notification: false } };
  assert.equal(await alert(events), null);
  assert.equal(shown.length, 1);
});

test('the desktop Watch service runs the engine on a one-minute timer and keeps its store as JSON files', async (t) => {
  const dir = await tempDir(t);
  // A long signed-out home page: Watch must stop and say so, not report "no changes".
  const session = fakeSession(() => response(200, `<!doctype html><html><body>${'x'.repeat(2_000)}</body></html>`, 'https://www.instagram.com/'));
  const clock = fakeTimers();
  const changes = [];
  const service = createWatchService({
    session,
    token: TOKEN,
    dataDir: path.join(dir, 'watch-desktop'),
    timers: clock.timers,
    now: () => 1_764_600_000_000,
    onChange: (docs) => changes.push(...docs),
    log: () => {},
  });
  assert.deepEqual(WATCH_COMMANDS, ['snapshot', 'checkNow', 'addPerson', 'removePerson', 'updateSettings', 'completeSetup', 'markSeen', 'pause', 'resume']);
  assert.deepEqual(await service.tick(), { skipped: 'stopped' }, 'nothing runs before start');
  service.start();
  assert.deepEqual(clock.scheduled.slice(0, 2), [['interval', TICK_INTERVAL_MS], ['timeout', 5_000]]);
  assert.equal(TICK_INTERVAL_MS, 60_000);

  const before = await service.run('snapshot');
  assert.equal(before.meta.setupDone, false);
  assert.equal(before.statusText, 'Setting up.');
  assert.equal(await service.run('updateSettings', { patch: { alerts: { sound: true }, evil: 1 } }), true);
  assert.equal((await service.run('snapshot')).meta.settings.alerts.sound, true);
  await service.run('completeSetup');
  await service.tick();
  const after = await service.run('snapshot');
  assert.equal(after.meta.status.state, 'needs-you');
  assert.match(after.statusText, /^Needs you: Signed out of Instagram\./);
  assert.equal(session.requests[0].url, 'https://www.instagram.com/');
  assert.equal(WATCH_TAG_HEADER in session.requests[0].init.headers, false, 'the home page read is not tagged');
  assert.ok(changes.includes('meta'));

  await assert.rejects(service.run('addPerson', { id: 'x', username: '' }), /Pick someone/);
  await assert.rejects(service.run('exportAll'), /Unknown Watch command/);
  await assert.rejects(service.learnQuery({ name: 'IGDMessageSendMutation', docId: '1234567', variables: {} }));
  await service.learnQuery({ name: 'PolarisDirectInboxQuery', docId: '1234567', variables: {} });
  assert.equal((await service.run('snapshot')).meta.queries.PolarisDirectInboxQuery.source, 'page');
  assert.equal(JSON.stringify((await service.run('snapshot')).meta.queries).includes('variables'), false);

  await service.run('pause');
  assert.equal(service.paused, true);
  assert.deepEqual(await service.tick(), { skipped: 'paused' });
  assert.equal(await service.statusText(), 'Paused. Resume Watch to check again.');
  service.stop();

  const files = await readdir(path.join(dir, 'watch-desktop'));
  assert.ok(files.includes('watch5.desktop.meta.json'));
  assert.equal(files.some((file) => file.endsWith('.tmp')), false);
  const meta = JSON.parse(await readFile(path.join(dir, 'watch-desktop', 'watch5.desktop.meta.json'), 'utf8'));
  assert.equal(meta.setupDone, true);
});

test('the status line reads like the extension\'s', () => {
  const now = 1_000_000;
  assert.equal(desktopStatusText({ status: { state: 'watching', wakeAt: now + 5 * 60_000 } }, { now }), 'Watching. Next check in 5 min.');
  assert.equal(desktopStatusText({ status: { state: 'checking', detail: '@sam' } }, { now }), 'Checking @sam.');
  assert.equal(desktopStatusText({ status: {}, setupDone: true }, { now }), 'Starting.');
  assert.equal(desktopStatusText({ status: {} }, { now, paused: true }), 'Paused. Resume Watch to check again.');
});

test('the history merges Chrome and app changes newest first and filters app changes by the search', () => {
  const merged = mergeHistory({
    mirrorEvents: [{ id: 'c1', at: 30, type: 'follow', status: 'confirmed', text: '@sam unfollowed you' }],
    appEvents: [
      { id: 'a1', at: 40, type: 'dm', change: 'unsent', status: 'confirmed', text: '@kim unsent a message', account: { id: '2', username: 'kim' } },
      { id: 'a2', at: 10, type: 'follow', status: 'confirmed', text: '@sam followed you', account: { id: '1', username: 'sam' } },
      { id: '', at: 50, type: 'follow', status: 'confirmed' },
    ],
  });
  assert.deepEqual(merged.map((event) => [event.id, event.source]), [['a1', 'app'], ['c1', 'chrome'], ['a2', 'app']]);
  const searched = mergeHistory({ mirrorEvents: [], appEvents: merged.filter((event) => event.source === 'app'), query: 'kim' });
  assert.deepEqual(searched.map((event) => event.id), ['a1']);
  assert.equal(mergeHistory({ appEvents: merged, limit: 1 }).length, 1);
  assert.deepEqual(historyOptions({ query: 'x'.repeat(500), limit: 99_999 }), { query: 'x'.repeat(200), limit: 5_000 });
  assert.deepEqual(historyOptions(null), { query: '', limit: 2_000 });
});

test('history IPC answers only the history page\'s own top frame', () => {
  const contents = {};
  const window = { webContents: contents, isDestroyed: () => false };
  const frame = { url: HISTORY_PAGE_URL, parent: null };
  assert.equal(isFromHistoryPage({ sender: contents, senderFrame: frame }, window), true);
  assert.equal(isFromHistoryPage({ sender: {}, senderFrame: frame }, window), false);
  assert.equal(isFromHistoryPage({ sender: contents, senderFrame: { url: HISTORY_PAGE_URL, parent: frame } }, window), false);
  assert.equal(isFromHistoryPage({ sender: contents, senderFrame: { url: 'insta-toolbox://app/', parent: null } }, window), false);
  assert.equal(isFromHistoryPage({ sender: contents, senderFrame: null }, window), false);
  assert.equal(isFromHistoryPage({ sender: contents, senderFrame: frame }, null), false);
  assert.equal(isFromHistoryPage({ sender: contents, senderFrame: frame }, { ...window, isDestroyed: () => true }), false);
  assert.deepEqual(ENGINE_COMMANDS, WATCH_COMMANDS);
  assert.deepEqual(DESKTOP_COMMANDS, ['setWatchEnabled', 'setOpenAtLogin', 'registerMirror', 'unregisterMirror', 'openInstagram']);
});

test('the main window keeps its rules and Watch is wired in without touching them', async () => {
  const main = await readFile(new URL('../desktop/main.mjs', import.meta.url), 'utf8');
  assert.match(main, /session\.setPermissionRequestHandler\(\(_webContents, _permission, callback\) => callback\(false\)\)/);
  assert.match(main, /if \(new URL\(url\)\.protocol !== `\$\{SCHEME\}:`\) event\.preventDefault\(\);/);
  assert.match(main, /await import\('\.\/watch-desktop\.mjs'\)/, 'Watch loads on demand, so a failure there cannot stop the app');
  assert.match(main, /watchDesktop\?\.keepsAppRunning\(\)/);
  assert.ok(main.indexOf('if (DESKTOP_SMOKE_TEST) {') < main.indexOf('await installWatchDesktopSafely()'), 'smoke tests never start Watch');
  assert.doesNotMatch(main, /persist:instagram|webRequest/, 'Instagram session rules live in their own module');
  const preloadUsers = await readFile(new URL('../desktop/watch-window.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(preloadUsers, /executeJavaScript|nodeIntegration: true|contextIsolation: false|sandbox: false/);
});

test('the desktop preload, page and service agree on the command names', async () => {
  const preload = await readFile(new URL('../desktop/watch-history-preload.cjs', import.meta.url), 'utf8');
  for (const name of [...ENGINE_COMMANDS, ...DESKTOP_COMMANDS]) assert.match(preload, new RegExp(`'${name}'`));
  const page = await readFile(new URL('../desktop/watch-history.js', import.meta.url), 'utf8');
  const used = [...page.matchAll(/run\('([A-Za-z]+)'/g)].map((match) => match[1]);
  for (const name of used) assert.ok([...ENGINE_COMMANDS, ...DESKTOP_COMMANDS].includes(name), name);
});
