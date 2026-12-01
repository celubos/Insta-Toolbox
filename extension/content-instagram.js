(() => {
  if (globalThis.__instaToolboxInspectorInstalled) return;
  const actionLabels = globalThis.__instaToolboxActionLabels;
  if (
    !actionLabels
    || typeof actionLabels.isDmUnsendLabel !== 'function'
    || typeof actionLabels.isDmMessageOptionsLabel !== 'function'
    || typeof actionLabels.normalizeActionLabel !== 'function'
    || typeof actionLabels.relationshipForLabel !== 'function'
  ) return;
  globalThis.__instaToolboxInspectorInstalled = true;

  const RESERVED = new Set([
    'accounts', 'about', 'api', 'developer', 'direct', 'emails', 'explore',
    'challenge', 'directory', 'graphql', 'legal', 'p', 'privacy', 'reel',
    'reels', 'settings', 'static', 'stories', 'terms', 'tv', 'web',
  ]);
  const PROFILE_RESOLUTION_TTL_MS = 20_000;
  const DM_RESOLUTION_TTL_MS = 20_000;
  const profileResolutions = new Map();
  const dmResolutions = new Map();
  const DM_MESSAGE_ID_ATTRIBUTES = Object.freeze([
    'data-message-id',
    'data-item-id',
  ]);
  const DM_TIMESTAMP_ATTRIBUTES = Object.freeze([
    'data-timestamp-ms',
    'data-timestamp',
  ]);
  const DM_ACTION_LABEL_SELECTORS = Object.freeze([
    "[aria-label^='See more options for message']",
    "[aria-label*='more options']",
    "[aria-label*='More']",
    "[aria-label*='Altre opzioni']",
    "[aria-label*='opzioni']",
    "[aria-label*='opciones']",
    "[aria-label*='options']",
    "[role='button']",
  ]);
  const INSTAGRAM_WEB_ORIGIN = 'https://www.instagram.com';
  const INSTAGRAM_WEB_APP_ID = '936619743392459';
  const INSTAGRAM_WEB_ASBD_ID = '129477';
  const RELATIONSHIP_PAGE_SIZE = 50;
  const RELATIONSHIP_MAX_PAGES = 1_000;
  const RELATIONSHIP_MAX_ACCOUNTS = 25_000;
  const RELATIONSHIP_MAX_DURATION_MS = 20 * 60 * 1_000;
  const RELATIONSHIP_REQUEST_TIMEOUT_MS = 20_000;
  const RELATIONSHIP_REQUEST_ATTEMPTS = 3;
  const RELATIONSHIP_RETRY_BASE_MS = 1_000;
  const RELATIONSHIP_MAX_PASSES = 6;
  let pendingRelationshipCooldown = null;

  function normalizeUsername(value) {
    const username = String(value || '')
      .replace(/^https?:\/\/www\.instagram\.com\//i, '')
      .replace(/^@/, '')
      .replace(/^\/+/, '')
      .split(/[/?#]/)[0]
      .trim()
      .toLowerCase();
    return /^[a-z0-9._]{1,30}$/i.test(username) && !RESERVED.has(username)
      ? username
      : '';
  }

  function relationshipCount(...values) {
    for (const value of values) {
      if (value === null || value === undefined || typeof value === 'boolean' || String(value).trim() === '') continue;
      const number = Number(value);
      if (Number.isSafeInteger(number) && number >= 0) return number;
    }
    return null;
  }

  function detectAuthenticatedUsername() {
    const viewer = globalThis.InstaToolboxInstagramViewer;
    if ('InstaToolboxInstagramViewer' in globalThis) {
      // Feed and story avatars identify their authors, not the signed-in
      // account. Use the same current navigation proof as the action runners.
      // An unavailable verifier must never fall back to those unrelated rows.
      if (typeof viewer?.inspect !== 'function') return '';
      try {
        const account = viewer.inspect({ document, location, session: inspectSession() });
        return account.accountVerified === true ? normalizeUsername(account.accountId) : '';
      } catch { return ''; }
    }
    const candidates = new Set();
    const anchors = [
      ...document.querySelectorAll('a[href]'),
    ];
    for (const anchor of anchors) {
      const labels = [
        anchor.getAttribute?.('aria-label'),
        ...[...anchor.querySelectorAll?.('[aria-label], img[alt]') || []]
          .flatMap((element) => [element.getAttribute?.('aria-label'), element.getAttribute?.('alt')]),
      ]
        .map((value) => String(value || '').normalize('NFKC').toLowerCase())
        .filter(Boolean);
      if (!labels.some((label) => label === 'profile' || label.includes('profile picture'))) continue;
      const username = normalizeUsername(anchor.getAttribute?.('href'));
      if (username) candidates.add(username);
    }
    return candidates.size === 1 ? [...candidates][0] : '';
  }

  // Since November 2026 both lookup GETs answer HTTP 404 for signed-in and
  // signed-out tabs alike, while the friendships list GET still works. The
  // signed-in viewer's own numeric ID is bound only when Instagram's
  // server-rendered viewer record (username and ID together), its separate
  // rendered app identity, and the visible navigation proof of the viewer
  // username all agree. Nothing here reads session storage or headers.
  const RENDERED_VIEWER_SCAN_LIMIT = 200_000;

  function renderedViewerIdentity() {
    const viewers = new Map();
    const scopedIds = new Set();
    let rendered = 0;
    for (const script of document.querySelectorAll?.('script[type="application/json"]') || []) {
      rendered += 1;
      const text = String(script?.textContent || '');
      for (const match of text.matchAll(/"appScopedIdentity"\s*:\s*"([^"]{0,40})"/g)) scopedIds.add(match[1]);
      if (!text.includes('"PolarisViewer"')) continue;
      let data;
      try { data = JSON.parse(text); } catch { continue; }
      const stack = [data];
      let visited = 0;
      while (stack.length && visited < RENDERED_VIEWER_SCAN_LIMIT) {
        const node = stack.pop();
        visited += 1;
        if (!node || typeof node !== 'object') continue;
        if (Array.isArray(node) && node[0] === 'PolarisViewer' && Array.isArray(node[1])) {
          const record = node[2]?.data;
          const id = normalizeObservedInstagramId(record?.id);
          const name = typeof record?.username === 'string' ? normalizeUsername(record.username) : '';
          viewers.set(`${id}:${name}`, { id, username: name });
        }
        for (const child of Array.isArray(node) ? node : Object.values(node)) {
          if (child && typeof child === 'object') stack.push(child);
        }
      }
    }
    const valid = [...viewers.values()].filter(viewer => viewer.id && viewer.username);
    const [scopedId] = scopedIds;
    const viewer = viewers.size === 1 && valid.length === 1 && scopedIds.size === 1
      && normalizeObservedInstagramId(scopedId) === valid[0].id ? Object.freeze(valid[0]) : null;
    // `anyViewer` separates "Instagram rendered no signed-in viewer" from an
    // unreadable or ambiguous record; only the former may be called signed out.
    return Object.freeze({ rendered: rendered > 0, anyViewer: valid.length > 0, viewer });
  }

  function sessionActorRelationshipBinding(username) {
    const viewer = detectAuthenticatedUsername();
    const page = renderedViewerIdentity();
    if (!viewer && page.rendered && !page.anyViewer) return Object.freeze({ state: 'signed-out' });
    if (!viewer || viewer !== username || !page.viewer || page.viewer.username !== viewer) {
      return Object.freeze({ state: 'unbound' });
    }
    return Object.freeze({ state: 'bound', userId: page.viewer.id });
  }

  function assertSessionActorUnchanged(username, userId) {
    const actor = sessionActorRelationshipBinding(username);
    if (actor.state !== 'bound' || actor.userId !== userId) {
      throw relationshipError(
        'profile-mismatch',
        'The signed-in account changed or could not be re-verified during the check.',
      );
    }
  }

  function relationshipError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function relationshipRateLimit(response, now) {
    const raw = String(response?.headers?.get?.('Retry-After') || '').trim();
    let delayMs = null;
    if (/^\d+$/.test(raw)) {
      const seconds = Number(raw);
      if (Number.isSafeInteger(seconds) && seconds <= Number.MAX_SAFE_INTEGER / 1000) delayMs = seconds * 1000;
      else delayMs = Infinity;
    } else if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), /i.test(raw)) {
      const date = Date.parse(raw);
      if (Number.isFinite(date)) delayMs = Math.max(0, date - now());
    }
    return Object.assign(relationshipError('rate-limited', 'Instagram asked this session to wait before loading more accounts.'), {
      retryDelayMs: delayMs,
      cooldownSource: delayMs === null ? 'fallback' : 'server',
    });
  }

  async function waitForRelationshipCooldown(cooldown, { now, signal, sleepImpl, onProgress, username, listType, pages, found, expectedCount }) {
    if (!cooldown || !pendingRelationshipCooldown || pendingRelationshipCooldown.retryAt <= now()) return;
    const { retryAt, cooldownSource, attempt } = pendingRelationshipCooldown;
    if (!Number.isFinite(retryAt) || retryAt >= cooldown.deadline) {
      const message = Number.isFinite(retryAt) && retryAt <= 8.64e15
        ? `Instagram is rate limiting this check. Next retry no earlier than ${new Date(retryAt).toISOString()}. This run has stopped; saved comparison unchanged.`
        : 'Instagram requested a longer cooldown than this run supports. This run has stopped; saved comparison unchanged.';
      throw Object.assign(relationshipError('rate-limited', message), { cooldownPending: true });
    }
    while (now() < retryAt) {
      cooldown.assertActive();
      const remainingMs = retryAt - now();
      onProgress?.(Object.freeze({
        phase: 'cooldown', username, listType, pages, found, expectedCount,
        attempt, retryAt, remainingMs, cooldownSource,
      }));
      await sleepImpl(Math.min(1000, remainingMs), signal);
    }
    cooldown.assertActive();
  }

  function assertRelationshipRunActive(signal, startedAt, now, maxDurationMs) {
    if (signal?.aborted) throw relationshipError('stopped', 'Follower check stopped.');
    if (now() - startedAt > maxDurationMs) {
      throw relationshipError('time-limit', 'The follower check reached its 20-minute read limit.');
    }
    const session = inspectSession();
    if (session.sessionExpired) throw relationshipError('session-expired', 'Instagram requires a fresh login.');
    if (session.challenge) throw relationshipError('challenge', 'Instagram opened a security challenge.');
    if (session.actionBlocked) throw relationshipError('action-blocked', 'Instagram restricted activity.');
    if (session.rateLimited) throw relationshipError('rate-limited', 'Instagram asked this session to wait.');
  }

  function relationshipDelay(ms, signal, setTimer = setTimeout, clearTimer = clearTimeout) {
    if (!ms) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(relationshipError('stopped', 'Follower check stopped.'));
        return;
      }
      let timer = null;
      const stop = () => {
        if (timer !== null) clearTimer(timer);
        signal?.removeEventListener?.('abort', stop);
        reject(relationshipError('stopped', 'Follower check stopped.'));
      };
      timer = setTimer(() => {
        signal?.removeEventListener?.('abort', stop);
        resolve();
      }, ms);
      signal?.addEventListener?.('abort', stop, { once: true });
    });
  }

  function relationshipRunDeadline(sourceSignal, maxDurationMs, setTimer, clearTimer) {
    const controller = new AbortController();
    let timedOut = false;
    const stop = () => controller.abort();
    if (sourceSignal?.aborted) stop();
    else sourceSignal?.addEventListener?.('abort', stop, { once: true });
    const timer = setTimer(() => {
      timedOut = true;
      // The reason lets readers label retained rows as a deadline, not a Stop.
      controller.abort(relationshipError('time-limit', 'The follower check reached its 20-minute read limit.'));
    }, maxDurationMs);
    return Object.freeze({
      cleanup() {
        clearTimer(timer);
        sourceSignal?.removeEventListener?.('abort', stop);
      },
      signal: controller.signal,
      timedOut: () => timedOut,
    });
  }

  function relationshipResponseStop(data) {
    const message = String(data?.message || data?.error_type || '').toLowerCase();
    if (message.includes('challenge') || message.includes('checkpoint')) return 'challenge';
    if (message.includes('login') || message.includes('not logged')) return 'session-expired';
    if (message.includes('wait a few minutes') || message.includes('rate limit')) return 'rate-limited';
    if (message.includes('feedback_required') || message.includes('restrict certain activity')) return 'action-blocked';
    return '';
  }

  function relationshipStepWithTimeout(task, {
    clearTimer,
    setTimer,
    signal,
    timeoutMs,
  }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(relationshipError('stopped', 'Follower check stopped.'));
        return;
      }
      const controller = new AbortController();
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimer(timer);
        signal?.removeEventListener?.('abort', stop);
        callback(value);
      };
      const stop = () => {
        controller.abort();
        finish(reject, relationshipError('stopped', 'Follower check stopped.'));
      };
      const timer = setTimer(() => {
        controller.abort();
        finish(reject, relationshipError(
          'request-timeout',
          'Instagram did not finish this follower page within 20 seconds.',
        ));
      }, timeoutMs);
      signal?.addEventListener?.('abort', stop, { once: true });
      Promise.resolve()
        .then(() => task(controller.signal))
        .then((value) => finish(resolve, value))
        .catch((error) => {
          if (signal?.aborted) {
            finish(reject, relationshipError('stopped', 'Follower check stopped.'));
            return;
          }
          finish(reject, error);
        });
    });
  }

  async function fetchInstagramRelationshipJson(url, {
    clearTimer,
    cooldown = null,
    expectedCount = null,
    fetchImpl,
    found = 0,
    listType = null,
    now = Date.now,
    onProgress,
    pages = 0,
    random,
    requestAttempts,
    requestTimeoutMs,
    retryBaseMs,
    setTimer,
    signal,
    sleepImpl,
    username,
  }) {
    for (let attempt = 1; attempt <= requestAttempts; attempt += 1) {
      try {
        cooldown?.assertActive();
        await waitForRelationshipCooldown(cooldown, { now, signal, sleepImpl, onProgress, username, listType, pages, found, expectedCount });
        return await relationshipStepWithTimeout(async (attemptSignal) => {
          const response = await fetchImpl(url.href, {
            cache: 'no-store',
            credentials: 'include',
            headers: {
              'X-ASBD-ID': INSTAGRAM_WEB_ASBD_ID,
              'X-IG-App-ID': INSTAGRAM_WEB_APP_ID,
              'X-Requested-With': 'XMLHttpRequest',
            },
            method: 'GET',
            referrer: `${INSTAGRAM_WEB_ORIGIN}/${username}/`,
            referrerPolicy: 'strict-origin-when-cross-origin',
            signal: attemptSignal,
          });
          cooldown?.assertActive();
          // Error pages can be HTML. Classify status and redirects before decoding.
          if (response.status === 429) {
            throw relationshipRateLimit(response, now);
          }
          const responsePath = response.url ? new URL(response.url, url).pathname : '';
          if (/^\/(challenge|checkpoint)(\/|$)/.test(responsePath)) {
            throw relationshipError('challenge', 'Instagram opened a security challenge.');
          }
          if (response.status === 401 || /^\/accounts\/login(\/|$)/.test(responsePath)) {
            throw relationshipError('session-expired', 'Instagram requires a fresh login.');
          }
          let data = null;
          try {
            data = await response.json();
          } catch (error) {
            if (attemptSignal.aborted) throw error;
            if (error?.code === 'request-timeout' || error?.code === 'stopped') throw error;
            if (!response.ok) {
              throw Object.assign(relationshipError('request-failed', `Instagram could not load this account request (HTTP ${response.status || 'error'}).`), {
                httpStatus: response.status,
              });
            }
            throw relationshipError('invalid-response', 'Instagram returned an invalid account response. Reload your profile before trying again.');
          }
          const responseStop = relationshipResponseStop(data);
          if (response.status === 429 || responseStop === 'rate-limited') {
            throw relationshipRateLimit(response, now);
          }
          if (response.status === 401 || responseStop === 'session-expired') {
            throw relationshipError('session-expired', 'Instagram requires a fresh login.');
          }
          if (responseStop === 'challenge') {
            throw relationshipError('challenge', 'Instagram opened a security challenge.');
          }
          if (responseStop === 'action-blocked') {
            throw relationshipError('action-blocked', 'Instagram restricted activity.');
          }
          if (!response.ok || data?.status === 'fail') {
            throw Object.assign(relationshipError('request-failed', `Instagram could not load this follower page (HTTP ${response.status || 'error'}).`), {
              httpStatus: response.status,
            });
          }
          return data;
        }, { clearTimer, setTimer, signal, timeoutMs: requestTimeoutMs });
      } catch (error) {
        if (error?.code === 'rate-limited' && cooldown && !error.cooldownPending) {
          cooldown.assertActive();
          cooldown.attempts += 1;
          const delayMs = Math.max(1000, error.retryDelayMs
            ?? Math.min(60 * 60_000, 5 * 60_000 * (2 ** Math.min(cooldown.attempts - 1, 4))));
          const retryAt = now() + delayMs;
          pendingRelationshipCooldown = { retryAt, cooldownSource: error.cooldownSource || 'fallback', attempt: cooldown.attempts };
          if (cooldown.attempts > 8) {
            error.message = 'Instagram is still rate limiting this check. Automatic retries stopped; saved comparison unchanged.';
            throw error;
          }
          await waitForRelationshipCooldown(cooldown, { now, signal, sleepImpl, onProgress, username, listType, pages, found, expectedCount });
          attempt -= 1;
          continue;
        }
        let retryable = error?.code === 'request-timeout' || error?.code === 'network-error';
        if (signal?.aborted || error?.code === 'stopped') {
          throw relationshipError('stopped', 'Follower check stopped.');
        }
        if (!error?.code && error?.name === 'AbortError') {
          retryable = true;
        } else if (!error?.code) {
          retryable = true;
          error = relationshipError('network-error', 'Instagram follower data could not be reached from this tab.');
        }
        if (!retryable || attempt >= requestAttempts) {
          if (retryable) {
            throw relationshipError(
              'request-timeout',
              `Instagram did not finish this ${listType || 'account'} request after ${requestAttempts} attempts. The previous comparison is unchanged.`,
            );
          }
          throw error;
        }
        const retryDelayMs = Math.min(
          5_000,
          (retryBaseMs * attempt) + Math.floor(Math.max(0, Math.min(0.999999, random())) * 250),
        );
        onProgress?.(Object.freeze({
          attempt: attempt + 1,
          failedAttempt: attempt,
          found,
          expectedCount,
          listType,
          maxAttempts: requestAttempts,
          pages,
          phase: 'retrying',
          retryDelayMs,
          username,
        }));
        await sleepImpl(retryDelayMs, signal);
      }
    }
    throw relationshipError('request-timeout', 'Instagram follower data did not finish.');
  }

  function normalizeObservedInstagramId(value) {
    if (typeof value === 'number' && (!Number.isSafeInteger(value) || value <= 0)) return '';
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    const id = String(value).trim();
    return /^[1-9]\d{0,29}$/.test(id) ? id : '';
  }

  function boundRelationshipProfileId(profile, username, expectedUserId = '') {
    const profileUsername = typeof profile?.username === 'string' ? profile.username.trim().toLowerCase() : '';
    const suppliedIds = [profile?.id, profile?.pk].filter((value) => value !== undefined && value !== null);
    const ids = suppliedIds.map(normalizeObservedInstagramId);
    if (profileUsername !== username || !ids.length || ids.some((id) => !id)
      || new Set(ids).size !== 1 || (expectedUserId && ids[0] !== expectedUserId)) {
      throw relationshipError(
        'profile-mismatch',
        `Instagram did not return the exact profile counters for @${username}. The previous comparison is unchanged.`,
      );
    }
    return ids[0];
  }

  async function fetchRelationshipProfile(username, options) {
    const url = new URL('/api/v1/users/web_profile_info/', INSTAGRAM_WEB_ORIGIN);
    url.searchParams.set('username', username);
    const data = await fetchInstagramRelationshipJson(url, options);
    return data?.data?.user;
  }

  async function resolveRelationshipUserId(username, options) {
    const url = new URL('/api/v1/web/search/topsearch/', INSTAGRAM_WEB_ORIGIN);
    url.searchParams.set('context', 'blended');
    url.searchParams.set('query', username);
    url.searchParams.set('include_reel', 'false');
    let data;
    try {
      data = await fetchInstagramRelationshipJson(url, options);
    } catch (error) {
      // A retired lookup route is not an authentication or transport failure.
      // Use only the already allowlisted profile GET, never another search path.
      if (error?.code !== 'request-failed' || ![404, 410].includes(error.httpStatus)) throw error;
      let profile;
      try { profile = await fetchRelationshipProfile(username, options); }
      catch (profileError) {
        if (profileError?.code === 'request-failed' && [404, 410].includes(profileError.httpStatus)) {
          profileError.lookupRoutesRetired = true;
        }
        throw profileError;
      }
      const userId = boundRelationshipProfileId(profile, username);
      return { userId, subjectInstagramId: userId, profile };
    }
    const exact = (Array.isArray(data?.users) ? data.users : [])
      .map((entry) => entry?.user)
      .find((user) => normalizeUsername(user?.username) === username);
    const userId = normalizeObservedInstagramId(exact?.pk);
    if (!userId) {
      throw relationshipError('username-not-found', `Instagram could not resolve @${username}.`);
    }
    return { userId, subjectInstagramId: userId };
  }

  async function resolveRelationshipProfileCounts(username, userId, options, resolvedProfile = null) {
    const profile = resolvedProfile || await fetchRelationshipProfile(username, options);
    boundRelationshipProfileId(profile, username, userId);
    const followers = relationshipCount(
      profile?.edge_followed_by?.count,
      profile?.follower_count,
      profile?.followers_count,
    );
    const following = relationshipCount(
      profile?.edge_follow?.count,
      profile?.following_count,
      profile?.follows_count,
    );
    if (!Number.isSafeInteger(followers) || !Number.isSafeInteger(following)) {
      throw relationshipError(
        'profile-count-unavailable',
        `Instagram did not provide verified follower and following totals for @${username}. The previous comparison is unchanged.`,
      );
    }
    return Object.freeze({ followers, following });
  }

  function openProfileRelationshipCounts(username) {
    if (normalizeUsername(location.pathname) !== username) return null;
    const followers = exactProfileListCount('followers', { requireScoped: true });
    const following = exactProfileListCount('following', { requireScoped: true });
    if (!Number.isSafeInteger(followers) || !Number.isSafeInteger(following)) return null;
    return Object.freeze({ followers, following });
  }

  function exactProfileCountDisagreement(username, profileCounts) {
    if (normalizeUsername(location.pathname) !== username) {
      return Object.freeze({ followers: false, following: false });
    }
    const followers = exactProfileListCount('followers');
    const following = exactProfileListCount('following');
    return Object.freeze({
      followers: Number.isSafeInteger(followers) && followers !== profileCounts.followers,
      following: Number.isSafeInteger(following) && following !== profileCounts.following,
    });
  }

  function finalizeRelationshipList(list, {
    countChanged,
    countDisagreed,
    expectedCount,
  }) {
    if (countChanged) {
      return Object.freeze({
        ...list,
        complete: false,
        expectedCount,
        reason: 'count-changed',
      });
    }
    if (countDisagreed) {
      return Object.freeze({
        ...list,
        complete: false,
        expectedCount,
        reason: 'profile-count-disagreement',
      });
    }
    return list;
  }

  async function fetchRelationshipList(listType, userId, username, {
    clearTimer,
    cooldown,
    fetchImpl,
    maxAccounts,
    maxDurationMs,
    maxPages,
    now,
    onProgress,
    random,
    requestAttempts,
    requestTimeoutMs,
    retryBaseMs,
    setTimer,
    signal,
    sleepImpl,
    startedAt,
    expectedCount = null,
  }) {
    const accounts = new Map();
    const accountKeyByUsername = new Map();
    const seenTokens = new Set();
    let nextMaxId = '';
    let pages = 0;
    let rows = 0;
    // Rows Instagram withheld after cutting a page: the offset cursor advanced
    // further than the rows it served (observed live for hidden accounts).
    let withheld = 0;
    let lastOffset = 0;
    let stagnantPages = 0;
    let instagramLimited = false;
    while (pages < maxPages && accounts.size < maxAccounts) {
      assertRelationshipRunActive(signal, startedAt, now, maxDurationMs);
      const url = new URL(`/api/v1/friendships/${userId}/${listType}/`, INSTAGRAM_WEB_ORIGIN);
      url.searchParams.set('count', String(RELATIONSHIP_PAGE_SIZE));
      url.searchParams.set('search_surface', 'follow_list_page');
      url.searchParams.set('query', '');
      url.searchParams.set('enable_groups', 'true');
      if (listType === 'following') url.searchParams.set('includes_hashtags', 'false');
      if (nextMaxId) url.searchParams.set('max_id', nextMaxId);
      const data = await fetchInstagramRelationshipJson(url, {
        clearTimer,
        cooldown,
        expectedCount,
        fetchImpl,
        found: accounts.size,
        listType,
        now,
        onProgress,
        pages,
        random,
        requestAttempts,
        requestTimeoutMs,
        retryBaseMs,
        setTimer,
        signal,
        sleepImpl,
        username,
      });
      if (!Array.isArray(data?.users)) {
        throw relationshipError('invalid-response', `Instagram returned an invalid ${listType} page.`);
      }
      for (const flag of ['has_more', 'should_limit_list_of_followers']) {
        if (Object.prototype.hasOwnProperty.call(data, flag) && typeof data[flag] !== 'boolean') {
          throw relationshipError('invalid-response', `Instagram returned an invalid ${listType} pagination flag.`);
        }
      }
      instagramLimited ||= data.should_limit_list_of_followers === true;
      pages += 1;
      rows += data.users.length;
      const beforePageCount = accounts.size;
      for (const user of data.users) {
        const accountUsername = normalizeUsername(user?.username);
        if (!accountUsername) continue;
        const rawAccountId = user?.pk ?? user?.id ?? '';
        const accountId = String(rawAccountId || '').trim();
        if (accountId && !/^\d+$/.test(accountId)) {
          throw relationshipError('invalid-response', `Instagram returned an invalid ${listType} account ID.`);
        }
        const accountKey = accountId ? `id:${accountId}` : `username:${accountUsername}`;
        const usernameOwner = accountKeyByUsername.get(accountUsername);
        if (usernameOwner && usernameOwner !== accountKey) {
          // Later pages can omit an ID already supplied for this username.
          // Keep the stronger record instead of treating that duplicate as a conflict.
          if (!accountId && usernameOwner.startsWith('id:')) continue;
          if (usernameOwner === `username:${accountUsername}` && accountId) {
            accounts.delete(usernameOwner);
          } else {
            throw relationshipError(
              'invalid-response',
              `Instagram returned conflicting ${listType} account identities.`,
            );
          }
        }
        const previous = accounts.get(accountKey);
        if (previous?.username && previous.username !== accountUsername) {
          accountKeyByUsername.delete(previous.username);
        }
        accounts.set(accountKey, {
          username: accountUsername,
          ...(normalizeObservedInstagramId(rawAccountId)
            ? { instagramId: normalizeObservedInstagramId(rawAccountId) } : {}),
          profileUrl: `${INSTAGRAM_WEB_ORIGIN}/${accountUsername}/`,
          displayName: String(user?.full_name || '').trim().slice(0, 160),
          source: 'authenticated-instagram-web',
        });
        accountKeyByUsername.set(accountUsername, accountKey);
        if (accounts.size >= maxAccounts) break;
      }
      stagnantPages = accounts.size > beforePageCount ? 0 : stagnantPages + 1;
      onProgress?.(Object.freeze({
        expectedCount,
        found: accounts.size,
        listType,
        pages,
        phase: 'loading',
        username,
      }));
      const sortedAccounts = () => [...accounts.values()]
        .sort((left, right) => left.username.localeCompare(right.username));
      // The stagnation guard ends the read itself; Instagram still supplied a
      // cursor, so that stop must never be reported as a missing cursor.
      const stagnantStop = stagnantPages >= 3;
      const unreconciledReason = Number.isSafeInteger(expectedCount) ? 'count-mismatch' : 'count-unverified';
      const candidateToken = stagnantStop ? null : data.next_max_id;
      if (candidateToken === undefined || candidateToken === null || candidateToken === '') {
        const countReconciled = Number.isSafeInteger(expectedCount)
          && accounts.size === expectedCount && !instagramLimited
          && data.has_more !== true && !stagnantStop;
        return {
          accounts: sortedAccounts(),
          complete: countReconciled,
          expectedCount,
          pages,
          rows,
          withheld,
          lastOffset,
          // Only Instagram ending the list counts as finished. The stall guard,
          // limit flags and a pending has_more stop reading without proving it.
          naturalEnd: stagnantPages < 3 && !instagramLimited && data.has_more !== true
            && (data.next_max_id === undefined || data.next_max_id === null || data.next_max_id === ''),
          reason: countReconciled
            ? 'pagination-complete'
            : instagramLimited
              ? 'instagram-limited-list'
              : data.has_more === true && !stagnantStop
                ? 'cursor-missing'
                : unreconciledReason,
        };
      }
      const offsetStep = /^\d{1,9}$/.test(String(candidateToken)) && /^\d{0,9}$/.test(nextMaxId)
        ? Number(candidateToken) - Number(nextMaxId || 0) : null;
      if (Number.isSafeInteger(offsetStep) && offsetStep > data.users.length) withheld += offsetStep - data.users.length;
      lastOffset = Number.isSafeInteger(offsetStep) ? Number(candidateToken) : lastOffset;
      nextMaxId = String(candidateToken);
      if (!nextMaxId || nextMaxId.length > 500) {
        throw relationshipError('invalid-pagination', `Instagram returned an unsafe ${listType} pagination token.`);
      }
      if (seenTokens.has(nextMaxId)) {
        return {
          accounts: sortedAccounts(),
          complete: false,
          expectedCount,
          pages,
          rows,
          withheld,
          lastOffset,
          naturalEnd: false,
          reason: unreconciledReason,
        };
      }
      seenTokens.add(nextMaxId);
      const delayMs = Math.floor(800 + (Math.max(0, Math.min(0.999999, random())) * 700));
      await sleepImpl(delayMs, signal);
    }
    return {
      accounts: [...accounts.values()]
        .sort((left, right) => left.username.localeCompare(right.username)),
      complete: false,
      expectedCount,
      pages,
      rows,
      withheld,
      lastOffset,
      naturalEnd: false,
      reason: accounts.size >= maxAccounts ? 'account-limit' : 'page-limit',
    };
  }

  function relationshipUnionState(expectedCount) {
    return {
      expectedCount, union: new Map(), usernames: new Map(), rows: null, passes: 0, pages: 0,
      natural: true, changed: false, last: null, lastPassMs: 0, open: true,
      withheld: 0, lastOffset: null, lastGain: 0,
    };
  }

  // Adds one whole traversal to a list's union. A re-read is useful only while
  // every traversal ended naturally with the same served row total and the
  // union is still short of both that total and any exact profile total.
  function recordRelationshipPass(state, traversal, elapsedMs) {
    state.passes += 1;
    state.pages += traversal.pages;
    state.last = traversal;
    state.lastPassMs = Math.max(0, Number(elapsedMs) || 0);
    const unionBefore = state.union.size;
    for (const account of traversal.accounts) {
      const nameKey = `username:${account.username}`;
      const owner = state.usernames.get(account.username);
      if (!account.instagramId) {
        if (owner) continue;
        state.union.set(nameKey, account);
        state.usernames.set(account.username, nameKey);
        continue;
      }
      const idKey = `id:${account.instagramId}`;
      if (owner === nameKey) state.union.delete(nameKey);
      const previous = state.union.get(idKey);
      if (previous && previous.username !== account.username
        && state.usernames.get(previous.username) === idKey) state.usernames.delete(previous.username);
      state.union.set(idKey, account);
      state.usernames.set(account.username, idKey);
    }
    state.lastGain = state.union.size - unionBefore;
    if (traversal.naturalEnd !== true) { state.natural = false; state.open = false; return; }
    const withheld = Math.max(0, Number(traversal.withheld) || 0);
    state.withheld = Math.max(state.withheld, withheld);
    // Instagram can drop hidden accounts from a page after cutting it, so the
    // served row total then varies between reads and proves nothing. Judge a
    // changed list by its page offsets instead, and never claim every listed
    // account was read; re-read only while a whole read still finds someone new.
    if (state.withheld > 0) {
      const offset = Number.isSafeInteger(traversal.lastOffset) ? traversal.lastOffset : null;
      if (state.lastOffset !== null && offset !== null && offset !== state.lastOffset) {
        state.changed = true; state.open = false; return;
      }
      state.lastOffset = offset ?? state.lastOffset;
      state.rows = Math.max(state.rows ?? 0, traversal.rows);
      if ((state.passes > 1 && state.lastGain === 0)
        || (Number.isSafeInteger(state.expectedCount) && state.union.size === state.expectedCount)) state.open = false;
      return;
    }
    if (state.rows !== null && traversal.rows !== state.rows) { state.changed = true; state.open = false; return; }
    state.rows = traversal.rows;
    state.lastOffset = Number.isSafeInteger(traversal.lastOffset) ? traversal.lastOffset : state.lastOffset;
    if (state.union.size > state.rows) { state.changed = true; state.open = false; return; }
    if (state.union.size === state.rows
      || (Number.isSafeInteger(state.expectedCount) && state.union.size === state.expectedCount)) state.open = false;
  }

  function finishRelationshipUnion(state) {
    const traversal = state.last;
    const accounts = [...state.union.values()].sort((left, right) => left.username.localeCompare(right.username));
    const base = { accounts, expectedCount: state.expectedCount, pages: state.pages, passes: state.passes };
    if (!state.natural) {
      // Instagram or a reader bound ended a traversal early: keep its reason.
      return { ...base, complete: false, listed: false, naturalEnd: false,
        rows: state.rows ?? traversal.rows ?? null, reason: traversal.reason };
    }
    // `listed`: every row Instagram served to this viewer is accounted for.
    // The profile counter can still include accounts Instagram does not list.
    // Withheld rows make that unprovable, so such a list is never `listed`.
    const listed = !state.changed && state.withheld === 0 && state.union.size === state.rows;
    const complete = !state.changed && Number.isSafeInteger(state.expectedCount)
      && state.union.size === state.expectedCount;
    return {
      ...base,
      complete,
      listed,
      naturalEnd: true,
      rows: state.rows,
      withheld: state.withheld,
      reason: state.changed ? 'count-changed'
        : complete ? 'pagination-complete'
          : listed ? (Number.isSafeInteger(state.expectedCount) ? 'count-mismatch' : 'count-unverified')
            : state.withheld > 0 ? 'instagram-withheld-rows' : 'union-partial',
    };
  }

  async function fetchFollowerComparison({
    allowNativeListFallback = false,
    clearTimer = clearTimeout,
    fetchImpl = globalThis.fetch?.bind(globalThis),
    maxAccounts = RELATIONSHIP_MAX_ACCOUNTS,
    maxDurationMs = RELATIONSHIP_MAX_DURATION_MS,
    maxPages = RELATIONSHIP_MAX_PAGES,
    maxPasses = RELATIONSHIP_MAX_PASSES,
    now = Date.now,
    onNativeReadContext = null,
    onProgress = null,
    passGapMs = null,
    random = Math.random,
    requestAttempts = RELATIONSHIP_REQUEST_ATTEMPTS,
    requestTimeoutMs = RELATIONSHIP_REQUEST_TIMEOUT_MS,
    retryBaseMs = RELATIONSHIP_RETRY_BASE_MS,
    retryRateLimits = false,
    signal = null,
    sleepImpl = relationshipDelay,
    setTimer = setTimeout,
    username: requestedUsername,
  } = {}) {
    const username = normalizeUsername(requestedUsername);
    if (!username) throw relationshipError('invalid-username', 'Enter a valid Instagram username.');
    const pageOrigin = String(location?.origin || '');
    if (pageOrigin !== INSTAGRAM_WEB_ORIGIN) {
      throw relationshipError('wrong-origin', 'Open instagram.com before running the follower check.');
    }
    if (typeof fetchImpl !== 'function') {
      throw relationshipError('fetch-unavailable', 'This browser context cannot load Instagram follower data.');
    }
    const boundedPages = Math.max(1, Math.min(RELATIONSHIP_MAX_PAGES, Math.trunc(Number(maxPages) || 0)));
    const boundedAccounts = Math.max(1, Math.min(RELATIONSHIP_MAX_ACCOUNTS, Math.trunc(Number(maxAccounts) || 0)));
    const boundedDuration = Math.max(1_000, Math.min(RELATIONSHIP_MAX_DURATION_MS, Math.trunc(Number(maxDurationMs) || 0)));
    const boundedAttempts = Math.max(1, Math.min(RELATIONSHIP_REQUEST_ATTEMPTS, Math.trunc(Number(requestAttempts) || 0)));
    const boundedRequestTimeout = Math.max(1, Math.min(RELATIONSHIP_REQUEST_TIMEOUT_MS, Math.trunc(Number(requestTimeoutMs) || 0)));
    const boundedRetryBase = Math.max(0, Math.min(5_000, Math.trunc(Number(retryBaseMs) || 0)));
    const boundedPasses = Math.max(1, Math.min(8, Math.trunc(Number(maxPasses) || 0)));
    const boundedPassGap = () => {
      const value = typeof passGapMs === 'function'
        ? Number(passGapMs())
        : 1_500 + Math.floor(Math.max(0, Math.min(0.999999, random())) * 1_500);
      return Math.max(0, Math.min(10_000, Math.trunc(value) || 0));
    };
    const deadline = relationshipRunDeadline(signal, boundedDuration, setTimer, clearTimer);
    const runSignal = deadline.signal;
    try {
      const startedAt = now();
      assertRelationshipRunActive(runSignal, startedAt, now, boundedDuration);
      const initialPath = location.pathname;
      const cooldown = retryRateLimits === true ? {
        attempts: 0,
        deadline: startedAt + boundedDuration,
        assertActive() {
          assertRelationshipRunActive(runSignal, startedAt, now, boundedDuration);
          if (location.origin !== pageOrigin || location.pathname !== initialPath) {
            throw relationshipError('profile-mismatch', 'The open profile changed. Follower check stopped.');
          }
        },
      } : null;
      onProgress?.(Object.freeze({ found: 0, listType: null, pages: 0, phase: 'resolving', username }));
      const common = {
        cooldown,
        fetchImpl,
        maxAccounts: boundedAccounts,
        maxDurationMs: boundedDuration,
        maxPages: boundedPages,
        now,
        onNativeReadContext,
        onProgress,
        random,
        requestAttempts: boundedAttempts,
        requestTimeoutMs: boundedRequestTimeout,
        retryBaseMs: boundedRetryBase,
        clearTimer,
        setTimer,
        signal: runSignal,
        sleepImpl,
        startedAt,
      };
      const openProfileCounts = openProfileRelationshipCounts(username);
      let resolution;
      try {
        resolution = await resolveRelationshipUserId(username, {
          ...common, found: 0, listType: null, pages: 0, username,
        });
      } catch (error) {
        if (error?.lookupRoutesRetired !== true) throw error;
        // Retired lookups cannot distinguish signed-out tabs: both answer 404.
        const actor = sessionActorRelationshipBinding(username);
        if (actor.state === 'signed-out') {
          throw Object.assign(relationshipError(
            'session-expired',
            'Instagram shows no signed-in account in this tab. Sign in to Instagram, then run the check again.',
          ), { httpStatus: error.httpStatus });
        }
        if (actor.state === 'bound') {
          resolution = Object.freeze({ userId: actor.userId, subjectInstagramId: actor.userId, identitySource: 'session-actor' });
        } else {
          if (allowNativeListFallback !== true) throw error;
          // Another account on its own open profile: learn the numeric ID its
          // exact native dialogs request, then read the list route by that ID.
          // Without a single agreeing ID, read the native dialogs as before.
          const viewerAtBinding = detectAuthenticatedUsername();
          const dialogBinding = openProfileCounts && viewerAtBinding
            ? await collectNativeFollowerComparison({ ...common, username, mode: 'bind' }) : null;
          if (!dialogBinding?.userId) return await collectNativeFollowerComparison({ ...common, username });
          resolution = Object.freeze({ userId: dialogBinding.userId, subjectInstagramId: dialogBinding.userId,
            identitySource: 'native-dialog-request', viewer: viewerAtBinding });
        }
      }
      const { userId } = resolution;
      const sessionBound = resolution.identitySource === 'session-actor';
      const dialogBound = resolution.identitySource === 'native-dialog-request';
      const assertBindingUnchanged = () => {
        if (sessionBound) assertSessionActorUnchanged(username, userId);
        if (dialogBound && detectAuthenticatedUsername() !== resolution.viewer) {
          throw relationshipError('profile-mismatch', 'The signed-in account changed or could not be re-verified during the check.');
        }
      };
      // The retired profile GET cannot supply totals for a session- or
      // dialog-bound check; only the exact open profile header can. Without it
      // the lists are read but never called complete.
      const countsFromProfileRoute = !openProfileCounts && !sessionBound && !dialogBound;
      onProgress?.(Object.freeze({ found: 0, listType: null, pages: 0, phase: 'verifying-profile', username }));
      const profileCountsAtStart = openProfileCounts || (countsFromProfileRoute
        ? await resolveRelationshipProfileCounts(username, userId, {
          ...common,
          found: 0,
          listType: null,
          pages: 0,
          username,
        }, resolution.profile)
        : null);
      if (profileCountsAtStart) {
        onProgress?.(Object.freeze({
          expectedCounts: profileCountsAtStart,
          found: 0,
          listType: null,
          pages: 0,
          phase: 'counts-ready',
          username,
        }));
      }
      const noDisagreement = Object.freeze({ followers: false, following: false });
      const countDisagreementAtStart = profileCountsAtStart
        ? exactProfileCountDisagreement(username, profileCountsAtStart) : noDisagreement;
      // Instagram can serve a list as offset pages over an order that changes
      // between requests: one traversal serves every row but repeats some
      // accounts and omits as many others. Read each list once, then re-read
      // only lists whose unique accounts fall short of the rows Instagram
      // served, and union them until every served row is accounted for.
      const unions = {
        followers: relationshipUnionState(profileCountsAtStart?.followers ?? null),
        following: relationshipUnionState(profileCountsAtStart?.following ?? null),
      };
      const readPass = async (listType, recheck = false) => {
        const state = unions[listType];
        const passStartedAt = now();
        const unionBefore = state.union.size;
        const traversal = await fetchRelationshipList(listType, userId, username, {
          ...common,
          expectedCount: state.expectedCount,
          onProgress: recheck && onProgress ? (event) => onProgress(Object.freeze(event?.phase === 'loading'
            ? { ...event, phase: 'rechecking', found: unionBefore, pass: state.passes + 1, maxPasses: boundedPasses, rows: state.rows }
            : event)) : onProgress,
        });
        recordRelationshipPass(state, traversal, now() - passStartedAt);
        assertBindingUnchanged();
      };
      await readPass('followers');
      await readPass('following');
      // Leave room to revalidate totals; never start a pass that cannot finish.
      const passFits = (state) => now() + 3_000 + Math.ceil(state.lastPassMs * 1.25) + 15_000
        < startedAt + boundedDuration;
      for (let round = 1; round < boundedPasses; round += 1) {
        const pending = ['followers', 'following'].filter(type => unions[type].open);
        if (!pending.length) break;
        let interrupted = false;
        for (const listType of pending) {
          const state = unions[listType];
          if (!passFits(state)) { state.open = false; continue; }
          onProgress?.(Object.freeze({
            expectedCount: state.expectedCount, found: state.union.size, listType, maxPasses: boundedPasses,
            pages: state.pages, pass: state.passes + 1, phase: 'rechecking', rows: state.rows, username,
          }));
          try {
            await sleepImpl(boundedPassGap(), runSignal);
            await readPass(listType, true);
          } catch (error) {
            // A rate limit or failed page during a re-read keeps what earlier
            // passes proved or found; it never discards the first reads.
            if (!['rate-limited', 'request-timeout'].includes(error?.code) || runSignal.aborted) throw error;
            interrupted = true;
            break;
          }
        }
        if (interrupted) {
          for (const type of ['followers', 'following']) unions[type].open = false;
          break;
        }
      }
      const followersTraversal = finishRelationshipUnion(unions.followers);
      const followingTraversal = finishRelationshipUnion(unions.following);
      assertRelationshipRunActive(runSignal, startedAt, now, boundedDuration);
      assertBindingUnchanged();
      onProgress?.(Object.freeze({
        found: followersTraversal.accounts.length + followingTraversal.accounts.length,
        listType: null,
        pages: followersTraversal.pages + followingTraversal.pages,
        phase: 'revalidating-profile',
        username,
      }));
      const profileCountsAtEnd = openProfileCounts
        ? openProfileRelationshipCounts(username)
        : countsFromProfileRoute
          ? await resolveRelationshipProfileCounts(username, userId, {
            ...common,
            found: followersTraversal.accounts.length + followingTraversal.accounts.length,
            listType: null,
            pages: followersTraversal.pages + followingTraversal.pages,
            username,
          })
          : null;
      if (!profileCountsAtEnd && profileCountsAtStart) {
        throw relationshipError('profile-count-unavailable', 'Keep the checked profile open until the comparison finishes. The previous comparison is unchanged.');
      }
      const countDisagreementAtEnd = profileCountsAtEnd
        ? exactProfileCountDisagreement(username, profileCountsAtEnd) : noDisagreement;
      const followers = finalizeRelationshipList(followersTraversal, {
        countChanged: profileCountsAtStart?.followers !== profileCountsAtEnd?.followers,
        countDisagreed: countDisagreementAtStart.followers || countDisagreementAtEnd.followers,
        expectedCount: profileCountsAtEnd?.followers ?? null,
      });
      const following = finalizeRelationshipList(followingTraversal, {
        countChanged: profileCountsAtStart?.following !== profileCountsAtEnd?.following,
        countDisagreed: countDisagreementAtStart.following || countDisagreementAtEnd.following,
        expectedCount: profileCountsAtEnd?.following ?? null,
      });
      const capturedAt = new Date(now()).toISOString();
      const result = Object.freeze({
        capturedAt,
        complete: Object.freeze({ followers: followers.complete, following: following.complete }),
        expectedCounts: Object.freeze({ followers: followers.expectedCount, following: following.expectedCount }),
        followers: Object.freeze(followers.accounts),
        following: Object.freeze(following.accounts),
        pages: Object.freeze({ followers: followers.pages, following: following.pages }),
        reasons: Object.freeze({ followers: followers.reason, following: following.reason }),
        rows: Object.freeze({ followers: followers.rows ?? null, following: following.rows ?? null }),
        ends: Object.freeze({ followers: followers.naturalEnd === true, following: following.naturalEnd === true }),
        passes: Object.freeze({ followers: followers.passes, following: following.passes }),
        listed: Object.freeze({ followers: followers.listed === true, following: following.listed === true }),
        withheld: Object.freeze({ followers: followers.withheld ?? 0, following: following.withheld ?? 0 }),
        source: 'authenticated-instagram-web',
        userId,
        ...(resolution.subjectInstagramId ? { subjectInstagramId: resolution.subjectInstagramId } : {}),
        ...(sessionBound || dialogBound ? { identitySource: resolution.identitySource } : {}),
        username,
      });
      onProgress?.(Object.freeze({
        found: result.followers.length + result.following.length,
        listType: null,
        pages: result.pages.followers + result.pages.following,
        phase: 'complete',
        username,
      }));
      return result;
    } catch (error) {
      if (deadline.timedOut() && error?.code === 'stopped') {
        throw Object.assign(relationshipError('time-limit', 'The follower check reached its 20-minute read limit.'),
          error.partialResult ? { partialResult: error.partialResult } : {});
      }
      throw error;
    } finally {
      deadline.cleanup();
    }
  }

  // Friend Watch reads a friend only by the numeric ID that Instagram already
  // returned in the signed-in account's own list rows. It never resolves a
  // username, never opens a dialog, and uses the same allowlisted list GET,
  // pacing, timeouts and stop handling as Mutual Checker. Totals are not
  // available, so completeness is left to the caller's natural-end rules.
  async function fetchRelationshipListsById({
    clearTimer = clearTimeout,
    fetchImpl = globalThis.fetch?.bind(globalThis),
    lists = ['followers', 'following'],
    maxAccounts = 5_000,
    maxDurationMs = 15 * 60_000,
    maxPasses = 6,
    now = Date.now,
    onProgress = null,
    passGapMs = () => 1_500 + Math.floor(Math.max(0, Math.min(0.999999, Math.random())) * 1_500),
    random = Math.random,
    requestAttempts = RELATIONSHIP_REQUEST_ATTEMPTS,
    requestTimeoutMs = RELATIONSHIP_REQUEST_TIMEOUT_MS,
    retryBaseMs = RELATIONSHIP_RETRY_BASE_MS,
    setTimer = setTimeout,
    signal = null,
    sleepImpl = relationshipDelay,
    userId: requestedUserId,
    username: requestedUsername,
  } = {}) {
    const username = normalizeUsername(requestedUsername);
    const userId = normalizeObservedInstagramId(requestedUserId);
    if (!username || !userId) {
      throw relationshipError('invalid-username', 'Friend Watch needs an exact account and its numeric ID.');
    }
    if (String(location?.origin || '') !== INSTAGRAM_WEB_ORIGIN) {
      throw relationshipError('wrong-origin', 'Open instagram.com before Friend Watch reads a list.');
    }
    if (typeof fetchImpl !== 'function') {
      throw relationshipError('fetch-unavailable', 'This browser context cannot load Instagram follower data.');
    }
    const boundedAccounts = Math.max(1, Math.min(RELATIONSHIP_MAX_ACCOUNTS, Math.trunc(Number(maxAccounts) || 0)));
    const boundedDuration = Math.max(1_000, Math.min(RELATIONSHIP_MAX_DURATION_MS, Math.trunc(Number(maxDurationMs) || 0)));
    const deadline = relationshipRunDeadline(signal, boundedDuration, setTimer, clearTimer);
    try {
      const startedAt = now();
      const common = {
        clearTimer,
        cooldown: null,
        fetchImpl,
        maxAccounts: boundedAccounts,
        maxDurationMs: boundedDuration,
        maxPages: RELATIONSHIP_MAX_PAGES,
        now,
        onProgress,
        random,
        requestAttempts: Math.max(1, Math.min(RELATIONSHIP_REQUEST_ATTEMPTS, Math.trunc(Number(requestAttempts) || 0))),
        requestTimeoutMs: Math.max(1, Math.min(RELATIONSHIP_REQUEST_TIMEOUT_MS, Math.trunc(Number(requestTimeoutMs) || 0))),
        retryBaseMs: Math.max(0, Math.min(5_000, Math.trunc(Number(retryBaseMs) || 0))),
        setTimer,
        signal: deadline.signal,
        sleepImpl,
        startedAt,
        expectedCount: null,
      };
      // Instagram serves other accounts' lists as offset pages over an order
      // that changes between requests: one traversal repeats some accounts and
      // omits as many others, while its served row total stays the real size.
      // Union whole traversals until every served row is accounted for.
      const boundedPasses = Math.max(1, Math.min(8, Math.trunc(Number(maxPasses) || 0)));
      // The same union rules as Mutual Checker: re-read only lists that every
      // read ended naturally, and never call a list whole when Instagram
      // withheld rows after cutting a page (hidden accounts make served row
      // totals vary, so they prove nothing).
      const readList = async (listType) => {
        const state = relationshipUnionState(null);
        while (state.passes < boundedPasses) {
          if (state.passes > 0) await sleepImpl(passGapMs(), deadline.signal);
          const traversal = await fetchRelationshipList(listType, userId, username, common);
          recordRelationshipPass(state, traversal, 0);
          if (!state.open) break;
        }
        const read = finishRelationshipUnion(state);
        return {
          accounts: read.accounts,
          pages: read.pages,
          passes: read.passes,
          rows: read.rows,
          withheld: read.withheld ?? 0,
          reason: read.listed ? 'union-complete'
            : !read.naturalEnd && read.reason === 'count-unverified' ? 'stalled' : read.reason,
        };
      };
      // A confirmation re-read can ask for one list only; the other is
      // reported as not read so it can never count as whole.
      const wanted = new Set((Array.isArray(lists) ? lists : []).filter(type => ['followers', 'following'].includes(type)));
      if (!wanted.size) throw relationshipError('invalid-username', 'Friend Watch needs at least one list to read.');
      const skipped = { accounts: [], pages: 0, passes: 0, rows: null, withheld: 0, reason: 'not-read' };
      const followers = wanted.has('followers') ? await readList('followers') : skipped;
      const following = wanted.has('following') ? await readList('following') : skipped;
      assertRelationshipRunActive(deadline.signal, startedAt, now, boundedDuration);
      return Object.freeze({
        capturedAt: new Date(now()).toISOString(),
        followers: Object.freeze(followers.accounts),
        following: Object.freeze(following.accounts),
        pages: Object.freeze({ followers: followers.pages, following: following.pages }),
        passes: Object.freeze({ followers: followers.passes, following: following.passes }),
        rows: Object.freeze({ followers: followers.rows, following: following.rows }),
        withheld: Object.freeze({ followers: followers.withheld, following: following.withheld }),
        reasons: Object.freeze({ followers: followers.reason, following: following.reason }),
        source: 'authenticated-instagram-web',
        userId,
        username,
      });
    } catch (error) {
      if (deadline.timedOut() && error?.code === 'stopped') {
        throw relationshipError('time-limit', 'Friend Watch reached its read time limit for this account.');
      }
      throw error;
    } finally {
      deadline.cleanup();
    }
  }

  // Friend Watch reads the signed-in account's own lists by its own numeric ID,
  // bound from Instagram's rendered viewer record and visible navigation. It
  // never uses the profile header: that counter is rendered once per page load
  // and stays stale until a refresh, so it would make a correct list look
  // partial, and it disappears as soon as the tab leaves the profile.
  async function fetchOwnRelationshipLists({ username: requestedUsername, ...options } = {}) {
    const username = normalizeUsername(requestedUsername);
    if (!username) throw relationshipError('invalid-username', 'Friend Watch needs your exact username.');
    const actor = sessionActorRelationshipBinding(username);
    if (actor.state === 'signed-out') {
      throw relationshipError('session-expired', 'Instagram shows no signed-in account in this tab. Sign in, then check again.');
    }
    if (actor.state !== 'bound') {
      throw relationshipError('owner-unbound', 'Friend Watch could not confirm your account on this page. Open Home, then check again.');
    }
    const result = await fetchRelationshipListsById({ ...options, username, userId: actor.userId });
    assertSessionActorUnchanged(username, actor.userId);
    return Object.freeze({ ...result, subjectInstagramId: actor.userId, identitySource: 'session-actor' });
  }

  function normalizeFollowerDiagnostics(value) {
    const reasons = new Set(['pagination-complete', 'instagram-limited-list', 'cursor-missing',
      'count-mismatch', 'count-unverified', 'count-changed', 'profile-count-disagreement', 'account-limit', 'page-limit',
      'native-list-complete', 'native-list-truncated', 'stopped', 'native-context-changed', 'native-list-loading-timeout',
      'time-limit', 'native-scroll-limit', 'native-tab-hidden', 'union-partial', 'instagram-withheld-rows']);
    const count = (number) => Number.isSafeInteger(number) && number >= 0 ? number : null;
    const types = ['followers', 'following'];
    return {
      expectedCounts: Object.fromEntries(types.map((type) => [type, count(value?.expectedCounts?.[type])])),
      pages: Object.fromEntries(types.map((type) => [type, count(value?.pages?.[type])])),
      reasons: Object.fromEntries(types.map((type) => [type, reasons.has(value?.reasons?.[type]) ? value.reasons[type] : ''])),
      // Rows Instagram served (repeats included), whole reads unioned, and
      // whether every served row was accounted for. Never a completeness claim.
      rows: Object.fromEntries(types.map((type) => [type, count(value?.rows?.[type])])),
      passes: Object.fromEntries(types.map((type) => [type, count(value?.passes?.[type])])),
      listed: Object.fromEntries(types.map((type) => [type, value?.listed?.[type] === true
        && count(value?.rows?.[type]) !== null])),
    };
  }

  function followerComparisonDetails(workspace) {
    const diagnostics = normalizeFollowerDiagnostics(workspace);
    return ['followers', 'following'].flatMap((type) => {
      const reason = diagnostics.reasons[type];
      if (!reason) return [];
      const found = Array.isArray(workspace?.[type]) ? workspace[type].length : 0;
      const expected = diagnostics.expectedCounts[type];
      const label = type === 'followers' ? 'Followers' : 'Following';
      const count = expected === null ? `${found.toLocaleString('en-US')} read` : `${found.toLocaleString('en-US')} of ${expected.toLocaleString('en-US')} read`;
      const explanations = {
        'pagination-complete': 'Pagination finished and totals matched.',
        'instagram-limited-list': 'Instagram marked this list as limited.',
        'cursor-missing': 'Instagram reported more results but supplied no next page.',
        'count-mismatch': 'The returned accounts did not match the profile total; the cause is unknown.',
        'count-unverified': 'No exact profile total was available.',
        'count-changed': 'The profile total changed during this check.',
        'profile-count-disagreement': 'Instagram profile counters disagreed.',
        'account-limit': 'The bounded account read limit was reached.',
        'page-limit': 'The bounded page read limit was reached.',
        'native-list-complete': 'The native list finished and fresh profile totals matched.',
        'native-list-truncated': 'The native list ended before all accounts could be verified.',
        stopped: 'The native read was stopped; this is a partial capture.',
        'native-context-changed': 'The native profile or list changed during the read.',
        'native-list-loading-timeout': 'The native list did not finish its initial loading before the read deadline.',
        'time-limit': 'The 20-minute read limit was reached before this list finished.',
        'native-scroll-limit': 'The native list reached its bounded scroll budget before its end.',
        'native-tab-hidden': 'Instagram paused loading while this tab was hidden. Keep the Instagram tab visible, then retry.',
        'union-partial': 'Instagram repeats some accounts and omits others on each read of this list; re-reads did not account for every served row.',
        'instagram-withheld-rows': 'Instagram withheld some rows of this list from you on every read (hidden accounts) and repeats or omits others, so it cannot be proven whole.',
      };
      const rows = diagnostics.rows[type];
      const passes = diagnostics.passes[type];
      const reread = passes > 1 ? ` across ${passes} reads` : '';
      if (diagnostics.listed[type] && reason === 'count-mismatch') {
        return [`${label}: ${count}. Every account Instagram listed (${rows.toLocaleString('en-US')}) was read${reread}; the profile counter can include accounts Instagram does not list to you.`];
      }
      const note = diagnostics.listed[type] && reason === 'count-unverified'
        ? ` Every account Instagram listed (${rows.toLocaleString('en-US')}) was read${reread}.`
        : reason === 'union-partial' && rows !== null
          ? ` ${found.toLocaleString('en-US')} of ${rows.toLocaleString('en-US')} served rows were accounted for${reread}.`
          : reason === 'instagram-withheld-rows' && passes > 1
            ? ` ${found.toLocaleString('en-US')} found${reread}.`
            : '';
      return [`${label}: ${count}. ${explanations[reason]}${note}`];
    });
  }

  function followerComparisonSummary(workspace) {
    const completeList = (type) => workspace?.verified?.[type] === true && workspace?.complete?.[type] === true;
    const complete = completeList('followers') && completeList('following');
    const available = complete || ['followers', 'following'].some((type) => (
      workspace?.verified?.[type] === true || (Array.isArray(workspace?.[type]) && workspace[type].length > 0)
    ));
    const verifiedPartial = !complete && ['followers', 'following'].some((type) => (
      workspace?.verified?.[type] === true && workspace?.complete?.[type] !== true
    ));
    const knownReason = ['followers', 'following'].some((type) => [
      'instagram-limited-list', 'cursor-missing', 'count-changed', 'profile-count-disagreement', 'account-limit', 'page-limit',
      'time-limit', 'native-scroll-limit', 'native-tab-hidden', 'union-partial', 'instagram-withheld-rows',
    ].includes(workspace?.reasons?.[type]));
    return {
      available,
      complete,
      details: followerComparisonDetails(workspace),
      labels: {
        mutuals: 'Mutuals',
        notFollowingMeBack: complete ? "Don't follow you back" : 'Not found in followers',
        iDoNotFollowBack: complete ? "You don't follow back" : 'Not found in following',
      },
      warning: complete ? '' : knownReason
        ? 'Partial comparison — captured accounts only. Someone missing from a list may still be a mutual. Check profiles before acting.'
        : 'Partial comparison — captured accounts only. Someone missing from a list may still be a mutual. The missing accounts and the reason are unknown; check profiles before acting.',
      ageFilterGuidance: verifiedPartial
        ? 'Possible viewer-age filtering: Instagram may hide age-restricted accounts if the signed-in account has no birthday. Check Accounts Center, reload, and retry. Other causes are possible.'
        : '',
      accountsCenterUrl: verifiedPartial
        ? 'https://accountscenter.instagram.com/personal_info'
        : '',
    };
  }

  function followerComparisonRecord(workspace, comparison, generatedAt = new Date().toISOString()) {
    const summary = followerComparisonSummary(workspace);
    return {
      schemaVersion: 1,
      kind: 'insta-toolbox-comparison',
      generatedAt,
      subjectUsername: normalizeUsername(workspace?.subjectUsername),
      source: workspace?.source && typeof workspace.source === 'object' ? workspace.source : {},
      complete: workspace?.complete && typeof workspace.complete === 'object' ? workspace.complete : {},
      verified: workspace?.verified && typeof workspace.verified === 'object' ? workspace.verified : {},
      partial: !summary.complete,
      labels: summary.labels,
      warning: summary.warning,
      ageFilterGuidance: summary.ageFilterGuidance,
      accountsCenterUrl: summary.accountsCenterUrl,
      ...normalizeFollowerDiagnostics(workspace),
      mutuals: Array.isArray(comparison?.mutuals) ? comparison.mutuals : [],
      notFollowingMeBack: Array.isArray(comparison?.notFollowingMeBack)
        ? comparison.notFollowingMeBack
        : [],
      iDoNotFollowBack: Array.isArray(comparison?.iDoNotFollowBack)
        ? comparison.iDoNotFollowBack
        : [],
    };
  }

  function followerComparisonReport(workspace, comparison, generatedAt = new Date().toISOString()) {
    const record = followerComparisonRecord(workspace, comparison, generatedAt);
    const followersCount = Array.isArray(workspace?.followers) ? workspace.followers.length : 0;
    const followingCount = Array.isArray(workspace?.following) ? workspace.following.length : 0;
    const fullyVerified = record.verified.followers === true && record.verified.following === true;
    const fullyComplete = fullyVerified
      && record.complete.followers === true
      && record.complete.following === true;
    const source = record.source.followers === 'authenticated-web'
      && record.source.following === 'authenticated-web'
      ? 'Authenticated Instagram web pagination'
      : record.source.followers === 'list-dialog' && record.source.following === 'list-dialog'
        ? 'Instagram list-dialog capture'
        : 'Mixed local captures';
    const lines = [
      'INSTA TOOLBOX MUTUAL CHECK',
      '================================',
      `Account: ${record.subjectUsername ? `@${record.subjectUsername}` : 'Not recorded'}`,
      `Generated: ${record.generatedAt}`,
      `Source: ${source}`,
      `Completeness: ${fullyComplete ? 'Complete — both lists reached their verified end.' : 'Partial — one or both saved lists may omit accounts.'}`,
      ...(record.warning ? [record.warning] : []),
      ...(record.ageFilterGuidance ? [record.ageFilterGuidance] : []),
      ...(record.accountsCenterUrl ? [`Accounts Center: ${record.accountsCenterUrl}`] : []),
      ...followerComparisonDetails(workspace),
      '',
      'SUMMARY',
      '-------',
      `Followers: ${followersCount.toLocaleString('en-US')}`,
      `Following: ${followingCount.toLocaleString('en-US')}`,
      `Mutual followers: ${record.mutuals.length.toLocaleString('en-US')}`,
      `${fullyComplete ? 'Not following you back' : record.labels.notFollowingMeBack}: ${record.notFollowingMeBack.length.toLocaleString('en-US')}`,
      `${fullyComplete ? 'You do not follow back' : record.labels.iDoNotFollowBack}: ${record.iDoNotFollowBack.length.toLocaleString('en-US')}`,
    ];
    const addSection = (title, accounts) => {
      lines.push('', title, '-'.repeat(title.length));
      if (!accounts.length) {
        lines.push('None');
        return;
      }
      accounts.forEach((account, index) => {
        const username = normalizeUsername(account?.username);
        const displayName = String(account?.displayName || '').trim();
        lines.push(`${index + 1}. @${username}${displayName ? ` — ${displayName}` : ''}`);
      });
    };
    addSection(fullyComplete ? 'NOT FOLLOWING YOU BACK' : record.labels.notFollowingMeBack.toUpperCase(), record.notFollowingMeBack);
    addSection(fullyComplete ? 'YOU DO NOT FOLLOW BACK' : record.labels.iDoNotFollowBack.toUpperCase(), record.iDoNotFollowBack);
    addSection('MUTUAL FOLLOWERS', record.mutuals);
    lines.push('', 'Generated locally by Insta Toolbox. No account action was performed.', '');
    return lines.join('\r\n');
  }

  function visibleText(element) {
    if (!element || element.getAttribute('aria-hidden') === 'true') return '';
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') return '';
    return String(element.textContent || element.getAttribute('aria-label') || '').trim();
  }

  function resolutionToken() {
    try {
      const secureCrypto = globalThis.crypto;
      if (typeof secureCrypto?.randomUUID === 'function') {
        const token = secureCrypto.randomUUID();
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token)) {
          return token;
        }
      }
      if (typeof secureCrypto?.getRandomValues !== 'function') return null;
      const bytes = new Uint8Array(16);
      secureCrypto.getRandomValues(bytes);
      if (bytes.every((byte) => byte === 0)) return null;
      return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    } catch {
      return null;
    }
  }

  function dmContentDigest(value) {
    const text = String(value ?? '');
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  function directThreadId(value) {
    const text = String(value || '').replaceAll('\\', '/');
    const directMatch = text.match(/\/direct\/t\/([^/?#]+)/i);
    if (directMatch) return directMatch[1];
    const finalSegment = text.split('/').filter(Boolean).at(-1) || '';
    const exportMatch = finalSegment.match(/_([0-9]+)$/);
    return exportMatch?.[1] || (/^[0-9]+$/.test(finalSegment) ? finalSegment : null);
  }

  function currentDirectThreadId() {
    const pathname = String(location.pathname || '').replaceAll('\\', '/');
    if (/^\/direct\/t\/[^/?#]+\/?$/i.test(pathname)) return directThreadId(pathname);
    const visible = (element) => {
      if (!element) return false;
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rectangle = element.getBoundingClientRect?.();
      return !rectangle || (rectangle.width > 0 && rectangle.height > 0);
    };
    const roots = [...document.querySelectorAll("[data-pagelet='IGDMessagesList']")].filter(visible);
    if (roots.length !== 1) return null;
    const links = [...document.querySelectorAll("a[href*='/direct/t/']")].filter(visible);
    if (links.length !== 1) return null;
    return directThreadId(links[0].getAttribute?.('href'));
  }

  function normalizedDmTimestamp(value) {
    if (value == null || value === '') return null;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      if (numeric > 100_000_000_000_000) return Math.floor(numeric / 1000);
      return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : null;
  }

  function dmMessageId(element) {
    for (const attribute of DM_MESSAGE_ID_ATTRIBUTES) {
      const value = String(element?.getAttribute?.(attribute) || '').trim();
      if (value) return { attribute, value };
    }
    return null;
  }

  function dmMessageTimestamp(identityNode, row) {
    for (const element of [identityNode, row]) {
      for (const attribute of DM_TIMESTAMP_ATTRIBUTES) {
        const timestamp = normalizedDmTimestamp(element?.getAttribute?.(attribute));
        if (timestamp != null) return { basis: attribute, timestamp };
      }
    }
    const time = row?.querySelector?.('time[datetime]');
    const timestamp = normalizedDmTimestamp(time?.getAttribute?.('datetime'));
    return timestamp == null ? null : { basis: 'time[datetime]', timestamp };
  }

  function dmOwnership(row, identityNode) {
    const explicit = String(row?.getAttribute?.('data-sent-by-me') || '').toLowerCase();
    if (explicit === 'false') return { sentByMe: false, basis: 'data-sent-by-me' };
    const proof = globalThis.InstaToolboxDmThreadUnsender?.messageProof;
    if (row?.contains?.(identityNode) && proof?.sentByCurrentUser(row, globalThis)) {
      return { sentByMe: true, basis: explicit === 'true' ? 'data-sent-by-me' : 'identity-ancestor-flex-end-layout' };
    }
    return { sentByMe: null, basis: null };
  }

  function dmContentCandidates(row) {
    const explicitlyMarked = [...(row?.querySelectorAll?.('[data-insta-toolbox-message-content]') || [])];
    const nodes = explicitlyMarked.length
      ? explicitlyMarked
      : [...(row?.querySelectorAll?.('[dir="auto"]') || [])]
        .filter((element) => !element.querySelector?.('[dir="auto"]'))
        .filter((element) => !element.closest?.('header, nav, button, [role="button"], a, time'));
    return [...new Set(nodes.map(visibleText).filter((text) => text && text.length <= 500))];
  }

  function resolveReviewedDmItem(item) {
    const session = inspectSession();
    if (session.sessionExpired || session.challenge || session.actionBlocked || session.rateLimited) {
      return { observation: session, candidate: null };
    }
    const observedThreadId = currentDirectThreadId();
    if (!observedThreadId) {
      return {
        observation: { ...session, unexpectedUi: true, reason: 'open-an-instagram-conversation' },
        candidate: null,
      };
    }

    const expectedThreadId = directThreadId(item?.conversationId);
    if (!expectedThreadId) {
      return {
        observation: { ...session, ambiguous: true, reason: 'conversation-id-unresolved' },
        candidate: null,
      };
    }
    if (expectedThreadId !== observedThreadId) {
      return {
        observation: {
          ...session,
          ambiguous: true,
          reason: 'wrong-conversation',
          evidence: { expectedThreadId, observedThreadId },
        },
        candidate: null,
      };
    }

    const scope = document.querySelector('[data-pagelet="IGDMessagesList"]')
      || document.querySelector('main');
    const identitySelector = DM_MESSAGE_ID_ATTRIBUTES
      .map((attribute) => `[${attribute}]`)
      .join(', ');
    const identityNodes = [...(scope?.querySelectorAll?.(identitySelector) || [])]
      .filter((element) => visibleText(element));
    if (!identityNodes.length) {
      return {
        observation: {
          ...session,
          conversationId: String(item?.conversationId || ''),
          messageId: String(item?.messageId || ''),
          missing: true,
          exactIdentityAvailable: false,
          ownershipAvailable: false,
          reason: 'exact-message-identity-unavailable',
          evidence: { observedThreadId, stableIdentityNodeCount: 0 },
        },
        candidate: null,
      };
    }

    const candidates = identityNodes.map((identityNode) => {
      const row = identityNode.closest?.('[role="row"], [role="listitem"]') || identityNode;
      const identity = dmMessageId(identityNode) || dmMessageId(row);
      const timestamp = dmMessageTimestamp(identityNode, row);
      const ownership = dmOwnership(row, identityNode);
      const contents = dmContentCandidates(row);
      return {
        contentMatches: contents.filter((content) => dmContentDigest(content) === item?.contentDigest),
        identity,
        identityNode,
        ownership,
        row,
        timestamp,
      };
    }).filter((candidate) => (
      candidate.identity?.value === String(item?.messageId || '')
      && candidate.timestamp?.timestamp === Number(item?.timestamp)
      && candidate.contentMatches.length === 1
    ));

    if (!candidates.length) {
      return {
        observation: {
          ...session,
          conversationId: String(item?.conversationId || ''),
          messageId: String(item?.messageId || ''),
          missing: true,
          exactIdentityAvailable: true,
          reason: 'exact-message-not-found',
          evidence: { observedThreadId, stableIdentityNodeCount: identityNodes.length },
        },
        candidate: null,
      };
    }
    if (candidates.length !== 1) {
      return {
        observation: {
          ...session,
          ambiguous: true,
          exactIdentityAvailable: true,
          reason: 'exact-message-ambiguous',
          evidence: { observedThreadId, exactCandidateCount: candidates.length },
        },
        candidate: null,
      };
    }

    const candidate = candidates[0];
    if (candidate.ownership.sentByMe !== true) {
      return {
        observation: {
          ...session,
          sentByMe: candidate.ownership.sentByMe,
          exactIdentityAvailable: true,
          ownershipAvailable: candidate.ownership.sentByMe === false,
          reason: candidate.ownership.sentByMe === false
            ? 'received-message'
            : 'message-ownership-unavailable',
        },
        candidate: null,
      };
    }

    return {
      observation: {
        ...session,
        ambiguous: false,
        unexpectedUi: false,
        conversationId: String(item.conversationId),
        messageId: String(item.messageId),
        timestamp: Number(item.timestamp),
        contentDigest: String(item.contentDigest),
        contentLength: candidate.contentMatches[0].length,
        sentByMe: true,
        exactIdentityAvailable: true,
        ownershipAvailable: true,
        evidence: {
          source: 'extension-stable-visible-message-identity',
          observedThreadId,
          identityAttribute: candidate.identity.attribute,
          timestampBasis: candidate.timestamp.basis,
          ownershipBasis: candidate.ownership.basis,
          capturedAt: new Date().toISOString(),
        },
      },
      candidate,
    };
  }

  function pruneDmResolutions(now = Date.now()) {
    for (const [token, resolution] of dmResolutions) {
      if (now - resolution.createdAt > DM_RESOLUTION_TTL_MS) {
        dmResolutions.delete(token);
      }
    }
  }

  function inspectReviewedDmItem(item) {
    const resolved = resolveReviewedDmItem(item);
    if (!resolved.candidate) return resolved.observation;
    pruneDmResolutions();
    const token = resolutionToken();
    if (!token) {
      return {
        ...resolved.observation,
        unexpectedUi: true,
        reason: 'secure-random-unavailable',
        resolutionToken: null,
      };
    }
    dmResolutions.set(token, {
      contentDigest: String(item.contentDigest),
      conversationId: String(item.conversationId),
      createdAt: Date.now(),
      identityNode: resolved.candidate.identityNode,
      messageId: String(item.messageId),
      pathname: location.pathname,
      row: resolved.candidate.row,
      timestamp: Number(item.timestamp),
    });
    return { ...resolved.observation, resolutionToken: token };
  }

  function reviewedTargetElement({ accountIntent = null, dmIntent = null } = {}) {
    if (dmIntent) {
      const exact = resolveReviewedDmItem(dmIntent).candidate?.row || null;
      if (exact) return exact;
      const scope = document.querySelector('[data-pagelet="IGDMessagesList"]')
        || document.querySelector('main');
      const identitySelector = DM_MESSAGE_ID_ATTRIBUTES
        .map((attribute) => `[${attribute}]`)
        .join(', ');
      const rows = new Set(
        [...(scope?.querySelectorAll?.(identitySelector) || [])]
          .filter((element) => visibleText(element))
          .filter((element) => {
            const row = element.closest?.('[role="row"], [role="listitem"]') || element;
            return (dmMessageId(element) || dmMessageId(row))?.value === String(dmIntent.messageId || '');
          })
          .map((element) => element.closest?.('[role="row"], [role="listitem"]') || element),
      );
      return rows.size === 1 ? [...rows][0] : null;
    }
    if (pageKind() === 'messages') {
      const scope = document.querySelector('[data-pagelet="IGDMessagesList"]')
        || document.querySelector('main');
      const row = [...(scope?.querySelectorAll?.('[role="row"], [role="listitem"]') || [])]
        .find((element) => visibleText(element));
      if (row) return row;
    }
    const usernames = [...new Set([
      normalizeUsername(accountIntent?.username),
      normalizeUsername(location.pathname),
    ].filter(Boolean))];
    for (const username of usernames) {
      const relationship = relationshipFromButtons(username);
      if (!relationship.ambiguous && relationship.control) return relationship.control;
    }
    return null;
  }

  function dmResolutionMatches(resolution, item) {
    if (
      !resolution
      || !resolution.row?.isConnected
      || !resolution.identityNode?.isConnected
      || resolution.pathname !== location.pathname
      || resolution.conversationId !== String(item?.conversationId || '')
      || resolution.messageId !== String(item?.messageId || '')
      || resolution.timestamp !== Number(item?.timestamp)
      || resolution.contentDigest !== String(item?.contentDigest || '')
      || item?.sentByMe !== true
    ) return false;
    const current = resolveReviewedDmItem(item);
    return Boolean(
      current.candidate
      && current.candidate.row === resolution.row
      && current.candidate.identityNode === resolution.identityNode,
    );
  }

  function pruneProfileResolutions(now = Date.now()) {
    for (const [token, resolution] of profileResolutions) {
      if (now - resolution.createdAt > PROFILE_RESOLUTION_TTL_MS) {
        profileResolutions.delete(token);
      }
    }
  }

  function inspectSession() {
    const path = location.pathname.toLowerCase();
    const pageText = String(document.body?.innerText || '').toLowerCase();
    return {
      sessionExpired: path.startsWith('/accounts/login') || Boolean(document.querySelector('input[name="username"]')),
      challenge: path.startsWith('/challenge') || path.startsWith('/accounts/suspended'),
      actionBlocked: pageText.includes('we restrict certain activity'),
      rateLimited: pageText.includes('please wait a few minutes'),
      capturedAt: new Date().toISOString(),
    };
  }

  function verifiedProfileHeader(username) {
    const normalized = normalizeUsername(username);
    if (!normalized) return { root: null, observedProfileCount: 0 };
    const headers = [...document.querySelectorAll('main header')]
      .filter((header) => {
        if (!visibleText(header)) return false;
        return [...header.querySelectorAll('a[href], h1, h2, [role="heading"]')]
          .some((element) => {
            const hrefUsername = normalizeUsername(element.getAttribute?.('href'));
            const textUsername = normalizeUsername(visibleText(element));
            return hrefUsername === normalized || textUsername === normalized;
          });
      });
    return {
      root: headers.length === 1 ? headers[0] : null,
      observedProfileCount: headers.length,
    };
  }

  function relationshipFromButtons(expectedUsername) {
    const profile = verifiedProfileHeader(expectedUsername);
    if (!profile.root) {
      return {
        relationship: null,
        ambiguous: true,
        observedLabels: [],
        observedControlCount: 0,
        observedProfileCount: profile.observedProfileCount,
        profileIdentityVerified: false,
        profileRoot: null,
        control: null,
      };
    }
    const candidates = [...profile.root.querySelectorAll('button, [role="button"]')]
      .map((element) => ({
        element,
        label: actionLabels.normalizeActionLabel(visibleText(element)),
      }))
      .filter(({ label }) => actionLabels.relationshipForLabel(label));
    const uniqueLabels = [...new Set(candidates.map(({ label }) => label))];
    if (candidates.length !== 1 || uniqueLabels.length !== 1) {
      return {
        relationship: null,
        ambiguous: true,
        observedLabels: uniqueLabels,
        observedControlCount: candidates.length,
        observedProfileCount: profile.observedProfileCount,
        profileIdentityVerified: true,
        profileRoot: profile.root,
        control: null,
      };
    }
    const label = uniqueLabels[0];
    return {
      relationship: actionLabels.relationshipForLabel(label),
      ambiguous: false,
      observedLabels: uniqueLabels,
      observedControlCount: 1,
      observedProfileCount: profile.observedProfileCount,
      profileIdentityVerified: true,
      profileRoot: profile.root,
      control: candidates[0].element,
    };
  }

  function inspectProfile(expectedUsername) {
    const session = inspectSession();
    if (session.sessionExpired || session.challenge || session.actionBlocked || session.rateLimited) {
      return session;
    }
    const username = normalizeUsername(location.pathname);
    const relationship = relationshipFromButtons(username);
    pruneProfileResolutions();
    let token = null;
    let secureRandomUnavailable = false;
    if (!relationship.ambiguous && username && relationship.control) {
      token = resolutionToken();
      if (token) {
        profileResolutions.set(token, {
          control: relationship.control,
          createdAt: Date.now(),
          pathname: location.pathname,
          profileRoot: relationship.profileRoot,
          relationship: relationship.relationship,
          username,
        });
      } else {
        secureRandomUnavailable = true;
      }
    }
    return {
      ...session,
      relationship: relationship.relationship,
      ambiguous: relationship.ambiguous,
      observedLabels: relationship.observedLabels,
      observedControlCount: relationship.observedControlCount,
      observedProfileCount: relationship.observedProfileCount,
      profileIdentityVerified: relationship.profileIdentityVerified,
      username,
      unexpectedUi: secureRandomUnavailable
        || !document.querySelector('main')
        || !relationship.profileIdentityVerified,
      reason: secureRandomUnavailable ? 'secure-random-unavailable' : null,
      evidence: {
        url: location.href,
        expectedUsername: normalizeUsername(expectedUsername),
        observedUsername: username,
        observedLabels: relationship.observedLabels,
        observedControlCount: relationship.observedControlCount,
        observedProfileCount: relationship.observedProfileCount,
        profileIdentityVerified: relationship.profileIdentityVerified,
        capturedAt: new Date().toISOString(),
      },
      resolutionToken: token,
    };
  }

  function waitFor(check, timeoutMs, signal = null) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    return new Promise((resolve, reject) => {
      let timer;
      let settled = false;
      const finish = (value, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        if (error) reject(error);
        else resolve(value);
      };
      const onAbort = () => finish(null);
      const inspect = () => {
        if (settled) return;
        if (signal?.aborted || Date.now() >= deadline) { finish(null); return; }
        try {
          const value = check();
          if (signal?.aborted || Date.now() >= deadline) finish(null);
          else if (value) finish(value);
          else timer = setTimeout(inspect, Math.min(100, deadline - Date.now()));
        } catch (error) { finish(null, error); }
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      inspect();
    });
  }

  function visibleDialogs() {
    return [...document.querySelectorAll('[role="dialog"]')]
      .filter((dialog) => visibleText(dialog));
  }

  function dialogNamesUsername(dialog, username) {
    const normalized = normalizeUsername(username);
    if (!normalized) return false;
    if ([...dialog.querySelectorAll('a[href]')].some((anchor) => (
      normalizeUsername(anchor.getAttribute('href')) === normalized
    ))) return true;
    const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9._])@?${escaped}(?=$|[^a-z0-9._])`, 'i')
      .test(visibleText(dialog));
  }

  function exactUnfollowConfirmation(username, excludedDialogs = new Set()) {
    const dialogs = visibleDialogs()
      .filter((dialog) => !excludedDialogs.has(dialog))
      .filter((dialog) => dialogNamesUsername(dialog, username));
    if (dialogs.length !== 1) return null;
    const controls = [...dialogs[0].querySelectorAll('button, [role="button"]')]
      .filter((element) => visibleText(element).toLocaleLowerCase() === 'unfollow');
    return controls.length === 1 ? controls[0] : null;
  }

  function activateLiveControl(control) {
    control.click();
  }

  function visibleMenus() {
    return [...document.querySelectorAll('[role="menu"], [role="listbox"]')]
      .filter((menu) => visibleText(menu));
  }

  function liveControlWithin(element, scope) {
    const control = element?.closest?.('button, [role="button"], [role="menuitem"]');
    return control && scope?.contains?.(control) ? control : null;
  }

  function idReferences(element, attribute) {
    return new Set(String(element?.getAttribute?.(attribute) || '').split(/\s+/).filter(Boolean));
  }

  function surfaceBoundToControl(surface, control) {
    const surfaceId = String(surface?.getAttribute?.('id') || '').trim();
    const controlId = String(control?.getAttribute?.('id') || '').trim();
    return Boolean(
      (surfaceId && (
        idReferences(control, 'aria-controls').has(surfaceId)
        || idReferences(control, 'aria-owns').has(surfaceId)
      ))
      || (controlId && idReferences(surface, 'aria-labelledby').has(controlId)),
    );
  }

  function exactBoundSurface(surfaces, control, excluded = new Set()) {
    const matches = surfaces.filter((surface) => (
      !excluded.has(surface)
      && surfaceBoundToControl(surface, control)
    ));
    return matches.length === 1 ? matches[0] : null;
  }

  function exactDmActionControls(row) {
    const matches = [];
    for (const selector of DM_ACTION_LABEL_SELECTORS) {
      for (const element of row?.querySelectorAll?.(selector) || []) {
        const control = liveControlWithin(element, row);
        if (control) matches.push(control);
      }
    }
    for (const control of row?.querySelectorAll?.('[role="button"][aria-haspopup="menu"]') || []) {
      matches.push(control);
    }
    return [...new Set(matches)].filter((control) => (
      actionLabels.isDmMessageOptionsLabel(visibleText(control))
      || [...control?.querySelectorAll?.('[aria-label]') || []]
        .some((element) => actionLabels.isDmMessageOptionsLabel(visibleText(element)))
    ));
  }

  function exactDmUnsendControls(scope) {
    const controls = [];
    for (const element of scope?.querySelectorAll?.(
      'button, [role="button"], [role="menuitem"], span, div',
    ) || []) {
      if (!actionLabels.isDmUnsendLabel(visibleText(element))) continue;
      const control = liveControlWithin(element, scope);
      if (control) controls.push(control);
    }
    return [...new Set(controls)];
  }

  function hoverExactDmRow(row) {
    const eventTargets = [];
    const queue = [{ element: row, depth: 0 }];
    while (queue.length) {
      const { element, depth } = queue.shift();
      eventTargets.push(element);
      if (depth < 8) {
        for (const child of element.children || []) {
          queue.push({ element: child, depth: depth + 1 });
        }
      }
    }
    for (const target of eventTargets) {
      const rect = target.getBoundingClientRect?.() || { x: 0, y: 0, width: 0, height: 0 };
      const options = {
        bubbles: true,
        cancelable: true,
        clientX: rect.x + (rect.width / 2),
        clientY: rect.y + (rect.height / 2),
        pointerId: 1,
        pointerType: 'mouse',
      };
      if (typeof PointerEvent === 'function') {
        target.dispatchEvent?.(new PointerEvent('pointerenter', { ...options, bubbles: false }));
        target.dispatchEvent?.(new PointerEvent('pointerover', options));
        target.dispatchEvent?.(new PointerEvent('pointermove', options));
      }
      if (typeof MouseEvent === 'function') {
        target.dispatchEvent?.(new MouseEvent('mouseenter', { ...options, bubbles: false }));
        target.dispatchEvent?.(new MouseEvent('mouseover', options));
        target.dispatchEvent?.(new MouseEvent('mousemove', options));
      }
    }
  }

  async function performReviewedDmUnsend(item) {
    const token = String(item?.resolutionToken || '');
    if (
      !token
      || !String(item?.conversationId || '')
      || !String(item?.messageId || '')
      || !Number.isFinite(Number(item?.timestamp))
      || !String(item?.contentDigest || '')
      || item?.sentByMe !== true
    ) {
      return { unexpectedUi: true, reason: 'invalid-live-dm-request' };
    }

    const session = inspectSession();
    if (session.sessionExpired || session.challenge || session.actionBlocked || session.rateLimited) {
      return session;
    }

    pruneDmResolutions();
    const resolution = dmResolutions.get(token);
    dmResolutions.delete(token);
    if (!dmResolutionMatches(resolution, item)) {
      return { ambiguous: true, reason: 'dm-resolution-expired-or-changed' };
    }
    const controller = new AbortController();
    let interrupted = null;
    const interrupt = (reason) => {
      if (interrupted) return;
      interrupted = reason;
      dmResolutions.clear();
      controller.abort(reason);
    };
    const onFreeze = () => interrupt('page-frozen');
    const onPageHide = (event) => interrupt(event?.persisted ? 'page-cached' : 'page-left');
    document.addEventListener?.('freeze', onFreeze);
    globalThis.addEventListener?.('pagehide', onPageHide);
    const lifecycle = {
      signal: controller.signal,
      interrupted: () => interrupted,
      outcome: (uncertain = false) => ({
        unexpectedUi: true, reason: 'dm-page-interrupted', needsAttention: true,
        interruptionReason: interrupted, uncertain,
      }),
    };
    try {
      return await performResolvedDmUnsend(item, resolution, lifecycle);
    } finally {
      document.removeEventListener?.('freeze', onFreeze);
      globalThis.removeEventListener?.('pagehide', onPageHide);
    }
  }

  async function performResolvedDmUnsend(item, resolution, lifecycle) {
    if (visibleDialogs().length || visibleMenus().length) {
      return { unexpectedUi: true, reason: 'preexisting-surface-before-live-unsend' };
    }

    hoverExactDmRow(resolution.row);
    const actionControl = await waitFor(() => {
      const controls = exactDmActionControls(resolution.row);
      return controls.length === 1 ? controls[0] : null;
    }, 1_500, lifecycle.signal);
    if (lifecycle.interrupted()) return lifecycle.outcome();
    if (!actionControl) {
      return { ambiguous: true, reason: 'dm-action-control-not-exact' };
    }
    if (
      !dmResolutionMatches(resolution, item)
      || visibleDialogs().length
      || visibleMenus().length
    ) {
      return { ambiguous: true, reason: 'dm-message-changed-before-menu' };
    }

    const menusBeforeAction = new Set(visibleMenus());
    if (lifecycle.interrupted()) return lifecycle.outcome();
    activateLiveControl(actionControl);
    const menuResult = await waitFor(() => {
      const newMenus = visibleMenus().filter((menu) => !menusBeforeAction.has(menu));
      if (!newMenus.length) return null;
      const menu = exactBoundSurface(newMenus, actionControl);
      if (!menu) return { invalid: true };
      const controls = exactDmUnsendControls(menu);
      return controls.length === 1
        ? { menu, control: controls[0] }
        : { invalid: true };
    }, 3_000, lifecycle.signal);
    if (lifecycle.interrupted()) return lifecycle.outcome();
    if (!menuResult?.menu) {
      return { unexpectedUi: true, reason: 'dm-unsend-menu-not-exact' };
    }
    if (!dmResolutionMatches(resolution, item) || visibleDialogs().length) {
      return { ambiguous: true, reason: 'dm-message-changed-before-unsend-choice' };
    }

    const dialogsBeforeChoice = new Set(visibleDialogs());
    if (lifecycle.interrupted()) return lifecycle.outcome();
    activateLiveControl(menuResult.control);
    const confirmation = await waitFor(() => {
      const newDialogs = visibleDialogs().filter((dialog) => !dialogsBeforeChoice.has(dialog));
      if (!newDialogs.length) return null;
      const dialog = exactBoundSurface(
        newDialogs,
        menuResult.control,
      );
      if (!dialog) return { invalid: true };
      const controls = exactDmUnsendControls(dialog);
      return controls.length === 1 ? { control: controls[0] } : { invalid: true };
    }, 3_000, lifecycle.signal);
    if (lifecycle.interrupted()) return lifecycle.outcome();
    if (!confirmation?.control) {
      return { unexpectedUi: true, reason: 'dm-unsend-confirmation-not-exact' };
    }
    if (!dmResolutionMatches(resolution, item)) {
      return { ambiguous: true, reason: 'dm-message-changed-before-final-confirmation' };
    }

    const proof = globalThis.InstaToolboxDmThreadUnsender?.messageProof;
    if (!proof) return { unexpectedUi: true, reason: 'dm-removal-verifier-unavailable' };
    const beforeRemoval = proof.removalEvidence(resolution.row);
    if (lifecycle.interrupted()) return lifecycle.outcome();
    activateLiveControl(confirmation.control);
    const settled = await proof.waitForRemoval(resolution.row, beforeRemoval, {
      contextValid: () => {
        const currentSession = inspectSession();
        return !currentSession.sessionExpired && !currentSession.challenge
          && !currentSession.actionBlocked && !currentSession.rateLimited
          && directThreadId(item.conversationId) === directThreadId(location.pathname);
      },
    });
    if (!settled) {
      if (lifecycle.interrupted()) return lifecycle.outcome(true);
      return { unexpectedUi: true, reason: 'dm-unsend-not-confirmed', uncertain: true };
    }
    const completion = await waitFor(() => {
      const currentSession = inspectSession();
      if (
        currentSession.sessionExpired
        || currentSession.challenge
        || currentSession.actionBlocked
        || currentSession.rateLimited
      ) return { sessionStop: currentSession };
      const expectedThreadId = directThreadId(item.conversationId);
      const observedThreadId = directThreadId(location.pathname);
      if (!expectedThreadId || expectedThreadId !== observedThreadId) {
        return {
          uncertain: true,
          observation: {
            ambiguous: true,
            reason: 'wrong-conversation-after-unsend',
            evidence: { expectedThreadId, observedThreadId },
          },
        };
      }
      const retainedRowDisconnected = resolution.row?.isConnected === false;
      const retainedIdentityNodeDisconnected = resolution.identityNode?.isConnected === false;
      const current = resolveReviewedDmItem(item);
      if (current.candidate) return null;
      if (!retainedRowDisconnected || !retainedIdentityNodeDisconnected) {
        return current.observation?.missing || current.observation?.reason
          ? { uncertain: true, observation: current.observation }
          : null;
      }
      if (
        current.observation?.ambiguous
        || current.observation?.unexpectedUi
        || current.observation?.exactIdentityAvailable !== true
        || current.observation?.reason !== 'exact-message-not-found'
      ) {
        return { uncertain: true, observation: current.observation };
      }
      return {
        confirmed: true,
        observation: current.observation,
        postcondition: {
          exactCandidateAbsent: true,
          exactThread: true,
          expectedThreadId,
          observedThreadId,
          observationReason: current.observation.reason,
          retainedIdentityNodeDisconnected: true,
          retainedRowDisconnected: true,
        },
      };
    }, 5_000);
    if (completion?.sessionStop) return completion.sessionStop;
    if (!completion?.confirmed) {
      if (lifecycle.interrupted()) return lifecycle.outcome(true);
      return {
        unexpectedUi: true,
        reason: 'dm-unsend-not-confirmed',
        observation: completion?.observation || null,
      };
    }
    return {
      result: 'unsent',
      conversationId: String(item.conversationId),
      messageId: String(item.messageId),
      postcondition: completion.postcondition,
      ...(lifecycle.interrupted() ? {
        needsAttention: true, interruptionReason: lifecycle.interrupted(),
        reason: 'dm-page-interrupted', uncertain: false,
      } : {}),
    };
  }

  async function waitForRelationship(expectedRelationships, username, timeoutMs = 5_000, checkContext = null) {
    return waitFor(() => {
      const contextStop = checkContext?.();
      if (contextStop) return { contextStop };
      const session = inspectSession();
      if (session.sessionExpired || session.challenge || session.actionBlocked || session.rateLimited) {
        return { sessionStop: session };
      }
      const observed = relationshipFromButtons(username);
      if (!observed.ambiguous && expectedRelationships.includes(observed.relationship)) {
        return { relationship: observed.relationship };
      }
      return null;
    }, timeoutMs);
  }

  async function performReviewedProfileAction(item, runtime = {}) {
    const username = normalizeUsername(item?.username);
    const action = String(item?.action || '');
    const token = String(item?.resolutionToken || '');
    if (!username || !['follow', 'unfollow'].includes(action) || !token) {
      return { unexpectedUi: true, reason: 'invalid-live-action-request' };
    }

    // Only an isolated caller can supply these dependencies. The message
    // router deliberately passes the item alone, never options from a payload.
    const { assertAuthorized, assertContext, signal } = runtime || {};
    const guarded = assertAuthorized !== undefined || assertContext !== undefined || signal !== undefined;
    if ((runtime !== null && typeof runtime !== 'object')
      || (assertAuthorized !== undefined && typeof assertAuthorized !== 'function')
      || (assertContext !== undefined && typeof assertContext !== 'function')
      || (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean'
        || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function'))) {
      return { unexpectedUi: true, reason: 'profile-runtime-invalid', dispatched: false, uncertain: false };
    }
    let dispatched = false;
    function permits(callback, phase) {
      if (!callback) return true;
      try {
        const result = callback(Object.freeze({ action, username, phase }));
        // An async answer is not a synchronous dispatch grant. Handle rejected
        // promises without allowing them to become unhandled runtime errors.
        if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => {});
        return result === true;
      } catch { return false; }
    }
    function contextProblem(phase = 'settlement') {
      if (guarded && normalizeUsername(location.pathname) !== username) return 'profile-context-changed';
      return permits(assertContext, phase) ? null : 'profile-context-changed';
    }
    function dispatchProblem(phase) {
      if (signal?.aborted) return 'profile-action-cancelled';
      const problem = contextProblem(phase)
        || (permits(assertAuthorized, phase) ? null : 'profile-approval-revoked');
      return problem || (signal?.aborted ? 'profile-action-cancelled' : null);
    }
    function stopped(reason, detail = {}) {
      return { unexpectedUi: true, reason, ...detail,
        ...(guarded ? { dispatched, uncertain: dispatched, needsAttention: true } : {}) };
    }
    function preflight(result) {
      return { ...result, ...(guarded ? { dispatched: false, uncertain: false } : {}) };
    }
    async function settleRelationship(expected) {
      try { return await waitForRelationship(expected, username, 5_000, contextProblem); }
      catch { return { contextStop: 'profile-outcome-unavailable' }; }
    }
    function completed(result) {
      const problem = contextProblem();
      if (problem) return stopped(problem);
      return { ...result, ...(guarded ? { dispatched, uncertain: false,
        ...(signal?.aborted ? { needsAttention: true, interruptionReason: 'profile-action-cancelled' } : {}) } : {}) };
    }

    const session = inspectSession();
    if (session.sessionExpired || session.challenge || session.actionBlocked || session.rateLimited) {
      return preflight(session);
    }

    pruneProfileResolutions();
    const resolution = profileResolutions.get(token);
    profileResolutions.delete(token);
    if (
      !resolution
      || resolution.username !== username
      || resolution.pathname !== location.pathname
      || resolution.relationship !== item.expectedRelationship
      || !resolution.control?.isConnected
    ) {
      return preflight({ ambiguous: true, reason: 'profile-resolution-expired-or-changed' });
    }

    const current = relationshipFromButtons(username);
    const expectedRelationship = action === 'follow' ? 'not-following' : 'following';
    if (
      current.ambiguous
      || current.relationship !== expectedRelationship
      || current.relationship !== resolution.relationship
      || current.profileRoot !== resolution.profileRoot
      || current.control !== resolution.control
      || normalizeUsername(location.pathname) !== username
    ) {
      return preflight({ ambiguous: true, reason: 'profile-control-changed-before-action' });
    }

    const dialogsBeforeAction = visibleDialogs();
    if (dialogsBeforeAction.length) {
      return preflight({ unexpectedUi: true, reason: 'preexisting-dialog-before-live-action' });
    }

    const initialStop = dispatchProblem('profile-control');
    if (initialStop) return stopped(initialStop);
    // Opening Following's menu is not the account mutation. Follow and the
    // final Unfollow control are; once dispatched, settle without another click.
    dispatched = action === 'follow';
    try { activateLiveControl(current.control); }
    catch { return stopped('profile-action-dispatch-error'); }
    if (action === 'follow') {
      const completion = await settleRelationship(['following', 'requested']);
      if (completion?.contextStop) return stopped(completion.contextStop);
      if (completion?.sessionStop) return guarded ? stopped('profile-session-changed', completion.sessionStop) : completion.sessionStop;
      if (!completion) return stopped('follow-not-confirmed');
      return completed({
        result: completion.relationship === 'requested' ? 'follow-requested' : 'followed',
        relationship: completion.relationship,
      });
    }

    const excludedDialogs = new Set(dialogsBeforeAction);
    let ready;
    try {
      ready = await waitFor(() => {
        const problem = dispatchProblem('unfollow-confirmation-wait');
        if (problem) return { stopped: problem };
        const control = exactUnfollowConfirmation(username, excludedDialogs);
        return control ? { control } : null;
      }, 3_000, signal);
    } catch { return stopped('unfollow-confirmation-unavailable'); }
    const confirmationStop = ready?.stopped || dispatchProblem('unfollow-confirmation');
    if (confirmationStop) return stopped(confirmationStop);
    if (!ready?.control) {
      return stopped('unfollow-confirmation-not-exact');
    }
    if (!ready.control.isConnected || exactUnfollowConfirmation(username, excludedDialogs) !== ready.control) {
      return stopped('unfollow-confirmation-not-exact');
    }
    dispatched = true;
    try { activateLiveControl(ready.control); }
    catch { return stopped('profile-action-dispatch-error'); }
    const completion = await settleRelationship(['not-following']);
    if (completion?.contextStop) return stopped(completion.contextStop);
    if (completion?.sessionStop) return guarded ? stopped('profile-session-changed', completion.sessionStop) : completion.sessionStop;
    if (!completion) return stopped('unfollow-not-confirmed');
    return completed({ result: 'unfollowed', relationship: completion.relationship });
  }

  function captureVisibleAccounts(expectedListType = '') {
    const listContext = accountListDialog(expectedListType);
    const roots = listContext ? [listContext.dialog] : [];
    const accounts = new Map();
    for (const root of roots) {
      for (const anchor of root.querySelectorAll('a[href^="/"]')) {
        const username = normalizeUsername(anchor.getAttribute('href'));
        if (!username) continue;
        accounts.set(username, {
          username,
          profileUrl: `https://www.instagram.com/${username}/`,
          displayName: visibleText(anchor) === username ? '' : visibleText(anchor),
          source: 'extension-visible-dom',
        });
      }
    }
    return [...accounts.values()].sort((left, right) => left.username.localeCompare(right.username));
  }

  function scrollableWithin(root) {
    if (!root) return null;
    const candidates = [root, ...root.querySelectorAll('div, ul, section')];
    let best = null;
    for (const element of candidates) {
      const overflowY = getComputedStyle(element).overflowY;
      if (overflowY !== 'auto' && overflowY !== 'scroll') continue;
      const slack = element.scrollHeight - element.clientHeight;
      if (slack <= 8) continue;
      if (!best || slack > best.slack) best = { element, slack };
    }
    return best?.element || null;
  }

  function accountListTypeFromText(value) {
    const label = String(value || '')
      .normalize('NFKC')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (/^followers(?:\s|$)/.test(label)) return 'followers';
    if (/^following(?:\s|$)/.test(label)) return 'following';
    return '';
  }

  function accountListDialog(expectedListType = '') {
    const expected = expectedListType === 'followers' || expectedListType === 'following'
      ? expectedListType
      : '';
    for (const dialog of visibleDialogs()) {
      const heading = [...dialog.querySelectorAll('[role="heading"], h1, h2')]
        .map((element) => visibleText(element))
        .find(Boolean);
      const firstLine = visibleText(dialog)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      const observedTypes = new Set(
        [dialog.getAttribute('aria-label'), heading, firstLine]
          .map(accountListTypeFromText)
          .filter(Boolean),
      );
      if (observedTypes.size !== 1) continue;
      const [observed] = observedTypes;
      if (observed && (!expected || observed === expected)) {
        return { dialog, listType: observed };
      }
    }
    return null;
  }

  function exactProfileListCount(listType, { requireScoped = false } = {}) {
    if (listType !== 'followers' && listType !== 'following') return null;
    const profileUsername = normalizeUsername(location.pathname);
    const profileHeader = verifiedProfileHeader(profileUsername).root;
    const backdrop = profileHeader?.closest?.('[aria-hidden="true"]');
    const rendered = (element, allowedBackdrop = null) => {
      if (element?.isConnected !== true || !element.getClientRects?.().length) return false;
      for (let current = element; current; current = current.parentElement) {
        if (current.hidden || (current.getAttribute?.('aria-hidden') === 'true'
          && current !== allowedBackdrop)) return false;
        const style = getComputedStyle(current);
        if (style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility)
          || (style.opacity !== undefined && style.opacity !== '' && Number(style.opacity) === 0)) return false;
      }
      return true;
    };
    // A native list modal can aria-hide its still-rendered profile backdrop.
    // Re-read only that current owner's header; hidden or cached totals are
    // not evidence of completeness, and an unrelated modal grants no exception.
    const exactProfileRoute = location.origin === INSTAGRAM_WEB_ORIGIN
      && /^\/[a-z0-9._]+\/?$/i.test(location.pathname);
    const dialogs = backdrop && exactProfileRoute && backdrop !== profileHeader
      ? visibleDialogs().filter(dialog => rendered(dialog)) : [];
    const modal = dialogs.length === 1
      && accountListDialog(listType)?.dialog === dialogs[0] ? dialogs[0] : null;
    const verifiedBackdrop = Boolean(modal && !backdrop.contains(modal)
      && rendered(profileHeader, backdrop)
      && [...profileHeader.querySelectorAll('a[href], h1, h2, [role="heading"]')]
        .some(element => normalizeUsername(visibleText(element)) === profileUsername
          && rendered(element, backdrop)));
    const scopedCounts = new Set();
    const fallbackCounts = new Set();
    for (const link of document.querySelectorAll('a[role="link"], a[href="#"]')) {
      const backdropCount = verifiedBackdrop && profileHeader.contains(link)
        && link.closest?.('[aria-hidden="true"]') === backdrop
        && rendered(link, backdrop);
      if (!visibleText(link) || (link.closest?.('[hidden], [aria-hidden="true"], [role="dialog"]')
        && !backdropCount)) continue;
      const values = [
        link.getAttribute('title'),
        visibleText(link),
      ];
      const exactTitle = link.querySelector?.('[title]')?.getAttribute('title');
      if (exactTitle && new RegExp(`\\b${listType}$`, 'i').test(visibleText(link).trim())) {
        values.push(`${exactTitle} ${listType}`);
      }
      for (const value of values) {
        const label = String(value || '')
          .normalize('NFKC')
          .replace(/[\u00a0\u202f]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
        const match = label.match(/^([0-9][0-9., ]*)\s+(followers|following)$/);
        if (!match || match[2] !== listType) continue;
        if (!/^(?:\d+|\d{1,3}([,. ])\d{3}(?:\1\d{3})*)$/.test(match[1])) continue;
        const digits = match[1].replace(/\D/g, '');
        if (!digits) continue;
        const count = Number(digits);
        if (!Number.isSafeInteger(count)) continue;
        if (!backdropCount) fallbackCounts.add(count);
        const href = link.getAttribute?.('href');
        if (!href || !profileUsername) continue;
        // Instagram also renders profile counters as non-navigation links.
        // Trust those only inside the uniquely identified current profile header.
        if (href === '#' && profileHeader?.contains(link)) {
          scopedCounts.add(count);
          continue;
        }
        try {
          const target = new URL(href, INSTAGRAM_WEB_ORIGIN);
          if (target.origin !== INSTAGRAM_WEB_ORIGIN || target.username || target.password) continue;
          if (backdropCount && (target.search || target.hash)) continue;
          const pathname = target.pathname
            .replace(/\/+$/, '')
            .toLowerCase();
          if (pathname === `/${profileUsername}/${listType}`
            || (pathname === `/${profileUsername}` && profileHeader?.contains(link))) scopedCounts.add(count);
        } catch {
          // Ignore malformed, non-navigation values such as JavaScript URLs.
        }
      }
    }
    if (scopedCounts.size === 1) return [...scopedCounts][0];
    if (!requireScoped && !scopedCounts.size && fallbackCounts.size === 1) return [...fallbackCounts][0];
    return null;
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(relationshipError('stopped', 'List scan stopped.')); return; }
      const stop = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', stop);
        reject(relationshipError('stopped', 'List scan stopped.'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener?.('abort', stop);
        resolve();
      }, ms);
      signal?.addEventListener?.('abort', stop, { once: true });
    });
  }

  // Scrolls the open followers/following dialog to enumerate the full list.
  // Read-only: it only scrolls an already-open list and reads rendered rows.
  async function collectAccountList({ maxScrolls = 1_200, settleMs = 500, listType = '', signal, onProgress,
    validateContext = null, initialReadinessMs = 0, initialReadinessDeadline = null, hiddenWaitMs = 120_000 } = {}) {
    const session = inspectSession();
    if (session.sessionExpired || session.challenge || session.actionBlocked || session.rateLimited) {
      return { ...session, accounts: [], complete: false, reason: 'session-stop' };
    }
    let expectedListType = listType === 'followers' || listType === 'following' ? listType : '';
    let listContext = accountListDialog(expectedListType);
    let root = listContext?.dialog || null;
    let scroller = scrollableWithin(root);
    if (!root) {
      return { ...session, accounts: [], complete: false, reason: 'open-a-followers-or-following-list' };
    }
    const observedListType = listContext?.listType || expectedListType;
    expectedListType = observedListType;
    const profilePath = location.pathname;
    const profileUsername = normalizeUsername(profilePath);
    const ownerHeaderPresent = () => {
      const header = verifiedProfileHeader(profileUsername).root;
      return Boolean(header?.isConnected && header.getClientRects?.().length
        && [...header.querySelectorAll('a[href], h1, h2, [role="heading"]')]
          .some(element => normalizeUsername(visibleText(element)) === profileUsername
            && element.isConnected && element.getClientRects?.().length));
    };
    const ownerHeaderAtStart = ownerHeaderPresent();
    const expectedCountAtStart = exactProfileListCount(observedListType, { requireScoped: true });
    const accounts = new Map();
    let stopReason = '';
    let stoppedSession = null;
    let reportedCount = -1;
    const currentContext = () => {
      if (signal?.aborted) { stopReason = 'stopped'; return null; }
      if (validateContext !== null && (typeof validateContext !== 'function' || validateContext() !== true)) {
        stopReason = 'profile-changed'; return null;
      }
      if (location.pathname !== profilePath) { stopReason = 'profile-changed'; return null; }
      if (ownerHeaderAtStart && !ownerHeaderPresent()) { stopReason = 'profile-changed'; return null; }
      const check = inspectSession();
      if (check.sessionExpired || check.challenge || check.actionBlocked || check.rateLimited) {
        stopReason = 'session-stop'; stoppedSession = check; return null;
      }
      const context = accountListDialog(expectedListType);
      if (!context) stopReason = accountListDialog() ? 'list-changed' : 'list-closed';
      return context;
    };
    const harvest = () => {
      const context = currentContext();
      if (!context || context.dialog !== root) return false;
      for (const anchor of root.querySelectorAll('a[href^="/"]')) {
        const username = normalizeUsername(anchor.getAttribute('href'));
        if (!username || accounts.has(username)) continue;
        const label = visibleText(anchor);
        accounts.set(username, {
          username,
          profileUrl: `https://www.instagram.com/${username}/`,
          displayName: label === username ? '' : label,
          source: 'extension-scrolled-dom',
        });
      }
      if (accounts.size !== reportedCount && !signal?.aborted) {
        reportedCount = accounts.size;
        onProgress?.({ listType: observedListType, found: accounts.size, expectedCount: expectedCountAtStart });
      }
      return true;
    };
    const settle = (ms) => sleep(ms, signal);
    const readinessMs = Math.max(0, Math.min(RELATIONSHIP_REQUEST_TIMEOUT_MS, Math.trunc(Number(initialReadinessMs) || 0)));
    const visibleLoading = () => {
      const indicators = [...root.querySelectorAll('[role="progressbar"], svg[aria-label*="Loading" i], [aria-busy="true"]')];
      if (root.getAttribute('aria-busy') === 'true') indicators.push(root);
      return indicators.some(node => {
        if (node.isConnected !== true || !node.getClientRects?.().length) return false;
        for (let current = node; current; current = current.parentElement) {
          const style = getComputedStyle(current);
          if (current.hidden || current.getAttribute?.('aria-hidden') === 'true' || style.display === 'none'
            || ['hidden', 'collapse'].includes(style.visibility)
            || (style.opacity !== undefined && style.opacity !== '' && Number(style.opacity) === 0)) return false;
        }
        const rect = element => {
          const box = element?.getBoundingClientRect?.();
          return box && ['top', 'bottom', 'left', 'right'].every(key => Number.isFinite(box[key])) ? box : null;
        };
        const box = rect(node);
        if (box) {
          let top = box.top, bottom = box.bottom, left = box.left, right = box.right;
          const clip = (bounds, vertical = true, horizontal = true) => {
            if (!bounds) return;
            if (vertical) { top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom); }
            if (horizontal) { left = Math.max(left, bounds.left); right = Math.min(right, bounds.right); }
          };
          clip(rect(root));
          for (let parent = node.parentElement; parent && parent !== root; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            clip(rect(parent), /^(auto|scroll|hidden|clip)$/.test(style.overflowY || style.overflow || ''),
              /^(auto|scroll|hidden|clip)$/.test(style.overflowX || style.overflow || ''));
          }
          if (Number.isFinite(globalThis.innerHeight) && globalThis.innerHeight > 0) {
            top = Math.max(0, top); bottom = Math.min(globalThis.innerHeight, bottom);
          }
          if (Number.isFinite(globalThis.innerWidth) && globalThis.innerWidth > 0) {
            left = Math.max(0, left); right = Math.min(globalThis.innerWidth, right);
          }
          if (bottom <= top || right <= left) return false;
        }
        return true;
      });
    };
    const awaitInitialReadiness = async () => {
      const deadline = Math.min(Date.now() + readinessMs,
        Number.isFinite(initialReadinessDeadline) ? initialReadinessDeadline : Infinity);
      let emptySince = null;
      while (true) {
        const context = currentContext();
        if (!context) return false;
        if (context.dialog !== root) { stopReason = 'list-changed'; return false; }
        scroller = scrollableWithin(root);
        if (!harvest() || !currentContext()) return false;
        // Real rows and a scroll owner can be read while a trailing lazy-load
        // sentinel is mounted. This starts collection; it does not prove an end.
        if (accounts.size > 0 && scroller) return true;
        const loading = visibleLoading();
        const empty = !loading && expectedCountAtStart === 0 && accounts.size === 0;
        if (!empty) emptySince = null;
        else emptySince ??= Date.now();
        // A mounted dialog can precede both rows and its scrolling owner.
        // Exact small lists need no scroller; an exact zero must survive a
        // rendering turn without a visible loader. Neither changes end proof.
        if (!loading && (accounts.size > 0 && accounts.size === expectedCountAtStart
          || emptySince !== null && Date.now() - emptySince >= 100)) return true;
        if (Date.now() >= deadline) { stopReason = 'list-loading-timeout'; return false; }
        await settle(Math.min(100, deadline - Date.now()));
      }
    };
    let complete = false;
    let stagnantRounds = 0;
    // Hidden tabs get no rendering steps, so Instagram's scroll and
    // intersection callbacks cannot request the next page. Quiet rounds then
    // prove nothing: wait (bounded) for the tab instead of ending the list.
    const hiddenBudgetMs = Math.max(0, Math.min(RELATIONSHIP_MAX_DURATION_MS, Math.trunc(Number(hiddenWaitMs) || 0)));
    const pageHidden = () => document.visibilityState === 'hidden';
    let hiddenSince = null;
    let reportedHidden = false;
    let endedHidden = false;
    let budgetExhausted = false;
    const reportHidden = (hidden) => {
      if (hidden === reportedHidden || signal?.aborted) return;
      reportedHidden = hidden;
      onProgress?.({ listType: observedListType, found: accounts.size, expectedCount: expectedCountAtStart, tabHidden: hidden });
    };
    const scan = async () => {
      if (!harvest() || !currentContext()) return;
      if (readinessMs && !await awaitInitialReadiness()) return;
      // Recycled rows cannot all exist in the DOM at once. Start at the top and
      // retain each window before advancing by less than one viewport.
      if (scroller) {
        scroller.scrollTop = 0;
        await settle(settleMs);
      }
      for (let round = 0; round < maxScrolls;) {
        const context = currentContext();
        if (!context) return;
        if (pageHidden()) {
          hiddenSince ??= Date.now();
          reportHidden(true);
          if (Date.now() - hiddenSince >= hiddenBudgetMs) { endedHidden = true; return; }
          stagnantRounds = 0;
          // Waiting for the tab does not spend the bounded scroll budget.
          await settle(Math.max(25, settleMs));
          continue;
        }
        hiddenSince = null;
        reportHidden(false);
        round += 1;
        const currentRoot = context.dialog;
        const currentScroller = scrollableWithin(currentRoot);
        if (currentRoot !== root || currentScroller !== scroller) {
          listContext = context;
          root = currentRoot;
          scroller = currentScroller;
          stagnantRounds = 0;
          if (scroller) {
            scroller.scrollTop = 0;
            await settle(settleMs);
          }
        }
        if (!harvest()) { if (stopReason) return; continue; }
        if (!currentContext()) return;
        if (!scroller) {
          complete = Number.isSafeInteger(expectedCountAtStart)
            && accounts.size === expectedCountAtStart;
          return;
        }
        const beforeCount = accounts.size;
        const beforeHeight = scroller.scrollHeight;
        const beforeTop = scroller.scrollTop;
        // Nudge only at the end to trigger a stalled lazy-loading sentinel.
        if (scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 8) {
          scroller.scrollTop = Math.max(
            0,
            scroller.scrollTop - Math.max(80, Math.floor(scroller.clientHeight / 2)),
          );
          await settle(settleMs);
          if (!harvest()) { if (stopReason) return; continue; }
        }
        if (!currentContext()) return;
        scroller.scrollTop = Math.min(
          Math.max(0, scroller.scrollHeight - scroller.clientHeight),
          beforeTop + Math.max(1, Math.floor(scroller.clientHeight * 0.75)),
        );
        await settle(settleMs);
        // A long Followers list keeps a spinner up well past the settle delay.
        // Waiting for it to clear stops a big list being declared complete while
        // thousands of rows are still unfetched. Stop also interrupts this wait.
        let loading = false;
        for (let wait = 0; wait < 24; wait += 1) {
          const context = currentContext();
          if (!context) return;
          if (context.dialog !== root || scrollableWithin(root) !== scroller) break;
          loading = readinessMs ? visibleLoading()
            : Boolean(root.querySelector('[role="progressbar"], svg[aria-label*="Loading" i]'));
          if (!loading) break;
          await settle(250);
        }
        const settledContext = currentContext();
        if (!settledContext) return;
        if (settledContext.dialog !== root || scrollableWithin(root) !== scroller) continue;
        if (!harvest() || !currentContext()) return;

        const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8;
        const grew = accounts.size > beforeCount || scroller.scrollHeight > beforeHeight;
        stagnantRounds = grew || loading || pageHidden() ? 0 : stagnantRounds + 1;
        if (atBottom && !loading
          && Number.isSafeInteger(expectedCountAtStart)
          && accounts.size === expectedCountAtStart) {
          complete = true;
          return;
        }
        // Instagram lazy-loads in bursts and can pause between pages, so a couple
        // of quiet rounds does not mean the end. Be patient before concluding.
        if (atBottom && !loading && stagnantRounds >= 10) return;
      }
      // The bounded scroll budget ended the read, not the list or Instagram.
      budgetExhausted = true;
    };
    try { await scan(); }
    catch (error) {
      if (signal?.aborted || error?.code === 'stopped') stopReason = 'stopped';
      else throw error;
    }
    currentContext();
    const expectedCountAtEnd = stopReason ? null : exactProfileListCount(observedListType, { requireScoped: true });
    const expectedCount = expectedCountAtEnd ?? expectedCountAtStart;
    const countChanged = Number.isSafeInteger(expectedCountAtStart)
      && Number.isSafeInteger(expectedCountAtEnd)
      && expectedCountAtStart !== expectedCountAtEnd;
    const countMismatch = Number.isSafeInteger(expectedCount)
      && accounts.size !== expectedCount;
    const latestCountUnverified = !Number.isSafeInteger(expectedCountAtEnd);
    if (stopReason || countChanged || countMismatch || latestCountUnverified) complete = false;

    return {
      ...(stoppedSession || session),
      accounts: [...accounts.values()]
        .sort((left, right) => left.username.localeCompare(right.username)),
      complete,
      listType: listContext?.listType || null,
      expectedCount,
      observedCount: accounts.size,
      profilePath,
      capturedAt: new Date().toISOString(),
      reason: stopReason || (countChanged
        ? 'list-count-changed'
        : endedHidden && !complete
          ? 'list-tab-hidden'
          : latestCountUnverified
            ? 'list-count-unverified'
            : budgetExhausted && !complete
              ? 'list-scroll-limit'
              : countMismatch
                ? 'list-count-mismatch'
                : complete
                  ? 'list-complete'
                  : 'list-truncated'),
    };
  }

  // Watches only the URLs of list requests this page itself makes. Instagram's
  // own Followers/Following dialog requests the subject's list by numeric ID.
  function observeFriendshipListRequests() {
    const Observer = globalThis.PerformanceObserver;
    const clock = globalThis.performance;
    if (typeof Observer !== 'function' || typeof clock?.now !== 'function') return null;
    const entries = [];
    let observer;
    try {
      observer = new Observer((list) => { for (const entry of list.getEntries()) entries.push(entry); });
      observer.observe({ type: 'resource', buffered: false });
    } catch { return null; }
    return Object.freeze({
      now: () => clock.now(),
      ids(listType, since) {
        const ids = new Set();
        for (const entry of entries) {
          if (!(Number(entry?.startTime) >= since)) continue;
          let url;
          try { url = new URL(String(entry?.name || '')); } catch { continue; }
          if (url.origin !== INSTAGRAM_WEB_ORIGIN) continue;
          const match = url.pathname.match(/^\/api\/v1\/friendships\/([1-9]\d{0,29})\/(followers|following)\/?$/);
          if (match && match[2] === listType) ids.add(match[1]);
        }
        return ids;
      },
      disconnect() { try { observer.disconnect(); } catch { /* already gone */ } },
    });
  }

  // Used by explicit userscript native reads after both existing lookup GETs
  // explicitly retire. These are native reads, never authenticated API evidence.
  // `mode: 'bind'` opens each exact list only to learn the numeric ID that
  // Instagram's own dialog requests, reads no rows, and returns that ID only
  // when the Followers and Following dialogs both requested the same one.
  async function collectNativeFollowerComparison({ username, signal, onProgress, onNativeReadContext,
    now, startedAt, maxDurationMs, maxAccounts, mode = 'read' }) {
    const bind = mode === 'bind';
    const requests = bind ? observeFriendshipListRequests() : null;
    if (bind && !requests) return null;
    const boundIds = {};
    const types = ['followers', 'following'];
    const lists = {};
    const initialPath = location.pathname;
    const viewer = detectAuthenticatedUsername();
    let ownerHeader = null;
    let initialCounts = null;
    let activeListType = '';
    const readViewer = (modal = null) => {
      const ordinary = detectAuthenticatedUsername();
      if (ordinary || !modal) return ordinary;
      try {
        const account = globalThis.InstaToolboxInstagramViewer?.inspect?.({ document, location, session: inspectSession(),
          nativeListDialog: { dialog: modal, profileHeader: ownerHeader, username, listType: activeListType } });
        return account?.accountVerified === true ? normalizeUsername(account.accountId) : '';
      } catch { return ''; }
    };
    const fail = (code, message) => { throw relationshipError(code, message); };
    const rendered = (element) => {
      if (element?.isConnected !== true || !element.getClientRects?.().length) return false;
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (node.hidden || node.getAttribute?.('aria-hidden') === 'true' || style.display === 'none'
          || ['hidden', 'collapse'].includes(style.visibility)
          || (style.opacity !== undefined && style.opacity !== '' && Number(style.opacity) === 0)) return false;
      }
      return true;
    };
    const dialogs = () => visibleDialogs().filter(rendered);
    const assertContext = (modal = null) => {
      assertRelationshipRunActive(signal, startedAt, now, maxDurationMs);
      if (!viewer || readViewer(modal) !== viewer) fail('profile-mismatch', 'The signed-in account changed or could not be verified. Native check stopped.');
      if (location.origin !== INSTAGRAM_WEB_ORIGIN || location.pathname !== initialPath
        || !new RegExp(`^/${username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/?$`, 'i').test(location.pathname)) {
        fail('native-profile-required', `Open @${username}'s profile in this tab, then run Check mutuals again.`);
      }
      const header = verifiedProfileHeader(username).root;
      if (!header || (ownerHeader && header !== ownerHeader) || !header.isConnected || !header.getClientRects?.().length) {
        fail('profile-mismatch', 'Keep the exact profile header open until the native check finishes.');
      }
      const open = dialogs();
      if (modal ? open.length !== 1 || open[0] !== modal : open.length !== 0) {
        fail('native-dialog-changed', 'Close the open Instagram dialog, then run Check mutuals again from the profile.');
      }
      if (!modal && !rendered(header)) fail('profile-mismatch', 'The profile header is hidden. Open the profile before checking.');
      return header;
    };
    const result = (interrupted = '') => {
      const bound = location.origin === INSTAGRAM_WEB_ORIGIN && location.pathname === initialPath
        && detectAuthenticatedUsername() === viewer && verifiedProfileHeader(username).root === ownerHeader;
      const ending = initialCounts && bound ? Object.fromEntries(types.map(type => [type,
        exactProfileListCount(type, { requireScoped: true })])) : {};
      return Object.freeze({
        username, source: 'list-dialog', capturedAt: new Date(now()).toISOString(),
        followers: Object.freeze(lists.followers?.accounts || []), following: Object.freeze(lists.following?.accounts || []),
        verified: Object.freeze(Object.fromEntries(types.map(type => [type, Boolean(lists[type])]))),
        complete: Object.freeze(Object.fromEntries(types.map(type => [type, !interrupted && lists[type]?.complete === true
          && Number.isSafeInteger(ending[type]) && ending[type] === initialCounts[type]
          && lists[type].accounts.length === ending[type]]))),
        expectedCounts: Object.freeze(Object.fromEntries(types.map(type => [type,
          Number.isSafeInteger(ending[type]) ? ending[type] : initialCounts?.[type] ?? null]))),
        pages: Object.freeze({ followers: null, following: null }),
        reasons: Object.freeze(Object.fromEntries(types.map(type => {
          const list = lists[type];
          const reason = interrupted || (!list ? 'native-list-truncated'
            : !Number.isSafeInteger(ending[type]) ? 'count-unverified'
              : ending[type] !== initialCounts[type] || list.reason === 'list-count-changed' ? 'count-changed'
                : list.reason === 'list-count-unverified' ? 'count-unverified'
                : list.reason === 'account-limit' ? 'account-limit'
                : list.reason === 'list-tab-hidden' ? 'native-tab-hidden'
                : list.reason === 'list-scroll-limit' ? 'native-scroll-limit'
                  : list.accounts.length !== ending[type] ? 'count-mismatch'
                    : list.complete ? 'native-list-complete' : 'native-list-truncated');
          return [type, reason];
        }))),
      });
    };
    try {
      ownerHeader = assertContext();
      initialCounts = openProfileRelationshipCounts(username);
      if (!initialCounts) fail('profile-count-unavailable', 'Keep the exact Followers and Following totals visible on the open profile, then try again.');
      onProgress?.({ phase: 'native-lists', username, expectedCounts: initialCounts, found: 0, listType: null });
      for (const type of types) {
        activeListType = type;
        const header = assertContext();
        const controls = [...header.querySelectorAll('a[role="link"], a[href="#"]')].filter(control => {
          if (!rendered(control) || !new RegExp(`^[0-9][0-9., \\u00a0\\u202f]*[kmb]?\\s+${type}$`, 'i').test(visibleText(control).trim())) return false;
          const href = control.getAttribute('href');
          if (href === '#') return true;
          try {
            const target = new URL(href, INSTAGRAM_WEB_ORIGIN);
            return target.origin === INSTAGRAM_WEB_ORIGIN && !target.username && !target.password && !target.search && !target.hash
              && [`/${username}`, `/${username}/${type}`].includes(target.pathname.replace(/\/+$/, '').toLowerCase());
          } catch { return false; }
        });
        if (controls.length !== 1 || !Number.isSafeInteger(exactProfileListCount(type, { requireScoped: true }))) {
          fail('native-list-control-unavailable', `Open the exact @${username} profile with a single visible ${type} control, then try again.`);
        }
        const readinessDeadline = Date.now() + RELATIONSHIP_REQUEST_TIMEOUT_MS;
        const captureGuard = globalThis.InstaToolboxInstagramViewer?.captureNativeListReadGuard;
        const openingGuard = typeof captureGuard === 'function' ? captureGuard({ document, location,
          profileHeader: header, username, listType: type, actor: viewer, readSession: inspectSession,
          deadline: readinessDeadline,
          isActive() {
            assertRelationshipRunActive(signal, startedAt, now, maxDurationMs);
            return true;
          } }) : null;
        if (typeof captureGuard === 'function' && !openingGuard) {
          fail('profile-mismatch', 'The native read could not retain its exact account and profile context.');
        }
        if (openingGuard) onNativeReadContext?.({ phase: 'opening',
          validate: () => openingGuard.check().phase !== 'invalid' });
        const requestedSince = bind ? requests.now() : 0;
        assertContext();
        controls[0].click();
        const modal = await waitFor(() => {
          assertRelationshipRunActive(signal, startedAt, now, maxDurationMs);
          if (openingGuard) {
            const opening = openingGuard.check();
            if (opening.phase === 'invalid') fail('native-dialog-changed', 'The account, profile, or native opening dialog changed. Read stopped.');
            if (opening.phase === 'timeout') fail('native-list-loading-timeout', `Instagram's ${type} list is still loading. Let it finish loading, close it, then retry from this profile.`);
            if (opening.phase !== 'ready') return null;
            assertContext(opening.dialog);
            return opening.dialog;
          }
          const open = dialogs();
          if (!open.length) return null;
          if (open.length !== 1 || accountListDialog(type)?.dialog !== open[0]) {
            fail('native-dialog-changed', `Instagram did not open the exact ${type} list. No other list was opened.`);
          }
          assertContext(open[0]);
          return open[0];
        }, Math.max(1, readinessDeadline - Date.now()), signal);
        if (!modal) {
          assertRelationshipRunActive(signal, startedAt, now, maxDurationMs);
          fail('native-list-loading-timeout', `Instagram's ${type} list is still loading. Let it finish loading, close it, then retry from this profile.`);
        }
        assertContext(modal);
        // The caller must recheck normal actor-scoped storage continuity before
        // this fully qualified list can yield any observed rows.
        onNativeReadContext?.({ phase: 'ready' });
        if (bind) {
          // Wait for the dialog's own list request; once rows show without one,
          // give it a short grace and let the caller read natively instead.
          let rowsSince = null;
          await waitFor(() => {
            assertContext(modal);
            if (requests.ids(type, requestedSince).size) return true;
            const rows = [...modal.querySelectorAll('a[href^="/"]')].some(anchor => normalizeUsername(anchor.getAttribute('href')));
            if (rows) rowsSince ??= Date.now();
            return rowsSince !== null && Date.now() - rowsSince >= 1_500;
          }, Math.max(1, readinessDeadline - Date.now()), signal);
          assertRelationshipRunActive(signal, startedAt, now, maxDurationMs);
          const ids = requests.ids(type, requestedSince);
          boundIds[type] = ids.size === 1 ? [...ids][0] : '';
        }
        const listController = bind ? null : new AbortController();
        if (!bind) {
          const stopList = () => listController.abort();
          signal?.addEventListener?.('abort', stopList, { once: true });
          let limited = false;
          let contextError = null;
          let scanned;
          try {
            scanned = await collectAccountList({ listType: type, signal: listController.signal,
              initialReadinessMs: RELATIONSHIP_REQUEST_TIMEOUT_MS,
              initialReadinessDeadline: readinessDeadline,
              validateContext() {
                try { assertContext(modal); }
                catch (error) { contextError = error; return false; }
                return true;
              },
              onProgress(progress) {
                onProgress?.({ ...progress, found: Math.min(progress.found, maxAccounts), phase: 'native-reading', username });
                if (progress.found >= maxAccounts) { limited = true; listController.abort(); }
              } });
          } finally { signal?.removeEventListener?.('abort', stopList); }
          if (scanned.profilePath === initialPath && scanned.listType === type) {
            lists[type] = { ...scanned, accounts: scanned.accounts.slice(0, maxAccounts),
              complete: scanned.complete === true && !limited,
              reason: limited ? 'account-limit' : scanned.reason };
          }
          if (contextError) throw contextError;
          assertContext(modal);
          if (scanned.reason === 'list-loading-timeout') {
            fail('native-list-loading-timeout', `Instagram's ${type} list is still loading. Let this list finish loading, close it, then retry the read from the same profile.`);
          }
          if (!lists[type] || ['profile-changed', 'list-changed', 'list-closed', 'session-stop', 'stopped'].includes(scanned.reason) && !limited) {
            fail('native-dialog-changed', 'The native list changed before the check finished.');
          }
        }
        const closeControls = [...modal.querySelectorAll('button, [role="button"]')].filter(control => rendered(control)
          && [control.getAttribute('aria-label'), visibleText(control),
            ...[...control.querySelectorAll('[aria-label]')].map(node => node.getAttribute('aria-label'))]
            .some(label => /^close$/i.test(String(label || '').trim())));
        if (closeControls.length !== 1) fail('native-close-unavailable', 'Close the native list normally before checking again.');
        assertContext(modal);
        closeControls[0].click();
        const closed = await waitFor(() => {
          assertRelationshipRunActive(signal, startedAt, now, maxDurationMs);
          const open = dialogs();
          if (!open.length) { assertContext(); return true; }
          if (open.length !== 1 || open[0] !== modal) fail('native-dialog-changed', 'The native dialog changed. Check stopped.');
          return false;
        }, 6_000, signal);
        if (!closed) {
          assertRelationshipRunActive(signal, startedAt, now, maxDurationMs);
          fail('native-close-unavailable', 'Close the native list normally before checking again.');
        }
        // No usable Followers request: skip the Following dialog and read natively.
        if (bind && !boundIds[type]) break;
      }
      assertContext();
      if (bind) {
        return boundIds.followers && boundIds.followers === boundIds.following
          ? Object.freeze({ userId: boundIds.followers }) : null;
      }
      return result();
    } catch (error) {
      if (types.some(type => lists[type]?.accounts.length)) {
        // A run deadline also aborts the signal; label it as the deadline.
        const timedOut = error?.code === 'time-limit' || signal?.reason?.code === 'time-limit';
        error.partialResult = result(timedOut ? 'time-limit'
          : signal?.aborted || error?.code === 'stopped' ? 'stopped'
            : error?.code === 'native-list-loading-timeout' ? 'native-list-loading-timeout' : 'native-context-changed');
      }
      throw error;
    } finally {
      requests?.disconnect();
      onNativeReadContext?.(null);
    }
  }

  // Enumerates messages the signed-in account sent in the open conversation.
  // Read-only: no controls are activated here.
  async function enumerateSentDms({ maxScrolls = 300, settleMs = 300, limit = 500 } = {}) {
    const session = inspectSession();
    if (session.sessionExpired || session.challenge || session.actionBlocked || session.rateLimited) {
      return { ...session, messages: [], complete: false, reason: 'session-stop' };
    }
    const conversationId = currentDirectThreadId();
    if (!conversationId) {
      return {
        ...session,
        messages: [],
        complete: false,
        reason: 'open-an-instagram-conversation',
      };
    }

    const scope = document.querySelector('[data-pagelet="IGDMessagesList"]')
      || document.querySelector('main');
    const scroller = scrollableWithin(scope);
    const identitySelector = DM_MESSAGE_ID_ATTRIBUTES
      .map((attribute) => `[${attribute}]`)
      .join(', ');
    const found = new Map();

    const harvest = () => {
      const identityNodes = [...(scope?.querySelectorAll?.(identitySelector) || [])]
        .filter((element) => visibleText(element));
      for (const identityNode of identityNodes) {
        const row = identityNode.closest?.('[role="row"], [role="listitem"]') || identityNode;
        const identity = dmMessageId(identityNode) || dmMessageId(row);
        if (!identity?.value) continue;
        const ownership = dmOwnership(row, identityNode);
        if (ownership.sentByMe !== true) continue;
        const timestamp = dmMessageTimestamp(identityNode, row);
        if (timestamp?.timestamp == null) continue;
        const contents = dmContentCandidates(row);
        // Only exactly-identifiable single-content rows are eligible for unsend.
        if (contents.length !== 1) continue;
        const key = identity.value;
        if (found.has(key)) continue;
        found.set(key, {
          conversationId,
          messageId: identity.value,
          identityBasis: identity.attribute,
          timestamp: timestamp.timestamp,
          timestampBasis: timestamp.basis,
          contentDigest: dmContentDigest(contents[0]),
          preview: contents[0].slice(0, 120),
          ownershipBasis: ownership.basis,
          sentByMe: true,
        });
      }
    };

    harvest();
    let complete = !scroller;
    let stagnantRounds = 0;
    // Instagram renders the thread with `flex-direction: column-reverse`, so
    // scrollTop 0 is the NEWEST message and older ones live at NEGATIVE
    // scrollTop. Scrolling to 0 to "go up" would sit on the newest message
    // forever and never page in history.
    const reversed = getComputedStyle(scroller || scope).flexDirection === 'column-reverse'
      || scroller?.scrollTop < 0;
    const oldestOffset = () => (reversed
      ? -(scroller.scrollHeight - scroller.clientHeight)
      : 0);

    for (let round = 0; scroller && round < maxScrolls && found.size < limit; round += 1) {
      const beforeCount = found.size;
      const beforeHeight = scroller.scrollHeight;
      const target = oldestOffset();
      // Nudge off the edge first so the jump is a real scroll change even when
      // we are already pinned at the oldest end.
      if (Math.abs(scroller.scrollTop - target) <= 8) {
        scroller.scrollTop = target + (reversed ? 1 : -1)
          * Math.max(80, Math.floor(scroller.clientHeight / 2));
        await sleep(60);
      }
      scroller.scrollTop = target;
      await sleep(settleMs);
      // Instagram shows a spinner while a page loads; wait it out rather than
      // guessing with a fixed delay.
      for (let wait = 0; wait < 20; wait += 1) {
        if (!scope?.querySelector?.('[role="progressbar"], svg[aria-label*="Loading" i]')) break;
        await sleep(250);
      }
      harvest();

      const atTop = Math.abs(scroller.scrollTop - oldestOffset()) <= 8;
      const grew = found.size > beforeCount || scroller.scrollHeight > beforeHeight;
      stagnantRounds = grew ? 0 : stagnantRounds + 1;
      if (atTop && stagnantRounds >= 3) {
        complete = true;
        break;
      }
      const check = inspectSession();
      if (check.sessionExpired || check.challenge || check.actionBlocked || check.rateLimited) {
        return {
          ...check,
          messages: [...found.values()],
          complete: false,
          reason: 'session-stop',
        };
      }
    }

    const messages = [...found.values()]
      .sort((left, right) => right.timestamp - left.timestamp)
      .slice(0, limit);
    return {
      ...session,
      conversationId,
      messages,
      complete,
      exactIdentityAvailable: messages.length > 0,
      capturedAt: new Date().toISOString(),
      reason: messages.length
        ? (complete ? 'thread-complete' : 'thread-truncated')
        : 'exact-message-identity-unavailable',
    };
  }

  function pageKind() {
    const path = location.pathname.toLowerCase();
    if (path.startsWith('/accounts/login')) return 'login';
    if (path.startsWith('/direct/')) return 'messages';
    if (path.startsWith('/explore')) return 'explore';
    if (path.startsWith('/reel')) return 'reels';
    if (path.startsWith('/stories')) return 'stories';
    if (path.startsWith('/p/')) return 'post';
    return normalizeUsername(location.pathname) ? 'profile' : 'feed';
  }

  function inspectVisibleMessages() {
    const session = inspectSession();
    const kind = pageKind();
    const conversationId = currentDirectThreadId();
    if (!conversationId) {
      return {
        ...session,
        pageKind: kind,
        conversationId: '',
        conversationLabel: '',
        exactIdentityAvailable: false,
        ownershipAvailable: false,
        fragments: [],
        reason: 'open-an-instagram-conversation',
        capturedAt: new Date().toISOString(),
      };
    }

    const main = document.querySelector('main');
    const heading = [...(main?.querySelectorAll('h1, h2, header [dir="auto"]') || [])]
      .map(visibleText)
      .find(Boolean) || '';
    const rowText = [...(main?.querySelectorAll('[role="row"] [dir="auto"]') || [])];
    const candidates = (rowText.length
      ? rowText
      : [...(main?.querySelectorAll('div[dir="auto"]') || [])])
      .filter((element) => !element.querySelector('[dir="auto"]'))
      .filter((element) => !element.closest('header, nav, button, [role="button"], a'))
      .map(visibleText)
      .filter((text) => text && text.length <= 500);
    const fragments = [...new Set(candidates)].slice(-30).map((text, index) => ({
      index,
      text,
      source: 'extension-visible-dom-fragment',
    }));
    return {
      ...session,
      pageKind: kind,
      conversationId,
      conversationLabel: heading,
      exactIdentityAvailable: false,
      ownershipAvailable: false,
      fragments,
      reason: fragments.length ? 'visible-fragments-only' : 'no-visible-message-fragments',
      capturedAt: new Date().toISOString(),
    };
  }

  function inspectPageContext() {
    const kind = pageKind();
    const session = inspectSession();
    return {
      ...session,
      pageKind: kind,
      url: location.href,
      username: kind === 'profile' ? normalizeUsername(location.pathname) : '',
      profile: kind === 'profile' ? inspectProfile(location.pathname) : null,
    };
  }

  globalThis.InstaToolboxInstagramInspector = Object.freeze({
    captureVisibleAccounts,
    collectAccountList,
    detectAuthenticatedUsername,
    enumerateSentDms,
    fetchFollowerComparison,
    fetchOwnRelationshipLists,
    fetchRelationshipListsById,
    followerComparisonRecord,
    followerComparisonReport,
    followerComparisonSummary,
    normalizeFollowerDiagnostics,
    inspectPageContext,
    inspectProfile,
    inspectReviewedDmItem,
    inspectSession,
    inspectVisibleMessages,
    normalizeUsername,
    // The executors are exported so the userscript build runs this same audited
    // engine instead of carrying a second copy of the DOM logic. Both callers
    // still have to supply a resolution token minted by the matching inspect
    // call, so exporting them does not widen what an action can do.
    performReviewedDmUnsend,
    performReviewedProfileAction,
    reviewedTargetElement,
  });

  // Only the extension build has a runtime to talk to. Under Tampermonkey this
  // file provides the engine and the message router is simply not installed.
  if (!globalThis.chrome?.runtime?.onMessage?.addListener) return;

  chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    if (request?.kind === 'insta-toolbox-inspect-profile') {
      sendResponse(inspectProfile(request.username));
      return;
    }
    if (request?.kind === 'insta-toolbox-inspect-session') {
      sendResponse(inspectSession());
      return;
    }
    if (request?.kind === 'insta-toolbox-capture-visible-accounts') {
      sendResponse({
        capturedAt: new Date().toISOString(),
        accounts: captureVisibleAccounts(),
      });
      return;
    }
    if (request?.kind === 'insta-toolbox-collect-account-list') {
      collectAccountList(request.options || {})
        .then(sendResponse)
        .catch(() => sendResponse({ unexpectedUi: true, reason: 'account-list-collection-failed' }));
      return true;
    }
    if (request?.kind === 'insta-toolbox-enumerate-sent-dms') {
      enumerateSentDms(request.options || {})
        .then(sendResponse)
        .catch(() => sendResponse({ unexpectedUi: true, reason: 'sent-dm-enumeration-failed' }));
      return true;
    }
    if (request?.kind === 'insta-toolbox-inspect-visible-messages') {
      sendResponse(inspectVisibleMessages());
      return;
    }
    if (request?.kind === 'insta-toolbox-inspect-reviewed-dm-item') {
      sendResponse(inspectReviewedDmItem(request.item));
      return;
    }
    if (request?.kind === 'insta-toolbox-perform-reviewed-profile-action') {
      performReviewedProfileAction(request.item)
        .then(sendResponse)
        .catch(() => sendResponse({ unexpectedUi: true, reason: 'live-action-driver-error' }));
      return true;
    }
    if (request?.kind === 'insta-toolbox-perform-reviewed-dm-unsend') {
      performReviewedDmUnsend(request.item)
        .then(sendResponse)
        .catch(() => sendResponse({ unexpectedUi: true, reason: 'live-dm-driver-error' }));
      return true;
    }
  });
})();
