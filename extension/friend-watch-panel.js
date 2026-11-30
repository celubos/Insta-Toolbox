import { INTERVAL_CHOICES_HOURS, MAX_WATCHED_FRIENDS, describeEvent } from './friend-watch.js';

const FEED_LIMIT = 50;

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

export function statusLine(snapshot, now = Date.now()) {
  if (!snapshot?.available) return 'Open Instagram while signed in to use Friend Watch.';
  if (snapshot.running) return snapshot.progress || 'Checking…';
  const state = snapshot.state;
  const last = state.lastResult?.at ? `Last check ${clock(state.lastResult.at)}: ${state.lastResult.detail}` : 'Not checked yet.';
  if (!state.enabled) return `Automatic checks are off. ${last}`;
  const decision = snapshot.decision;
  if (decision?.reason === 'cooldown') return `Instagram asked for a pause. Next check in ${duration(decision.waitMs)}. ${last}`;
  if (decision?.due) return `A check is due and starts shortly. ${last}`;
  return `Next check in ${duration(state.nextRunAt - now)}. ${last}`;
}

export function mountFriendWatchPanel({
  container,
  document: doc = globalThis.document,
  watch,
  onStatus = () => {},
  onDownload = () => {},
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
  const checkbox = (text) => {
    const label = create('label', null, 'check');
    const input = create('input'); input.type = 'checkbox';
    label.append(input, doc.createTextNode(` ${text}`));
    return { label, input };
  };

  const lead = create('p', `Get notified when people follow or unfollow you, or when up to ${MAX_WATCHED_FRIENDS} friends you choose follow or unfollow someone. Checks run in this browser while an Instagram tab is open; nothing leaves this device.`, 'lead');
  // The toolbox keeps exactly one live region; actions announce through onStatus.
  const status = create('p', '', 'setting-note'); status.dataset.role = 'friend-watch-status';
  const auto = checkbox('Check automatically');
  auto.input.dataset.role = 'friend-watch-enabled';
  const intervalField = create('div', null, 'field');
  const intervalLabel = create('label', 'Check every');
  const interval = create('select'); interval.dataset.role = 'friend-watch-interval';
  interval.id = 'insta-toolbox-friend-watch-interval'; intervalLabel.htmlFor = interval.id;
  for (const hours of INTERVAL_CHOICES_HOURS) {
    const option = create('option', `${hours} hours`); option.value = String(hours); interval.append(option);
  }
  intervalField.append(intervalLabel, interval);
  const notify = checkbox('Desktop notifications');
  notify.input.dataset.role = 'friend-watch-notify';

  const watchTitle = create('strong', 'Watched friends');
  const watchNote = create('p', 'Your own account is always watched. Friends must be in your Followers or Following.', 'setting-note');
  const watchList = create('ul', null, 'list'); watchList.dataset.role = 'friend-watch-list';
  const addField = create('div', null, 'field');
  const addLabel = create('label', 'Add a friend');
  const addInput = create('input'); addInput.type = 'text'; addInput.autocomplete = 'off'; addInput.spellcheck = false;
  addInput.placeholder = 'username'; addInput.id = 'insta-toolbox-friend-watch-add'; addLabel.htmlFor = addInput.id;
  addInput.dataset.role = 'friend-watch-add-input';
  const add = button('Add'); add.dataset.role = 'friend-watch-add';
  addField.append(addLabel, addInput, add);

  const toolbar = create('div', null, 'toolbar');
  const check = button('Check now', 'button'); check.dataset.role = 'friend-watch-check';
  const stop = button('Stop Friend Watch'); stop.dataset.role = 'friend-watch-stop'; stop.hidden = true;
  const seen = button('Mark all seen'); seen.dataset.role = 'friend-watch-seen';
  const download = button('Download changes'); download.dataset.role = 'friend-watch-download';
  toolbar.append(check, stop, seen, download);

  const feedTitle = create('strong', 'Recent changes');
  const feed = create('ul', null, 'list'); feed.dataset.role = 'friend-watch-feed';
  const empty = create('p', 'No changes recorded yet. The first check only saves a starting point.', 'setting-note');

  const station = create('details', null, 'settings-inline');
  station.append(create('summary', 'Run it 24/7 for free'));
  for (const text of [
    'Friend Watch is your own browser acting as the server, so your Instagram sign-in never leaves your devices.',
    'Use any computer that stays on: a desktop, an old laptop with its lid open and sleep turned off, or a mini PC.',
    'Keep one Instagram tab open with this toolbox installed. Only one tab runs checks; the others wait.',
    'In Chrome, open Settings, Performance and add instagram.com to "Always keep these sites active" so the tab is not put to sleep.',
    'If the computer sleeps, the next check runs as soon as the tab wakes up. Rate-limit pauses from Instagram are always respected.',
  ]) station.append(create('p', text, 'setting-note'));

  container.replaceChildren(lead, status, auto.label, intervalField, notify.label, watchTitle, watchNote,
    watchList, addField, toolbar, feedTitle, empty, feed, station);

  const act = async (operation, success) => {
    try { await operation(); if (success) onStatus(success); }
    catch (error) { onStatus(String(error?.message || 'Friend Watch could not do that.')); }
  };

  function render(snapshot = watch.snapshot()) {
    const state = snapshot.state;
    status.textContent = statusLine(snapshot, now());
    const disabled = !snapshot.available;
    for (const control of [auto.input, interval, notify.input, addInput, add, check, seen, download]) control.disabled = disabled;
    check.hidden = snapshot.running; stop.hidden = !snapshot.running;
    if (!state) { watchList.replaceChildren(); feed.replaceChildren(); empty.hidden = false; return; }
    auto.input.checked = state.enabled;
    interval.value = String(state.intervalHours);
    notify.input.checked = state.notify && notificationPermission() === 'granted';
    add.disabled = disabled || snapshot.running || state.watch.length >= MAX_WATCHED_FRIENDS;
    watchList.replaceChildren(...state.watch.map((entry) => {
      const row = create('li');
      const remove = button('Remove'); remove.setAttribute('aria-label', `Stop watching @${entry.username}`);
      remove.disabled = snapshot.running;
      remove.addEventListener('click', () => act(() => watch.removeWatch(entry.instagramId), `Stopped watching @${entry.username}.`));
      row.append(create('span', `@${entry.username}`), doc.createTextNode(' '), remove);
      return row;
    }));
    const events = [...state.events].reverse().slice(0, FEED_LIMIT);
    empty.hidden = events.length > 0;
    feed.replaceChildren(...events.map((event) => {
      const row = create('li');
      if (!event.seen) row.append(create('strong', 'New · '));
      row.append(doc.createTextNode(`${describeEvent(event, state.owner?.id)} · ${clock(event.at)}`));
      if (event.kind === 'unfollow') row.title = 'Missing on two checks in a row. The account may also have been deactivated, restricted, or blocked.';
      return row;
    }));
    seen.disabled = disabled || snapshot.unseen === 0;
  }

  auto.input.addEventListener('change', () => act(() => watch.setEnabled(auto.input.checked),
    auto.input.checked ? 'Friend Watch will check automatically while Instagram is open.' : 'Automatic Friend Watch checks are off.'));
  interval.addEventListener('change', () => act(() => watch.setInterval(Number(interval.value))));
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
  add.addEventListener('click', () => act(async () => {
    const handle = addInput.value.trim().replace(/^@/, '');
    if (handle) onStatus(`Adding @${handle}…`);
    await watch.addWatch(addInput.value);
    addInput.value = '';
    onStatus(watch.snapshot().state?.enabled
      ? `Watching @${handle}. Friend Watch checks automatically; the first check saves a starting point.`
      : `Watching @${handle}. Turn on Check automatically to get notified.`);
  }));
  addInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); add.click(); } });
  check.addEventListener('click', () => act(async () => {
    const result = await watch.checkNow();
    if (!result?.ran) {
      const reasons = { busy: 'Another toolbox task is running. Try again when it finishes.', cooldown: 'Instagram asked for a pause; Friend Watch will try again after it.',
        locked: 'Another Instagram tab is already running Friend Watch.', 'account-unverified': 'Open Instagram while signed in first.' };
      throw new Error(reasons[result?.reason] || 'Friend Watch did not start.');
    }
  }));
  stop.addEventListener('click', () => { watch.stop(); onStatus('Stopping Friend Watch. Lists finished before Stop are kept; the rest wait for the next check.'); });
  seen.addEventListener('click', () => act(() => watch.markSeen()));
  download.addEventListener('click', () => act(() => onDownload(watch.snapshot())));

  const unsubscribe = watch.subscribe(render);
  render();
  const refresh = setInterval(() => render(), 60_000);
  return Object.freeze({ render, dispose() { unsubscribe(); clearInterval(refresh); } });
}
