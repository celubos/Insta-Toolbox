import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';

// Regressions for Mutual Checker partial-list diagnoses. Each fixture models
// one observed or documented way a list ends short and asserts the reason the
// checker reports, so a partial capture is never blamed on the wrong cause.

const [labels, source] = await Promise.all([
  readFile(new URL('../extension/action-labels.js', import.meta.url), 'utf8'),
  readFile(new URL('../extension/content-instagram.js', import.meta.url), 'utf8'),
]);

const SELF_ID = '4242424242';

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return data; } };
}

const retiredLookup = () => ({ ok: false, status: 404, async json() { throw new SyntaxError('HTML 404 page'); } });

function apiInspector({ pathname = '/demo_creator/', session = null } = {}) {
  const renderedScripts = () => session ? [
    { textContent: JSON.stringify({ identity: { appScopedIdentity: SELF_ID } }) },
    { textContent: JSON.stringify({ require: [['ScheduledServerJS', 'handle', null,
      [{ __bbox: { define: [['PolarisViewer', [], { data: { username: 'self_name', id: SELF_ID }, id: 'fixture' }, 1]] } }]]] }) },
  ] : [];
  const document = {
    body: { innerText: '' },
    querySelector: () => null,
    querySelectorAll: selector => selector === 'script[type="application/json"]' ? renderedScripts() : [],
  };
  const context = vm.createContext({
    ...(session ? { InstaToolboxInstagramViewer: { inspect: () => ({ accountVerified: true, accountId: 'self_name' }) } } : {}),
    AbortController, URL, clearTimeout, setTimeout, console, crypto: webcrypto, document,
    chrome: { runtime: { onMessage: { addListener() {} } } },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    location: { href: `https://www.instagram.com${pathname}`, origin: 'https://www.instagram.com', pathname },
  });
  vm.runInContext(labels, context);
  vm.runInContext(source, context);
  return context.InstaToolboxInstagramInspector;
}

function profileLookup(url, { followers, following }) {
  if (url.pathname.includes('topsearch')) return response({ users: [{ user: { pk: '77', username: 'target_name' } }] });
  if (url.pathname.includes('web_profile_info')) {
    return response({ data: { user: { id: '77', username: 'target_name',
      edge_followed_by: { count: followers }, edge_follow: { count: following } } } });
  }
  return null;
}

test('stagnant cursor pages are not reported as Instagram withholding the next cursor', async () => {
  // Instagram keeps supplying fresh cursors (and has_more) but every page
  // repeats an account already read. The checker stops on its own stagnation
  // guard, so the cause is not "Instagram supplied no next page".
  let calls = 0;
  const result = await apiInspector().fetchFollowerComparison({
    username: 'target_name',
    sleepImpl: async () => {},
    fetchImpl: async input => {
      const url = new URL(input);
      const lookup = profileLookup(url, { followers: 3, following: 0 });
      if (lookup) return lookup;
      if (url.pathname.endsWith('/followers/')) {
        calls += 1;
        return response({ users: [{ username: 'only.visible', pk: '1' }], has_more: true, next_max_id: `rotating-${calls}` });
      }
      return response({ users: [] });
    },
  });
  assert.equal(calls, 4, 'the existing three-stagnant-page guard still bounds the read');
  assert.equal(result.complete.followers, false);
  assert.notEqual(result.reasons.followers, 'cursor-missing');
  assert.equal(result.reasons.followers, 'count-mismatch');
});

test('a repeated cursor without an exact total stays count-unverified instead of a count mismatch', async () => {
  const result = await apiInspector({ pathname: '/', session: true }).fetchFollowerComparison({
    username: 'self_name',
    sleepImpl: async () => {},
    fetchImpl: async input => {
      const url = new URL(input);
      if (!url.pathname.startsWith('/api/v1/friendships/')) return retiredLookup();
      if (url.pathname.endsWith('/followers/')) {
        return response({ users: [{ username: url.searchParams.has('max_id') ? 'second' : 'first', pk: url.searchParams.has('max_id') ? '2' : '1' }],
          has_more: true, next_max_id: 'same-cursor' });
      }
      return response({ users: [{ username: 'first', pk: '1' }] });
    },
  });
  assert.equal(result.identitySource, 'session-actor');
  assert.equal(result.expectedCounts.followers, null);
  assert.equal(result.followers.length, 2);
  assert.equal(result.complete.followers, false);
  assert.equal(result.reasons.followers, 'count-unverified',
    'no profile total was read, so the UI must not claim the returned accounts mismatched it');
});

// Append-only lazy list. `visible()` decides whether a scroll reaching the
// end can trigger Instagram's next page: hidden tabs get no rendering steps,
// so scroll and intersection callbacks that load pages do not run.
function lazyList({ total, pageSize = 25, clientHeight = 400, rowHeight = 50, visible = () => true, extraAnchors = [] }) {
  const anchors = [];
  let rendered = 0;
  const loadPage = () => {
    const next = Math.min(rendered + pageSize, total);
    for (let index = rendered; index < next; index += 1) {
      const name = `user${String(index).padStart(5, '0')}`;
      anchors.push({ tagName: 'A', textContent: name, getAttribute: n => (n === 'href' ? `/${name}/` : null) });
    }
    rendered = next;
  };
  loadPage();
  const scroller = {
    tagName: 'DIV', clientHeight, _top: 0,
    get scrollHeight() { return Math.max(clientHeight, rendered * rowHeight); },
    get scrollTop() { return this._top; },
    set scrollTop(value) {
      const next = Math.min(Math.max(0, value), Math.max(0, this.scrollHeight - this.clientHeight));
      if (next === this._top) return;
      this._top = next;
      if (next + this.clientHeight >= this.scrollHeight - 40 && visible()) loadPage();
    },
    querySelectorAll: () => [],
  };
  const dialog = {
    tagName: 'DIV', textContent: 'Followers', getAttribute: () => null,
    querySelectorAll: selector => selector === 'a[href^="/"]' ? [...anchors, ...(rendered >= total ? extraAnchors : [])]
      : selector === 'div, ul, section' ? [scroller] : [],
    querySelector: () => null,
  };
  return { dialog, scroller, get rendered() { return rendered; } };
}

function listInspector(list, { profileCount, documentState = {} } = {}) {
  const countLink = { textContent: `${profileCount} followers`, getAttribute: n => (n === 'href' ? '#' : null) };
  const owner = { textContent: 'demo_creator', isConnected: true, getAttribute: () => null, getClientRects: () => [{}] };
  const header = { textContent: 'demo_creator', isConnected: true, getAttribute: () => null, getClientRects: () => [{}],
    contains: node => node === owner || node === countLink, querySelectorAll: () => [owner, countLink] };
  const document = {
    body: { innerText: '' },
    get visibilityState() { return typeof documentState.visibilityState === 'function' ? documentState.visibilityState() : documentState.visibilityState; },
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === '[role="dialog"]') return [list.dialog];
      if (selector === 'main header') return Number.isSafeInteger(profileCount) ? [header] : [];
      if (selector === 'a[role="link"], a[href="#"]') return Number.isSafeInteger(profileCount) ? [countLink] : [];
      return [];
    },
  };
  const context = vm.createContext({
    chrome: { runtime: { onMessage: { addListener() {} } } }, console, crypto: webcrypto, document,
    getComputedStyle: element => ({ display: 'block', visibility: 'visible', overflowY: element === list.scroller ? 'auto' : 'visible' }),
    location: { href: 'https://www.instagram.com/demo_creator/followers/', pathname: '/demo_creator/' },
    clearTimeout, setTimeout,
  });
  vm.runInContext(labels, context);
  vm.runInContext(source, context);
  return context.InstaToolboxInstagramInspector;
}

test('exhausting the bounded scroll budget is reported as a scroll limit, not an unexplained mismatch', async () => {
  const list = lazyList({ total: 400 });
  const inspector = listInspector(list, { profileCount: 400 });
  const result = await inspector.collectAccountList({ settleMs: 0, maxScrolls: 6, listType: 'followers' });
  assert.ok(result.accounts.length < 400);
  assert.equal(result.complete, false);
  assert.equal(result.reason, 'list-scroll-limit');
});

test('a native list read while the tab is hidden waits for the tab instead of ending truncated', async () => {
  let hiddenChecks = 0;
  // Long enough that the unfixed reader's ten quiet rounds end the list first.
  const state = { visibilityState: () => (hiddenChecks++ < 30 ? 'hidden' : 'visible') };
  const list = lazyList({ total: 120, visible: () => state.visibilityState() === 'visible' });
  const inspector = listInspector(list, { profileCount: 120, documentState: state });
  const result = await inspector.collectAccountList({ settleMs: 0, maxScrolls: 200, listType: 'followers' });
  assert.equal(result.accounts.length, 120);
  assert.equal(result.complete, true);
  assert.equal(result.reason, 'list-complete');
});

test('a native list that stays hidden ends with an explicit hidden-tab reason', async () => {
  const state = { visibilityState: 'hidden' };
  const list = lazyList({ total: 120, visible: () => false });
  const inspector = listInspector(list, { profileCount: 120, documentState: state });
  const progress = [];
  const result = await inspector.collectAccountList({ settleMs: 0, maxScrolls: 200, listType: 'followers',
    hiddenWaitMs: 50, onProgress: event => progress.push(event) });
  assert.equal(result.accounts.length, 25);
  assert.equal(result.complete, false);
  assert.equal(result.reason, 'list-tab-hidden');
  assert.ok(progress.some(event => event.tabHidden === true), 'progress tells the panel the tab must stay visible');
});

// Minimal native-checker fixture: exact profile header, counters and a
// recycled dialog that renders three rows at a time.
function nativeFixture({ names, fakeClock = true }) {
  const counts = { followers: names.length, following: 1 };
  let active = null;
  let clock = Date.now();
  class Clock extends Date { static now() { return clock; } }
  const node = (text, attrs = {}) => ({ textContent: text, isConnected: true, getAttribute: name => attrs[name] ?? null,
    getClientRects: () => [{}], closest: () => null, querySelectorAll: () => [], querySelector: () => null });
  const identity = node('fixture_owner');
  const controls = ['followers', 'following'].map(type => {
    const control = node(`${counts[type]} ${type}`, { href: `/fixture_owner/${type}/`, role: 'link' });
    control.click = () => {
      const rows = type === 'followers' ? names : [names[0]];
      const modal = node(type === 'followers' ? 'Followers' : 'Following', { role: 'dialog' });
      const scroller = { ...node(''), isScroller: true, clientHeight: 100, scrollHeight: rows.length * 50, _top: 0,
        get scrollTop() { return this._top; }, set scrollTop(v) { this._top = Math.max(0, Math.min(v, this.scrollHeight - this.clientHeight)); } };
      const close = node('', { 'aria-label': 'Close' });
      close.click = () => { active = null; };
      modal.querySelectorAll = selector => selector === 'a[href^="/"]'
        ? rows.slice(Math.floor(scroller.scrollTop / 50), Math.floor(scroller.scrollTop / 50) + 3).map(n => node(n, { href: `/${n}/` }))
        : selector === 'button, [role="button"]' ? [close] : selector === 'div, ul, section' ? [scroller] : [];
      active = modal;
    };
    return control;
  });
  const header = node('fixture_owner profile');
  header.contains = element => element === identity || controls.includes(element);
  header.querySelectorAll = selector => selector === 'a[role="link"], a[href="#"]' ? controls : [identity, ...controls];
  const document = { body: { innerText: '' }, querySelector: () => null,
    querySelectorAll: selector => selector === 'main header' ? [header]
      : selector === '[role="dialog"]' ? active ? [active] : []
        : selector === 'a[role="link"], a[href="#"]' ? controls : [] };
  const context = vm.createContext({ URL, AbortController, document, clearTimeout, Date: fakeClock ? Clock : Date,
    location: { origin: 'https://www.instagram.com', pathname: '/fixture_owner/', href: 'https://www.instagram.com/fixture_owner/' },
    setTimeout: (callback, ms) => setTimeout(() => { clock += ms; callback(); }, Math.min(ms, 1)),
    getComputedStyle: element => ({ display: 'block', visibility: 'visible', opacity: '1', overflowY: element.isScroller ? 'auto' : 'visible' }),
    InstaToolboxInstagramViewer: { inspect: () => ({ accountVerified: true, accountId: 'fixture_viewer' }) },
    chrome: { runtime: { onMessage: { addListener() {} } } } });
  vm.runInContext(labels, context);
  vm.runInContext(source, context);
  return context.InstaToolboxInstagramInspector;
}

test('a native read that reaches the run deadline keeps its rows labelled as a time limit', async () => {
  const names = Array.from({ length: 60 }, (_, index) => `deadline_fixture_${index}`);
  const inspector = nativeFixture({ names });
  await assert.rejects(inspector.fetchFollowerComparison({
    username: 'fixture_owner', allowNativeListFallback: true, maxDurationMs: 3_000,
    setTimer: () => 0, clearTimer: () => {},
    fetchImpl: async () => retiredLookup(),
  }), error => {
    assert.equal(error.code, 'time-limit');
    assert.ok(error.partialResult?.followers.length > 0, 'rows read before the deadline are retained');
    assert.equal(error.partialResult.complete.followers, false);
    assert.equal(error.partialResult.reasons.followers, 'time-limit',
      'a deadline is not a changed profile or list');
    return true;
  });
  const diagnostics = inspector.normalizeFollowerDiagnostics({ reasons: { followers: 'time-limit', following: 'native-scroll-limit' } });
  assert.equal(diagnostics.reasons.followers, 'time-limit');
  assert.equal(diagnostics.reasons.following, 'native-scroll-limit');
  const details = inspector.followerComparisonSummary({ followers: [{ username: 'a' }], following: [],
    verified: { followers: true, following: true }, complete: { followers: false, following: false },
    reasons: { followers: 'time-limit', following: 'native-tab-hidden' } }).details;
  assert.match(details[0], /read limit/i);
  assert.match(details[1], /visible/i);
});
