// Brings Friend Watch 4.6/4.7 history into Watch 5.0: the owner, the watched
// friends, every list 4.7 had proven whole (as the baseline), and the change
// history. Anything 4.7 had not proven whole is left out, so the first 5.0 read
// decides it.
//
// Three files are accepted:
// - the history file the 5.0 Tampermonkey Watch tab saves from the state 4.7
//   left in Tampermonkey (every signed-in account, with lists);
// - 4.7's own "Download changes" file (owner, friends and changes, no lists);
// - a raw 4.7 state object.

import { cleanId, cleanUsername } from './parsers.js';

const LIST_KEY = /^([1-9]\d{0,29}):(followers|following)$/;
export const FRIEND_WATCH_HISTORY_SCHEMA = 'insta-toolbox-friend-watch-history';
const FRIEND_WATCH_DOWNLOAD_SCHEMA = 'insta-toolbox-friend-watch';
const STATE_SCHEMA = 2;
const NOT_47 = 'This is not a Friend Watch 4.7 download.';

// The Tampermonkey Watch tab keeps only what the import uses.
export function friendWatchHistoryFile(states, { at = Date.now() } = {}) {
  const accounts = [];
  for (const state of Array.isArray(states) ? states : []) {
    if (!state || typeof state !== 'object' || state.schemaVersion !== STATE_SCHEMA) continue;
    const id = cleanId(state.owner?.id);
    const username = cleanUsername(state.owner?.username);
    if (!id || !username || accounts.some((account) => account.owner.id === id)) continue;
    accounts.push({
      schemaVersion: STATE_SCHEMA,
      owner: { id, username },
      watch: Array.isArray(state.watch) ? state.watch : [],
      lists: state.lists && typeof state.lists === 'object' ? state.lists : {},
      events: Array.isArray(state.events) ? state.events : [],
    });
  }
  return { schema: FRIEND_WATCH_HISTORY_SCHEMA, schemaVersion: 1, exportedAt: new Date(at).toISOString(), accounts };
}

// Picks the one 4.7 state to import. A history file can hold several
// accounts; the one signed in to Watch wins.
function pick47(snapshot, ownerId) {
  if (!snapshot || typeof snapshot !== 'object') throw new Error(NOT_47);
  if (snapshot.schema === FRIEND_WATCH_HISTORY_SCHEMA) {
    const accounts = (Array.isArray(snapshot.accounts) ? snapshot.accounts : []).filter((entry) => entry && typeof entry === 'object');
    if (!accounts.length) throw new Error('The 4.7 download has no account in it.');
    const match = ownerId ? accounts.find((entry) => cleanId(entry.owner?.id) === ownerId) : null;
    if (match) return { state: match, withLists: true };
    if (accounts.length === 1) return { state: accounts[0], withLists: true };
    if (ownerId) throw new Error('That 4.7 download belongs to a different account.');
    throw new Error('That file holds more than one account. Sign in to Instagram in the app first, then import it again.');
  }
  if (snapshot.schema === FRIEND_WATCH_DOWNLOAD_SCHEMA && snapshot.schemaVersion === 1) return { state: snapshot, withLists: false };
  if (snapshot.schema === undefined && snapshot.schemaVersion === STATE_SCHEMA) return { state: snapshot, withLists: true };
  throw new Error(NOT_47);
}

// 4.7 events read "from followed to" (from is the follower).
function eventFrom47(entry, ownerId, watchedIds) {
  const kind = entry?.kind;
  const at = Number(entry?.at);
  if (!['follow', 'unfollow', 'rename'].includes(kind) || !Number.isFinite(at)) return null;
  const from = { id: cleanId(entry.from?.id), username: cleanUsername(entry.from?.username) };
  const to = { id: cleanId(entry.to?.id), username: cleanUsername(entry.to?.username) };
  if (!from.id) return null;
  if (kind === 'rename') {
    return { id: `import-${entry.id || at}`, at, type: 'follow', change: 'renamed', status: 'confirmed', imported: true,
      subject: { id: ownerId, username: '', isOwner: true }, list: 'followers',
      account: { id: from.id, username: to.username, previousUsername: from.username }, seen: entry.seen === true };
  }
  if (!to.id) return null;
  // Watch events hang off the watched person: when the followed side is you
  // or a watched friend, it is their Followers; otherwise the follower's
  // Following.
  const followedIsWatched = to.id === ownerId || watchedIds.has(to.id);
  const subject = followedIsWatched
    ? { id: to.id, username: to.username, isOwner: to.id === ownerId }
    : { id: from.id, username: from.username, isOwner: from.id === ownerId };
  const account = followedIsWatched ? from : to;
  const list = followedIsWatched ? 'followers' : 'following';
  return {
    id: `import-${entry.id || `${at}-${from.id}-${to.id}`}`.slice(0, 100),
    at,
    type: 'follow',
    change: kind === 'follow' ? 'added' : 'removed',
    status: 'confirmed',
    imported: true,
    subject,
    list,
    account,
    seen: entry.seen === true,
  };
}

export function importFriendWatch47(file, { at = Date.now(), ownerId = null } = {}) {
  const { state: snapshot, withLists } = pick47(file, cleanId(ownerId));
  const owner = cleanId(snapshot.owner?.id) && cleanUsername(snapshot.owner?.username)
    ? { id: cleanId(snapshot.owner.id), username: cleanUsername(snapshot.owner.username) } : null;
  if (!owner) throw new Error('The 4.7 download has no account in it.');
  const people = [];
  for (const entry of Array.isArray(snapshot.watch) ? snapshot.watch : []) {
    const id = cleanId(entry?.instagramId);
    const username = cleanUsername(entry?.username);
    if (id && username && id !== owner.id && !people.some((person) => person.id === id)) {
      people.push({ id, username, addedAt: Number(entry.addedAt) || at, largestList: 0 });
    }
  }
  const lists = {};
  for (const [key, list] of Object.entries(withLists ? snapshot.lists || {} : {})) {
    const match = key.match(LIST_KEY);
    if (!match || list?.proven !== true || !Array.isArray(list.ids)) continue;
    const capturedAt = Number(list.capturedAt) || at;
    const members = {};
    for (const raw of list.ids) {
      const id = cleanId(raw);
      const username = cleanUsername(list.names?.[raw]);
      if (id && username) members[id] = { u: username, first: capturedAt, last: capturedAt };
    }
    lists[key] = { baseline: { wholeAt: capturedAt, members }, maybe: {}, lastRead: null };
  }
  const watchedIds = new Set(people.map((person) => person.id));
  const events = (Array.isArray(snapshot.events) ? snapshot.events : []).map((entry) => eventFrom47(entry, owner.id, watchedIds)).filter(Boolean);
  return { owner, people, lists, events, withLists };
}
