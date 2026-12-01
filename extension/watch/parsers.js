// Pure parsers for what Instagram returns to Watch. They never see the
// browser's storage, only response text, and they keep only the fields Watch
// uses. Shapes were checked against live responses on 2026-12-01.

import { WatchError } from './errors.js';

const ID_RE = /^[1-9]\d{0,29}$/;
const USERNAME_RE = /^[a-z0-9._]{1,30}$/;

export const cleanId = (value) => {
  const text = String(value ?? '').trim();
  return ID_RE.test(text) ? text : '';
};
export const cleanUsername = (value) => {
  const text = String(value ?? '').trim().replace(/^@+/, '').toLowerCase();
  return USERNAME_RE.test(text) ? text : '';
};
const num = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const unique = (values) => [...new Set(values)];

// Instagram sends some IDs (story media IDs, DM fbids) as JSON numbers larger
// than JavaScript can hold exactly. Where the engine supports it, keep the
// exact digits as a string instead of a rounded number.
export function parseJsonExact(text) {
  return JSON.parse(text, (key, value, context) => (
    typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)
      && typeof context?.source === 'string' && /^\d+$/.test(context.source) ? context.source : value));
}

// --- Home page: who is signed in, and the page tokens GraphQL reads need ---

export function jazoest(token) {
  let sum = 0;
  for (const char of String(token)) sum += char.charCodeAt(0);
  return `2${sum}`;
}

// The JSON object that starts at the first "{" after `from`, read with
// string-aware brace matching, or '' when it does not close within `limit`.
export function objectTextAfter(text, from, limit = 60_000) {
  const start = text.indexOf('{', from);
  if (start < 0 || start - from > 40) return '';
  let depth = 0;
  let inString = false;
  const end = Math.min(text.length, start + limit);
  for (let index = start; index < end; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return '';
}

// One "PolarisViewer" config: its data object's id and username. Instagram
// puts long profile-photo addresses before the username, so the whole object
// is read, not a fixed slice.
function viewerRecord(text, index) {
  const objectText = objectTextAfter(text, index + '"PolarisViewer"'.length);
  if (objectText) {
    try {
      const data = JSON.parse(objectText)?.data;
      if (data && typeof data === 'object') {
        return { id: cleanId(typeof data.id === 'string' ? data.id : ''), username: cleanUsername(data.username) };
      }
    } catch { /* fall through to the field search */ }
  }
  const part = objectText || text.slice(index, index + 700);
  return { id: cleanId(part.match(/"id":"(\d+)"/)?.[1] || ''), username: cleanUsername(part.match(/"username":"([^"]+)"/)?.[1]) };
}

export function parseHomeSession(html) {
  const text = String(html || '');
  const viewers = [...text.matchAll(/"PolarisViewer"/g)].map((match) => viewerRecord(text, match.index));
  const viewerIds = unique(viewers.map((viewer) => viewer.id).filter(Boolean));
  const viewerNames = unique(viewers.map((viewer) => viewer.username).filter(Boolean));
  const scopedIds = unique([...text.matchAll(/"appScopedIdentity":"(\d+)"/g)].map((match) => match[1]));
  const bound = viewerIds.length === 1 && scopedIds.length === 1 && viewerIds[0] === scopedIds[0];
  const tokens = {
    fbDtsg: text.match(/"DTSGInitialData",\[\],\{"token":"([^"]+)"/)?.[1] || null,
    lsd: text.match(/"LSD",\[\],\{"token":"([^"]+)"/)?.[1] || null,
    csrf: text.match(/"csrf_token":"([^"]+)"/)?.[1] || null,
  };
  const config = {
    spinR: text.match(/"__spin_r":(\d+)/)?.[1] || null,
    spinB: text.match(/"__spin_b":"([^"]+)"/)?.[1] || null,
    spinT: text.match(/"__spin_t":(\d+)/)?.[1] || null,
    hasteSession: text.match(/"haste_session":"([^"]+)"/)?.[1] || null,
  };
  let state = 'unknown';
  if (bound) state = 'bound';
  else if (!viewerIds.length && !scopedIds.length && text.length > 1000) state = 'signed-out';
  return Object.freeze({
    state,
    viewerId: bound ? cleanId(viewerIds[0]) : '',
    username: bound && viewerNames.length === 1 ? viewerNames[0] : '',
    tokens: Object.freeze(tokens),
    config: Object.freeze(config),
  });
}

// --- Followers / Following pages ---

export function parseFriendshipPage(json) {
  if (!json || typeof json !== 'object' || json.status !== 'ok' || !Array.isArray(json.users)) {
    throw new WatchError('invalid-response', 'Instagram returned an invalid list page.');
  }
  const rows = [];
  for (const user of json.users) {
    const id = cleanId(user?.pk ?? user?.pk_id ?? user?.id);
    const username = cleanUsername(user?.username);
    if (!id || !username) continue;
    rows.push({
      id,
      username,
      isPrivate: user.is_private === true,
      latestReelMedia: num(user.latest_reel_media) || 0,
    });
  }
  const next = json.next_max_id;
  const nextMaxId = typeof next === 'string' || typeof next === 'number' ? String(next) : null;
  return {
    rows,
    served: json.users.length,
    nextMaxId: nextMaxId || null,
    hasMore: json.has_more === true || (json.has_more === undefined && Boolean(nextMaxId)),
    limited: json.should_limit_list_of_followers === true,
  };
}

// --- Profile page HTML: does the account exist, and its public counts ---

function parseCount(raw, suffix) {
  const cleaned = String(raw || '').replace(/,/g, '');
  const value = Number(cleaned);
  if (!Number.isFinite(value)) return null;
  const scale = { k: 1_000, m: 1_000_000, b: 1_000_000_000 }[String(suffix || '').toLowerCase()] || 1;
  return { value: Math.round(value * scale), exact: scale === 1 && !cleaned.includes('.') };
}

export function parseProfileHtml(html) {
  const text = String(html || '');
  const profileId = cleanId(text.match(/"profilePage_(\d+)"/)?.[1] || text.match(/"profile_id":"(\d+)"/)?.[1]);
  const meta = text.match(/<meta[^>]+content="([^"]*?Followers,[^"]*?Following,[^"]*?Posts[^"]*)"/i)?.[1] || '';
  const counts = {};
  for (const [key, label] of [['followers', 'Followers'], ['following', 'Following'], ['posts', 'Posts']]) {
    const match = meta.match(new RegExp(`([\\d.,]+)\\s*([KMBkmb]?)\\s+${label}`));
    counts[key] = match ? parseCount(match[1], match[2]) : null;
  }
  return { exists: Boolean(profileId || meta), profileId, counts };
}

// --- Stories tray (accounts you follow with live stories) ---

export function parseReelsTray(json) {
  if (!json || typeof json !== 'object' || json.status !== 'ok' || !Array.isArray(json.tray)) {
    throw new WatchError('invalid-response', 'Instagram returned an invalid stories tray.');
  }
  const reels = [];
  for (const reel of json.tray) {
    const userId = cleanId(reel?.user?.pk ?? reel?.user?.pk_id ?? reel?.id);
    if (!userId) continue;
    reels.push({
      userId,
      username: cleanUsername(reel?.user?.username),
      mediaIds: Array.isArray(reel.media_ids) ? unique(reel.media_ids.map((value) => cleanId(value)).filter(Boolean)) : [],
      latestReelMedia: num(reel.latest_reel_media) || 0,
      expiringAt: num(reel.expiring_at) || 0,
    });
  }
  return reels;
}

// Instagram media IDs carry their creation time in the high bits.
const MEDIA_EPOCH_MS = 1314220021721n;
export function mediaIdTime(mediaId) {
  try {
    const value = BigInt(cleanId(mediaId) || '0');
    if (value <= 0n) return null;
    return Number((value >> 23n) + MEDIA_EPOCH_MS);
  } catch {
    return null;
  }
}

// --- GraphQL responses ---

export function parseGraphqlText(text) {
  const raw = String(text || '').replace(/^for \(;;\);/, '');
  let json;
  try {
    json = parseJsonExact(raw);
  } catch {
    throw new WatchError('invalid-response', 'Instagram returned an unreadable answer.');
  }
  if (json && typeof json.error === 'number') {
    throw new WatchError('instagram-error', String(json.errorSummary || 'Instagram returned an error.').slice(0, 120), { detail: `code ${json.error}` });
  }
  if (json && Array.isArray(json.errors) && !json.data) {
    throw new WatchError('instagram-error', String(json.errors[0]?.message || 'Instagram returned an error.').slice(0, 120));
  }
  if (!json || typeof json !== 'object' || !json.data) {
    throw new WatchError('invalid-response', 'Instagram returned an empty answer.');
  }
  return json;
}

function walk(value, visit, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 40) return;
  if (visit(value) === false) return;
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    if (child && typeof child === 'object') walk(child, visit, depth + 1);
  }
}

// Thread answers name the message `message_id`; inbox previews (seen live)
// carry the same "mid.$..." value in `id` next to `timestamp_ms`.
function messageIdOf(node) {
  if (typeof node.message_id === 'string' && node.message_id.trim()) return node.message_id.trim().slice(0, 120);
  if (typeof node.id === 'string' && node.id.startsWith('mid.') && node.timestamp_ms != null) return node.id.slice(0, 120);
  return '';
}

const MEDIA_HOST = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/;
// Image and video addresses inside a message (photos, videos, shared posts),
// limited to Instagram's own media hosts.
export function mediaUrlsOf(content, limit = 4) {
  const found = [];
  const visit = (value, key, depth) => {
    if (found.length >= limit || depth > 8 || value == null) return;
    if (typeof value === 'string') {
      if (!/^(uri|url|src|image_url|video_url|preview_url|playable_url)$/i.test(key || '')) return;
      try {
        const url = new URL(value);
        if (url.protocol === 'https:' && MEDIA_HOST.test(url.hostname) && !found.includes(url.href)) found.push(url.href);
      } catch { /* not a URL */ }
      return;
    }
    if (typeof value === 'object') for (const [childKey, child] of Object.entries(value)) visit(child, childKey, depth + 1);
  };
  visit(content, '', 0);
  return found;
}

function parseMessage(node) {
  const id = messageIdOf(node);
  if (!id) return null;
  const textBody = typeof node.content?.text_body === 'string' ? node.content.text_body : null;
  const contentType = node.content_type ?? node.content?.content_type;
  return {
    id,
    senderFbid: cleanId(node.sender_fbid ?? node.sender?.interop_messaging_user_fbid),
    timestampMs: num(node.timestamp_ms) || 0,
    contentType: typeof contentType === 'string' ? contentType.slice(0, 40) : '',
    text: textBody,
    tombstone: node.tombstone_reason == null ? null : String(node.tombstone_reason).slice(0, 40),
    mediaUrls: mediaUrlsOf(node.content),
  };
}

function parseThreadUser(node) {
  const id = cleanId(node.pk ?? node.id);
  const username = cleanUsername(node.username);
  if (!id || !username) return null;
  const status = node.friendship_status && typeof node.friendship_status === 'object' ? node.friendship_status : {};
  return {
    id,
    username,
    fbid: cleanId(node.interop_messaging_user_fbid),
    following: status.following === true,
    blocking: status.blocking === true,
    restricted: status.is_restricted === true,
  };
}

// Finds every DM thread in an inbox or thread answer, with the messages and
// people it carries. The walk keys on field names, not on the outer layout,
// so a reshuffled wrapper does not break it.
export function parseDirectThreads(json) {
  const threads = new Map();
  walk(json?.data, (node) => {
    const fbid = cleanId(node.thread_fbid);
    if (!fbid || !(node.slide_messages || node.users)) return true;
    const thread = threads.get(fbid) || { fbid, isGroup: false, viewerFbid: '', users: [], messages: [] };
    thread.isGroup = thread.isGroup || node.is_group === true || (Array.isArray(node.users) && node.users.length > 1);
    thread.viewerFbid = thread.viewerFbid || cleanId(node.viewer_id);
    for (const user of Array.isArray(node.users) ? node.users : []) {
      const parsed = user && typeof user === 'object' ? parseThreadUser(user) : null;
      if (parsed && !thread.users.some((entry) => entry.id === parsed.id)) thread.users.push(parsed);
    }
    walk(node.slide_messages, (child) => {
      if (messageIdOf(child)) {
        const message = parseMessage(child);
        if (message && !thread.messages.some((entry) => entry.id === message.id)) thread.messages.push(message);
        return false;
      }
      return true;
    });
    threads.set(fbid, thread);
    return false;
  });
  for (const thread of threads.values()) thread.messages.sort((a, b) => a.timestampMs - b.timestampMs);
  return [...threads.values()];
}
