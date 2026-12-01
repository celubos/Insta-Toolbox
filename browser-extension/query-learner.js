// Runs in Instagram's page. When Instagram's own web app asks for the DM inbox
// or a DM thread, this notes the query's name, its ID and its variables, so
// the background worker can make the same read later without a tab. It never
// reads page tokens, request headers or answers, and it changes nothing.
(() => {
  const WANTED = new Set(['PolarisDirectInboxQuery', 'IGDThreadDetailQuery']);
  const sent = new Map();
  const isGraphql = (url) => {
    try { return /^\/(?:api\/graphql|graphql\/query)\/?$/.test(new URL(url, location.href).pathname); } catch { return false; }
  };
  const note = (body) => {
    if (typeof body !== 'string') return;
    let params;
    try { params = new URLSearchParams(body); } catch { return; }
    const name = params.get('fb_api_req_friendly_name') || '';
    const docId = params.get('doc_id') || '';
    if (!WANTED.has(name) || !/^\d{6,25}$/.test(docId) || sent.get(name) === docId) return;
    let variables = {};
    try { variables = JSON.parse(params.get('variables') || '{}'); } catch { return; }
    sent.set(name, docId);
    window.postMessage({ __instaToolboxWatchQuery: true, name, docId, variables }, location.origin);
  };
  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function watchOpen(method, url, ...rest) {
    this.__instaToolboxWatch = String(method).toUpperCase() === 'POST' && isGraphql(url);
    return open.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function watchSend(body) {
    if (this.__instaToolboxWatch) { try { note(body); } catch { /* never break the page */ } }
    return send.call(this, body);
  };
  const nativeFetch = window.fetch;
  window.fetch = function watchFetch(input, init) {
    try {
      const url = typeof input === 'string' ? input : input?.url;
      const method = String(init?.method || input?.method || 'GET').toUpperCase();
      if (url && method === 'POST' && isGraphql(url)) {
        const body = init?.body;
        note(typeof body === 'string' ? body : body instanceof URLSearchParams ? body.toString() : '');
      }
    } catch { /* never break the page */ }
    return nativeFetch.apply(this, arguments);
  };
})();
