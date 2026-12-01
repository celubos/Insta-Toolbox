// Live Like Me (app): the small page scripts the Instagram window runs.
//
// The main process navigates the Instagram window to a profile or a post,
// waits for it to settle, then runs one action here in an isolated world
// (webContents.executeJavaScriptInIsolatedWorld). Each action:
// - checks the page is the expected profile or post;
// - finds the one control by its localised label, matched exactly, inside the
//   profile header or among the post's full-size controls;
// - clicks it once and confirms the state change that follows (Following or
//   Requested after Follow, Follow after Unfollow, Unlike after Like);
// - reports an action block ("Try again later", "Action blocked"), a
//   challenge or a sign-in page instead of carrying on;
// - on a profile, returns the shortcodes of the first posts in its grid so
//   the planner can queue a few likes.
//
// `buildActionScript` puts the source text of these functions into one
// script, so each function uses only its arguments, the DOM and the other
// functions in PAGE_FUNCTIONS. They never read Instagram tokens, cookies or
// headers, and they never type anything.
//
// Answers: { ok: true, state, posts }
//       or { ok: false, kind: 'failed' | 'blocked' | 'challenge' | 'signed-out' | 'skipped', reason }.

export const RESULT_KINDS = Object.freeze(['failed', 'blocked', 'challenge', 'signed-out', 'skipped']);

// Button labels, normalised (NFKC, single spaces, lower case, straight
// apostrophes). The English rows are the relationship labels of
// extension/action-labels.js (a test keeps them in step); the other
// languages follow Instagram's web wording and need a live check per
// language before they are relied on.
export const PAGE_LABELS = Object.freeze({
  follow: Object.freeze([
    'follow', 'follow back',
    'seguir', 'seguir también', 'seguir de volta',
    'suivre', 'suivre en retour',
    'folgen', 'zurückfolgen',
    'segui', 'segui anche tu',
    'volgen', 'terugvolgen',
    'takip et', 'sen de takip et',
    'ikuti', 'ikuti balik',
  ]),
  following: Object.freeze([
    'following',
    'siguiendo', 'seguindo',
    'abonné(e)', 'abonné', 'abonnée',
    'gefolgt',
    'segui già',
    'volgend',
    'takiptesin',
    'mengikuti',
  ]),
  requested: Object.freeze([
    'requested',
    'solicitado', 'solicitada',
    'demandé', 'demande envoyée',
    'angefragt',
    'richiesta inviata',
    'aangevraagd',
    'istek gönderildi',
    'diminta',
  ]),
  unfollow: Object.freeze([
    'unfollow',
    'dejar de seguir', 'deixar de seguir',
    'se désabonner', 'ne plus suivre',
    'nicht mehr folgen',
    'non seguire più',
    'niet meer volgen',
    'takibi bırak',
    'berhenti mengikuti',
  ]),
  like: Object.freeze([
    'like',
    'me gusta', 'curtir',
    'j\'aime',
    'gefällt mir',
    'mi piace',
    'vind ik leuk',
    'beğen',
    'suka',
  ]),
  unlike: Object.freeze([
    'unlike',
    'ya no me gusta', 'descurtir',
    'je n\'aime plus',
    'gefällt mir nicht mehr',
    'non mi piace più',
    'vind ik niet meer leuk',
    'beğenmekten vazgeç',
    'batal suka', 'tidak suka',
  ]),
});

// Words of Instagram's action-block dialogs (lower case, matched inside a
// visible dialog's text only, so a caption never trips them).
export const BLOCK_PHRASES = Object.freeze([
  'try again later',
  'action blocked',
  'we restrict certain activity',
  'we limit how often',
  'feedback_required',
  'inténtalo de nuevo más tarde',
  'tente novamente mais tarde',
  'réessayez plus tard',
  'versuche es später erneut',
  'riprova più tardi',
  'probeer het later opnieuw',
  'daha sonra tekrar dene',
  'coba lagi nanti',
]);

// How many grid posts a profile action reports (the planner keeps 0 to 3).
export const POSTS_PER_PROFILE = 6;

// --- Page functions (copied into the script by source text) ---

function normalizeLabel(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[‘’ʼ]/g, '\'')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function cleanName(value) {
  const name = String(value ?? '').trim().replace(/^@+/, '').toLowerCase();
  return /^[a-z0-9._]{1,30}$/.test(name) ? name : '';
}

function pathUsername(pathname) {
  const match = String(pathname || '').match(/^\/([A-Za-z0-9._]{1,30})\/?$/);
  return match ? match[1].toLowerCase() : '';
}

function hrefPath(node) {
  const raw = node && node.getAttribute ? node.getAttribute('href') : null;
  if (!raw) return '';
  try {
    const url = new URL(raw, 'https://www.instagram.com/');
    return url.origin === 'https://www.instagram.com' ? url.pathname : '';
  } catch {
    return '';
  }
}

function isShown(ctx, node) {
  if (!node || node.isConnected === false) return false;
  if (node.closest && node.closest('[hidden],[aria-hidden="true"],[inert]')) return false;
  const style = ctx.style(node);
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
  const rect = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
  return !rect || (rect.width > 0 && rect.height > 0);
}

// A control's text without its icons: an svg's <title> is part of
// textContent but not of what is shown. Live 2026-12-01, the Following
// button read "followingdown chevron icon" by textContent.
function textWithoutIcons(node) {
  let text = '';
  for (const child of node.childNodes || node.children || []) {
    if (child.nodeType === 3) text += child.nodeValue ?? '';
    else if (String(child.tagName || child.tag || '').toLowerCase() !== 'svg') text += textWithoutIcons(child);
  }
  if (!(node.childNodes || node.children)?.length && node.nodeType !== 3) text += node.text ?? '';
  return text;
}

function controlNames(node) {
  const names = [];
  const add = (value) => {
    const label = normalizeLabel(value);
    if (label && label.length <= 60 && !names.includes(label)) names.push(label);
  };
  add(node.getAttribute ? node.getAttribute('aria-label') : '');
  if (typeof node.innerText === 'string') add(node.innerText);
  add(textWithoutIcons(node));
  add(node.textContent);
  for (const child of node.querySelectorAll('[aria-label]')) add(child.getAttribute('aria-label'));
  for (const child of node.querySelectorAll('title')) add(child.textContent);
  return names;
}

function kindOf(ctx, names, kinds) {
  for (const kind of kinds) {
    const labels = ctx.labels[kind] || [];
    if (names.some((name) => labels.includes(name))) return kind;
  }
  return '';
}

// Visible buttons whose label is exactly one of `kinds`. A matching button
// inside another matching one is the same control: the inner one is kept.
function findControls(ctx, root, kinds) {
  const found = [];
  for (const node of root.querySelectorAll('button,[role="button"]')) {
    if (!isShown(ctx, node)) continue;
    const kind = kindOf(ctx, controlNames(node), kinds);
    if (kind) found.push({ node, kind });
  }
  return found.filter((item) => !found.some((other) => other !== item && item.node.contains(other.node)));
}

function pageProblem(ctx) {
  const path = String(ctx.loc.pathname || '').toLowerCase();
  if (/^\/(?:challenge|auth_platform|accounts\/suspended|accounts\/disabled)(?:\/|$)/.test(path)) {
    return { kind: 'challenge', reason: 'Instagram asked you to confirm your account.' };
  }
  if (/^\/accounts\/login(?:\/|$)/.test(path)) return { kind: 'signed-out', reason: 'Instagram showed its sign-in page.' };
  for (const input of ctx.doc.querySelectorAll('input[name="password"]')) {
    if (isShown(ctx, input)) return { kind: 'signed-out', reason: 'Instagram asked you to sign in.' };
  }
  for (const dialog of ctx.doc.querySelectorAll('[role="dialog"],[role="alertdialog"]')) {
    if (!isShown(ctx, dialog)) continue;
    const text = normalizeLabel(dialog.textContent).slice(0, 4_000);
    const phrase = ctx.blocks.find((entry) => text.includes(entry));
    if (phrase) return { kind: 'blocked', reason: `Instagram said "${phrase}".` };
  }
  return null;
}

// The one visible profile header (inside main) that names `username`.
function profileHeader(ctx, username) {
  const headers = [];
  for (const header of ctx.doc.querySelectorAll('header')) {
    if (!header.closest('main') || !isShown(ctx, header)) continue;
    const names = [];
    for (const node of header.querySelectorAll('a[href],h1,h2,[role="heading"]')) {
      const fromHref = pathUsername(hrefPath(node));
      if (fromHref) names.push(fromHref);
      names.push(cleanName(node.innerText ?? node.textContent));
    }
    if (names.includes(username)) headers.push(header);
  }
  return headers.length === 1 ? headers[0] : null;
}

function relationship(ctx, username) {
  const header = profileHeader(ctx, username);
  if (!header) return { header: null, control: null, state: '', count: 0 };
  const controls = findControls(ctx, header, ['follow', 'following', 'requested']);
  if (controls.length !== 1) return { header, control: null, state: '', count: controls.length };
  return { header, control: controls[0].node, state: controls[0].kind, count: 1 };
}

// The profile's own relationship after a click. Right after a follow,
// Instagram opens "Suggested for you" inside the header, with a Follow
// button per suggestion (seen live 2026-12-01: ten of them), so "exactly one
// relationship button" no longer holds. The clicked button is read first;
// if Instagram replaced it, exactly one header button in `kinds` counts.
function stateAfter(ctx, username, clicked, kinds) {
  if (clicked && clicked.isConnected !== false && isShown(ctx, clicked)) {
    const kind = kindOf(ctx, controlNames(clicked), ['follow', 'following', 'requested']);
    if (kind) return kind;
  }
  const header = profileHeader(ctx, username);
  if (!header) return '';
  const matches = findControls(ctx, header, kinds);
  return matches.length === 1 ? matches[0].kind : '';
}

// Shortcodes of the first visible posts in this profile's grid.
function postShortcodes(ctx, username, limit) {
  const codes = [];
  const scope = ctx.doc.querySelector('main') || ctx.doc;
  for (const link of scope.querySelectorAll('a[href]')) {
    const match = hrefPath(link).match(/^\/(?:([A-Za-z0-9._]{1,30})\/)?(?:p|reel)\/([A-Za-z0-9_-]{5,40})\/?$/);
    if (!match || (match[1] && match[1].toLowerCase() !== username)) continue;
    if (codes.includes(match[2]) || !isShown(ctx, link)) continue;
    codes.push(match[2]);
    if (codes.length >= limit) break;
  }
  return codes;
}

function onPost(ctx, shortcode) {
  const match = String(ctx.loc.pathname || '').match(/^\/(?:[A-Za-z0-9._]{1,30}\/)?(?:p|reel)\/([A-Za-z0-9_-]{5,40})\/?$/);
  return Boolean(match) && match[1] === shortcode;
}

// The post's own Like control: full size (comment likes are small icons).
function postLikeControl(ctx) {
  const scope = ctx.doc.querySelector('main') || ctx.doc;
  const large = findControls(ctx, scope, ['like', 'unlike']).filter(({ node }) => {
    const icon = node.querySelector('svg') || node;
    const rect = icon.getBoundingClientRect ? icon.getBoundingClientRect() : null;
    return !rect || (rect.width >= 18 && rect.height >= 18);
  });
  if (large.length !== 1) return { control: null, state: '', count: large.length };
  return { control: large[0].node, state: large[0].kind, count: 1 };
}

function dialogNamesUsername(dialog, username) {
  for (const link of dialog.querySelectorAll('a[href]')) {
    if (pathUsername(hrefPath(link)) === username) return true;
  }
  // The name as a whole word of the dialog's text: no username character
  // just before it (an @ is fine) or just after it. A plain search, no
  // pattern built from the name.
  const text = String(dialog.textContent || '').toLowerCase();
  const nameChar = (char) => Boolean(char) && /[a-z0-9._]/.test(char);
  for (let at = text.indexOf(username); at >= 0; at = text.indexOf(username, at + 1)) {
    if (!nameChar(text[at - 1]) && !nameChar(text[at + username.length])) return true;
  }
  return false;
}

// The Unfollow control of the one new dialog that names `username`.
function unfollowConfirmation(ctx, username, earlier) {
  const dialogs = [...ctx.doc.querySelectorAll('[role="dialog"]')]
    .filter((dialog) => !earlier.includes(dialog) && isShown(ctx, dialog) && dialogNamesUsername(dialog, username));
  if (dialogs.length !== 1) return null;
  const controls = findControls(ctx, dialogs[0], ['unfollow']);
  return controls.length === 1 ? { control: controls[0].node } : null;
}

async function waitFor(ctx, check, timeoutMs) {
  const end = ctx.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (ctx.now() >= end) return null;
    await ctx.wait(150);
  }
}

// After a confirmed change: a block dialog can still follow, or the button
// can flip back. Wait a moment and look again.
async function stuck(ctx, holds) {
  await ctx.wait(1_500);
  const problem = pageProblem(ctx);
  if (problem) return problem;
  return holds() ? null : { kind: 'failed', reason: 'The change did not stick.' };
}

async function followAction(ctx, args) {
  const username = cleanName(args.username);
  if (!username) return { ok: false, kind: 'skipped', reason: 'No username to follow.' };
  const problem = pageProblem(ctx);
  if (problem) return { ok: false, ...problem };
  if (pathUsername(ctx.loc.pathname) !== username) return { ok: false, kind: 'failed', reason: 'The Instagram window is not on the expected profile.' };
  const before = relationship(ctx, username);
  if (!before.header) return { ok: false, kind: 'failed', reason: 'The profile did not load, or it is not available.' };
  if (before.state === 'following' || before.state === 'requested') return { ok: false, kind: 'skipped', reason: 'You already follow this account.' };
  if (before.state !== 'follow') return { ok: false, kind: 'failed', reason: 'The Follow button was not found exactly once.' };
  before.control.click();
  const settled = (state) => state === 'following' || state === 'requested';
  const current = () => stateAfter(ctx, username, before.control, ['following', 'requested']);
  const after = await waitFor(ctx, () => {
    const seen = pageProblem(ctx);
    if (seen) return seen;
    const now = current();
    return settled(now) ? { state: now } : null;
  }, 6_000);
  if (!after) return { ok: false, kind: 'failed', reason: 'Instagram did not confirm the follow.' };
  if (after.kind) return { ok: false, kind: after.kind, reason: after.reason };
  const later = await stuck(ctx, () => settled(current()));
  if (later) return { ok: false, kind: later.kind, reason: later.reason };
  return { ok: true, state: after.state, posts: postShortcodes(ctx, username, 6) };
}

async function unfollowAction(ctx, args) {
  const username = cleanName(args.username);
  if (!username) return { ok: false, kind: 'skipped', reason: 'No username to unfollow.' };
  const problem = pageProblem(ctx);
  if (problem) return { ok: false, ...problem };
  if (pathUsername(ctx.loc.pathname) !== username) return { ok: false, kind: 'failed', reason: 'The Instagram window is not on the expected profile.' };
  const before = relationship(ctx, username);
  if (!before.header) return { ok: false, kind: 'skipped', reason: 'The profile is not available.' };
  if (before.state === 'follow') return { ok: false, kind: 'skipped', reason: 'You no longer follow this account.' };
  if (before.state !== 'following' && before.state !== 'requested') {
    return { ok: false, kind: 'failed', reason: 'The Following button was not found exactly once.' };
  }
  const earlier = [...ctx.doc.querySelectorAll('[role="dialog"]')];
  before.control.click();
  const ready = await waitFor(ctx, () => pageProblem(ctx) || unfollowConfirmation(ctx, username, earlier), 4_000);
  if (!ready) return { ok: false, kind: 'failed', reason: 'unfollow-confirmation-not-exact: the Unfollow confirmation did not name this account exactly.' };
  if (ready.kind) return { ok: false, kind: ready.kind, reason: ready.reason };
  const again = unfollowConfirmation(ctx, username, earlier);
  if (!again || again.control !== ready.control) {
    return { ok: false, kind: 'failed', reason: 'unfollow-confirmation-not-exact: the confirmation changed before the click.' };
  }
  ready.control.click();
  const unfollowed = () => stateAfter(ctx, username, before.control, ['follow']) === 'follow';
  const after = await waitFor(ctx, () => {
    const seen = pageProblem(ctx);
    if (seen) return seen;
    return unfollowed() ? { state: 'follow' } : null;
  }, 6_000);
  if (!after) return { ok: false, kind: 'failed', reason: 'Instagram did not confirm the unfollow.' };
  if (after.kind) return { ok: false, kind: after.kind, reason: after.reason };
  const later = await stuck(ctx, unfollowed);
  if (later) return { ok: false, kind: later.kind, reason: later.reason };
  return { ok: true, state: 'follow', posts: [] };
}

async function likeAction(ctx, args) {
  const shortcode = /^[A-Za-z0-9_-]{5,40}$/.test(String(args.shortcode || '')) ? String(args.shortcode) : '';
  if (!shortcode) return { ok: false, kind: 'skipped', reason: 'No post to like.' };
  const problem = pageProblem(ctx);
  if (problem) return { ok: false, ...problem };
  if (!onPost(ctx, shortcode)) return { ok: false, kind: 'failed', reason: 'The Instagram window is not on the expected post.' };
  const before = postLikeControl(ctx);
  if (before.state === 'unlike') return { ok: false, kind: 'skipped', reason: 'You already like this post.' };
  if (before.state !== 'like') return { ok: false, kind: 'failed', reason: 'The Like button was not found exactly once.' };
  before.control.click();
  const after = await waitFor(ctx, () => pageProblem(ctx) || (postLikeControl(ctx).state === 'unlike' ? { state: 'unlike' } : null), 6_000);
  if (!after) return { ok: false, kind: 'failed', reason: 'Instagram did not confirm the like.' };
  if (after.kind) return { ok: false, kind: after.kind, reason: after.reason };
  const later = await stuck(ctx, () => postLikeControl(ctx).state === 'unlike');
  if (later) return { ok: false, kind: later.kind, reason: later.reason };
  return { ok: true, state: 'liked', posts: [] };
}

// --- The script ---

export const PAGE_FUNCTIONS = Object.freeze([
  normalizeLabel, cleanName, pathUsername, hrefPath, isShown, textWithoutIcons, controlNames, kindOf, findControls, pageProblem,
  profileHeader, relationship, stateAfter, postShortcodes, onPost, postLikeControl, dialogNamesUsername, unfollowConfirmation,
  waitFor, stuck, followAction, unfollowAction, likeAction,
]);

export const pageActions = Object.freeze({
  normalizeLabel, cleanName, pathUsername, isShown, findControls, pageProblem, profileHeader, relationship,
  postShortcodes, onPost, postLikeControl, unfollowConfirmation, followAction, unfollowAction, likeAction,
});

const ENTRY = Object.freeze({ follow: 'followAction', unfollow: 'unfollowAction', like: 'likeAction' });

export function actionArgs(action, args = {}) {
  if (action === 'like') {
    const shortcode = String(args.shortcode ?? '');
    if (!/^[A-Za-z0-9_-]{5,40}$/.test(shortcode)) throw new Error('A like needs a post shortcode.');
    return { shortcode, username: cleanName(args.username) };
  }
  if (!Object.hasOwn(ENTRY, action)) throw new Error('Unknown page action.');
  const username = cleanName(args.username);
  if (!username) throw new Error('A follow or unfollow needs a username.');
  return { username };
}

// One self-contained script for executeJavaScriptInIsolatedWorld. Its value
// is a promise of the action's answer.
export function buildActionScript(action, args = {}) {
  if (!Object.hasOwn(ENTRY, action)) throw new Error('Unknown page action.');
  const input = JSON.stringify({ args: actionArgs(action, args), labels: PAGE_LABELS, blocks: BLOCK_PHRASES });
  return [
    '(async () => {',
    '\'use strict\';',
    ...PAGE_FUNCTIONS.map((fn) => fn.toString()),
    `const input = ${input};`,
    'const ctx = { doc: document, loc: location, style: (node) => getComputedStyle(node), '
      + 'wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now: () => Date.now(), '
      + 'labels: input.labels, blocks: input.blocks };',
    `try { return await ${ENTRY[action]}(ctx, input.args); } catch (error) {`,
    '  return { ok: false, kind: \'failed\', reason: \'The page script stopped: \' + String((error && error.message) || error).slice(0, 120) };',
    '}',
    '})()',
  ].join('\n');
}

// What the main process accepts back from the page.
export function normalizePageResult(value) {
  if (!value || typeof value !== 'object') return { ok: false, kind: 'failed', reason: 'The page gave no answer.' };
  const reason = typeof value.reason === 'string' ? value.reason.slice(0, 200) : '';
  if (value.ok === true) {
    const posts = Array.isArray(value.posts)
      ? [...new Set(value.posts.filter((code) => typeof code === 'string' && /^[A-Za-z0-9_-]{5,40}$/.test(code)))].slice(0, POSTS_PER_PROFILE)
      : [];
    return { ok: true, state: typeof value.state === 'string' ? value.state.slice(0, 20) : '', posts };
  }
  const kind = RESULT_KINDS.includes(value.kind) ? value.kind : 'failed';
  return { ok: false, kind, reason: reason || 'The action did not go through.' };
}
