// The only Instagram requests Watch may make.
//
// GET routes are plain reads. GraphQL is limited to Instagram's own read-only
// queries, by exact name; anything that could send, delete, follow, react or
// mark something as seen is refused before a request is built.

import { WatchError } from './errors.js';

export const INSTAGRAM_ORIGIN = 'https://www.instagram.com';
export const GRAPHQL_PATH = '/api/graphql';

const ID = '[1-9]\\d{0,29}';
const RESERVED_FIRST_SEGMENTS = new Set([
  'accounts', 'api', 'challenge', 'direct', 'explore', 'graphql', 'p', 'reel', 'reels', 'stories', 'tv', 'web',
]);

export const GET_ROUTES = Object.freeze([
  Object.freeze({ name: 'home', pattern: /^\/$/ }),
  Object.freeze({ name: 'profile', pattern: /^\/[a-z0-9._]{1,30}\/$/ }),
  Object.freeze({ name: 'friendships', pattern: new RegExp(`^/api/v1/friendships/${ID}/(?:followers|following)/$`) }),
  Object.freeze({ name: 'reels-tray', pattern: /^\/api\/v1\/feed\/reels_tray\/$/ }),
]);

export const GRAPHQL_QUERIES = Object.freeze({
  PolarisDirectInboxQuery: Object.freeze({ purpose: 'dm-inbox' }),
  IGDThreadDetailQuery: Object.freeze({ purpose: 'dm-thread' }),
});

const UNSAFE_NAME = /Mutation|Send|Mark|Seen|Delete|Unsend|Remove|Create|Update|Typing|Report|Block|Mute|Follow|Like|React|Share|Upload|Edit|Archive|Approve|Decline|Accept/;
const UNSAFE_VARIABLE_KEYS = new Set([
  'tasks', 'input', 'client_mutation_id', 'message', 'text', 'offline_threading_id', 'mark_as_read', 'action',
]);

export function routeForGet(url) {
  const parsed = new URL(url, INSTAGRAM_ORIGIN);
  if (parsed.origin !== INSTAGRAM_ORIGIN) {
    throw new WatchError('blocked-request', 'Watch only reads www.instagram.com.');
  }
  const first = parsed.pathname.split('/')[1] || '';
  for (const route of GET_ROUTES) {
    if (!route.pattern.test(parsed.pathname)) continue;
    if (route.name === 'profile' && RESERVED_FIRST_SEGMENTS.has(first)) continue;
    return route.name;
  }
  throw new WatchError('blocked-request', 'That Instagram page is not on the Watch read list.');
}

function variableKeysDeep(value, keys = new Set(), depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return keys;
  for (const [key, child] of Object.entries(value)) {
    keys.add(key);
    variableKeysDeep(child, keys, depth + 1);
  }
  return keys;
}

export function assertReadOnlyQuery(name, variables) {
  if (!Object.prototype.hasOwnProperty.call(GRAPHQL_QUERIES, name)) {
    throw new WatchError('blocked-request', `${name || 'That query'} is not on the Watch read list.`);
  }
  if (UNSAFE_NAME.test(name) || !/Query$/.test(name)) {
    throw new WatchError('blocked-request', `${name} is not a read-only query.`);
  }
  if (variables !== undefined && (variables === null || typeof variables !== 'object' || Array.isArray(variables))) {
    throw new WatchError('blocked-request', 'Query variables must be an object.');
  }
  for (const key of variableKeysDeep(variables || {})) {
    if (UNSAFE_VARIABLE_KEYS.has(key)) {
      throw new WatchError('blocked-request', `Query variables may not include "${key}".`);
    }
  }
  return GRAPHQL_QUERIES[name].purpose;
}
