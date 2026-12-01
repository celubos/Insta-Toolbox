import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  GRAPHQL_URL_FILTER, HISTORY_PAGE_URL, INSTAGRAM_PARTITION, LEARN_URL_FILTER, WATCH_TAG_HEADER,
  allowInstagramNavigation, chromeUserAgent, configureInstagramSession, createHistoryWindow, createInstagramWindow,
  externalUrl, extractLearnedQuery, isGraphqlRequestUrl, isHistoryPageUrl, rewriteTaggedGraphqlHeaders,
  tagWatchRequestHeaders,
} from '../desktop/watch-window.mjs';

const TOKEN = 'f'.repeat(48);
// A URL carrying a user name and password, built at runtime so the source
// holds nothing that reads as an email address.
const withCredentials = (hostAndPath) => `https://user:pw${String.fromCharCode(64)}${hostAndPath}`;

test('the Instagram window only navigates within https://www.instagram.com', () => {
  for (const url of [
    'https://www.instagram.com/',
    'https://www.instagram.com/accounts/login/?next=%2F',
    'https://www.instagram.com/accounts/onetap/?next=%2F',
    'https://www.instagram.com/challenge/action/AXG/',
    'https://www.instagram.com/direct/inbox/',
    'https://www.instagram.com/someone/',
  ]) {
    assert.equal(allowInstagramNavigation(url), true, url);
  }
  for (const url of [
    'http://www.instagram.com/',
    'https://instagram.com/',
    'https://l.instagram.com/?u=https%3A%2F%2Fexample.com',
    'https://www.instagram.com.evil.example/',
    'https://evil.example/www.instagram.com/',
    withCredentials('www.instagram.com/'),
    'https://www.instagram.com:8443/',
    'https://www.facebook.com/login/',
    'javascript:alert(1)',
    'file:///C:/Windows/System32/calc.exe',
    'insta-toolbox://app/',
    'not a url',
    '',
    undefined,
  ]) {
    assert.equal(allowInstagramNavigation(url), false, String(url));
  }
});

test('only https links leave for the system browser', () => {
  assert.equal(externalUrl('https://help.instagram.com/'), 'https://help.instagram.com/');
  assert.equal(externalUrl('https://example.com/a b'), 'https://example.com/a%20b');
  for (const url of ['http://example.com/', 'file:///etc/passwd', 'javascript:alert(1)', 'mailto:someone', 'ms-settings:', withCredentials('example.com/'), 'nonsense']) {
    assert.equal(externalUrl(url), null, url);
  }
});

test('Watch tags only its own GraphQL requests, never the plain reads', () => {
  assert.equal(isGraphqlRequestUrl('https://www.instagram.com/api/graphql'), true);
  assert.equal(isGraphqlRequestUrl('https://www.instagram.com/api/graphql/'), true);
  assert.equal(isGraphqlRequestUrl('https://www.instagram.com/api/graphqlx'), false);
  assert.equal(isGraphqlRequestUrl('https://www.instagram.com/api/v1/feed/reels_tray/'), false);
  const graphql = tagWatchRequestHeaders('https://www.instagram.com/api/graphql', { 'X-FB-LSD': 'a' }, TOKEN);
  assert.deepEqual(graphql, { 'X-FB-LSD': 'a', [WATCH_TAG_HEADER]: TOKEN });
  const plain = tagWatchRequestHeaders('https://www.instagram.com/api/v1/friendships/1/followers/', { 'X-IG-App-ID': '1' }, TOKEN);
  assert.deepEqual(plain, { 'X-IG-App-ID': '1' });
  assert.deepEqual(tagWatchRequestHeaders('https://www.instagram.com/', {}, TOKEN), {});
});

test('the GraphQL header rule rewrites tagged requests and leaves the page\'s own requests alone', () => {
  const url = 'https://www.instagram.com/api/graphql';
  const page = { url, requestHeaders: { Origin: 'https://www.instagram.com', 'X-FB-Friendly-Name': 'PolarisDirectInboxQuery', Cookie: 'kept-by-chromium' } };
  assert.equal(rewriteTaggedGraphqlHeaders(page, TOKEN), null);
  const forged = { url, requestHeaders: { [WATCH_TAG_HEADER]: 'guess', Origin: 'https://evil.example' } };
  assert.equal(rewriteTaggedGraphqlHeaders(forged, TOKEN), null);
  const tagged = {
    url,
    requestHeaders: { 'x-insta-toolbox-watch': TOKEN, origin: 'null', 'Sec-Fetch-Site': 'none', 'Content-Type': 'application/x-www-form-urlencoded' },
  };
  assert.deepEqual(rewriteTaggedGraphqlHeaders(tagged, TOKEN), {
    'Content-Type': 'application/x-www-form-urlencoded',
    Origin: 'https://www.instagram.com',
    Referer: 'https://www.instagram.com/',
    'Sec-Fetch-Site': 'same-origin',
  });
  const elsewhere = { url: 'https://www.instagram.com/api/v1/feed/reels_tray/', requestHeaders: { [WATCH_TAG_HEADER]: TOKEN } };
  assert.equal(rewriteTaggedGraphqlHeaders(elsewhere, TOKEN), null);
  assert.equal(rewriteTaggedGraphqlHeaders(tagged, ''), null);
});

function uploadBody(fields) {
  return [{ bytes: Buffer.from(new URLSearchParams(fields).toString(), 'utf8') }];
}

test('query IDs are read from the page\'s GraphQL upload body, and only the doc_id and variables are kept', () => {
  const variables = { thread_fbid: '1234567890', min_uq_seq_id: '9' };
  const learned = extractLearnedQuery({
    method: 'POST',
    url: 'https://www.instagram.com/api/graphql',
    webContentsId: 7,
    uploadData: uploadBody({
      av: '42', fb_dtsg: 'SECRET', lsd: 'SECRET2', fb_api_req_friendly_name: 'IGDThreadDetailQuery',
      variables: JSON.stringify(variables), doc_id: '9876543210123',
    }),
  });
  assert.deepEqual(learned, { name: 'IGDThreadDetailQuery', docId: '9876543210123', variables });
  assert.doesNotMatch(JSON.stringify(learned), /SECRET/);

  // A body split across upload parts.
  const whole = new URLSearchParams({ fb_api_req_friendly_name: 'PolarisDirectInboxQuery', variables: '{}', doc_id: '1234567' }).toString();
  const split = [{ bytes: Buffer.from(whole.slice(0, 10)) }, { bytes: Buffer.from(whole.slice(10)) }];
  assert.deepEqual(extractLearnedQuery({ method: 'POST', url: 'https://www.instagram.com/graphql/query/', webContentsId: 1, uploadData: split }), {
    name: 'PolarisDirectInboxQuery', docId: '1234567', variables: {},
  });

  const base = { method: 'POST', url: 'https://www.instagram.com/api/graphql', webContentsId: 7 };
  const cases = [
    { ...base, uploadData: uploadBody({ fb_api_req_friendly_name: 'IGDMessageSendMutation', doc_id: '1234567', variables: '{}' }) },
    { ...base, uploadData: uploadBody({ fb_api_req_friendly_name: 'PolarisDirectInboxQuery', doc_id: 'abc', variables: '{}' }) },
    { ...base, uploadData: uploadBody({ fb_api_req_friendly_name: 'PolarisDirectInboxQuery', doc_id: '1234567', variables: '[1]' }) },
    { ...base, uploadData: uploadBody({ fb_api_req_friendly_name: 'PolarisDirectInboxQuery', doc_id: '1234567', variables: '{bad' }) },
    { ...base, method: 'GET', uploadData: uploadBody({ fb_api_req_friendly_name: 'PolarisDirectInboxQuery', doc_id: '1234567' }) },
    { ...base, url: 'https://evil.example/api/graphql', uploadData: uploadBody({ fb_api_req_friendly_name: 'PolarisDirectInboxQuery', doc_id: '1234567' }) },
    // Watch's own requests come from the main process: no webContents.
    { ...base, webContentsId: undefined, uploadData: uploadBody({ fb_api_req_friendly_name: 'PolarisDirectInboxQuery', doc_id: '1234567' }) },
    { ...base, uploadData: [{ file: '/tmp/upload.bin' }] },
    { ...base, uploadData: [{ bytes: Buffer.alloc(300 * 1024, 0x61) }] },
    { ...base, uploadData: undefined },
  ];
  for (const details of cases) assert.equal(extractLearnedQuery(details), null);
});

function fakeSession() {
  const calls = { listeners: {} };
  return {
    calls,
    setPermissionRequestHandler(handler) { calls.permissionRequest = handler; },
    setPermissionCheckHandler(handler) { calls.permissionCheck = handler; },
    setDevicePermissionHandler(handler) { calls.devicePermission = handler; },
    on(name, handler) { calls.listeners[name] = handler; },
    getUserAgent: () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) insta-toolbox/5.0.0 Chrome/140.0.0.0 Electron/44.9.1 Safari/537.36',
    setUserAgent(value) { calls.userAgent = value; },
    webRequest: {
      onBeforeSendHeaders(filter, handler) { calls.sendHeaders = { filter, handler }; },
      onBeforeRequest(filter, handler) { calls.beforeRequest = { filter, handler }; },
    },
  };
}

test('the Instagram session denies every permission and downloads, and hooks only GraphQL URLs', () => {
  const ses = fakeSession();
  const learned = [];
  configureInstagramSession(ses, { token: TOKEN, onQuery: (query) => learned.push(query) });
  const answers = [];
  for (const permission of ['notifications', 'media', 'geolocation', 'clipboard-read', 'openExternal']) {
    ses.calls.permissionRequest(null, permission, (value) => answers.push(value));
  }
  assert.deepEqual(answers, [false, false, false, false, false]);
  assert.equal(ses.calls.permissionCheck(null, 'notifications'), false);
  assert.equal(ses.calls.devicePermission({}), false);
  let prevented = false;
  ses.calls.listeners['will-download']({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(ses.calls.userAgent, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36');
  assert.deepEqual(ses.calls.sendHeaders.filter, GRAPHQL_URL_FILTER);
  assert.deepEqual(GRAPHQL_URL_FILTER.urls, ['https://www.instagram.com/api/graphql*']);
  assert.deepEqual(ses.calls.beforeRequest.filter, LEARN_URL_FILTER);

  const results = [];
  const url = 'https://www.instagram.com/api/graphql';
  ses.calls.sendHeaders.handler({ url, requestHeaders: { Origin: 'https://www.instagram.com' } }, (value) => results.push(value));
  ses.calls.sendHeaders.handler({ url, requestHeaders: { [WATCH_TAG_HEADER]: TOKEN } }, (value) => results.push(value));
  assert.deepEqual(results[0], {}, 'page requests pass unchanged');
  assert.equal(results[1].requestHeaders.Origin, 'https://www.instagram.com');
  assert.equal(WATCH_TAG_HEADER in results[1].requestHeaders, false);

  const requestAnswers = [];
  ses.calls.beforeRequest.handler({
    method: 'POST', url, webContentsId: 3,
    uploadData: uploadBody({ fb_api_req_friendly_name: 'PolarisDirectInboxQuery', variables: '{"limit":20}', doc_id: '1234567' }),
  }, (value) => requestAnswers.push(value));
  assert.deepEqual(requestAnswers, [{}], 'never cancels or redirects the page');
  assert.deepEqual(learned, [{ name: 'PolarisDirectInboxQuery', docId: '1234567', variables: { limit: 20 } }]);
  assert.throws(() => configureInstagramSession(fakeSession(), { token: '' }));
});

test('the user agent drops only the Electron and app tokens', () => {
  assert.equal(chromeUserAgent('A Insta Toolbox/5.0.0 Chrome/1 Electron/2 Safari/3', 'Insta Toolbox'), 'A Chrome/1 Safari/3');
  assert.equal(chromeUserAgent('Mozilla/5.0 Chrome/1 Safari/3'), 'Mozilla/5.0 Chrome/1 Safari/3');
});

function fakeElectronWindows() {
  const created = [];
  class FakeBrowserWindow {
    constructor(options) {
      this.options = options;
      this.events = {};
      this.loaded = [];
      this.hidden = false;
      this.contentsEvents = {};
      this.webContents = {
        on: (name, handler) => { this.contentsEvents[name] = handler; },
        setWindowOpenHandler: (handler) => { this.openHandler = handler; },
      };
      created.push(this);
    }
    on(name, handler) { this.events[name] = handler; }
    once(name, handler) { this.events[name] = handler; }
    loadURL(url) { this.loaded.push(url); return Promise.resolve(); }
    isDestroyed() { return false; }
    isVisible() { return false; }
    show() {}
    hide() { this.hidden = true; }
  }
  const opened = [];
  const shell = { openExternal: async (url) => { opened.push(url); } };
  return { FakeBrowserWindow, created, opened, shell };
}

const navigation = (url) => {
  const event = { url, isMainFrame: true, prevented: false, preventDefault() { this.prevented = true; } };
  return event;
};

test('the Instagram window is sandboxed in its own session and sends other sites to the system browser', async () => {
  const fake = fakeElectronWindows();
  let hide = true;
  const window = createInstagramWindow({ BrowserWindow: fake.FakeBrowserWindow, shell: fake.shell, iconPath: 'icon.png', hideOnClose: () => hide });
  const prefs = window.options.webPreferences;
  assert.equal(prefs.partition, INSTAGRAM_PARTITION);
  assert.equal(prefs.partition, 'persist:instagram');
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.webSecurity, true);
  assert.equal('preload' in prefs, false, 'no preload runs in Instagram\'s page');
  assert.deepEqual(window.loaded, ['https://www.instagram.com/']);

  const inside = navigation('https://www.instagram.com/accounts/login/');
  window.contentsEvents['will-navigate'](inside, inside.url);
  assert.equal(inside.prevented, false);
  const outside = navigation('https://www.facebook.com/login/');
  window.contentsEvents['will-navigate'](outside, outside.url);
  assert.equal(outside.prevented, true);
  const insecure = navigation('http://example.com/');
  window.contentsEvents['will-navigate'](insecure, insecure.url);
  assert.equal(insecure.prevented, true);
  const redirect = navigation('https://evil.example/');
  window.contentsEvents['will-redirect'](redirect, redirect.url, false, true);
  assert.equal(redirect.prevented, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.opened, ['https://www.facebook.com/login/', 'https://evil.example/']);

  assert.deepEqual(window.openHandler({ url: 'https://example.com/' }), { action: 'deny' });
  assert.deepEqual(window.openHandler({ url: 'https://www.instagram.com/p/abc/' }), { action: 'deny' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(window.loaded.at(-1), 'https://www.instagram.com/p/abc/');
  assert.deepEqual(fake.opened.at(-1), 'https://example.com/');

  const close = { prevented: false, preventDefault() { this.prevented = true; } };
  window.events.close(close);
  assert.equal(close.prevented, true);
  assert.equal(window.hidden, true);
  hide = false;
  const quit = { prevented: false, preventDefault() { this.prevented = true; } };
  window.events.close(quit);
  assert.equal(quit.prevented, false);
});

test('the Watch history window is a local, isolated page with a preload and no navigation', () => {
  const fake = fakeElectronWindows();
  const openedInInstagram = [];
  const window = createHistoryWindow({
    BrowserWindow: fake.FakeBrowserWindow,
    iconPath: 'icon.png',
    preloadPath: '/app/desktop/watch-history-preload.cjs',
    openInstagramUrl: (url) => openedInInstagram.push(url),
  });
  const prefs = window.options.webPreferences;
  assert.equal(prefs.preload, '/app/desktop/watch-history-preload.cjs');
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal('partition' in prefs, false);
  assert.deepEqual(window.loaded, [HISTORY_PAGE_URL]);
  const away = navigation('https://www.instagram.com/');
  window.contentsEvents['will-navigate'](away);
  assert.equal(away.prevented, true);
  assert.deepEqual(window.openHandler({ url: 'https://www.instagram.com/sam/' }), { action: 'deny' });
  assert.deepEqual(window.openHandler({ url: 'https://example.com/' }), { action: 'deny' });
  assert.deepEqual(openedInInstagram, ['https://www.instagram.com/sam/']);
  assert.equal(isHistoryPageUrl(`${HISTORY_PAGE_URL}#x`), true);
  assert.equal(isHistoryPageUrl('insta-toolbox://app/'), false);
  assert.equal(isHistoryPageUrl('https://www.instagram.com/desktop/watch-history.html'), false);
});

test('the Watch history page has a strict content policy and the preload exposes only the bridge', async () => {
  const html = await readFile(new URL('../desktop/watch-history.html', import.meta.url), 'utf8');
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] || '';
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:/);
  assert.doesNotMatch(html, /<script>|\son[a-z]+=/i, 'no inline script or handlers');
  assert.equal((html.match(/aria-live=/g) || []).length, 1, 'one live region');
  const page = await readFile(new URL('../desktop/watch-history.js', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function/);
  const preload = await readFile(new URL('../desktop/watch-history-preload.cjs', import.meta.url), 'utf8');
  assert.match(preload, /contextBridge\.exposeInMainWorld\('instaToolboxWatch'/);
  assert.doesNotMatch(preload, /exposeInMainWorld\([^)]*ipcRenderer\)/);
  assert.doesNotMatch(preload, /require\('(?!electron')/);
  const exposed = [...preload.matchAll(/^ {2}([a-zA-Z]+)\(/gm)].map((match) => match[1]);
  assert.deepEqual(exposed, ['getHistory', 'onHistoryChanged', 'command']);
});
