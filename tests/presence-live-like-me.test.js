import assert from 'node:assert/strict';
import test from 'node:test';
import { LIVE_HOURLY_CAPS, PRESENCE_PACES, createPresenceSession, normalizePresenceSessionOptions } from '../extension/presence-session.js';
import { mountPresenceSessionPanel } from '../extension/presence-session-panel.js';

// 4.7.0 Live Like Me: long runs keep going past a single unconfirmed result,
// can stay under an hourly pace per activity, offer a calmer pace, and count
// what each activity did.

const NOW = Date.parse('2026-11-30T20:00:00Z');
const candidate = (action, id) => ({ action, id, label: id });

function lockManager() {
  return { async request(name, _options, callback) { return callback({ name, mode: 'exclusive' }); } };
}

function liveFixture({ ids = 10, execute, wait, now }) {
  const posts = Array.from({ length: ids }, (_, index) => candidate('likePosts', `post:${index}`));
  const calls = [];
  let session;
  session = createPresenceSession({
    nativeActions: {
      inspectContext: () => ({ accountVerified: true, usable: true, accountId: 'viewer', accountKey: 'viewer' }),
      async find(action, { seen }) { return action === 'likePosts' ? posts.find(row => !seen.has(row.id)) || null : null; },
      async execute(action, target) { calls.push(target.id); return execute(target, calls.length); },
    },
    locks: lockManager(), now, random: () => 0, minDelayMs: 0, maxDelayMs: 0,
    wait: (ms) => wait(ms, session),
  });
  return { session: () => session, calls };
}

test('Live Like Me skips one unconfirmed result and keeps going', async () => {
  let clock = NOW;
  const f = liveFixture({
    execute: (target, count) => (count === 2 ? { verified: false, uncertain: true, reason: 'like-not-confirmed' } : { verified: true }),
    wait: async (ms, session) => { clock += ms; if (session.snapshot().completed >= 4) session.stop(); },
    now: () => clock,
  });
  const review = f.session().createReview({ accountId: 'viewer', options: { mode: 'live', actions: { likePosts: true } } });
  const result = await f.session().start(review);
  assert.equal(result.status, 'stopped', 'the run continued until Stop instead of needing attention');
  assert.equal(result.completed, 4);
  assert.equal(result.uncertain, 1);
  assert.equal(result.counts.likePosts, 4);
  assert.ok(result.results.some(entry => entry.status === 'uncertain' && entry.id === 'post:1'));
});

test('three unconfirmed results in a row still stop Live Like Me for a look', async () => {
  const f = liveFixture({
    execute: () => ({ verified: false, uncertain: true, reason: 'like-not-confirmed' }),
    wait: async () => {},
    now: (() => { let clock = NOW; return () => (clock += 1_000); })(),
  });
  const review = f.session().createReview({ accountId: 'viewer', options: { mode: 'live', actions: { likePosts: true } } });
  const result = await f.session().start(review);
  assert.equal(result.status, 'needs-attention');
  assert.equal(result.uncertain, 3);
  assert.equal(f.calls.length, 3);
});

test('a quick session still stops on its first unconfirmed result', async () => {
  const f = liveFixture({ execute: () => ({ verified: false, uncertain: true }), wait: async () => {}, now: () => NOW });
  const review = f.session().createReview({ accountId: 'viewer', options: { maxActions: 5, actions: { likePosts: true } } });
  const result = await f.session().start(review);
  assert.equal(result.status, 'needs-attention');
  assert.equal(f.calls.length, 1);
});

test('hourly limits pause a capped activity until its oldest action is an hour old', async () => {
  let clock = NOW;
  const waits = [];
  const cap = LIVE_HOURLY_CAPS.likePosts;
  const f = liveFixture({
    ids: cap + 5,
    execute: () => ({ verified: true }),
    wait: async (ms, session) => {
      waits.push({ ms, reason: session.snapshot().waitingReason });
      clock += ms;
      if (session.snapshot().completed > cap) session.stop();
    },
    now: () => clock,
  });
  const review = f.session().createReview({ accountId: 'viewer',
    options: { mode: 'live', hourlyLimits: true, liveDurationMinutes: 180, actions: { likePosts: true } } });
  const result = await f.session().start(review);
  assert.equal(result.completed, cap + 1, 'the run resumed after the pause');
  const pause = waits.find(entry => entry.reason === 'hourly-limit');
  assert.ok(pause, 'it waited for the hourly pace instead of liking more');
  assert.equal(pause.ms, 60 * 60_000);
});

test('without hourly limits a live run is not capped', async () => {
  const cap = LIVE_HOURLY_CAPS.likePosts;
  const f = liveFixture({
    ids: cap + 5,
    execute: () => ({ verified: true }),
    wait: async (_ms, session) => { if (session.snapshot().completed >= cap + 2) session.stop(); },
    now: () => NOW,
  });
  const review = f.session().createReview({ accountId: 'viewer', options: { mode: 'live', actions: { likePosts: true } } });
  assert.equal(review.options.hourlyLimits, false, 'older saved settings and direct callers keep the original behaviour');
  const result = await f.session().start(review);
  assert.equal(result.completed, cap + 2);
});

test('the pace choice sets the spacing between actions', async () => {
  for (const [pace, [low, high]] of [['relaxed', [6_000, 15_000]], ['slow', [15_000, 45_000]]]) {
    const waits = [];
    const f = liveFixture({
      ids: 3,
      execute: () => ({ verified: true }),
      wait: async (ms, session) => { waits.push(ms); if (session.snapshot().completed >= 2) session.stop(); },
      now: () => NOW,
    });
    const review = f.session().createReview({ accountId: 'viewer', options: { mode: 'live', pace, actions: { likePosts: true } } });
    await f.session().start(review);
    assert.ok(waits.length > 0);
    assert.ok(waits.every(ms => ms >= low && ms <= high), `${pace}: ${waits.join(',')}`);
  }
  assert.equal(normalizePresenceSessionOptions({ pace: 'warp' }).pace, 'normal');
  assert.deepEqual(Object.keys(PRESENCE_PACES), ['normal', 'relaxed', 'slow']);
});

class Element {
  constructor(tagName) {
    this.tagName = tagName; this.children = []; this.attributes = new Map(); this.listeners = new Map();
    this.value = ''; this.checked = false; this.hidden = false; this.disabled = false;
  }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return (this.text || '') + this.children.map(child => child.textContent).join(''); }
  set value(value) {
    const text = String(value);
    this.selectedValue = this.tagName === 'select' ? (this.children.some(option => option.value === text) ? text : '') : text;
  }
  get value() { return this.selectedValue || ''; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.text = ''; this.children = [...nodes]; }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  removeEventListener(type) { this.listeners.delete(type); }
  remove() {}
  all() { return this.children.flatMap(child => [child, ...child.all()]); }
  fire(type) { return this.listeners.get(type)?.(); }
}

function panelFixture(saved) {
  const document = { createElement: tag => new Element(tag), createTextNode: text => { const node = new Element('#text'); node.textContent = text; return node; } };
  const container = document.createElement('div');
  let preferences = saved;
  let snapshot = { status: 'idle', results: [], completed: 0 };
  const panel = mountPresenceSessionPanel({ container, document, window: {}, now: () => NOW,
    session: { snapshot: () => snapshot, createReview: value => value, start: async () => snapshot, stop: () => false },
    inspectAccount: () => ({ accountVerified: true, usable: true, accountId: 'owner', accountKey: 'owner-key' }),
    confirmAction: async ({ binding }) => binding,
    readPreferences: () => preferences, writePreferences: value => { preferences = value; } });
  const attr = name => container.all().find(node => node.attributes.has(name));
  const choice = value => container.all().find(node => node.attributes.get('data-presence-mode-choice') === value);
  return { panel, container, attr, choice, preferences: () => preferences, render: value => { snapshot = value; panel.render(value); } };
}

test('Presence opens on Live Like Me with hourly limits on for a new user', () => {
  const f = panelFixture(null);
  const heading = f.container.all().find(node => node.tagName === 'h2');
  assert.equal(heading.textContent, 'Live Like Me');
  assert.equal(f.attr('data-presence-mode').value, 'live');
  assert.equal(f.choice('live').attributes.get('aria-checked'), 'true');
  assert.equal(f.attr('data-presence-start').textContent, 'Start Live Like Me');
  assert.equal(f.attr('data-presence-hourly').checked, true);
  const order = f.container.all().filter(node => node.attributes.has('data-presence-mode-choice')).map(node => node.textContent);
  assert.deepEqual(order, ['Live Like Me', 'Quick session'], 'Live Like Me comes first');
});

test('the run-style switch changes the saved mode and the Start label', () => {
  const f = panelFixture({ actions: { likePosts: true }, mode: 'live' });
  f.choice('session').fire('click');
  assert.equal(f.attr('data-presence-mode').value, 'session');
  assert.equal(f.preferences().mode, 'session');
  assert.equal(f.attr('data-presence-start').textContent, 'Start quick session');
  assert.equal(f.choice('session').attributes.get('aria-checked'), 'true');
});

test('the live dashboard shows time left, the next action and a counter per activity', () => {
  const f = panelFixture({ actions: { likePosts: true, viewStories: true }, mode: 'live' });
  f.render({ status: 'waiting', waitingReason: 'spacing', mode: 'live', pace: 'normal', completed: 7,
    startedAt: NOW - 30 * 60_000, expiresAt: NOW + 90 * 60_000, nextActionAt: NOW + 4_000,
    enabledActions: ['viewStories', 'likePosts'], counts: { viewStories: 5, likePosts: 2 }, results: [], canStop: true, canPause: true });
  const dashboard = f.attr('data-presence-dashboard');
  assert.equal(dashboard.hidden, false);
  assert.match(dashboard.textContent, /1 h 30 min left/);
  assert.match(dashboard.textContent, /Next in 4 s/);
  assert.match(dashboard.textContent, /5Stories viewed/);
  assert.match(dashboard.textContent, /2Posts liked/);
  f.panel.dispose();
});

test('settings saved before 4.7.0 keep their mode and start with hourly limits on', () => {
  const f = panelFixture({ actions: { likePosts: true }, mode: 'session', maxActions: 10 });
  assert.equal(f.attr('data-presence-mode').value, 'session');
  assert.equal(f.attr('data-presence-hourly').checked, true);
});
