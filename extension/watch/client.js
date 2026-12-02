// The Watch Instagram client: every request goes through here.
//
// - Only allowlisted GET routes and allowlisted read-only GraphQL queries.
// - A rolling hourly request budget and a random pause between list pages.
// - Every request is logged (route, status, timing, size, outcome); no
//   response content is logged.
// - Answers are classified so a limit, a sign-out or a challenge stops the
//   right things instead of looking like "no changes".
//
// The host supplies fetch. In the extension, a request rule makes requests
// the worker starts look like Instagram's own page (Origin and Referer), which
// GraphQL requires; that lives with the host, not here.

import { GRAPHQL_PATH, INSTAGRAM_ORIGIN, assertReadOnlyQuery, routeForGet } from './allowlist.js';
import { RETRYABLE_KINDS, WatchError, asWatchError } from './errors.js';
import { jazoest, parseGraphqlText, parseHomeSession, parseJsonExact } from './parsers.js';

export const INSTAGRAM_WEB_APP_ID = '936619743392459';
export const INSTAGRAM_WEB_ASBD_ID = '129477';
export const DEFAULT_REQUESTS_PER_HOUR = 240;
const HOUR = 3_600_000;
const SESSION_TTL_MS = 20 * 60_000;
const SLOW_DOWN_TEXT = /please wait a few minutes|try again later|feedback_required|rate limit/i;

export function createRequestBudget({ perHour = DEFAULT_REQUESTS_PER_HOUR, now = Date.now } = {}) {
  let limit = perHour;
  let stamps = [];
  const prune = () => {
    const cutoff = now() - HOUR;
    stamps = stamps.filter((stamp) => stamp > cutoff);
  };
  return {
    // `reserve`: requests this caller must leave for others. A friend's long
    // list stops there, so your own lists and DMs keep running.
    take({ reserve = 0 } = {}) {
      prune();
      const floor = Math.max(0, Math.min(limit - 1, Number.isSafeInteger(reserve) ? reserve : 0));
      if (stamps.length >= limit - floor) {
        const freeing = stamps[Math.max(0, stamps.length - (limit - floor))];
        throw new WatchError('budget', floor ? 'Saving requests for your own lists and DMs.' : 'Hourly request limit reached.',
          { retryAfterMs: Math.max(1_000, freeing + HOUR - now()), detail: floor ? 'reserve' : '' });
      }
      stamps.push(now());
    },
    remaining() {
      prune();
      return Math.max(0, limit - stamps.length);
    },
    // Requests already made in the last hour, from the request log, so the
    // budget holds across a restart instead of starting from zero.
    seed(times) {
      const cutoff = now() - HOUR;
      const known = (Array.isArray(times) ? times : []).filter((at) => Number.isFinite(at) && at > cutoff && at <= now());
      stamps = [...stamps, ...known].sort((a, b) => a - b);
      prune();
    },
    setLimit(value) {
      if (Number.isSafeInteger(value) && value > 0) limit = value;
    },
    snapshot: () => ({ limit, used: (prune(), stamps.length) }),
  };
}

function retryAfterMs(headers) {
  const value = Number(headers?.get?.('retry-after'));
  return Number.isFinite(value) && value > 0 ? value * 1000 : null;
}

// Decides what an answer means. `expect` is 'json', 'html' or 'graphql'.
export function classifyResponse({ status, finalPath = '', text = '', expect = 'json', retryAfter = null }) {
  if (status === 429) return { ok: false, kind: 'rate-limited', retryAfterMs: retryAfter };
  if (finalPath.startsWith('/accounts/login')) return { ok: false, kind: 'signed-out' };
  if (finalPath.startsWith('/challenge') || /"(?:checkpoint|challenge)_required"/.test(text.slice(0, 4000))) {
    return { ok: false, kind: 'challenge' };
  }
  if (status === 404) return { ok: false, kind: expect === 'html' ? 'ok-not-found' : 'route-unavailable' };
  if (status >= 500) return { ok: false, kind: 'instagram-error' };
  if (status < 200 || status >= 300) return { ok: false, kind: 'instagram-error' };
  if (expect === 'html') return { ok: true };
  const head = text.trimStart().slice(0, 1);
  if (expect === 'json' && head !== '{') {
    // Retired JSON routes answer with the HTML home page (seen 2026-12-01).
    return { ok: false, kind: 'route-unavailable' };
  }
  if (expect === 'json') {
    let json = null;
    try { json = parseJsonExact(text); } catch { return { ok: false, kind: 'invalid-response' }; }
    if (json?.require_login === true) return { ok: false, kind: 'signed-out' };
    if (json?.spam === true || (typeof json?.message === 'string' && SLOW_DOWN_TEXT.test(json.message))) {
      return { ok: false, kind: 'rate-limited', retryAfterMs: retryAfter };
    }
    if (json?.status === 'fail') return { ok: false, kind: 'instagram-error' };
    return { ok: true, json };
  }
  return { ok: true };
}

export function createInstagramClient({
  fetchImpl,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
  log = () => {},
  budget = createRequestBudget({ now }),
  pageDelayMs = [800, 1500],
  timeoutMs = 20_000,
  expectedViewerId = () => '',
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('createInstagramClient needs fetchImpl');
  let cachedSession = null;
  let logger = log;

  async function send({ method, url, headers = {}, body = undefined, expect, route, label, signal, reserve = 0 }) {
    budget.take({ reserve });
    const started = now();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    let text = '';
    try {
      if (signal?.aborted) throw new WatchError('aborted', 'The check was stopped.');
      response = await fetchImpl(url, {
        method,
        credentials: 'include',
        cache: 'no-store',
        redirect: 'follow',
        headers,
        body,
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      const failure = signal?.aborted ? new WatchError('aborted', 'The check was stopped.')
        : controller.signal.aborted ? new WatchError('timeout', 'Instagram took too long to answer.')
          : asWatchError(error);
      logger({ at: started, method, route, label, status: null, ms: now() - started, bytes: 0, outcome: failure.kind });
      throw failure;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
    let finalPath = '';
    try { finalPath = new URL(response.url || url).pathname; } catch { finalPath = ''; }
    const verdict = classifyResponse({ status: response.status, finalPath, text, expect, retryAfter: retryAfterMs(response.headers) });
    logger({
      at: started,
      method,
      route,
      label,
      status: response.status,
      ms: now() - started,
      bytes: text.length,
      outcome: verdict.ok ? 'ok' : verdict.kind,
    });
    if (!verdict.ok && verdict.kind === 'ok-not-found') return { status: 404, text, json: null, notFound: true };
    if (!verdict.ok) {
      throw new WatchError(verdict.kind, undefined, { retryAfterMs: verdict.retryAfterMs, status: response.status });
    }
    return { status: response.status, text, json: verdict.json || null, notFound: false };
  }

  async function withRetry(task) {
    try {
      return await task();
    } catch (error) {
      if (!RETRYABLE_KINDS.has(error?.kind)) throw error;
      await sleep(2_000 + Math.floor(random() * 2_000));
      return task();
    }
  }

  async function get(path, { params = {}, expect = 'json', label = '', signal, reserve = 0 } = {}) {
    const url = new URL(path, INSTAGRAM_ORIGIN);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
    const route = routeForGet(url.href);
    const headers = expect === 'json'
      ? { 'X-ASBD-ID': INSTAGRAM_WEB_ASBD_ID, 'X-IG-App-ID': INSTAGRAM_WEB_APP_ID, 'X-Requested-With': 'XMLHttpRequest' }
      : {};
    return withRetry(() => send({ method: 'GET', url: url.href, headers, expect, route, label, signal, reserve }));
  }

  async function session({ force = false, signal } = {}) {
    if (!force && cachedSession && now() - cachedSession.at < SESSION_TTL_MS) return cachedSession.value;
    const page = await get('/', { expect: 'html', label: 'home', signal });
    const value = parseHomeSession(page.text);
    if (value.state === 'signed-out') throw new WatchError('signed-out', 'Signed out of Instagram.');
    if (value.state !== 'bound') throw new WatchError('invalid-response', 'Could not confirm the signed-in account.');
    const expected = expectedViewerId();
    if (expected && value.viewerId !== expected) {
      throw new WatchError('account-changed', 'A different account is signed in.');
    }
    cachedSession = { at: now(), value };
    return value;
  }

  async function graphql({ name, docId, variables = {}, signal, label = name }) {
    assertReadOnlyQuery(name, variables);
    if (!/^\d{6,25}$/.test(String(docId || ''))) {
      throw new WatchError('query-unknown', `Instagram's current ID for ${name} is not known yet.`);
    }
    const attempt = async (force) => {
      const current = await session({ force, signal });
      const { fbDtsg, lsd, csrf } = current.tokens;
      if (!fbDtsg || !lsd) throw new WatchError('invalid-response', 'The page tokens GraphQL needs were missing.');
      const body = new URLSearchParams({
        av: current.viewerId,
        __user: '0',
        __a: '1',
        __comet_req: '7',
        fb_dtsg: fbDtsg,
        jazoest: jazoest(fbDtsg),
        lsd,
        fb_api_caller_class: 'RelayModern',
        fb_api_req_friendly_name: name,
        variables: JSON.stringify(variables),
        server_timestamps: 'true',
        doc_id: String(docId),
      });
      if (current.config.spinR) body.set('__spin_r', current.config.spinR);
      if (current.config.spinB) body.set('__spin_b', current.config.spinB);
      if (current.config.spinT) body.set('__spin_t', current.config.spinT);
      if (current.config.hasteSession) body.set('__hs', current.config.hasteSession);
      const headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-ASBD-ID': INSTAGRAM_WEB_ASBD_ID,
        'X-FB-Friendly-Name': name,
        'X-FB-LSD': lsd,
        'X-IG-App-ID': INSTAGRAM_WEB_APP_ID,
        ...(csrf ? { 'X-CSRFToken': csrf } : {}),
      };
      const answer = await send({
        method: 'POST',
        url: `${INSTAGRAM_ORIGIN}${GRAPHQL_PATH}`,
        headers,
        body: body.toString(),
        expect: 'graphql',
        route: `graphql:${name}`,
        label,
        signal,
      });
      return parseGraphqlText(answer.text);
    };
    try {
      return await attempt(false);
    } catch (error) {
      // A stale page token answers with a generic error: refresh once.
      if (error?.kind !== 'instagram-error') throw error;
      await sleep(1_500);
      return attempt(true);
    }
  }

  return Object.freeze({
    get,
    graphql,
    session,
    forgetSession: () => { cachedSession = null; },
    // The engine routes request entries into its log.
    setLogger(fn) {
      logger = (entry) => { try { log(entry); fn(entry); } catch { /* logging never breaks a read */ } };
    },
    async pause(signal) {
      const [min, max] = pageDelayMs;
      await sleep(min + Math.floor(random() * Math.max(0, max - min)));
      if (signal?.aborted) throw new WatchError('aborted', 'The check was stopped.');
    },
    budget,
  });
}
