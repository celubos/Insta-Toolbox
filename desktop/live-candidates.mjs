// Live Like Me (app): who to follow next, from the followers of your sources.
//
// - Each source username is resolved to its account ID with one profile-page
//   GET (parseProfileHtml), then its followers are paged by ID with Watch's
//   allowlisted friendships GET, 25 at a time, with a cursor per source.
// - Sources are used in turn, in a shuffled order: a few follows from one,
//   then the next. Moving to another source is reported once, so the runner
//   can take the "between sources" rest.
// - Cheap row checks come first: anyone already known to Live Like Me, anyone
//   you follow, you, your sources, your Don't unfollow list, and anyone
//   already turned down. Then the planner's filters; profile counts are read
//   (one profile-page GET) only for rows that pass the cheap checks.
// - Every read goes through Watch's Instagram client, so it shares Watch's
//   hourly request budget and its answers are classified the same way. A
//   limit, a sign-out or a challenge is thrown to the runner; any other read
//   problem sets that source aside for a day.
//
// The state is a plain object, saved by the runner with the planner state.

import { GLOBAL_STOP_KINDS, asWatchError, describeError } from '../extension/watch/errors.js';
import { cleanId, cleanUsername, parseFriendshipPage, parseProfileHtml } from '../extension/watch/parsers.js';
import { alreadyKnown, passesFilters } from '../extension/live/planner.js';

const HOUR = 3_600_000;
export const PAGE_SIZE = 25;
export const MAX_READS_PER_SEARCH = 6;
export const SOURCE_RETRY_MS = 24 * HOUR;
export const SEEN_LIMIT = 20_000;
// Follows taken from one source before moving on to the next.
export const TURN = Object.freeze([4, 11]);
const SET_ASIDE = new Set(['used-up', 'missing', 'unreadable']);

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function emptySourcing() {
  return { order: [], index: 0, sources: {}, seen: [], pending: null, taken: 0, quota: 0, switched: false, round: 0 };
}

function cleanRow(row) {
  const id = cleanId(row?.id);
  const username = cleanUsername(row?.username);
  return id && username ? { id, username, isPrivate: row.isPrivate === true } : null;
}

export function normalizeSourcing(value) {
  const base = emptySourcing();
  if (!isPlainObject(value)) return base;
  const sources = {};
  for (const [name, entry] of Object.entries(isPlainObject(value.sources) ? value.sources : {})) {
    if (!cleanUsername(name) || !isPlainObject(entry)) continue;
    sources[name] = {
      id: cleanId(entry.id),
      cursor: typeof entry.cursor === 'string' ? entry.cursor.slice(0, 200) : '',
      buffer: Array.isArray(entry.buffer) ? entry.buffer.map(cleanRow).filter(Boolean).slice(0, 200) : [],
      lastPage: entry.lastPage === true,
      state: typeof entry.state === 'string' ? entry.state : 'new',
      reason: typeof entry.reason === 'string' ? entry.reason.slice(0, 200) : '',
      checkedAt: Number.isFinite(entry.checkedAt) ? entry.checkedAt : 0,
      pages: Number.isSafeInteger(entry.pages) ? entry.pages : 0,
    };
  }
  const pending = isPlainObject(value.pending) && cleanRow(value.pending) ? {
    ...cleanRow(value.pending),
    source: cleanUsername(value.pending.source),
    ...(isPlainObject(value.pending.counts) ? { counts: { followers: Number(value.pending.counts.followers), following: Number(value.pending.counts.following) } } : {}),
  } : null;
  return {
    order: Array.isArray(value.order) ? value.order.map(cleanUsername).filter(Boolean) : [],
    index: Number.isSafeInteger(value.index) && value.index >= 0 ? value.index : 0,
    sources,
    seen: Array.isArray(value.seen) ? value.seen.map(cleanId).filter(Boolean).slice(-SEEN_LIMIT) : [],
    pending,
    taken: Number.isSafeInteger(value.taken) ? value.taken : 0,
    quota: Number.isSafeInteger(value.quota) ? value.quota : 0,
    switched: value.switched === true,
    round: Number.isSafeInteger(value.round) ? value.round : 0,
  };
}

export function createCandidateSource({ client, now = Date.now, random = Math.random, saved = null }) {
  let data = normalizeSourcing(saved);
  let seen = new Set(data.seen);

  const newQuota = () => TURN[0] + Math.floor(random() * (TURN[1] - TURN[0] + 1));

  function shuffle(list) {
    const copy = [...list];
    for (let index = copy.length - 1; index > 0; index -= 1) {
      const other = Math.floor(random() * (index + 1));
      [copy[index], copy[other]] = [copy[other], copy[index]];
    }
    return copy;
  }

  function info(name) {
    if (!data.sources[name]) {
      data.sources[name] = { id: '', cursor: '', buffer: [], lastPage: false, state: 'new', reason: '', checkedAt: 0, pages: 0 };
    }
    return data.sources[name];
  }

  // The order follows the settings: a new or removed source reshuffles.
  function syncOrder(names) {
    const same = data.order.length === names.length && names.every((name) => data.order.includes(name));
    if (!same) {
      data.order = shuffle(names);
      data.index = 0;
      data.taken = 0;
      data.quota = newQuota();
    }
    if (data.index >= data.order.length) data.index = 0;
    if (!data.quota) data.quota = newQuota();
    for (const name of Object.keys(data.sources)) if (!names.includes(name)) delete data.sources[name];
    if (data.pending && !names.includes(data.pending.source)) data.pending = null;
  }

  function setAside(entry, state, reason) {
    Object.assign(entry, { state, reason, checkedAt: now(), buffer: [], cursor: '', lastPage: false });
  }

  // A source set aside a day ago gets another go, from the top of its list.
  function usable(name) {
    const entry = info(name);
    if (!SET_ASIDE.has(entry.state)) return true;
    if (now() - entry.checkedAt < SOURCE_RETRY_MS) return false;
    if (entry.state === 'missing') entry.id = '';
    Object.assign(entry, { state: 'new', reason: '', cursor: '', buffer: [], lastPage: false });
    return true;
  }

  // Moves to the next source. Leaving a source it followed from counts as
  // moving on (the runner rests between sources); with one source there is
  // no "between".
  function advance() {
    const left = data.order[data.index];
    const moved = data.taken > 0;
    data.index += 1;
    if (data.index >= data.order.length) {
      // A new round in a new order, never starting with the source just left.
      data.order = shuffle(data.order);
      if (data.order.length > 1 && data.order[0] === left) data.order.push(data.order.shift());
      data.index = 0;
      data.round += 1;
    }
    data.taken = 0;
    data.quota = newQuota();
    if (moved && data.order.length > 1 && data.order[data.index] !== left) data.switched = true;
  }

  function remember(id) {
    if (!id || seen.has(id)) return;
    seen.add(id);
    data.seen.push(id);
    if (data.seen.length > SEEN_LIMIT) {
      data.seen = data.seen.slice(-SEEN_LIMIT);
      seen = new Set(data.seen);
    }
  }

  // Why a row is skipped before any profile is read, or ''.
  function cheapSkip(row, { state, settings, youFollow, ownerId }) {
    if (!row?.id || !row.username) return 'invalid';
    if (seen.has(row.id)) return 'already checked';
    if (alreadyKnown(state, row.id)) return 'followed or unfollowed before';
    if (youFollow.has(row.id)) return 'already following';
    if (ownerId && row.id === ownerId) return 'you';
    if (settings.sources.includes(row.username)) return 'a source';
    if (settings.dontUnfollow.includes(row.username)) return 'on your Don\'t unfollow list';
    return '';
  }

  async function resolveSource(name, signal) {
    const page = await client.get(`/${name}/`, { expect: 'html', label: `Live Like Me: @${name}`, signal });
    if (page.notFound) return '';
    return parseProfileHtml(page.text).profileId || '';
  }

  async function readFollowers(name, entry, signal) {
    const params = { count: PAGE_SIZE };
    if (entry.cursor) params.max_id = entry.cursor;
    const answer = await client.get(`/api/v1/friendships/${entry.id}/followers/`, {
      params, expect: 'json', label: `Live Like Me: @${name} followers`, signal,
    });
    const page = parseFriendshipPage(answer.json);
    entry.buffer = page.rows.map(cleanRow).filter(Boolean);
    entry.cursor = page.nextMaxId || '';
    entry.pages += 1;
    entry.state = 'reading';
    if (page.limited || !page.hasMore || !page.nextMaxId) entry.lastPage = true;
  }

  async function profileCounts(row, signal) {
    const page = await client.get(`/${row.username}/`, { expect: 'html', label: `Live Like Me: @${row.username}`, signal });
    if (page.notFound) return null;
    const parsed = parseProfileHtml(page.text);
    // A renamed account can hand its old name to someone else.
    if (parsed.profileId && parsed.profileId !== row.id) return null;
    const followers = parsed.counts.followers?.value;
    const following = parsed.counts.following?.value;
    return { followers: Number.isFinite(followers) ? followers : NaN, following: Number.isFinite(following) ? following : NaN };
  }

  function noneReason() {
    const states = data.order.map((name) => info(name).state);
    if (states.length && states.every((state) => state === 'unreadable')) {
      return 'Instagram did not serve your sources\' followers. Live Like Me tries them again tomorrow.';
    }
    if (states.length && states.every((state) => state === 'missing')) return 'None of your sources was found on Instagram.';
    return 'Every source is used up for now. Live Like Me tries them again tomorrow, or add more sources.';
  }

  return Object.freeze({
    hasPending: () => Boolean(data.pending),

    // { candidate } | { switched: true } | { none: true, busy?: true, reason }.
    // Throws Watch errors a whole routine must stop or wait for.
    async next({ state, settings, youFollow = new Set(), ownerId = '', signal } = {}) {
      const names = settings.sources;
      syncOrder(names);
      const context = { state, settings, youFollow, ownerId };
      // A candidate found earlier but not used yet comes first.
      if (data.pending) {
        if (!cheapSkip(data.pending, context)) return { candidate: { ...data.pending } };
        data.pending = null;
      }
      if (!names.length) return { none: true, reason: 'Add a source account to follow from.' };
      let reads = 0;
      const read = async (task) => {
        if (reads > 0) await client.pause(signal);
        reads += 1;
        return task();
      };
      for (let guard = 0; guard < 2_000; guard += 1) {
        if (!data.order.some((name) => usable(name))) {
          // Nothing to move on to: no rest between sources is owed.
          data.switched = false;
          return { none: true, reason: noneReason() };
        }
        const name = data.order[data.index];
        const entry = info(name);
        if (!usable(name)) {
          advance();
          continue;
        }
        // Moving on to another source: the runner rests before using it.
        if (data.switched) return { switched: true };
        if (!entry.id || !entry.buffer.length) {
          if (entry.id && entry.lastPage) {
            setAside(entry, 'used-up', 'Every follower was checked.');
            advance();
            continue;
          }
          if (reads >= MAX_READS_PER_SEARCH) return { none: true, busy: true, reason: 'Looking for people who fit your filters.' };
          try {
            if (!entry.id) {
              const id = await read(() => resolveSource(name, signal));
              if (id) entry.id = id;
              else {
                setAside(entry, 'missing', 'Not found on Instagram.');
                advance();
              }
            } else {
              await read(() => readFollowers(name, entry, signal));
            }
          } catch (error) {
            const failed = asWatchError(error);
            if (GLOBAL_STOP_KINDS.has(failed.kind) || failed.kind === 'aborted') throw failed;
            setAside(entry, 'unreadable', describeError(failed));
            advance();
          }
          continue;
        }
        const row = entry.buffer.shift();
        if (cheapSkip(row, context)) {
          remember(row?.id);
          continue;
        }
        let verdict = passesFilters(row, settings, { youFollow });
        if (!verdict.ok) {
          remember(row.id);
          continue;
        }
        const candidate = { id: row.id, username: row.username, source: name, isPrivate: row.isPrivate === true };
        if (verdict.needsProfile) {
          if (reads >= MAX_READS_PER_SEARCH) {
            entry.buffer.unshift(row);
            return { none: true, busy: true, reason: 'Looking for people who fit your filters.' };
          }
          let counts;
          try {
            counts = await read(() => profileCounts(row, signal));
          } catch (error) {
            const failed = asWatchError(error);
            if (GLOBAL_STOP_KINDS.has(failed.kind) || failed.kind === 'aborted') {
              entry.buffer.unshift(row);
              throw failed;
            }
            counts = null;
          }
          if (!counts) {
            remember(row.id);
            continue;
          }
          candidate.counts = counts;
          verdict = passesFilters(candidate, settings, { youFollow });
          if (!verdict.ok) {
            remember(row.id);
            continue;
          }
        }
        data.pending = candidate;
        return { candidate: { ...candidate } };
      }
      return { none: true, busy: true, reason: 'Looking for people who fit your filters.' };
    },

    // The runner followed (or planned to follow) this candidate.
    consume(candidate) {
      if (data.pending && data.pending.id === candidate?.id) data.pending = null;
      remember(cleanId(candidate?.id));
      data.taken += 1;
      if (data.taken >= (data.quota || 1)) advance();
    },

    // True once after moving on to another source.
    takeSwitch() {
      const value = data.switched;
      data.switched = false;
      return value;
    },

    describe(names = data.order) {
      return names.map((name) => {
        const entry = data.sources[name];
        return { username: name, state: entry?.state || 'new', reason: entry?.reason || '', checkedAt: entry?.checkedAt || 0 };
      });
    },

    snapshot: () => structuredClone(data),
  });
}
