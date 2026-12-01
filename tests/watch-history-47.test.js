import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { FRIEND_WATCH_HISTORY_SCHEMA, friendWatchHistoryFile, importFriendWatch47 } from '../extension/watch/import-47.js';
import { historyFileName, mountWatchAppCard } from '../extension/watch-panel.js';
import { importSummary } from '../browser-extension/dashboard-model.js';

// A Friend Watch 4.7 state as Tampermonkey stored it under
// instaToolboxFriendWatchV1:<account>.
const state47 = (ownerId, username, extra = {}) => ({
  schemaVersion: 2,
  accountKey: `key-${ownerId}`,
  enabled: true,
  intervalMinutes: 30,
  owner: { id: ownerId, username },
  watch: [{ instagramId: '200', username: 'friend_one', addedAt: 5 }],
  lists: { [`${ownerId}:followers`]: { ids: ['1'], names: { 1: 'u1' }, natural: true, proven: true, capturedAt: 7 } },
  pending: {},
  stats: {},
  directory: { 1: 'u1' },
  events: [{ id: `e-${ownerId}`, at: 9, kind: 'follow', from: { id: '1', username: 'u1' }, to: { id: ownerId, username } }],
  ...extra,
});

test('the history file keeps each signed-in account once, with only what the import uses', () => {
  const file = friendWatchHistoryFile([
    state47('100', 'owner_name'),
    state47('100', 'owner_name'),
    state47('300', 'second_account'),
    { ...state47('400', 'never_ran'), owner: null },
    { schemaVersion: 1, owner: { id: '500', username: 'too_old' } },
    null,
  ], { at: Date.UTC(2026, 11, 1) });
  assert.equal(file.schema, FRIEND_WATCH_HISTORY_SCHEMA);
  assert.equal(file.exportedAt, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(file.accounts.map((account) => account.owner.username), ['owner_name', 'second_account']);
  assert.deepEqual(Object.keys(file.accounts[0]).sort(), ['events', 'lists', 'owner', 'schemaVersion', 'watch']);
  assert.equal(historyFileName(Date.UTC(2026, 11, 1)), 'insta-toolbox-friend-watch-history-2026-12-01.json');
});

test('importing a history file picks the account signed in to Watch, with its lists', () => {
  const file = JSON.parse(JSON.stringify(friendWatchHistoryFile([state47('100', 'owner_name'), state47('300', 'second_account')])));
  const mine = importFriendWatch47(file, { ownerId: '300' });
  assert.equal(mine.owner.username, 'second_account');
  assert.equal(mine.withLists, true);
  assert.deepEqual(Object.keys(mine.lists), ['300:followers']);
  assert.equal(mine.events.length, 1);
  assert.throws(() => importFriendWatch47(file), /more than one account/);
  assert.throws(() => importFriendWatch47(file, { ownerId: '999' }), /different account/);
  const single = friendWatchHistoryFile([state47('100', 'owner_name')]);
  assert.equal(importFriendWatch47(single).owner.id, '100', 'one account imports before Watch knows who is signed in');
  assert.throws(() => importFriendWatch47(friendWatchHistoryFile([])), /no account/);
});

test('4.7\'s own Download changes file imports friends and history; its lists start fresh', () => {
  const download = {
    schema: 'insta-toolbox-friend-watch', schemaVersion: 1, exportedAt: '2026-12-01T10:00:00.000Z',
    owner: { id: '100', username: 'owner_name' },
    watch: [{ instagramId: '200', username: 'friend_one', addedAt: 5 }],
    events: [{ id: 'x', at: 9, kind: 'follow', from: { id: '1', username: 'u1' }, to: { id: '100', username: 'owner_name' } }],
    lists: { '100:followers': { ids: ['1'], names: { 1: 'u1' }, proven: true } },
    note: 'Unfollows are reported only after two consecutive complete reads.',
  };
  const imported = importFriendWatch47(download);
  assert.equal(imported.withLists, false);
  assert.deepEqual(imported.lists, {});
  assert.deepEqual(imported.people.map((person) => person.username), ['friend_one']);
  assert.equal(imported.events.length, 1);
  assert.match(importSummary({ people: 1, lists: 0, events: 1, withLists: false }), /no lists, so Watch's first read of each list starts fresh/);
  assert.throws(() => importFriendWatch47({ schema: 'insta-toolbox-friend-watch', schemaVersion: 3 }), /not a Friend Watch 4\.7 download/);
  assert.throws(() => importFriendWatch47({ schema: 'something-else', schemaVersion: 2 }), /not a Friend Watch 4\.7 download/);
});

class Node {
  constructor(tag) {
    Object.assign(this, { tagName: tag, children: [], listeners: new Map(), dataset: {}, hidden: false, disabled: false, className: '' });
  }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return (this.text || '') + this.children.map((child) => child.textContent).join(''); }
  setAttribute() {}
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.text = ''; this.children = [...nodes]; }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  all() { return this.children.flatMap((child) => [child, ...(child.all ? child.all() : [])]); }
  find(role) { return this.all().find((node) => node.dataset?.role === role); }
}
const document = { createElement: (tag) => new Node(tag) };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('the Tampermonkey Watch tab offers the 4.7 history only when there is some, and saves it as a file', async () => {
  const empty = new Node('div');
  mountWatchAppCard({ container: empty, document, history47: { read: async () => [], save: () => assert.fail('nothing to save') } });
  await settle();
  assert.equal(empty.find('watch-history-47').hidden, true);

  const container = new Node('div');
  const saved = [];
  const statuses = [];
  let stored = [state47('100', 'owner_name')];
  mountWatchAppCard({ container, document, onStatus: (text) => statuses.push(text), now: () => Date.UTC(2026, 11, 1),
    history47: { read: async () => stored, save: (name, payload) => saved.push({ name, payload }) } });
  await settle();
  const card = container.find('watch-history-47');
  assert.equal(card.hidden, false);
  assert.match(card.textContent, /1 change and 1 watched person for @owner_name/);
  await container.find('watch-download-47').listeners.get('click')();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, 'insta-toolbox-friend-watch-history-2026-12-01.json');
  assert.equal(importFriendWatch47(saved[0].payload).owner.username, 'owner_name');
  assert.deepEqual(statuses, ['Friend Watch history saved to your downloads.']);
  stored = [];
  await container.find('watch-download-47').listeners.get('click')();
  assert.equal(statuses.at(-1), 'There is no Friend Watch history left to download.');

  const plain = new Node('div');
  mountWatchAppCard({ container: plain, document });
  assert.equal(plain.find('watch-history-47'), undefined, 'the extension card has no history section');
});

test('the userscript reads only the Friend Watch 4.7 keys and downloads them as JSON', async () => {
  const shell = await readFile(new URL('../userscripts/src/toolbox-shell.js', import.meta.url), 'utf8');
  assert.match(shell, /key\.startsWith\('instaToolboxFriendWatchV1:'\)/);
  assert.match(shell, /history47: \{ read: readFriendWatch47, save: downloadJson \}/);
  const watchGuide = await readFile(new URL('../docs/WATCH.md', import.meta.url), 'utf8');
  assert.match(watchGuide, /\*\*Download Friend Watch history\*\*/);
  assert.match(watchGuide, /\*\*Import from 4\.7\*\*/);
});
