// Isolated-world helper on Instagram pages:
// - forwards query IDs the page used (from query-learner.js) to the worker;
// - notes when you confirm an Unfollow on Instagram, so Watch can say
//   "you unfollowed" instead of "they removed you or you unfollowed elsewhere".
(() => {
  // Tells a Tampermonkey copy of Insta Toolbox that the extension is here, so
  // only one toolbox (and one Watch) runs on the page.
  try { document.documentElement.dataset.instaToolboxExtension = 'active'; } catch { /* no document yet */ }
  const send = (message) => { try { chrome.runtime.sendMessage(message).catch?.(() => {}); } catch { /* extension reloaded */ } };
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (event.source !== window || !data || data.__instaToolboxWatchQuery !== true) return;
    send({ type: 'watch:learn-query', name: data.name, docId: data.docId, variables: data.variables });
  });
  const USERNAME = /^\/([A-Za-z0-9._]{1,30})\/?$/;
  document.addEventListener('click', (event) => {
    const button = event.target?.closest?.('button, [role="button"]');
    if (!button || button.textContent.trim().toLowerCase() !== 'unfollow') return;
    const dialog = button.closest('[role="dialog"]');
    let username = '';
    const fromPath = location.pathname.match(USERNAME);
    if (fromPath && !['explore', 'direct', 'reels', 'accounts', 'stories'].includes(fromPath[1].toLowerCase())) username = fromPath[1];
    if (dialog) {
      const link = [...dialog.querySelectorAll('a[href]')].map((anchor) => anchor.getAttribute('href').match(USERNAME)?.[1]).find(Boolean);
      if (link) username = link;
    }
    if (username) send({ type: 'watch:command', command: 'noteYouUnfollowed', args: { username: username.toLowerCase() } });
  }, true);
})();
