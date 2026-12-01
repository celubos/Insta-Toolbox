import { INTERVAL_CHOICES_MINUTES, MAX_WATCHED_FRIENDS, describeEvent } from './friend-watch.js';

const FEED_LIMIT = 60;
const SUGGESTION_LIMIT = 6;

function duration(ms) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function clock(at) {
  try { return new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }
  catch { return ''; }
}

function timeOfDay(at) {
  try { return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
  catch { return ''; }
}

export function ago(at, now = Date.now()) {
  if (!at) return '';
  const ms = Math.max(0, now - at);
  if (ms < 60_000) return 'just now';
  if (ms < 60 * 60_000) return `${Math.round(ms / 60_000)} min ago`;
  if (ms < 24 * 60 * 60_000) return `${Math.round(ms / (60 * 60_000))} h ago`;
  return clock(at);
}

function dayLabel(at, now) {
  const day = value => { const date = new Date(value); return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`; };
  if (day(at) === day(now)) return 'Today';
  if (day(at) === day(now - 24 * 60 * 60_000)) return 'Yesterday';
  try { return new Date(at).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }); }
  catch { return ''; }
}

const intervalLabel = minutes => (minutes < 60 ? `${minutes} minutes` : `${minutes / 60} hour${minutes === 60 ? '' : 's'}`);

export function statusLine(snapshot, now = Date.now()) {
  if (!snapshot?.available) return 'Open Instagram while signed in to use Friend Watch.';
  if (snapshot.running) return snapshot.progress || 'Checking…';
  const state = snapshot.state;
  const last = state.lastResult?.at ? `Last check ${ago(state.lastResult.at, now)}: ${state.lastResult.detail}` : 'Not checked yet.';
  if (!state.enabled) return `Automatic checks are off. ${last}`;
  const decision = snapshot.decision;
  if (decision?.reason === 'cooldown') return `Instagram asked for a pause. Next check in ${duration(decision.waitMs)}. ${last}`;
  if (decision?.due) return `A check is due and starts shortly. ${last}`;
  return `Next check in ${duration(state.nextRunAt - now)}. ${last}`;
}

const STYLE = `
.fw{display:grid;gap:12px;min-width:0}
.fw .card{margin:0}
.fw h2,.fw h3{margin:0}
.fw h2{font-size:17px}.fw h3{font-size:14px}
.fw-hero-top{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.fw-pill{flex:0 0 auto;display:inline-flex;align-items:center;gap:6px;min-height:24px;padding:2px 10px;border-radius:999px;font-size:11px;font-weight:750;border:1px solid var(--insta-toolbox-line);color:var(--insta-toolbox-text-muted)}
.fw-pill::before{content:"";width:8px;height:8px;border-radius:50%;background:currentColor;opacity:.55}
.fw-pill[data-state="on"]{color:var(--insta-toolbox-success);border-color:currentColor}
.fw-pill[data-state="on"]::before{opacity:1}
.fw-pill[data-state="busy"]{color:var(--insta-toolbox-accent);border-color:currentColor}
.fw-pill[data-state="busy"]::before{opacity:1;animation:fw-pulse 1s ease-in-out infinite}
@keyframes fw-pulse{50%{opacity:.25}}
.fw-status{margin:6px 0 0;color:var(--insta-toolbox-text-muted);font-size:12px;line-height:1.45;overflow-wrap:anywhere}
.fw-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.fw-actions .button{flex:1 1 120px}
.fw-settings{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:12px}
.fw-toggle{display:flex;align-items:center;gap:8px;min-height:44px;padding:6px 10px;border:1px solid var(--insta-toolbox-line);border-radius:9px;font-size:12px;font-weight:650}
.fw-toggle input{width:18px;height:18px;margin:0;accent-color:var(--insta-toolbox-accent)}
.fw-interval{display:grid;gap:4px;font-size:11px;color:var(--insta-toolbox-text-muted)}
.fw-interval select{min-height:44px}
.fw-settings .fw-toggle:first-child{grid-column:1/-1}
.fw-people,.fw-feed,.fw-suggest{list-style:none;margin:8px 0 0;padding:0}
.fw-person{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 8px;align-items:center;padding:9px 0;border-top:1px solid var(--insta-toolbox-line)}
.fw-person:first-child{border-top:0}
.fw-name{display:flex;align-items:center;gap:6px;min-width:0;font-weight:700;font-size:13px}
.fw-name a{color:inherit;text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fw-name a:hover,.fw-name a:focus-visible{text-decoration:underline}
.fw-tag{flex:0 0 auto;padding:1px 7px;border-radius:999px;background:color-mix(in srgb,var(--insta-toolbox-accent) 16%,transparent);color:var(--insta-toolbox-text);font-size:10px;font-weight:750}
.fw-counts{grid-column:1;color:var(--insta-toolbox-text-muted);font-size:11px;line-height:1.4}
.fw-person .button{grid-row:1/span 2;grid-column:2;min-height:44px;padding:4px 10px;font-size:12px}
.fw-add{margin-top:10px}
.fw-add label{display:block;margin-bottom:6px;color:var(--insta-toolbox-text-muted);font-size:12px}
.fw-add-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px}
.fw-add-row input{min-height:44px;min-width:0}
.fw-suggest{display:flex;flex-wrap:wrap;gap:6px}
.fw-suggest button{display:inline-flex;align-items:center;gap:6px;min-height:44px;padding:4px 10px;border:1px solid var(--insta-toolbox-line);border-radius:999px;background:transparent;color:inherit;font-size:12px;font-weight:650}
.fw-suggest button small{color:var(--insta-toolbox-text-muted);font-weight:500}
.fw-suggest button:hover{border-color:var(--insta-toolbox-accent)}
.fw-note{margin:8px 0 0;color:var(--insta-toolbox-text-muted);font-size:11px;line-height:1.45}
.fw-feed-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.fw-filters{display:flex;gap:4px}
.fw-filters button{min-height:44px;min-width:44px;padding:2px 12px;border:1px solid var(--insta-toolbox-line);border-radius:999px;background:transparent;color:var(--insta-toolbox-text-muted);font-size:11px;font-weight:700}
.fw-filters button[aria-pressed="true"]{background:var(--insta-toolbox-text);border-color:var(--insta-toolbox-text);color:var(--insta-toolbox-bg)}
.fw-day{padding:10px 0 2px;color:var(--insta-toolbox-text-muted);font-size:10px;font-weight:800;letter-spacing:.06em;text-transform:uppercase}
.fw-event{display:grid;grid-template-columns:22px minmax(0,1fr);gap:8px;align-items:start;padding:7px 6px;border-radius:8px;font-size:12px}
.fw-event.is-new{background:color-mix(in srgb,var(--insta-toolbox-accent) 11%,transparent)}
.fw-event a{color:inherit;font-weight:700;text-decoration:none}
.fw-event a:hover,.fw-event a:focus-visible{text-decoration:underline}
.fw-icon{display:grid;place-items:center;width:22px;height:22px;border-radius:50%;font-size:12px;font-weight:800;background:color-mix(in srgb,var(--insta-toolbox-success) 20%,transparent);color:var(--insta-toolbox-success)}
.fw-icon[data-kind="unfollow"]{background:color-mix(in srgb,var(--insta-toolbox-danger) 18%,transparent);color:var(--insta-toolbox-danger)}
.fw-icon[data-kind="rename"]{background:color-mix(in srgb,var(--insta-toolbox-text) 12%,transparent);color:var(--insta-toolbox-text)}
.fw-event small{display:block;margin-top:2px;color:var(--insta-toolbox-text-muted);font-size:11px}
.fw-new{color:var(--insta-toolbox-accent);font-weight:800}
.fw-empty{margin:10px 0 0;color:var(--insta-toolbox-text-muted);font-size:12px}
.fw-feed-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.fw-feed-actions .button{flex:1 1 120px;min-height:44px}
.fw details summary{min-height:44px;display:flex;align-items:center;font-weight:700;font-size:12px}
@container (max-width:340px){.fw-settings{grid-template-columns:1fr}}
@media (prefers-reduced-motion:reduce){.fw-pill[data-state="busy"]::before{animation:none}}
`;

export function mountFriendWatchPanel({
  container,
  document: doc = globalThis.document,
  watch,
  onStatus = () => {},
  onDownload = () => {},
  onUnseen = () => {},
  notificationPermission = () => 'unsupported',
  requestNotificationPermission = async () => 'unsupported',
  now = Date.now,
} = {}) {
  if (!container || !watch) throw new Error('friend-watch-panel-unavailable');
  const create = (tag, text, className) => {
    const node = doc.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const button = (text, className = 'button quiet') => { const node = create('button', text, className); node.type = 'button'; return node; };
  const role = (node, value) => { node.dataset.role = value; return node; };
  const profileLink = (username) => {
    const link = create('a', `@${username}`);
    link.href = `https://www.instagram.com/${username}/`;
    return link;
  };

  const root = create('section', null, 'fw');
  root.setAttribute('aria-labelledby', 'insta-toolbox-friend-watch-title');
  const style = create('style', STYLE);

  // Hero: what it is doing now, and the one button that matters.
  const hero = create('div', null, 'card fw-hero');
  const heroTop = create('div', null, 'fw-hero-top');
  const heroCopy = create('div');
  const title = create('h2', 'Friend Watch'); title.id = 'insta-toolbox-friend-watch-title';
  // The toolbox keeps exactly one live region; actions announce through onStatus.
  const status = role(create('p', '', 'fw-status'), 'friend-watch-status');
  heroCopy.append(title, status);
  const pill = role(create('span', 'Off', 'fw-pill'), 'friend-watch-pill');
  heroTop.append(heroCopy, pill);
  const actions = create('div', null, 'fw-actions');
  const startWatching = role(button('Start watching', 'button primary big'), 'friend-watch-start');
  const check = role(button('Check now', 'button'), 'friend-watch-check');
  const stop = role(button('Stop check', 'button danger'), 'friend-watch-stop'); stop.hidden = true;
  actions.append(startWatching, check, stop);
  const settings = create('div', null, 'fw-settings');
  const toggle = (text, dataRole) => {
    const label = create('label', null, 'fw-toggle');
    const input = create('input'); input.type = 'checkbox'; input.dataset.role = dataRole;
    label.append(input, doc.createTextNode(text));
    return { label, input };
  };
  const auto = toggle('Check automatically', 'friend-watch-enabled');
  const intervalField = create('label', null, 'fw-interval');
  intervalField.append(doc.createTextNode('Check every'));
  const interval = role(create('select'), 'friend-watch-interval');
  interval.id = 'insta-toolbox-friend-watch-interval';
  for (const minutes of INTERVAL_CHOICES_MINUTES) {
    const option = create('option', intervalLabel(minutes)); option.value = String(minutes); interval.append(option);
  }
  intervalField.append(interval);
  const notify = toggle('Desktop alerts', 'friend-watch-notify');
  settings.append(auto.label, intervalField, notify.label);
  hero.append(heroTop, actions, settings);

  // People: you first, then friends, each with what the last read found.
  const peopleCard = create('div', null, 'card');
  const peopleTitle = create('h3', 'Watching');
  const people = role(create('ul', null, 'fw-people'), 'friend-watch-list');
  const add = create('div', null, 'fw-add');
  const addLabel = create('label', 'Add a friend');
  const addRow = create('div', null, 'fw-add-row');
  const addInput = role(create('input'), 'friend-watch-add-input');
  addInput.type = 'text'; addInput.autocomplete = 'off'; addInput.spellcheck = false;
  addInput.placeholder = 'Search your followers and following';
  addInput.id = 'insta-toolbox-friend-watch-add'; addLabel.htmlFor = addInput.id;
  const addButton = role(button('Add'), 'friend-watch-add');
  addRow.append(addInput, addButton);
  const suggestions = role(create('ul', null, 'fw-suggest'), 'friend-watch-suggestions');
  const addNote = create('p', `Watch up to ${MAX_WATCHED_FRIENDS} people from your Followers or Following and see who they follow and who follows them.`, 'fw-note');
  add.append(addLabel, addRow, suggestions, addNote);
  peopleCard.append(peopleTitle, people, add);

  // Changes feed.
  const feedCard = create('div', null, 'card');
  const feedHead = create('div', null, 'fw-feed-head');
  const feedTitle = create('h3', 'Changes');
  const filters = create('div', null, 'fw-filters');
  filters.setAttribute('role', 'group');
  filters.setAttribute('aria-label', 'Show changes');
  const filterButtons = new Map();
  for (const [value, text] of [['all', 'All'], ['you', 'You'], ['friends', 'Friends']]) {
    const chip = button(text, ''); chip.dataset.filter = value;
    filterButtons.set(value, chip); filters.append(chip);
  }
  feedHead.append(feedTitle, filters);
  const empty = create('p', 'No changes yet. The first check saves a starting point; follows and unfollows show up here after that.', 'fw-empty');
  const feed = role(create('ul', null, 'fw-feed'), 'friend-watch-feed');
  const feedActions = create('div', null, 'fw-feed-actions');
  const seen = role(button('Mark all seen'), 'friend-watch-seen');
  const download = role(button('Download changes'), 'friend-watch-download');
  feedActions.append(seen, download);
  feedCard.append(feedHead, empty, feed, feedActions);

  const station = create('details', null, 'card');
  station.append(create('summary', 'Run it 24/7 for free'));
  for (const text of [
    'Friend Watch is your own browser acting as the server, so your Instagram sign-in never leaves your devices.',
    'Use any computer that stays on: a desktop, an old laptop with its lid open and sleep turned off, or a mini PC.',
    'Keep one Instagram tab open with this toolbox installed. Only one tab runs checks; the others wait.',
    'In Chrome, open Settings, Performance and add instagram.com to "Always keep these sites active" so the tab is not put to sleep.',
    'If the computer sleeps, the next check runs as soon as the tab wakes up. Rate-limit pauses from Instagram are always respected.',
  ]) station.append(create('p', text, 'fw-note'));
  const privacy = create('p', 'Checks read Instagram\'s live lists in this browser while an Instagram tab is open; nothing leaves this device. Unfollows are confirmed by a second read before they are shown.', 'fw-note');

  root.append(style, hero, peopleCard, feedCard, station, privacy);
  container.replaceChildren(root);

  let filter = 'all';
  let highlighted = new Set();
  let visible = false;
  let lastUnseen = -1;

  const act = async (operation, success) => {
    try { await operation(); if (success) onStatus(success); }
    catch (error) { onStatus(String(error?.message || 'Friend Watch could not do that.')); }
  };

  function countsLine(state, subjectId) {
    const part = (list) => {
      const entry = state.stats?.[`${subjectId}:${list}`];
      if (!entry) return null;
      return `${entry.whole ? '' : 'at least '}${entry.count.toLocaleString()} ${list}`;
    };
    const lines = [part('followers'), part('following')].filter(Boolean);
    if (!lines.length) return 'Not read yet';
    const at = Math.max(...['followers', 'following'].map(list => state.stats?.[`${subjectId}:${list}`]?.at || 0));
    const hidden = ['followers', 'following'].some(list => /withheld/.test(state.stats?.[`${subjectId}:${list}`]?.reason || ''));
    return `${lines.join(' · ')}${at ? ` · ${ago(at, now())}` : ''}${hidden ? ' · Instagram hides some accounts' : ''}`;
  }

  function renderPeople(snapshot) {
    const state = snapshot.state;
    const rows = [];
    if (state?.owner) {
      const row = create('li', null, 'fw-person');
      const nameLine = create('div', null, 'fw-name');
      nameLine.append(profileLink(state.owner.username), create('span', 'You', 'fw-tag'));
      row.append(nameLine, create('div', countsLine(state, state.owner.id), 'fw-counts'));
      rows.push(row);
    }
    for (const entry of state?.watch || []) {
      const row = create('li', null, 'fw-person');
      const nameLine = create('div', null, 'fw-name');
      nameLine.append(profileLink(entry.username));
      const remove = button('Remove');
      remove.setAttribute('aria-label', `Stop watching @${entry.username}`);
      remove.disabled = snapshot.running;
      remove.addEventListener('click', () => act(() => watch.removeWatch(entry.instagramId), `Stopped watching @${entry.username}.`));
      row.append(nameLine, remove, create('div', countsLine(state, entry.instagramId), 'fw-counts'));
      rows.push(row);
    }
    if (!rows.length) {
      const row = create('li', null, 'fw-person');
      row.append(create('div', 'Your own account is always watched. Start watching to read your lists.', 'fw-counts'));
      rows.push(row);
    }
    people.replaceChildren(...rows);
  }

  function renderSuggestions(snapshot) {
    const state = snapshot.state;
    const full = !state || state.watch.length >= MAX_WATCHED_FRIENDS;
    const list = full || !snapshot.available ? [] : watch.suggestions?.(addInput.value, SUGGESTION_LIMIT) || [];
    suggestions.replaceChildren(...list.map((entry) => {
      const item = create('li');
      const chip = button('', '');
      chip.append(doc.createTextNode(`@${entry.username}`),
        create('small', entry.follower && entry.following ? 'mutual' : entry.follower ? 'follows you' : 'you follow'));
      chip.setAttribute('aria-label', `Watch @${entry.username}`);
      chip.disabled = snapshot.running;
      chip.addEventListener('click', () => addFriend(entry.username));
      item.append(chip);
      return item;
    }));
    suggestions.hidden = list.length === 0;
  }

  function eventRow(event, ownerId) {
    const row = create('li', null, `fw-event${highlighted.has(event.id) || !event.seen ? ' is-new' : ''}`);
    const icon = create('span', event.kind === 'follow' ? '+' : event.kind === 'unfollow' ? '−' : '↻', 'fw-icon');
    icon.dataset.kind = event.kind;
    icon.setAttribute('aria-hidden', 'true');
    const body = create('div');
    const line = create('span');
    if (!event.seen) line.append(create('strong', 'New · ', 'fw-new'));
    const who = (party, self, capital) => (party.id && party.id === ownerId
      ? doc.createTextNode(capital ? 'You' : 'you')
      : party.username ? profileLink(party.username) : doc.createTextNode('an account'));
    if (event.kind === 'rename') {
      line.append(event.from.username ? profileLink(event.from.username) : doc.createTextNode('an account'),
        doc.createTextNode(' is now '), event.to.username ? profileLink(event.to.username) : doc.createTextNode('an account'));
    } else {
      const self = event.from.id === ownerId;
      const verb = event.kind === 'follow' ? ' followed ' : self ? ' no longer follow ' : ' no longer follows ';
      line.append(who(event.from, true, true), doc.createTextNode(verb), who(event.to, false, false));
    }
    const meta = [event.note, timeOfDay(event.at)].filter(Boolean).join(' · ');
    body.append(line, create('small', meta));
    if (event.kind === 'unfollow') row.title = 'Missing on two whole reads in a row. The account may also have been deactivated, restricted, or blocked.';
    row.append(icon, body);
    return row;
  }

  function renderFeed(snapshot) {
    const state = snapshot.state;
    const ownerId = state?.owner?.id || '';
    const events = [...(state?.events || [])].reverse()
      .filter(event => filter === 'all' || (filter === 'you' ? event.scope === 'you' : event.scope !== 'you'))
      .slice(0, FEED_LIMIT);
    const rows = [];
    let lastDay = '';
    for (const event of events) {
      const label = dayLabel(event.at, now());
      if (label !== lastDay) { rows.push(create('li', label, 'fw-day')); lastDay = label; }
      rows.push(eventRow(event, ownerId));
    }
    feed.replaceChildren(...rows);
    empty.hidden = events.length > 0;
    if (!events.length && (state?.events || []).length) empty.textContent = 'No changes match this filter.';
    else empty.textContent = 'No changes yet. The first check saves a starting point; follows and unfollows show up here after that.';
    for (const [value, chip] of filterButtons) chip.setAttribute('aria-pressed', String(value === filter));
  }

  function render(snapshot = watch.snapshot()) {
    const state = snapshot.state;
    status.textContent = statusLine(snapshot, now());
    const disabled = !snapshot.available;
    for (const control of [auto.input, interval, notify.input, addInput, addButton, check, seen, download, startWatching]) control.disabled = disabled;
    pill.textContent = snapshot.running ? 'Checking' : state?.enabled ? 'On' : 'Off';
    pill.dataset.state = snapshot.running ? 'busy' : state?.enabled ? 'on' : 'off';
    check.hidden = snapshot.running; stop.hidden = !snapshot.running;
    startWatching.hidden = snapshot.running || !snapshot.available || state?.enabled === true;
    check.className = startWatching.hidden ? 'button primary big' : 'button quiet';
    check.textContent = state?.lastRunAt || state?.enabled ? 'Check now' : 'Check once';
    // While it is off, Start watching is the one way to turn it on; the
    // switch appears once it is on, to turn it off again.
    auto.label.hidden = !state?.enabled;
    if (state) {
      auto.input.checked = state.enabled;
      interval.value = String(state.intervalMinutes);
      notify.input.checked = state.notify && notificationPermission() === 'granted';
      addButton.disabled = disabled || snapshot.running || state.watch.length >= MAX_WATCHED_FRIENDS;
      addInput.disabled = disabled || state.watch.length >= MAX_WATCHED_FRIENDS;
      addLabel.textContent = state.watch.length >= MAX_WATCHED_FRIENDS ? `Watching the maximum of ${MAX_WATCHED_FRIENDS} friends` : 'Add a friend';
    }
    renderPeople(snapshot);
    renderSuggestions(snapshot);
    renderFeed(snapshot);
    seen.disabled = disabled || snapshot.unseen === 0;
    if (snapshot.unseen !== lastUnseen) { lastUnseen = snapshot.unseen; try { onUnseen(snapshot.unseen); } catch { /* badge only */ } }
    if (visible && snapshot.unseen > 0 && !snapshot.running) markVisibleSeen(snapshot);
  }

  // Changes count as seen once the tab shows them; they stay highlighted
  // until the tab is left so nothing disappears while it is being read.
  function markVisibleSeen(snapshot) {
    for (const event of snapshot.state?.events || []) if (!event.seen) highlighted.add(event.id);
    void watch.markSeen().catch(() => {});
  }

  async function addFriend(raw) {
    const handle = String(raw || '').trim().replace(/^@/, '').toLowerCase();
    if (!handle) { onStatus('Type a username or pick someone below.'); return; }
    await act(async () => {
      onStatus(`Adding @${handle}…`);
      await watch.addWatch(handle);
      addInput.value = '';
      render();
      onStatus(watch.snapshot().state?.enabled
        ? `Watching @${handle}. Their first check saves a starting point; changes show up after that.`
        : `Watching @${handle}. Turn on Check automatically to get alerts.`);
    });
  }

  auto.input.addEventListener('change', () => act(() => watch.setEnabled(auto.input.checked),
    auto.input.checked ? 'Friend Watch is on and checks while Instagram is open.' : 'Automatic Friend Watch checks are off.'));
  interval.addEventListener('change', () => act(() => watch.setInterval(Number(interval.value)),
    `Friend Watch checks every ${intervalLabel(Number(interval.value))}.`));
  notify.input.addEventListener('change', () => act(async () => {
    if (notify.input.checked && notificationPermission() !== 'granted') {
      const result = await requestNotificationPermission();
      if (result !== 'granted') {
        notify.input.checked = false;
        throw new Error('Notifications are blocked for instagram.com. Allow them in the browser site settings, then try again.');
      }
    }
    await watch.setNotify(notify.input.checked);
  }));
  addButton.addEventListener('click', () => addFriend(addInput.value));
  addInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); void addFriend(addInput.value); } });
  addInput.addEventListener('input', () => renderSuggestions(watch.snapshot()));
  const runCheck = async () => {
    const result = await watch.checkNow();
    if (!result?.ran) {
      const reasons = { busy: 'Another toolbox task is running. Try again when it finishes.', cooldown: 'Instagram asked for a pause; Friend Watch will try again after it.',
        locked: 'Another Instagram tab is already running Friend Watch.', running: 'A check is already running.',
        'account-unverified': 'Open Instagram while signed in first.' };
      throw new Error(reasons[result?.reason] || 'Friend Watch did not start.');
    }
    const found = result.events?.length || 0;
    onStatus(result.status === 'complete'
      ? found ? `${found} change${found === 1 ? '' : 's'} found.` : 'Checked. No changes since the last check.'
      : watch.snapshot().state?.lastResult?.detail || 'Friend Watch stopped.');
  };
  check.addEventListener('click', () => act(runCheck));
  startWatching.addEventListener('click', () => act(async () => {
    await watch.setEnabled(true);
    onStatus('Friend Watch is on. The first check is reading your lists now.');
  }));
  stop.addEventListener('click', () => { watch.stop(); onStatus('Stopping Friend Watch. Lists finished before Stop are kept; the rest wait for the next check.'); });
  seen.addEventListener('click', () => act(() => watch.markSeen()));
  download.addEventListener('click', () => act(() => onDownload(watch.snapshot())));
  for (const [value, chip] of filterButtons) chip.addEventListener('click', () => { filter = value; renderFeed(watch.snapshot()); });

  const unsubscribe = watch.subscribe(render);
  render();
  const refresh = setInterval(() => render(), 30_000);
  return Object.freeze({
    render,
    shown() { visible = true; render(); },
    hidden() { visible = false; highlighted = new Set(); render(); },
    dispose() { unsubscribe(); clearInterval(refresh); },
  });
}
