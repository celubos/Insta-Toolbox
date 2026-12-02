import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

import {
  BLOCK_PHRASES, PAGE_FUNCTIONS, PAGE_LABELS, actionArgs, buildActionScript, normalizePageResult, pageActions,
} from '../extension/live/page-actions.js';

// --- A small fake DOM: just what the page functions use ---

function parseSelector(selector) {
  return selector.split(',').map((part) => part.trim()).map((part) => {
    const match = part.match(/^([a-z0-9]+)?((?:\[[^\]]+\])*)$/i);
    if (!match) throw new Error(`Unsupported selector ${part}`);
    const tag = match[1]?.toLowerCase();
    const attrs = [...(match[2] || '').matchAll(/\[([a-z-]+)(?:(\^?=)"([^"]*)")?\]/g)]
      .map(([, name, op, value]) => ({ name, op, value }));
    return (node) => (!tag || node.tag === tag) && attrs.every(({ name, op, value }) => {
      const actual = node.getAttribute(name);
      if (actual === null) return false;
      if (!op) return true;
      return op === '=' ? actual === value : actual.startsWith(value);
    });
  });
}

class FakeElement {
  constructor(tag, attrs = {}, children = [], { text = '', rect = { width: 40, height: 40 }, style = {} } = {}) {
    this.tag = tag.toLowerCase();
    this.attrs = new Map(Object.entries(attrs).map(([key, value]) => [key, String(value)]));
    this.children = [];
    this.parentElement = null;
    this.text = text;
    this.rect = rect;
    this.style = style;
    this.onClick = null;
    this.clicks = 0;
    this.append(...children);
  }

  append(...nodes) {
    for (const node of nodes.flat()) {
      if (!node) continue;
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }

  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    this.parentElement = null;
  }

  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  get hidden() { return this.attrs.has('hidden'); }
  get textContent() { return this.text + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) { this.text = String(value); this.children = []; }
  get innerText() { return this.tag === 'title' ? '' : this.text + this.children.map((child) => child.innerText).join(''); }
  get isConnected() {
    let node = this;
    while (node.parentElement) node = node.parentElement;
    return node.tag === '#document';
  }

  contains(other) {
    for (let node = other; node; node = node.parentElement) if (node === this) return true;
    return false;
  }

  * descendants() {
    for (const child of this.children) {
      yield child;
      yield* child.descendants();
    }
  }

  querySelectorAll(selector) {
    const tests = parseSelector(selector);
    return [...this.descendants()].filter((node) => tests.some((check) => check(node)));
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

  closest(selector) {
    const tests = parseSelector(selector);
    for (let node = this; node && node.tag !== '#document'; node = node.parentElement) {
      if (tests.some((check) => check(node))) return node;
    }
    return null;
  }

  getBoundingClientRect() { return { ...this.rect }; }

  click() {
    this.clicks += 1;
    this.onClick?.(this);
  }
}

const h = (tag, attrs = {}, ...children) => new FakeElement(tag, attrs, children);
const t = (tag, text, attrs = {}, options = {}) => new FakeElement(tag, attrs, [], { text, ...options });
// An icon button the way Instagram draws Like: an svg with a label and a title.
const iconButton = (label, size = 24) => h('div', { role: 'button' },
  new FakeElement('svg', { 'aria-label': label }, [t('title', label)], { rect: { width: size, height: size } }));

function context(doc, pathname) {
  let clock = 0;
  return {
    doc,
    loc: { pathname },
    style: (node) => node.style,
    wait: async (ms) => { clock += ms; },
    now: () => clock,
    labels: PAGE_LABELS,
    blocks: BLOCK_PHRASES,
  };
}

function profilePage({ username = 'new_person', label = 'Follow', posts = ['AAAAA1', 'BBBBB2', 'CCCCC3'] } = {}) {
  const control = t('button', label);
  const header = h('header', {}, t('h2', username), control, t('button', 'Message'));
  const grid = posts.map((code, index) => h('a', { href: index === 1 ? `/${username}/p/${code}/` : `/p/${code}/` }));
  const main = h('main', {}, header, ...grid, h('a', { href: '/p/OTHER99/' }, t('span', 'hidden', {}, { rect: { width: 0, height: 0 } })));
  main.children.at(-1).rect = { width: 0, height: 0 };
  const doc = h('#document', {}, h('body', {}, main));
  return { doc, control, header, main, ctx: context(doc, `/${username}/`) };
}

// --- Labels ---

test('the label table is exact, normalised, and keeps the reviewed English relationship labels', async () => {
  const source = await readFile(new URL('../extension/action-labels.js', import.meta.url), 'utf8');
  const sandbox = vm.createContext({});
  vm.runInContext(source, sandbox);
  const reviewed = sandbox.__instaToolboxActionLabels;
  for (const label of reviewed.relationshipLabels) {
    const relationship = reviewed.relationshipForLabel(label);
    const kind = relationship === 'not-following' ? 'follow' : relationship;
    assert.ok(PAGE_LABELS[kind].includes(label), `${label} is a ${kind} label`);
  }
  const seen = new Map();
  for (const [kind, labels] of Object.entries(PAGE_LABELS)) {
    for (const label of labels) {
      assert.equal(label, pageActions.normalizeLabel(label), `${label} is stored normalised`);
      assert.equal(seen.has(label), false, `${label} belongs to one kind only (${seen.get(label)} and ${kind})`);
      seen.set(label, kind);
    }
  }
  assert.equal(pageActions.normalizeLabel('  J’AIME '), 'j\'aime');
  assert.equal(pageActions.normalizeLabel('GEFÄLLT MIR'), 'gefällt mir');
  for (const phrase of BLOCK_PHRASES) assert.equal(phrase, phrase.toLowerCase());
});

test('controls match by exact localised label, inside the expected scope only', () => {
  for (const [label, kind] of [['Follow', 'follow'], ['Seguir', 'follow'], ['Folgen', 'follow'], ['Abonné(e)', 'following'], ['Siguiendo', 'following'], ['Angefragt', 'requested']]) {
    const { ctx } = profilePage({ label });
    const found = pageActions.relationship(ctx, 'new_person');
    assert.equal(found.state, kind, label);
  }
  // "Followers" or "Follow requests" are not Follow; a count link is not a button.
  const { ctx, header } = profilePage({ label: 'Follow requests' });
  header.append(h('a', { href: '/new_person/followers/' }, t('span', '120 followers')));
  assert.equal(pageActions.relationship(ctx, 'new_person').state, '');
  // Two Follow buttons in the header is not exact.
  const twice = profilePage();
  twice.header.append(t('button', 'Follow'));
  assert.equal(pageActions.relationship(twice.ctx, 'new_person').control, null);
  // A Follow button somewhere else (suggestions) is never used.
  const elsewhere = profilePage({ label: 'Message' });
  elsewhere.main.append(h('aside', {}, t('button', 'Follow')));
  assert.equal(pageActions.relationship(elsewhere.ctx, 'new_person').state, '');
  // A hidden button does not count.
  const hidden = profilePage();
  hidden.control.setAttribute('aria-hidden', 'true');
  assert.equal(pageActions.relationship(hidden.ctx, 'new_person').state, '');
  // The header must name the expected account.
  const wrong = profilePage({ username: 'someone_else' });
  assert.equal(pageActions.profileHeader(wrong.ctx, 'new_person'), null);
});

test('the grid gives the first visible post shortcodes of that profile', () => {
  const { ctx, main } = profilePage({ posts: ['AAAAA1', 'BBBBB2', 'CCCCC3', 'DDDDD4', 'EEEEE5', 'FFFFF6', 'GGGGG7'] });
  main.append(h('a', { href: '/someone/p/ZZZZZ9/' }), h('a', { href: '/explore/' }), h('a', { href: 'https://example.com/p/YYYYY8/' }));
  assert.deepEqual(pageActions.postShortcodes(ctx, 'new_person', 6), ['AAAAA1', 'BBBBB2', 'CCCCC3', 'DDDDD4', 'EEEEE5', 'FFFFF6']);
  assert.deepEqual(pageActions.postShortcodes(ctx, 'new_person', 2), ['AAAAA1', 'BBBBB2']);
});

// --- Follow ---

test('follow clicks Follow once and is confirmed by Following or Requested', async () => {
  const page = profilePage();
  page.control.onClick = (node) => { node.textContent = 'Following'; };
  const result = await pageActions.followAction(page.ctx, { username: 'new_person' });
  assert.deepEqual(result, { ok: true, state: 'following', posts: ['AAAAA1', 'BBBBB2', 'CCCCC3'] });
  assert.equal(page.control.clicks, 1);

  const privateAccount = profilePage({ posts: [] });
  privateAccount.control.onClick = (node) => { node.textContent = 'Requested'; };
  assert.deepEqual(await pageActions.followAction(privateAccount.ctx, { username: 'new_person' }), { ok: true, state: 'requested', posts: [] });

  const silent = profilePage();
  const failed = await pageActions.followAction(silent.ctx, { username: 'new_person' });
  assert.equal(failed.kind, 'failed');
  assert.match(failed.reason, /did not confirm/);
  assert.equal(silent.control.clicks, 1, 'one click, never a second');

  const already = profilePage({ label: 'Following' });
  assert.equal((await pageActions.followAction(already.ctx, { username: 'new_person' })).kind, 'skipped');
  assert.equal(already.control.clicks, 0);

  const elsewhere = profilePage();
  elsewhere.ctx.loc.pathname = '/another_person/';
  assert.equal((await pageActions.followAction(elsewhere.ctx, { username: 'new_person' })).kind, 'failed');
  assert.equal(elsewhere.control.clicks, 0);

  // Live 2026-12-01: the Following button carries a down-chevron svg whose
  // <title> joins its textContent ("followingdown chevron icon"). All three
  // live follows went through but were reported as not confirmed.
  const chevron = profilePage();
  chevron.control.onClick = (node) => {
    node.textContent = 'Following';
    node.append(new FakeElement('svg', {}, [t('title', 'Down chevron icon')], { rect: { width: 12, height: 12 } }));
  };
  assert.deepEqual(await pageActions.followAction(chevron.ctx, { username: 'new_person' }),
    { ok: true, state: 'following', posts: ['AAAAA1', 'BBBBB2', 'CCCCC3'] });
  assert.equal(chevron.control.textContent.toLowerCase(), 'followingdown chevron icon', 'the page really reads like this');

  // Live 2026-12-01: right after a follow Instagram opens "Suggested for
  // you" inside the header, with a Follow button per suggestion.
  const suggestions = profilePage();
  suggestions.control.onClick = (node) => {
    node.textContent = 'Following';
    for (let index = 0; index < 10; index += 1) suggestions.header.append(t('button', 'Follow'));
  };
  assert.deepEqual(await pageActions.followAction(suggestions.ctx, { username: 'new_person' }),
    { ok: true, state: 'following', posts: ['AAAAA1', 'BBBBB2', 'CCCCC3'] });
  // The same, when Instagram swaps the button for a new one.
  const replaced = profilePage();
  replaced.control.onClick = (node) => {
    node.remove();
    replaced.header.append(t('button', 'Following'), ...Array.from({ length: 10 }, () => t('button', 'Follow')));
  };
  assert.equal((await pageActions.followAction(replaced.ctx, { username: 'new_person' })).ok, true);

  const flipsBack = profilePage();
  let reads = 0;
  flipsBack.control.onClick = (node) => { node.textContent = 'Following'; };
  const original = flipsBack.ctx.wait;
  flipsBack.ctx.wait = async (ms) => { await original(ms); reads += 1; if (ms >= 1_000) flipsBack.control.textContent = 'Follow'; };
  const reverted = await pageActions.followAction(flipsBack.ctx, { username: 'new_person' });
  assert.equal(reverted.kind, 'failed');
  assert.match(reverted.reason, /did not stick/);
  assert.ok(reads >= 1);
});

test('an action block, a challenge and a sign-in page are reported, not carried on', async () => {
  const blocked = profilePage();
  blocked.control.onClick = () => {
    blocked.doc.append(h('div', { role: 'dialog' }, t('h3', 'Try Again Later'), t('p', 'We restrict certain activity to protect our community.')));
  };
  const answer = await pageActions.followAction(blocked.ctx, { username: 'new_person' });
  assert.equal(answer.ok, false);
  assert.equal(answer.kind, 'blocked');

  const spanish = profilePage();
  spanish.doc.append(h('div', { role: 'dialog' }, t('p', 'Inténtalo de nuevo más tarde')));
  assert.equal((await pageActions.followAction(spanish.ctx, { username: 'new_person' })).kind, 'blocked');
  assert.equal(spanish.control.clicks, 0, 'a block already on screen stops before any click');

  const caption = profilePage();
  caption.main.append(t('p', 'Please try again later, said the caption'));
  assert.equal(pageActions.pageProblem(caption.ctx), null, 'page text outside a dialog is not a block');

  const challenge = profilePage();
  challenge.ctx.loc.pathname = '/challenge/AbC/';
  assert.deepEqual(await pageActions.followAction(challenge.ctx, { username: 'new_person' }),
    { ok: false, kind: 'challenge', reason: 'Instagram asked you to confirm your account.' });
  for (const path of ['/auth_platform/codeentry/', '/accounts/suspended/']) {
    challenge.ctx.loc.pathname = path;
    assert.equal(pageActions.pageProblem(challenge.ctx).kind, 'challenge', path);
  }
  const login = profilePage();
  login.ctx.loc.pathname = '/accounts/login/';
  assert.equal((await pageActions.followAction(login.ctx, { username: 'new_person' })).kind, 'signed-out');
  const prompt = profilePage();
  prompt.doc.append(h('div', { role: 'dialog' }, h('input', { name: 'password', type: 'password' })));
  assert.equal(pageActions.pageProblem(prompt.ctx).kind, 'signed-out');
});

// --- Unfollow ---

function unfollowPage({ dialogNames = true, confirm = 'Unfollow' } = {}) {
  const page = profilePage({ label: 'Following' });
  page.control.onClick = () => {
    const confirmButton = t('button', confirm);
    confirmButton.onClick = () => {
      dialog.remove();
      page.control.textContent = 'Follow';
    };
    const dialog = h('div', { role: 'dialog' },
      dialogNames ? h('a', { href: '/new_person/' }, t('span', 'new_person')) : t('span', 'Options'),
      t('button', 'Add to close friends list'), t('button', 'Mute'), confirmButton);
    page.doc.append(dialog);
  };
  return page;
}

test('an unfollow dialog names the account only as a whole username', () => {
  const names = PAGE_FUNCTIONS.find((fn) => fn.name === 'dialogNamesUsername');
  const dialog = (text) => t('div', text, { role: 'dialog' });
  assert.equal(names(dialog('Unfollow @new.person?'), 'new.person'), true);
  assert.equal(names(dialog('new.person'), 'new.person'), true);
  assert.equal(names(dialog('Unfollow new.person.two?'), 'new.person'), false, 'a longer name is another account');
  assert.equal(names(dialog('Unfollow anew.person?'), 'new.person'), false);
  assert.equal(names(dialog('Unfollow newxperson?'), 'new.person'), false, 'a dot is a dot, not any character');
  assert.equal(names(dialog('Unfollow new_person and new.person?'), 'new.person'), true, 'a later whole match counts');
});

test('unfollow opens Following, clicks the exact Unfollow of a dialog naming the account, and confirms Follow', async () => {
  const page = unfollowPage();
  assert.deepEqual(await pageActions.unfollowAction(page.ctx, { username: 'new_person' }), { ok: true, state: 'follow', posts: [] });

  const vague = unfollowPage({ dialogNames: false });
  const refused = await pageActions.unfollowAction(vague.ctx, { username: 'new_person' });
  assert.equal(refused.kind, 'failed');
  assert.match(refused.reason, /unfollow-confirmation-not-exact/);
  assert.equal(vague.control.textContent, 'Following', 'nothing was unfollowed');

  const german = unfollowPage({ confirm: 'Nicht mehr folgen' });
  german.control.textContent = 'Gefolgt';
  assert.equal((await pageActions.unfollowAction(german.ctx, { username: 'new_person' })).ok, true);

  const gone = profilePage({ label: 'Follow' });
  assert.deepEqual(await pageActions.unfollowAction(gone.ctx, { username: 'new_person' }),
    { ok: false, kind: 'skipped', reason: 'You no longer follow this account.' });
  const missing = profilePage({ username: 'someone_else' });
  missing.ctx.loc.pathname = '/new_person/';
  assert.equal((await pageActions.unfollowAction(missing.ctx, { username: 'new_person' })).kind, 'skipped');
});

// --- Like ---

function postPage({ shortcode = 'AAAAA1', liked = false } = {}) {
  const like = iconButton(liked ? 'Unlike' : 'Like');
  const comments = h('ul', {}, h('li', {}, t('span', 'nice'), iconButton('Like', 12)), h('li', {}, iconButton('Like', 12)));
  const main = h('main', {}, h('article', {}, h('section', {}, like, iconButton('Comment'), iconButton('Save')), comments));
  const doc = h('#document', {}, h('body', {}, main));
  return { doc, like, ctx: context(doc, `/p/${shortcode}/`) };
}

test('like uses the post\'s full-size Like, not a comment\'s, and is confirmed by Unlike', async () => {
  const page = postPage();
  page.like.onClick = (node) => {
    const svg = node.querySelector('svg');
    svg.setAttribute('aria-label', 'Unlike');
    svg.children[0].textContent = 'Unlike';
  };
  assert.deepEqual(await pageActions.likeAction(page.ctx, { shortcode: 'AAAAA1' }), { ok: true, state: 'liked', posts: [] });
  assert.equal(page.like.clicks, 1);

  const already = postPage({ liked: true });
  assert.equal((await pageActions.likeAction(already.ctx, { shortcode: 'AAAAA1' })).kind, 'skipped');
  const elsewhere = postPage({ shortcode: 'OTHER11' });
  assert.equal((await pageActions.likeAction(elsewhere.ctx, { shortcode: 'AAAAA1' })).kind, 'failed');
  assert.equal(elsewhere.like.clicks, 0);
  const prefixed = postPage();
  prefixed.ctx.loc.pathname = '/new_person/p/AAAAA1/';
  assert.equal(pageActions.onPost(prefixed.ctx, 'AAAAA1'), true);
  const italian = postPage();
  italian.like.querySelector('svg').setAttribute('aria-label', 'Mi piace');
  italian.like.querySelector('title').textContent = 'Mi piace';
  assert.equal(pageActions.postLikeControl(italian.ctx).state, 'like');
});

// --- The script the main process runs ---

test('the isolated-world script is self-contained and answers like the functions do', async () => {
  for (const fn of PAGE_FUNCTIONS) {
    // Only arguments and the other page functions: no module constants, and
    // nothing that reaches Instagram's tokens, cookies or the network.
    assert.doesNotMatch(fn.toString(), /PAGE_LABELS|BLOCK_PHRASES|POSTS_PER_PROFILE|ENTRY\b|RESULT_KINDS/, fn.name);
    assert.doesNotMatch(fn.toString(), /\bimport\b|require\(|fetch\(|XMLHttpRequest|cookie|csrf|fb_dtsg|localStorage/i, fn.name);
  }
  const page = profilePage();
  page.control.onClick = (node) => { node.textContent = 'Following'; };
  const script = buildActionScript('follow', { username: '@New_Person' });
  assert.match(script, /^\(async \(\) => \{/);
  const sandbox = vm.createContext({
    document: page.doc,
    location: page.ctx.loc,
    getComputedStyle: (node) => node.style,
    setTimeout,
    URL,
  });
  const answer = await vm.runInContext(script, sandbox, { timeout: 5_000 });
  assert.deepEqual(JSON.parse(JSON.stringify(answer)), { ok: true, state: 'following', posts: ['AAAAA1', 'BBBBB2', 'CCCCC3'] });

  const broken = vm.createContext({ document: null, location: { pathname: '/new_person/' }, getComputedStyle: () => ({}), setTimeout, URL });
  const failure = await vm.runInContext(buildActionScript('unfollow', { username: 'new_person' }), broken);
  assert.equal(failure.ok, false);
  assert.equal(failure.kind, 'failed');
  assert.match(failure.reason, /^The page script stopped/);

  assert.throws(() => buildActionScript('comment', { username: 'x' }), /Unknown page action/);
  assert.throws(() => buildActionScript('follow', { username: 'not a name' }), /needs a username/);
  assert.throws(() => buildActionScript('like', { shortcode: '../x' }), /shortcode/);
  assert.deepEqual(actionArgs('like', { shortcode: 'AAAAA1', username: '@Sam' }), { shortcode: 'AAAAA1', username: 'sam' });
  assert.throws(() => buildActionScript('follow', { username: 'abc"});alert(1)//' }), /needs a username/, 'only clean usernames reach the script');
});

test('page answers are checked before the main process trusts them', () => {
  assert.deepEqual(normalizePageResult({ ok: true, state: 'following', posts: ['AAAAA1', 'AAAAA1', '../bad', 7, 'BBBBB2'] }),
    { ok: true, state: 'following', posts: ['AAAAA1', 'BBBBB2'] });
  assert.deepEqual(normalizePageResult({ ok: false, kind: 'blocked', reason: 'x'.repeat(500) }).reason.length, 200);
  assert.deepEqual(normalizePageResult({ ok: false, kind: 'explode' }), { ok: false, kind: 'failed', reason: 'The action did not go through.' });
  assert.deepEqual(normalizePageResult(undefined), { ok: false, kind: 'failed', reason: 'The page gave no answer.' });
  assert.equal(normalizePageResult({ ok: 'yes' }).ok, false);
});
