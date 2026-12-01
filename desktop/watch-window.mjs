// The desktop Watch windows and the rules for Instagram's session.
//
// Instagram window
// - Its own persistent session (`persist:instagram`). You sign in inside the
//   window yourself; nothing is copied from Chrome and the app never sees or
//   handles a password.
// - Navigation stays on https://www.instagram.com (its login and challenge
//   pages are on that host). Every other link opens in the system browser,
//   and only when it is https.
// - Every permission request is denied, downloads are refused, no preload
//   runs in the page, and Node stays out of the renderer.
//
// Requests the main process makes for Watch
// - Instagram's GraphQL answers only requests that look like its own page.
//   Requests Watch starts carry a private tag header (a random value made at
//   startup); for those alone, and only for /api/graphql, the session's
//   header hook removes the tag and sets Origin, Referer and Sec-Fetch-Site.
//   The page's own requests pass through untouched.
//
// Query IDs
// - When Instagram's page asks for the DM inbox or a DM thread, the session's
//   request hook copies the query name, its doc_id and its variables from the
//   request body, so Watch can make the same read later. Nothing else in the
//   body is kept, and the page's requests are never changed or delayed.
//
// Everything here takes Electron objects as arguments, so the pure parts can
// be tested under plain Node.

export const INSTAGRAM_ORIGIN = 'https://www.instagram.com';
export const INSTAGRAM_HOME = `${INSTAGRAM_ORIGIN}/`;
export const INSTAGRAM_PARTITION = 'persist:instagram';
export const WATCH_TAG_HEADER = 'X-Insta-Toolbox-Watch';
export const GRAPHQL_URL_FILTER = Object.freeze({ urls: ['https://www.instagram.com/api/graphql*'] });
export const LEARN_URL_FILTER = Object.freeze({
  urls: ['https://www.instagram.com/api/graphql*', 'https://www.instagram.com/graphql/query*'],
});
export const LEARNED_QUERY_NAMES = Object.freeze(['PolarisDirectInboxQuery', 'IGDThreadDetailQuery']);
export const HISTORY_PAGE_URL = 'insta-toolbox://app/desktop/watch-history.html';
const MAX_LEARN_BODY_BYTES = 256 * 1024;
const DOC_ID = /^\d{6,25}$/;

function parseUrl(raw) {
  try {
    return new URL(String(raw));
  } catch {
    return null;
  }
}

const isInstagramUrl = (url) => Boolean(url)
  && url.protocol === 'https:'
  && url.hostname === 'www.instagram.com'
  && url.port === ''
  && !url.username
  && !url.password;

// May the Instagram window itself go to `raw`? Only pages on
// https://www.instagram.com: the home page, and the same host's login
// (/accounts/...) and challenge (/challenge/...) pages Instagram moves
// through while you sign in.
export function allowInstagramNavigation(raw) {
  return isInstagramUrl(parseUrl(raw));
}

// A link the system browser may open: https only, no embedded credentials.
export function externalUrl(raw) {
  const url = parseUrl(raw);
  if (!url || url.protocol !== 'https:' || url.username || url.password) return null;
  return url.href;
}

export function isGraphqlRequestUrl(raw) {
  const url = parseUrl(raw);
  return isInstagramUrl(url) && /^\/api\/graphql\/?$/.test(url.pathname);
}

function isLearnableUrl(raw) {
  const url = parseUrl(raw);
  return isInstagramUrl(url) && /^\/(?:api\/graphql|graphql\/query)\/?$/.test(url.pathname);
}

// Adds the private tag to a request Watch is about to make, for GraphQL
// only. Other requests are left exactly as the client built them, so the tag
// never reaches Instagram.
export function tagWatchRequestHeaders(url, headers, token) {
  if (!token || !isGraphqlRequestUrl(url)) return { ...(headers || {}) };
  const next = {};
  for (const [name, value] of Object.entries(headers || {})) {
    if (name.toLowerCase() !== WATCH_TAG_HEADER.toLowerCase()) next[name] = value;
  }
  next[WATCH_TAG_HEADER] = token;
  return next;
}

// The header hook. Returns the new header set for a tagged GraphQL request,
// or null to leave the request exactly as it is (every page request, and
// anything carrying a wrong tag).
export function rewriteTaggedGraphqlHeaders({ url, requestHeaders }, token) {
  if (!token || !requestHeaders || !isGraphqlRequestUrl(url)) return null;
  const entries = Object.entries(requestHeaders);
  const tagName = WATCH_TAG_HEADER.toLowerCase();
  const tag = entries.find(([name]) => name.toLowerCase() === tagName);
  if (!tag || tag[1] !== token) return null;
  const replaced = new Set([tagName, 'origin', 'referer', 'sec-fetch-site']);
  const next = Object.fromEntries(entries.filter(([name]) => !replaced.has(name.toLowerCase())));
  next.Origin = INSTAGRAM_ORIGIN;
  next.Referer = INSTAGRAM_HOME;
  next['Sec-Fetch-Site'] = 'same-origin';
  return next;
}

// From one onBeforeRequest `details`: { name, docId, variables } when the
// Instagram page (a request with a webContents, not one of Watch's own)
// posts an allowlisted query to GraphQL; otherwise null. Only the query
// name, doc_id and variables are read from the body.
export function extractLearnedQuery(details) {
  if (!details || String(details.method || '').toUpperCase() !== 'POST') return null;
  if (!Number.isInteger(details.webContentsId)) return null;
  if (!isLearnableUrl(details.url) || !Array.isArray(details.uploadData)) return null;
  const parts = [];
  let size = 0;
  for (const part of details.uploadData) {
    if (!part?.bytes) continue;
    const bytes = Buffer.from(part.bytes);
    size += bytes.length;
    if (size > MAX_LEARN_BODY_BYTES) return null;
    parts.push(bytes);
  }
  if (!parts.length) return null;
  const form = new URLSearchParams(Buffer.concat(parts).toString('utf8'));
  const name = form.get('fb_api_req_friendly_name') || '';
  if (!LEARNED_QUERY_NAMES.includes(name)) return null;
  const docId = form.get('doc_id') || '';
  if (!DOC_ID.test(docId)) return null;
  let variables;
  try {
    variables = JSON.parse(form.get('variables') || '{}');
  } catch {
    return null;
  }
  if (!variables || typeof variables !== 'object' || Array.isArray(variables)) return null;
  return { name, docId, variables };
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Electron's user agent adds "Electron/x" and the app's name to Chrome's.
export function chromeUserAgent(userAgent, appName = '') {
  const names = ['Electron', 'insta-toolbox', ...(appName ? [appName] : [])].map(escapeRegExp).join('|');
  return String(userAgent || '').replace(new RegExp(`\\s(?:${names})/\\S+`, 'gi'), '').trim();
}

// Applies the session rules once per session.
export function configureInstagramSession(ses, { token, onQuery = () => {}, appName = '', log = () => {} }) {
  if (!ses || !token) throw new Error('configureInstagramSession needs a session and a token.');
  ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler?.(() => false);
  ses.on('will-download', (event) => event.preventDefault());
  const userAgent = chromeUserAgent(ses.getUserAgent?.(), appName);
  if (userAgent) ses.setUserAgent(userAgent);

  ses.webRequest.onBeforeSendHeaders(GRAPHQL_URL_FILTER, (details, callback) => {
    let requestHeaders = null;
    try {
      requestHeaders = rewriteTaggedGraphqlHeaders(details, token);
    } catch (error) {
      log(`Watch header rule failed: ${error.message}`);
    }
    callback(requestHeaders ? { requestHeaders } : {});
  });

  ses.webRequest.onBeforeRequest(LEARN_URL_FILTER, (details, callback) => {
    callback({});
    try {
      const learned = extractLearnedQuery(details);
      if (learned) onQuery(learned);
    } catch (error) {
      log(`Watch query learning failed: ${error.message}`);
    }
  });
  return ses;
}

function openExternally(shell, raw) {
  const target = externalUrl(raw);
  if (target) void shell.openExternal(target);
}

// `showOnReady: false` opens it hidden (Live Like Me can work in a hidden
// window; Show Instagram window brings it forward).
export function createInstagramWindow({
  BrowserWindow, shell, iconPath, url: startUrl = INSTAGRAM_HOME, hideOnClose = () => false, showOnReady = true,
}) {
  const window = new BrowserWindow({
    width: 1100,
    height: 900,
    minWidth: 420,
    minHeight: 560,
    show: false,
    title: 'Instagram - Insta Toolbox',
    backgroundColor: '#ffffff',
    icon: iconPath,
    autoHideMenuBar: true,
    webPreferences: {
      partition: INSTAGRAM_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      spellcheck: true,
    },
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(({ url }) => {
    if (allowInstagramNavigation(url)) setImmediate(() => { if (!window.isDestroyed()) void window.loadURL(url); });
    else openExternally(shell, url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, legacyUrl) => {
    const url = event?.url || legacyUrl;
    if (allowInstagramNavigation(url)) return;
    event.preventDefault();
    openExternally(shell, url);
  });
  contents.on('will-redirect', (event, legacyUrl, _inPlace, legacyMainFrame) => {
    const url = event?.url || legacyUrl;
    const isMainFrame = event?.isMainFrame ?? legacyMainFrame;
    if (!isMainFrame || allowInstagramNavigation(url)) return;
    event.preventDefault();
    openExternally(shell, url);
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  window.on('close', (event) => {
    if (!hideOnClose()) return;
    event.preventDefault();
    window.hide();
  });
  window.once('ready-to-show', () => { if (showOnReady) window.show(); });
  void window.loadURL(allowInstagramNavigation(startUrl) ? startUrl : INSTAGRAM_HOME).catch(() => {
    if (showOnReady && !window.isDestroyed() && !window.isVisible()) window.show();
  });
  return window;
}

export function isHistoryPageUrl(raw) {
  const url = parseUrl(raw);
  const page = new URL(HISTORY_PAGE_URL);
  return Boolean(url) && url.protocol === page.protocol && url.host === page.host && url.pathname === page.pathname;
}

export function createHistoryWindow({ BrowserWindow, iconPath, preloadPath, openInstagramUrl = () => {} }) {
  const window = new BrowserWindow({
    width: 1000,
    height: 780,
    minWidth: 520,
    minHeight: 480,
    show: false,
    title: 'Watch history - Insta Toolbox',
    backgroundColor: '#f2f1ed',
    icon: iconPath,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
    },
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(({ url }) => {
    if (allowInstagramNavigation(url)) openInstagramUrl(url);
    return { action: 'deny' };
  });
  // The page is static; it never navigates.
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-redirect', (event) => event.preventDefault());
  contents.on('will-attach-webview', (event) => event.preventDefault());
  window.once('ready-to-show', () => window.show());
  void window.loadURL(HISTORY_PAGE_URL).catch(() => {
    if (!window.isDestroyed() && !window.isVisible()) window.show();
  });
  return window;
}
