// Watch history page. Talks to the main process only through the
// `instaToolboxWatch` bridge from the preload; every value from it is shown
// with textContent, never parsed as markup.
(() => {
  'use strict';

  const api = window.instaToolboxWatch;
  const $ = (id) => document.getElementById(id);
  const DAY = 86_400_000;
  const LIMIT = 2_000;
  const state = { query: '', source: 'all', history: null, snapshot: null };
  let refreshing = false;
  let refreshAgain = false;
  let searchTimer = null;

  function setNotice(text, tone = '') {
    const notice = $('notice');
    notice.textContent = text;
    if (tone) notice.dataset.tone = tone;
    else delete notice.dataset.tone;
  }

  function el(tag, options = {}, children = []) {
    const node = document.createElement(tag);
    if (options.className) node.className = options.className;
    if (options.text !== undefined) node.textContent = options.text;
    for (const [name, value] of Object.entries(options.attrs || {})) node.setAttribute(name, value);
    for (const child of children) if (child) node.append(child);
    return node;
  }

  const plural = (count, word) => `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`;

  function startOfDay(at) {
    const date = new Date(at);
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  }

  function dayLabel(at) {
    const days = Math.round((startOfDay(Date.now()) - startOfDay(at)) / DAY);
    if (days === 0) return 'Today';
    if (days === 1) return 'Yesterday';
    const sameYear = new Date(at).getFullYear() === new Date().getFullYear();
    return new Date(at).toLocaleDateString(undefined, {
      weekday: 'long', day: 'numeric', month: 'long', ...(sameYear ? {} : { year: 'numeric' }),
    });
  }

  function ago(at) {
    if (!at) return '';
    const minutes = Math.round((Date.now() - at) / 60_000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    if (minutes < 36 * 60) return `${Math.round(minutes / 60)} h ago`;
    return new Date(at).toLocaleDateString();
  }

  function describe(event) {
    // The Maybe tag already says "maybe".
    if (event.text) return event.status === 'maybe' ? event.text.replace(/^Maybe:\s*/, '') : event.text;
    return [event.type, event.change].filter(Boolean).join(' ') || 'Change';
  }

  // --- Feed ---

  function eventItem(event) {
    const item = el('li', { className: 'event', attrs: { 'data-status': event.status } });
    const time = el('time', {
      text: new Date(event.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
      attrs: { datetime: new Date(event.at).toISOString() },
    });
    item.append(time, el('p', { className: 'text', text: describe(event) }));
    if (event.message?.text) item.append(el('p', { className: 'quote', text: event.message.text }));
    const tags = [];
    if (event.status === 'maybe') tags.push(el('span', { className: 'tag maybe', text: 'Maybe' }));
    if (event.status === 'dropped') tags.push(el('span', { className: 'tag dropped', text: 'Did not happen' }));
    if (event.list) tags.push(el('span', { className: 'tag', text: event.list === 'followers' ? 'Followers' : 'Following' }));
    // Most changes come from Chrome; only mark the ones this app found itself.
    if (event.source === 'app') tags.push(el('span', { className: 'tag', text: 'This app' }));
    item.append(el('p', { className: 'meta' }, tags));
    return item;
  }

  function renderFeed() {
    const history = state.history;
    const all = history?.events || [];
    const events = state.source === 'all' ? all : all.filter((event) => event.source === state.source);
    const feed = $('feed');
    const groups = [];
    for (const event of events) {
      const key = startOfDay(event.at);
      let group = groups.at(-1);
      if (!group || group.key !== key) {
        group = { key, label: dayLabel(event.at), list: el('ol') };
        groups.push(group);
      }
      group.list.append(eventItem(event));
    }
    feed.replaceChildren(...groups.map((group, index) => {
      const id = `day-${index}`;
      return el('section', { className: 'day', attrs: { 'aria-labelledby': id } }, [
        el('h3', { text: group.label, attrs: { id } }),
        group.list,
      ]);
    }));
    $('empty').hidden = events.length > 0 || !history;
    let count = '';
    if (history) {
      if (state.query) count = `${plural(events.length, 'change')} match "${state.query}".`;
      else if (history.total > events.length && state.source === 'all') count = `Showing the newest ${events.length.toLocaleString()} of ${plural(history.total, 'change')}.`;
      else count = `${plural(events.length, 'change')}.`;
    }
    $('count').textContent = count;
  }

  // --- Status lines and panels ---

  function renderStatus() {
    const history = state.history;
    if (!history) return;
    const chrome = $('status-chrome');
    const status = history.mirror.status;
    if (status) {
      chrome.textContent = `Chrome: ${status.text || status.state}${status.updatedAt ? ` (updated ${ago(status.updatedAt)})` : ''}`;
    } else if (history.mirror.extensionIds.length) {
      chrome.textContent = 'Chrome: connected. Waiting for the extension to send its first update.';
    } else {
      chrome.textContent = 'Chrome: mirror not connected.';
    }
    const app = $('status-app');
    app.hidden = !history.app.running;
    app.textContent = history.app.running ? `This app: ${history.app.statusText}` : '';
    app.dataset.tone = /^(Needs you|Paused)/.test(history.app.statusText) ? 'warn' : '';

    $('check-now').hidden = !history.app.running;
    const pause = $('pause');
    pause.hidden = !history.app.running;
    pause.textContent = history.app.paused ? 'Resume' : 'Pause';
    pause.setAttribute('aria-pressed', history.app.paused ? 'true' : 'false');

    $('watch-enabled').checked = history.settings.watchEnabled;
    $('open-at-login').checked = history.settings.openAtLogin;
    $('app-details').hidden = !history.app.running;

    const ids = history.mirror.extensionIds;
    const idInput = $('extension-id');
    if (document.activeElement !== idInput && ids.length) idInput.value = ids[0];
    $('mirror-state').textContent = ids.length
      ? `Chrome may connect from ${ids.length === 1 ? 'extension' : 'extensions'} ${ids.join(', ')}.`
      : 'Not connected.';
    $('mirror-disconnect').hidden = !ids.length;
  }

  function readSetting(settings, key) {
    return key.split('.').reduce((value, part) => (value == null ? undefined : value[part]), settings);
  }

  function renderApp() {
    const snapshot = state.snapshot;
    if (!snapshot) return;
    const meta = snapshot.meta;
    $('setup').hidden = Boolean(meta.setupDone);

    const people = $('people');
    people.replaceChildren(...snapshot.people.map((person) => {
      const counts = ['followers', 'following']
        .filter((list) => person.counts?.[list] != null)
        .map((list) => `${person.counts[list].toLocaleString()} ${list}`)
        .join(', ');
      const detail = person.status?.error?.text || counts || 'Not read yet';
      const who = el('span', { className: 'who', text: `@${person.username}${person.isOwner ? ' (you)' : ''}` }, [
        el('small', { text: detail }),
      ]);
      const row = el('li', {}, [who]);
      if (!person.isOwner) {
        const remove = el('button', {
          className: 'button quiet',
          text: 'Remove',
          attrs: { type: 'button', 'aria-label': `Stop watching @${person.username}` },
        });
        remove.addEventListener('click', async () => {
          await run('removePerson', { id: person.id }, `Stopped watching @${person.username}.`);
          $('add-username').focus();
        });
        row.append(remove);
      }
      return row;
    }));
    if (!snapshot.people.length) people.append(el('li', { text: 'Sign in to Instagram in the Instagram window, then start watching.' }));

    const directory = $('directory');
    directory.replaceChildren(...snapshot.directory.slice(0, 5_000).map((entry) => el('option', { attrs: { value: `@${entry.username}` } })));

    for (const input of document.querySelectorAll('[data-setting]')) {
      const value = readSetting(meta.settings, input.dataset.setting);
      if (input.type === 'checkbox') input.checked = value === true;
      else if (typeof value === 'string') input.value = value;
    }

    const learned = meta.queries?.PolarisDirectInboxQuery && meta.queries?.IGDThreadDetailQuery;
    $('queries').textContent = learned
      ? 'Unsent DMs: ready.'
      : 'Unsent DMs: open your DMs and one chat in the Instagram window once, so Watch learns how Instagram reads them.';
    const markSeen = $('mark-seen');
    markSeen.disabled = !meta.unseen;
    markSeen.textContent = meta.unseen ? `Mark ${plural(meta.unseen, 'change')} as seen` : 'Nothing new';
  }

  function render() {
    renderStatus();
    renderFeed();
    renderApp();
  }

  // --- Talking to the app ---

  async function refresh() {
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    try {
      const history = await api.getHistory({ query: state.query, limit: LIMIT });
      let snapshot = null;
      if (history.app.running) {
        const answer = await api.command('snapshot');
        if (answer?.ok) snapshot = answer.value;
      }
      state.history = history;
      state.snapshot = snapshot;
      render();
    } catch (error) {
      setNotice(`Could not read the Watch history: ${error?.message || error}`, 'error');
    } finally {
      refreshing = false;
      if (refreshAgain) {
        refreshAgain = false;
        void refresh();
      }
    }
  }

  async function run(name, args = {}, success = '') {
    let answer;
    try {
      answer = await api.command(name, args);
    } catch (error) {
      answer = { ok: false, error: error?.message || String(error) };
    }
    if (!answer?.ok) {
      setNotice(answer?.error || 'That did not work.', 'error');
      await refresh();
      return null;
    }
    if (success) setNotice(success);
    await refresh();
    return answer.value;
  }

  function settingPatch(input) {
    const value = input.type === 'checkbox' ? input.checked : input.value;
    const [first, second] = input.dataset.setting.split('.');
    return second ? { [first]: { [second]: value } } : { [first]: value };
  }

  function bind() {
    $('filters').addEventListener('submit', (event) => event.preventDefault());
    $('search').addEventListener('input', (event) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.query = event.target.value.trim();
        void refresh();
      }, 250);
    });
    $('source').addEventListener('change', (event) => {
      state.source = event.target.value;
      renderFeed();
    });
    $('check-now').addEventListener('click', () => run('checkNow', {}, 'Checking now.'));
    $('pause').addEventListener('click', () => {
      const paused = state.history?.app.paused;
      void run(paused ? 'resume' : 'pause', {}, paused ? 'Watch resumed.' : 'Watch paused.');
    });
    $('open-instagram').addEventListener('click', () => run('openInstagram'));
    $('watch-enabled').addEventListener('change', (event) => {
      const enabled = event.target.checked;
      void run('setWatchEnabled', { enabled }, enabled
        ? 'Watch is on. Sign in to Instagram in the Instagram window if it asks.'
        : 'Watch is off in this app.');
    });
    $('open-at-login').addEventListener('change', (event) => {
      const enabled = event.target.checked;
      void run('setOpenAtLogin', { enabled }, enabled ? 'Insta Toolbox will open when you sign in.' : 'Insta Toolbox will not open at sign-in.');
    });
    $('complete-setup').addEventListener('click', () => run('completeSetup', {}, 'Watching. The first reads take a few minutes.'));
    $('add-person').addEventListener('submit', async (event) => {
      event.preventDefault();
      const input = $('add-username');
      const username = input.value.trim().replace(/^@+/, '').toLowerCase();
      if (!username) return;
      const entry = state.snapshot?.directory.find((candidate) => candidate.username === username);
      if (!entry) {
        setNotice(`Pick @${username} from your followers or following. Your lists need one whole read first.`, 'error');
        return;
      }
      const added = await run('addPerson', { id: entry.id, username: entry.username }, `Watching @${entry.username}.`);
      if (added) input.value = '';
    });
    for (const input of document.querySelectorAll('[data-setting]')) {
      input.addEventListener('change', () => run('updateSettings', { patch: settingPatch(input) }, 'Saved.'));
    }
    $('mark-seen').addEventListener('click', () => run('markSeen', {}, 'Marked as seen.'));
    $('mirror-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const id = $('extension-id').value.trim().toLowerCase();
      await run('registerMirror', { extensionIds: [id] }, 'Connected. Turn on "Desktop mirror" in the extension\'s Watch settings.');
    });
    $('mirror-disconnect').addEventListener('click', () => run('unregisterMirror', {}, 'Chrome is disconnected.'));
  }

  if (!api) {
    setNotice('This page works inside the Insta Toolbox desktop app.', 'error');
    return;
  }
  bind();
  api.onHistoryChanged(() => { void refresh(); });
  setInterval(() => { void refresh(); }, 60_000);
  void refresh();
})();
