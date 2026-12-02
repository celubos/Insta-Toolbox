// Watch engine errors. Every failure has a kind the scheduler and the screens
// can act on, so nothing is reported as "No changes" when a read failed.

export const ERROR_KINDS = Object.freeze([
  'aborted',
  'account-changed',
  'blocked-request',
  'budget',
  'challenge',
  'instagram-error',
  'invalid-response',
  'network',
  'not-found',
  'query-unknown',
  'rate-limited',
  'route-unavailable',
  'signed-out',
  'timeout',
]);

// Kinds that pause every job, not only the one that hit them.
export const GLOBAL_STOP_KINDS = new Set(['rate-limited', 'signed-out', 'challenge', 'account-changed', 'budget']);
// Kinds worth one quick retry inside the same request.
export const RETRYABLE_KINDS = new Set(['network', 'timeout', 'instagram-error']);

export class WatchError extends Error {
  constructor(kind, message, { retryAfterMs = null, status = null, detail = '' } = {}) {
    super(message || kind);
    this.name = 'WatchError';
    this.kind = ERROR_KINDS.includes(kind) ? kind : 'invalid-response';
    this.retryAfterMs = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : null;
    this.status = Number.isInteger(status) ? status : null;
    this.detail = String(detail || '').slice(0, 200);
  }
}

export function asWatchError(error) {
  if (error instanceof WatchError) return error;
  if (error?.name === 'AbortError') return new WatchError('aborted', 'The check was stopped.');
  return new WatchError('network', String(error?.message || error || 'Request failed').slice(0, 200));
}

// Plain words for the status line and person cards.
export function describeError(error) {
  const kind = error?.kind || 'invalid-response';
  switch (kind) {
    case 'rate-limited': return 'Instagram asked to slow down.';
    case 'signed-out': return 'Signed out of Instagram.';
    case 'challenge': return 'Instagram wants you to confirm your account in the app.';
    case 'account-changed': return 'A different account is signed in.';
    case 'budget': return 'Hourly request limit reached.';
    case 'not-found': return 'Account not found.';
    case 'route-unavailable': return 'Instagram no longer serves this read.';
    case 'query-unknown': return 'Waiting to learn Instagram\'s current request IDs.';
    case 'timeout': return 'Instagram took too long to answer.';
    case 'network': return 'Network error.';
    case 'aborted': return 'Stopped.';
    case 'blocked-request': return 'Request blocked by Watch safety rules.';
    case 'instagram-error': return 'Instagram returned an error.';
    default: return 'Instagram returned something unexpected.';
  }
}
