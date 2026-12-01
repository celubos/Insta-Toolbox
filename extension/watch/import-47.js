// Brings a 4.7 Friend Watch download (its Download button) into Watch 5.0:
// the owner, the watched friends, every list 4.7 had proven whole (as the
// baseline), and the change history. Anything 4.7 had not proven whole is left
// out, so the first 5.0 read decides it.

import { cleanId, cleanUsername } from './parsers.js';

const LIST_KEY = /^([1-9]\d{0,29}):(followers|following)$/;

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

export function importFriendWatch47(snapshot, { at = Date.now() } = {}) {
  if (!snapshot || typeof snapshot !== 'object' || snapshot.schemaVersion !== 2) {
    throw new Error('This is not a Friend Watch 4.7 download.');
  }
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
  for (const [key, list] of Object.entries(snapshot.lists || {})) {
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
  return { owner, people, lists, events };
}
