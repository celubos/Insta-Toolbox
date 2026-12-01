import { PRESENCE_ACTION_LABELS, PRESENCE_PACES, normalizePresenceSessionOptions } from './presence-session.js';
import { createPresenceActivityLog } from './presence-activity-log.js';

const ACTIONS = Object.freeze([
  ['viewStories', 'View stories'],
  ['reactStories', 'Like stories'],
  ['likePosts', 'Like posts'],
  ['followPeople', 'Follow on Explore'],
  ['acceptRequests', 'Accept incoming requests'],
]);

// What each activity's counter says on the Live Like Me dashboard.
const COUNTER_LABELS = Object.freeze({
  viewStories: 'Stories viewed',
  reactStories: 'Stories liked',
  likePosts: 'Posts liked',
  followPeople: 'Follows',
  acceptRequests: 'Requests accepted',
});
const PACE_HINTS = Object.freeze({ normal: '2–5 s apart', relaxed: '6–15 s apart', slow: '15–45 s apart' });

const clean = (value) => String(value ?? '').trim();
const remaining = (ms) => {
  const minutes = Math.max(0, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
};
const durationLabelFor = minutes => minutes % 60 === 0
  ? `${minutes / 60} hour${minutes === 60 ? '' : 's'}` : `${minutes} minutes`;

export function mountPresenceSessionPanel({
  container,
  session,
  inspectAccount,
  confirmAction,
  readPreferences = () => null,
  writePreferences = () => {},
  readLog = () => null,
  writeLog = () => {},
  createHistoryStore = null,
  onAccountReady = () => {},
  busy = () => false,
  onStatus = () => {},
  document = globalThis.document,
  window = globalThis.window,
  now = Date.now,
} = {}) {
  if (!container || !document?.createElement || typeof session?.createReview !== 'function'
    || typeof session?.start !== 'function' || typeof session?.snapshot !== 'function'
    || typeof inspectAccount !== 'function' || typeof confirmAction !== 'function'
    || typeof readPreferences !== 'function' || typeof writePreferences !== 'function'
    || typeof readLog !== 'function' || typeof writeLog !== 'function'
    || (createHistoryStore !== null && typeof createHistoryStore !== 'function')
    || typeof onAccountReady !== 'function' || typeof busy !== 'function' || typeof onStatus !== 'function' || typeof now !== 'function') {
    throw new Error('presence-panel-adapter-required');
  }

  const create = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const root = create('section', null, 'presence-session');
  root.setAttribute('aria-labelledby', 'insta-toolbox-presence-title');
  const style = create('style', `
    .presence-session{display:grid;gap:16px;min-width:0;color:var(--insta-toolbox-text);font:inherit}
    .presence-session h2,.presence-session p{margin:0;overflow-wrap:anywhere}
    .presence-session h2{font-size:18px;line-height:1.35}
    .presence-session .presence-options{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
    .presence-session .presence-option{display:flex;align-items:center;gap:10px;min-width:0;min-height:44px;padding:8px 10px;border:1px solid var(--insta-toolbox-line);border-radius:10px;background:var(--insta-toolbox-bg-sunken)}
    .presence-session .presence-option:last-child:nth-child(odd){grid-column:1/-1}
    .presence-session .presence-option input{flex:0 0 auto;width:18px;height:18px;accent-color:var(--insta-toolbox-accent)}
    .presence-session .presence-limit{display:grid;gap:6px;max-width:180px}
    .presence-session .presence-run-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
    .presence-session .presence-limit{max-width:none}
    .presence-session .presence-limit input,.presence-session .presence-limit select{box-sizing:border-box;width:100%;min-height:44px;font:inherit;color:inherit;background:var(--insta-toolbox-bg-sunken);border:1px solid var(--insta-toolbox-line);border-radius:8px;padding:8px 34px 8px 10px}
    .presence-session .presence-live-options{display:grid;grid-column:1/-1;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;padding:12px;border:1px solid var(--insta-toolbox-line);border-radius:10px;background:var(--insta-toolbox-bg-sunken)}
    .presence-session .presence-controls{display:flex;flex-wrap:wrap;gap:8px}
    .presence-session .presence-controls .button{flex:1 1 132px;white-space:normal}
    .presence-session .presence-status{display:grid;gap:5px;padding:12px;border-left:3px solid var(--insta-toolbox-accent);background:var(--insta-toolbox-bg-sunken);border-radius:0 8px 8px 0}
    .presence-session .presence-status strong,.presence-session .presence-status span{overflow-wrap:anywhere}
    .presence-session .presence-status span{font-size:12px;line-height:1.5;color:var(--insta-toolbox-muted,var(--insta-toolbox-text))}
    .presence-session .presence-results{list-style:none;display:grid;gap:8px;margin:0;padding:0}
    .presence-session .presence-results li{display:grid;gap:2px;min-width:0;padding-top:8px;border-top:1px solid var(--insta-toolbox-line);overflow-wrap:anywhere}
    .presence-session .presence-results small{color:var(--insta-toolbox-muted,var(--insta-toolbox-text));line-height:1.45}
    .presence-session .presence-log{border-top:1px solid var(--insta-toolbox-line);padding-top:4px}
    .presence-session .presence-log>summary{min-height:44px;display:flex;align-items:center;cursor:pointer;font-weight:700;-webkit-text-fill-color:currentColor}
    .presence-session .presence-log-body{display:grid;gap:12px;padding-top:8px}
    .presence-session .presence-log-empty{font-size:12px;color:var(--insta-toolbox-muted,var(--insta-toolbox-text))}
    .presence-session .presence-hero{display:grid;gap:4px}
    .presence-session .presence-hero p{color:var(--insta-toolbox-text-muted,#687068);font-size:12px;line-height:1.45}
    .presence-session .presence-modes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px;padding:4px;border:1px solid var(--insta-toolbox-line);border-radius:12px;background:var(--insta-toolbox-bg-sunken)}
    .presence-session .presence-modes button{min-height:44px;border:0;border-radius:9px;background:transparent;color:var(--insta-toolbox-text-muted,#687068);font:inherit;font-size:13px;font-weight:750}
    .presence-session .presence-modes button[aria-checked="true"]{background:var(--insta-toolbox-bg-raised,#fff);color:var(--insta-toolbox-text);box-shadow:0 1px 3px color-mix(in srgb,var(--insta-toolbox-text) 22%,transparent)}
    .presence-session .presence-modes button:disabled{opacity:.55}
    .presence-session .presence-option:has(input:checked){border-color:var(--insta-toolbox-accent);background:color-mix(in srgb,var(--insta-toolbox-accent) 12%,var(--insta-toolbox-bg-sunken))}
    .presence-session .presence-section-label{font-size:11px;font-weight:800;letter-spacing:.05em;text-transform:uppercase;color:var(--insta-toolbox-text-muted,#687068)}
    .presence-session .presence-dashboard{display:grid;gap:10px;padding:12px;border:1px solid var(--insta-toolbox-line);border-radius:12px;background:var(--insta-toolbox-bg-sunken)}
    .presence-session .presence-clock{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--insta-toolbox-text-muted,#687068)}
    .presence-session .presence-clock strong{color:var(--insta-toolbox-text);font-size:13px}
    .presence-session .presence-bar{height:6px;border-radius:999px;background:color-mix(in srgb,var(--insta-toolbox-text) 12%,transparent);overflow:hidden}
    .presence-session .presence-bar span{display:block;height:100%;width:0;border-radius:inherit;background:var(--insta-toolbox-accent);transition:width .6s ease}
    .presence-session .presence-counters{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:6px}
    .presence-session .presence-counter{display:grid;gap:2px;padding:8px;border-radius:9px;background:var(--insta-toolbox-bg-raised,#fff)}
    .presence-session .presence-counter strong{font-size:20px;line-height:1.1}
    .presence-session .presence-counter span{font-size:11px;color:var(--insta-toolbox-text-muted,#687068)}
    .presence-session [hidden]{display:none!important}
    .presence-session :focus-visible{outline:2px solid var(--insta-toolbox-accent,Highlight);outline-offset:2px}
    @container (max-width:340px){.presence-session .presence-options,.presence-session .presence-run-grid,.presence-session .presence-live-options{grid-template-columns:1fr}.presence-session .presence-option:last-child:nth-child(odd){grid-column:auto}}
    @media(max-width:600px){.presence-session .presence-options,.presence-session .presence-run-grid,.presence-session .presence-live-options{grid-template-columns:1fr}.presence-session .presence-option:last-child:nth-child(odd){grid-column:auto}}
    @media(forced-colors:active){.presence-session .presence-option,.presence-session .presence-limit input,.presence-session .presence-limit select,.presence-session .presence-status{border:1px solid CanvasText}.presence-session .presence-log>summary{color:LinkText;-webkit-text-fill-color:LinkText}.presence-session :focus-visible{outline-color:Highlight}}
  `);
  const hero = create('header', null, 'presence-hero');
  const heading = create('h2', 'Live Like Me');
  heading.id = 'insta-toolbox-presence-title';
  const intro = create('p', 'Pick what to do and for how long. Live Like Me keeps browsing at a natural pace in this tab until the time is up.', 'lead');
  hero.append(heading, intro);
  // Run style: Live Like Me first; a quick fixed-size session second. The
  // select stays the single source of truth for the choice.
  const modeSwitch = create('div', null, 'presence-modes');
  modeSwitch.setAttribute('role', 'radiogroup');
  modeSwitch.setAttribute('aria-label', 'Run style');
  const modeButtons = new Map();
  for (const [value, label] of [['live', 'Live Like Me'], ['session', 'Quick session']]) {
    const choice = create('button', label);
    choice.type = 'button';
    choice.setAttribute('role', 'radio');
    choice.setAttribute('data-presence-mode-choice', value);
    modeButtons.set(value, choice);
    modeSwitch.append(choice);
  }
  const modeLabel = create('label', 'Run style', 'presence-limit');
  const mode = create('select');
  mode.setAttribute('data-presence-mode', '');
  const liveOption = create('option', 'Live Like Me');
  liveOption.value = 'live';
  const sessionOption = create('option', 'Quick session');
  sessionOption.value = 'session';
  mode.append(liveOption, sessionOption);
  modeLabel.append(mode);
  modeLabel.hidden = true;
  const modeHelp = create('p', '', 'lead');
  modeHelp.setAttribute('data-presence-mode-help', '');
  const activitiesLabel = create('p', 'What to do', 'presence-section-label');
  const options = create('div', null, 'presence-options');
  const controls = new Map();
  for (const [key, label] of ACTIONS) {
    const wrapper = create('label', null, 'presence-option');
    const input = create('input');
    input.type = 'checkbox';
    input.setAttribute('data-presence-action', key);
    wrapper.append(input, document.createTextNode(label));
    controls.set(key, input);
    options.append(wrapper);
  }
  const runGrid = create('div', null, 'presence-run-grid');
  const limitLabel = create('label', 'Actions this session', 'presence-limit');
  const limit = create('input');
  limit.type = 'number';
  limit.min = '1';
  limit.max = '50';
  limit.step = '1';
  limit.inputMode = 'numeric';
  limit.setAttribute('data-presence-limit', '');
  limitLabel.append(limit);
  const liveOptions = create('div', null, 'presence-live-options');
  const durationLabel = create('label', 'Run for', 'presence-limit');
  const duration = create('select');
  for (const value of [30, 60, 120, 240, 480, 720]) {
    const option = create('option', durationLabelFor(value)); option.value = String(value); duration.append(option);
  }
  durationLabel.append(duration);
  const paceLabel = create('label', 'Pace', 'presence-limit');
  const pace = create('select');
  pace.setAttribute('data-presence-pace', '');
  for (const [value, entry] of Object.entries(PRESENCE_PACES)) {
    const option = create('option', `${entry.label} (${PACE_HINTS[value]})`); option.value = value; pace.append(option);
  }
  paceLabel.append(pace);
  const hourlyLabel = create('label', null, 'presence-option');
  const hourly = create('input');
  hourly.type = 'checkbox';
  hourly.setAttribute('data-presence-hourly', '');
  hourlyLabel.append(hourly, document.createTextNode('Stay under hourly limits'));
  const breaksLabel = create('label', null, 'presence-option');
  const breaks = create('input');
  breaks.type = 'checkbox';
  breaks.setAttribute('data-presence-breaks', '');
  breaksLabel.append(breaks, document.createTextNode('Take scheduled breaks'));
  const burstLabel = create('label', 'Pause after', 'presence-limit');
  const burst = create('select');
  for (const value of [3, 5, 8, 10]) {
    const option = create('option', `${value} actions`); option.value = String(value); burst.append(option);
  }
  burstLabel.append(burst);
  const quietLabel = create('label', 'Rest for', 'presence-limit');
  const quiet = create('select');
  for (const value of [5, 10, 20, 30, 60]) {
    const option = create('option', `${value} minutes`); option.value = String(value); quiet.append(option);
  }
  quietLabel.append(quiet);
  liveOptions.append(durationLabel, paceLabel, hourlyLabel, breaksLabel, burstLabel, quietLabel);
  runGrid.append(modeLabel, limitLabel, liveOptions);
  const actions = create('div', null, 'presence-controls');
  const start = create('button', 'Start Live Like Me', 'button primary big');
  start.type = 'button';
  start.setAttribute('data-presence-start', '');
  const pause = create('button', 'Pause', 'button quiet');
  pause.type = 'button';
  const resume = create('button', 'Resume', 'button primary');
  resume.type = 'button';
  const stop = create('button', 'Stop', 'button danger');
  stop.type = 'button';
  stop.setAttribute('data-presence-stop', '');
  actions.append(start, pause, resume, stop);
  const statusBox = create('div', null, 'presence-status');
  statusBox.setAttribute('role', 'status');
  statusBox.setAttribute('aria-live', 'polite');
  statusBox.setAttribute('aria-atomic', 'true');
  const statusTitle = create('strong', 'Ready');
  const statusDetail = create('span', 'Nothing happens until you confirm.');
  statusBox.append(statusTitle, statusDetail);
  // Live dashboard: time left and what each activity has done so far.
  const dashboard = create('div', null, 'presence-dashboard');
  dashboard.setAttribute('data-presence-dashboard', '');
  const clockRow = create('div', null, 'presence-clock');
  const clockLeft = create('strong', '');
  const clockNext = create('span', '');
  clockRow.append(clockLeft, clockNext);
  const bar = create('div', null, 'presence-bar');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', 'Time used');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  const barFill = create('span');
  bar.append(barFill);
  const counters = create('div', null, 'presence-counters');
  dashboard.append(clockRow, bar, counters);
  dashboard.hidden = true;
  const results = create('ul', null, 'presence-results');
  results.setAttribute('aria-label', 'Presence results');
  const logDetails = create('details', null, 'presence-log');
  const logSummary = create('summary', 'Activity log');
  const logBody = create('div', null, 'presence-log-body');
  const logEmpty = create('p', 'No Presence activity yet.', 'presence-log-empty');
  const logStatus = create('p', '', 'presence-log-empty');
  const logHint = create('p', '', 'presence-log-empty');
  const logRecent = create('ul', null, 'presence-results');
  logRecent.setAttribute('aria-label', 'Recent Presence activity');
  const logControls = create('div', null, 'presence-controls');
  const openLog = create('button', 'Open log window', 'button quiet'); openLog.type = 'button';
  const exportLog = create('button', 'Download log', 'button quiet'); exportLog.type = 'button';
  const clearLog = create('button', 'Clear log', 'button quiet'); clearLog.type = 'button';
  logControls.append(openLog, exportLog, clearLog);
  logBody.append(logStatus, logHint, logEmpty, logRecent, logControls);
  logDetails.append(logSummary, logBody);
  root.append(style, hero, modeSwitch, modeHelp, activitiesLabel, options, runGrid, actions, statusBox, dashboard, results, logDetails);
  container.replaceChildren(root);

  let disposed = false;
  let confirming = false;
  let historyStart = null;
  let lastSessionActions = 10;
  let logWindow = null;
  const loggedEvents = new Set();
  const listeners = [];
  const logs = new Map();
  const runLogs = new Map();
  let visibleLog = null;
  let unsubscribeLog = null;
  let currentRunLog = null;
  let logReadFailed = false;
  const initialHistory = new Map();
  const historyUi = new Map();
  const clearingLogs = new Set();
  const verifiedLogAccount = (value) => {
    try {
      const account = value === undefined ? inspectAccount() : value;
      return account?.accountVerified === true && account.usable === true
        && typeof account.accountId === 'string' && clean(account.accountId)
        && typeof account.accountKey === 'string' && clean(account.accountKey)
        ? { accountId: clean(account.accountId), accountKey: clean(account.accountKey) } : null;
    } catch { return null; }
  };
  const sameLogAccount = (left, right) => Boolean(left && right
    && left.accountId === right.accountId && left.accountKey === right.accountKey);
  function scopedLog(account) {
    if (!account) return null;
    const existing = logs.get(account.accountKey);
    if (existing) return sameLogAccount(existing.account, account) ? existing : null;
    let binding;
    try {
      const owner = Object.freeze({ ...account });
      const journal = createHistoryStore ? createHistoryStore(owner.accountKey) : null;
      if (createHistoryStore && journal == null) throw new Error('presence-log-journal-required');
      const log = createPresenceActivityLog({
        ...(createHistoryStore ? { journal }
          : { read: () => readLog(owner.accountKey), write: value => writeLog(value, owner.accountKey) }), now,
        onWriteError: () => {
          if (binding) historyUi.get(binding).error = true;
          if (visibleLog === binding) renderLog();
        } });
      binding = Object.freeze({ account: owner, log });
      logs.set(owner.accountKey, binding);
      historyUi.set(binding, { error: false, notice: '', saving: false, remoteClearRevision: 0 });
      if (typeof log.refresh === 'function') {
        const ready = Promise.resolve(log.refresh()).catch(() => {
          historyUi.get(binding).error = true;
          if (!disposed && visibleLog === binding) renderLog();
          return log.snapshot();
        });
        initialHistory.set(binding, ready);
      }
      logReadFailed = false;
      return binding;
    } catch {
      logReadFailed = true;
      return null;
    }
  }
  function refreshLog() {
    if (disposed) return null;
    const account = verifiedLogAccount();
    if (!account) logReadFailed = false;
    const next = scopedLog(account);
    if (next !== visibleLog) {
      unsubscribeLog?.();
      visibleLog = next;
      unsubscribeLog = next?.log.subscribe(record => {
        if (disposed || visibleLog !== next) return;
        if (sameLogAccount(verifiedLogAccount(), next.account)) renderLog(record);
        else refreshLog();
      }) || null;
      if (!next) renderLog();
      if (next) { try { onAccountReady(next.account); } catch { /* Context guidance cannot change action authority. */ } }
    } else renderLog();
    return next;
  }
  const listen = (node, type, handler) => {
    node.addEventListener(type, handler);
    listeners.push(() => node.removeEventListener(type, handler));
  };

  function readOptions() {
    const maxActions = Number(limit.value);
    if (mode.value !== 'live' && (!Number.isInteger(maxActions) || maxActions < 1 || maxActions > 50)) {
      throw new Error('presence-action-limit-invalid');
    }
    return normalizePresenceSessionOptions({
      actions: Object.fromEntries([...controls].map(([key, input]) => [key, input.checked])),
      mode: mode.value,
      maxActions: mode.value === 'live' ? null : maxActions,
      liveDurationMinutes: Number(duration.value),
      scheduledBreaks: breaks.checked,
      liveBurstActions: Number(burst.value),
      quietMinutes: Number(quiet.value),
      pace: pace.value,
      hourlyLimits: hourly.checked,
    });
  }
  function signature(options) {
    return JSON.stringify(options);
  }
  function save() {
    const options = readOptions();
    for (const [key, input] of controls) input.checked = options.actions[key];
    mode.value = options.mode;
    if (options.mode === 'session') limit.value = String(options.maxActions);
    duration.value = String(options.liveDurationMinutes);
    breaks.checked = options.scheduledBreaks;
    burst.value = String(options.liveBurstActions);
    quiet.value = String(options.quietMinutes);
    pace.value = options.pace;
    hourly.checked = options.hourlyLimits;
    const sessionActions = Number(limit.value);
    if (Number.isInteger(sessionActions) && sessionActions >= 1 && sessionActions <= 50) {
      lastSessionActions = sessionActions;
    }
    writePreferences({ ...structuredClone(options), sessionActions: lastSessionActions });
    return options;
  }
  function load() {
    const source = readPreferences() || {
      actions: { viewStories: true, likePosts: true }, mode: 'live', hourlyLimits: true,
    };
    const saved = normalizePresenceSessionOptions(source);
    for (const [key, input] of controls) input.checked = saved.actions[key];
    mode.value = saved.mode;
    const sessionActions = Number(source.sessionActions ?? (saved.mode === 'session' ? saved.maxActions : 10));
    limit.value = String(Number.isInteger(sessionActions) && sessionActions >= 1 && sessionActions <= 50
      ? sessionActions : 10);
    lastSessionActions = Number(limit.value);
    const restoreChoice = (select, value, label) => {
      if (![...select.children].some(option => option.value === String(value))) {
        const option = create('option', label); option.value = String(value); select.append(option);
      }
      select.value = String(value);
    };
    restoreChoice(duration, saved.liveDurationMinutes, durationLabelFor(saved.liveDurationMinutes));
    breaks.checked = saved.scheduledBreaks;
    restoreChoice(burst, saved.liveBurstActions, `${saved.liveBurstActions} actions`);
    restoreChoice(quiet, saved.quietMinutes, `${saved.quietMinutes} minutes`);
    pace.value = saved.pace;
    // Recommended: settings saved before 4.7.0 have no choice yet, so it starts on.
    hourly.checked = source.hourlyLimits !== false;
  }
  function describe(snapshot) {
    const count = Number(snapshot.completed || 0);
    const progress = `${count}${Number.isInteger(snapshot.maxActions) && snapshot.maxActions > 0
      ? ` of ${snapshot.maxActions}` : ''} verified action${snapshot.maxActions === 1 || (count === 1 && !snapshot.maxActions) ? '' : 's'}.`
      + (snapshot.skipped ? ` ${snapshot.skipped} skipped.` : '');
    const time = value => new Date(value).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const ends = snapshot.expiresAt ? ` Run ends at ${time(snapshot.expiresAt)}.` : '';
    if (snapshot.status === 'idle') return ['Ready', 'Nothing happens until you confirm.'];
    if (snapshot.status === 'running') return [snapshot.current?.label || 'Presence is running', progress + ends];
    if (snapshot.status === 'searching') return ['Looking for something to do', `${progress} Checking the loaded Instagram tab now.${ends}`];
    if (snapshot.status === 'waiting' && snapshot.waitingReason === 'no-activities') {
      return ['Waiting for eligible activity', `${progress} Nothing eligible is loaded. Checking again${snapshot.nextActionAt
        ? ` at ${new Date(snapshot.nextActionAt).toLocaleTimeString()}` : ' shortly'}.${ends}`];
    }
    if (snapshot.status === 'waiting' && snapshot.waitingReason === 'hourly-limit') {
      return ['Pacing for hourly limits', `${progress} Every selected activity reached its hourly pace. Continuing${snapshot.nextActionAt
        ? ` at ${time(snapshot.nextActionAt)}` : ' shortly'}.${ends}`];
    }
    if (snapshot.status === 'waiting') return ['Presence is running', `${progress} Next action coming up.${ends}`];
    if (snapshot.status === 'quiet') return ['Scheduled break', `${progress} Continuing${snapshot.nextActionAt
      ? ` at ${time(snapshot.nextActionAt)}` : ' after this break'} in this loaded tab.${ends}`];
    if (snapshot.status === 'paused') return ['Paused', `${progress} Resume before the time limit, or stop.${ends}`];
    if (snapshot.status === 'stopping') return ['Stopping', 'No new action will begin. Checking the outcome of any action already sent.'];
    if (snapshot.status === 'stopped') return ['Stopped', progress];
    if (snapshot.status === 'completed' && snapshot.reason === 'presence-no-activities') {
      return [count ? 'No more eligible activity found' : 'No eligible activity found',
        `${progress} The loaded pages had no remaining eligible targets. You can choose different activities and start again.`];
    }
    if (snapshot.status === 'completed') return ['Presence finished', progress];
    if (snapshot.status === 'expired') return ['Time limit reached', `${progress} Start again to continue.`];
    return ['Needs attention', clean(snapshot.reason) || 'Check Instagram before starting again.'];
  }
  let ticker = null;
  function renderDashboard(snapshot, active) {
    const started = Number(snapshot.startedAt) || 0;
    const ends = Number(snapshot.expiresAt) || 0;
    dashboard.hidden = snapshot.status === 'idle' || !started;
    if (dashboard.hidden) { if (ticker) { clearInterval(ticker); ticker = null; } return; }
    const at = now();
    const live = snapshot.mode === 'live';
    clockLeft.textContent = active && ends ? `${remaining(ends - at)} left` : `Ran ${remaining(Math.min(at, ends || at) - started)}`;
    const wait = snapshot.nextActionAt && ['waiting', 'quiet'].includes(snapshot.status)
      ? Math.max(0, Math.ceil((snapshot.nextActionAt - at) / 1000)) : null;
    clockNext.textContent = wait === null ? (live ? `${PRESENCE_PACES[snapshot.pace]?.label || 'Normal'} pace` : '')
      : wait >= 60 ? `Next in ${remaining(wait * 1000)}` : `Next in ${wait} s`;
    const share = ends > started ? Math.min(100, Math.max(0, Math.round(((at - started) / (ends - started)) * 100))) : 0;
    barFill.style && (barFill.style.width = `${share}%`);
    bar.setAttribute('aria-valuenow', String(share));
    const enabled = Array.isArray(snapshot.enabledActions) ? snapshot.enabledActions : [];
    counters.replaceChildren(...enabled.map((key) => {
      const tile = create('div', null, 'presence-counter');
      tile.append(create('strong', String(Number(snapshot.counts?.[key] || 0))), create('span', COUNTER_LABELS[key] || PRESENCE_ACTION_LABELS[key] || key));
      return tile;
    }));
    if (active && !ticker && typeof setInterval === 'function') {
      ticker = setInterval(() => { if (!disposed) renderDashboard(session.snapshot(), true); }, 1_000);
      ticker.unref?.();
    } else if (!active && ticker) { clearInterval(ticker); ticker = null; }
  }
  function render(snapshot = session.snapshot()) {
    if (disposed) return;
    refreshLog();
    logResultEntries(snapshot);
    const [title, detail] = describe(snapshot);
    const active = ['running', 'searching', 'waiting', 'quiet', 'paused', 'stopping'].includes(snapshot.status);
    intro.hidden = active;
    options.hidden = active;
    runGrid.hidden = active;
    modeHelp.hidden = active;
    modeHelp.textContent = mode.value === 'live'
      ? 'Live Like Me repeats only your selected activities until the time is up. It does not learn your tastes. Keep this Instagram tab open.'
      : 'A quick session stops at your action limit or when no eligible activity is found. Only verified actions count toward the limit.';
    modeSwitch.hidden = active;
    for (const [value, choice] of modeButtons) choice.setAttribute('aria-checked', String(mode.value === value));
    activitiesLabel.hidden = active;
    limitLabel.hidden = mode.value === 'live';
    liveOptions.hidden = mode.value !== 'live';
    renderDashboard(snapshot, active);
    burstLabel.hidden = !breaks.checked;
    quietLabel.hidden = !breaks.checked;
    statusBox.hidden = snapshot.status === 'idle';
    if (statusTitle.textContent !== title) statusTitle.textContent = title;
    if (statusDetail.textContent !== detail) statusDetail.textContent = detail;
    start.hidden = snapshot.status !== 'idle' && !['completed', 'stopped', 'expired', 'needs-attention'].includes(snapshot.status);
    start.disabled = confirming || busy();
    start.textContent = historyStart ? 'Loading history…' : mode.value === 'live' ? 'Start Live Like Me' : 'Start quick session';
    pause.hidden = snapshot.canPause !== true;
    pause.disabled = snapshot.canPause !== true;
    resume.hidden = snapshot.canResume !== true;
    resume.disabled = snapshot.canResume !== true;
    stop.hidden = snapshot.canStop !== true;
    stop.disabled = snapshot.canStop !== true;
    const locked = confirming || snapshot.canStop === true || snapshot.canResume === true;
    for (const input of controls.values()) input.disabled = locked;
    limit.disabled = locked;
    mode.disabled = locked;
    for (const choice of modeButtons.values()) choice.disabled = locked;
    pace.disabled = locked;
    hourly.disabled = locked;
    duration.disabled = locked;
    breaks.disabled = locked;
    burst.disabled = locked;
    quiet.disabled = locked;
    results.replaceChildren();
    for (const entry of (snapshot.results || []).slice(0, 12)) {
      const row = create('li');
      row.append(create('strong', clean(entry.label) || PRESENCE_ACTION_LABELS[entry.action] || 'Presence action'));
      row.append(create('small', `${entry.status === 'completed' ? 'Done' : entry.status === 'skipped' ? 'Skipped' : 'Needs attention'}${entry.reason ? ` — ${entry.reason}` : ''}`));
      results.append(row);
    }
  }
  function formatEntry(entry) {
    const time = new Date(entry.at).toLocaleString();
    const label = entry.target || PRESENCE_ACTION_LABELS[entry.action] || 'Presence';
    return { label, detail: `${time} · ${entry.outcome}${entry.detail ? ` · ${entry.detail}` : ''}` };
  }
  function historyPresentation(record, binding = visibleLog) {
    const history = record.history, ui = historyUi.get(binding);
    if (!binding) return { ready: false, status: logReadFailed
      ? 'Activity history could not be loaded. Reopen Activity log to retry.'
      : 'Verify your account to load its local Presence history.', hint: '' };
    if (!history) return { ready: true, status: ui?.error ? 'Some activity could not be saved. Keep this tab open.' : ui?.notice || '', hint: '' };
    const remoteClear = ui && history.remoteClearRevision > ui.remoteClearRevision;
    if (ui?.saving && !history.saving && !history.pendingCount && !history.error) ui.notice = 'Activity saved.';
    if (remoteClear) { ui.remoteClearRevision = history.remoteClearRevision; ui.notice = 'Activity log cleared in another tab.'; }
    if (ui) ui.saving = history.saving || history.pendingCount > 0;
    const status = history.clearing || clearingLogs.has(binding) ? 'Clearing activity…'
      : history.loading ? 'Loading activity…'
        : history.error || ui?.error ? 'Activity history could not be updated. Keep this tab open and reopen Activity log to retry.'
          : history.saving || history.pendingCount > 0 ? 'Saving activity…'
            : !history.initialized ? 'Activity history is unavailable. Reopen Activity log to retry before starting.'
              : history.unresolvedCount ? 'Some history updates are still being reconciled.'
                : history.conflictCount ? 'Some activity could not be read. The loaded log may be incomplete.'
                : ui?.notice || '';
    const hint = 'Shows up to 500 activity entries received by this tab. Other tabs may take time to appear.'
      + (history.pendingCount > 0 ? ' Activity still being saved is not included in downloads.' : '');
    return { ready: history.initialized === true, status, hint };
  }
  function renderLog(record = visibleLog?.log.snapshot() || { entries: [] }) {
    if (disposed) return;
    if (visibleLog && !sameLogAccount(verifiedLogAccount(), visibleLog.account)) { refreshLog(); return; }
    const presentation = historyPresentation(record);
    logRecent.replaceChildren();
    if (logStatus.textContent !== presentation.status) logStatus.textContent = presentation.status;
    logStatus.hidden = !presentation.status;
    logHint.textContent = presentation.hint;
    logHint.hidden = !presentation.hint;
    logEmpty.textContent = record.history ? 'No activity to show.' : 'No Presence activity yet.';
    logEmpty.hidden = !presentation.ready || record.entries.length > 0;
    for (const entry of record.entries.slice(0, 5)) {
      const row = create('li');
      const formatted = formatEntry(entry);
      row.append(create('strong', formatted.label), create('small', formatted.detail));
      logRecent.append(row);
    }
    clearLog.disabled = !presentation.ready || clearingLogs.has(visibleLog) || record.history?.clearing === true
      || (!record.history && record.entries.length === 0);
    exportLog.disabled = !visibleLog || record.entries.length === 0;
    openLog.disabled = !visibleLog;
    renderLogWindow(record);
  }
  function downloadRecord(record, targetWindow = window) {
    const blob = new targetWindow.Blob([`${JSON.stringify(record, null, 2)}\n`], { type: 'application/json' });
    const href = targetWindow.URL.createObjectURL(blob);
    const link = targetWindow.document.createElement('a');
    link.href = href;
    link.download = `insta-toolbox-presence-log-${new Date(now()).toISOString().replace(/[:.]/g, '-')}.json`;
    link.click();
    targetWindow.setTimeout(() => targetWindow.URL.revokeObjectURL(href), 0);
  }
  function renderLogWindow(record = visibleLog?.log.snapshot() || { entries: [] }) {
    if (disposed || !logWindow || logWindow.closed) return;
    if (visibleLog && !sameLogAccount(verifiedLogAccount(), visibleLog.account)) { refreshLog(); return; }
    const target = logWindow.document;
    const styleNode = target.createElement('style');
    styleNode.textContent = 'html{color-scheme:light dark}body{margin:0;padding:24px;background:#101114;color:#f4f1e8;font:15px/1.5 system-ui,sans-serif}main{max-width:760px;margin:auto}h1{font-size:22px;margin:0 0 4px}p{color:#b8b8bd;margin:0 0 20px}ol{list-style:none;margin:0;padding:0;border-top:1px solid #34363d}li{padding:12px 0;border-bottom:1px solid #34363d}strong,small{display:block;overflow-wrap:anywhere}small{color:#b8b8bd;margin-top:2px}.actions{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 20px}button{min-height:44px;padding:8px 14px;border:1px solid #545760;border-radius:8px;background:#202228;color:inherit;font:inherit;cursor:pointer}button:focus-visible{outline:2px solid #d94d7c;outline-offset:2px}@media(forced-colors:active){button{border-color:CanvasText}}';
    const main = target.createElement('main');
    const title = target.createElement('h1'); title.textContent = 'Presence activity';
    const displayedLog = visibleLog;
    const note = target.createElement('p'); note.textContent = displayedLog
      ? `Stored only in this browser for @${displayedLog.account.accountId}.` : 'Verify your account to load its local Presence history.';
    const presentation = historyPresentation(record, displayedLog);
    const state = target.createElement('p'); state.textContent = presentation.status;
    const hint = target.createElement('p'); hint.textContent = presentation.hint;
    const buttons = target.createElement('div'); buttons.className = 'actions';
    const download = target.createElement('button'); download.type = 'button'; download.textContent = 'Download log';
    download.disabled = !displayedLog || record.entries.length === 0;
    download.addEventListener('click', () => exportHistory(displayedLog, logWindow));
    const clear = target.createElement('button'); clear.type = 'button'; clear.textContent = 'Clear log';
    clear.disabled = !presentation.ready || clearingLogs.has(displayedLog) || record.history?.clearing === true
      || (!record.history && record.entries.length === 0);
    clear.addEventListener('click', () => clearHistory(displayedLog, logWindow));
    buttons.append(download, clear);
    const list = target.createElement('ol');
    for (const entry of record.entries) {
      const row = target.createElement('li');
      const formatted = formatEntry(entry);
      const strong = target.createElement('strong'); strong.textContent = formatted.label;
      const small = target.createElement('small'); small.textContent = formatted.detail;
      row.append(strong, small); list.append(row);
    }
    if (!record.entries.length && presentation.ready) {
      const empty = target.createElement('p'); empty.textContent = record.history ? 'No activity to show.' : 'No Presence activity yet.'; list.append(empty);
    }
    main.append(title, note, state, hint, buttons, list);
    target.head.replaceChildren(styleNode);
    target.title = 'Insta Toolbox · Presence activity';
    target.body.replaceChildren(main);
  }
  function exportHistory(expected = visibleLog, targetWindow = window) {
    const binding = refreshLog();
    if (!binding || expected !== binding) return false;
    downloadRecord(binding.log.exportRecord(), targetWindow);
    return true;
  }
  async function refreshHistory(expected = visibleLog) {
    const binding = refreshLog();
    if (!binding || binding !== expected || typeof binding.log.refresh !== 'function') return false;
    if (binding.log.snapshot().history?.loading) return false;
    const ui = historyUi.get(binding);
    ui.error = false;
    try { await binding.log.refresh({ retryPending: true }); }
    catch { ui.error = true; }
    if (disposed || binding !== visibleLog || !sameLogAccount(verifiedLogAccount(), binding.account)) return false;
    renderLog();
    return binding.log.snapshot().history?.initialized === true;
  }
  async function clearHistory(expected = visibleLog, targetWindow = window) {
    const binding = refreshLog();
    if (!binding || expected !== binding || clearingLogs.has(binding)
      || binding.log.snapshot().history?.initialized === false || binding.log.snapshot().history?.clearing) return false;
    const ui = historyUi.get(binding);
    try {
      if (targetWindow?.confirm?.(`Clear the local Presence activity log for @${binding.account.accountId}? This also discards activity waiting to sync from other tabs. Tabs can add new activity after they receive the clear.`) !== true) return false;
    } catch { ui.error = true; renderLog(); return false; }
    if (disposed || visibleLog !== binding || !sameLogAccount(verifiedLogAccount(), binding.account)) { refreshLog(); return false; }
    clearingLogs.add(binding); ui.error = false; ui.notice = '';
    renderLog();
    try {
      await binding.log.clear({ beforeCommit: () => !disposed && visibleLog === binding
        && sameLogAccount(verifiedLogAccount(), binding.account) });
      if (disposed || visibleLog !== binding || !sameLogAccount(verifiedLogAccount(), binding.account)) return false;
      ui.notice = 'Activity log cleared.';
      return true;
    } catch {
      if (!disposed && visibleLog === binding && sameLogAccount(verifiedLogAccount(), binding.account)) ui.error = true;
      return false;
    } finally {
      clearingLogs.delete(binding);
      if (!disposed) refreshLog();
    }
  }
  function appendLog(value, binding) {
    if (!binding) return;
    try { binding.log.append(value); } catch {
      historyUi.get(binding).error = true;
      if (visibleLog === binding) renderLog();
    }
  }
  const logRunFor = snapshot => snapshot.accountId ? runLogs.get(snapshot.accountId) : currentRunLog;
  function logResultEntries(snapshot, run = logRunFor(snapshot)) {
    if (!run || snapshot.accountId && snapshot.accountId !== run.accountId) return;
    for (const entry of [...(snapshot.results || [])].reverse()) {
      if (!entry.eventId || loggedEvents.has(entry.eventId)) continue;
      appendLog({ eventId: entry.eventId, at: entry.at, kind: 'action', action: entry.action,
        target: entry.label, outcome: entry.status, detail: entry.reason }, run.binding);
      loggedEvents.add(entry.eventId);
    }
  }
  const sessionActive = () => ['running', 'searching', 'waiting', 'quiet', 'paused', 'stopping'].includes(session.snapshot().status);
  async function begin() {
    if (disposed || confirming || historyStart || busy() || sessionActive()) return false;
    let options;
    try { options = save(); } catch { onStatus('Choose a valid action limit.'); return false; }
    const enabled = ACTIONS.filter(([key]) => options.actions[key]);
    if (!enabled.length) { onStatus('Choose at least one Presence action.'); return false; }
    const account = inspectAccount();
    if (account?.accountVerified !== true || account.usable !== true || !clean(account.accountId)) {
      onStatus('Instagram account could not be verified. Reload Instagram and try again.');
      return false;
    }
    const binding = refreshLog();
    const reviewedSignature = signature(options);
    if (createHistoryStore && !binding) { logDetails.open = true; renderLog(); return false; }
    if (binding?.log.snapshot().history?.initialized === false) {
      const attempt = {};
      historyStart = attempt;
      confirming = true;
      render();
      let ownsAttempt = false;
      try { await initialHistory.get(binding); }
      finally {
        ownsAttempt = historyStart === attempt;
        if (ownsAttempt) { historyStart = null; confirming = false; }
        render();
      }
      let unchangedOptions = false;
      try { unchangedOptions = signature(readOptions()) === reviewedSignature; } catch { /* Refuse changed choices. */ }
      if (!ownsAttempt || disposed || confirming || busy() || sessionActive()
        || !sameLogAccount(verifiedLogAccount(), binding.account) || !unchangedOptions) return false;
      if (binding.log.snapshot().history?.initialized !== true) { logDetails.open = true; renderLog(); return false; }
    }
    if (disposed || busy() || sessionActive()) return false;
    const expiresAt = now() + (options.mode === 'live'
      ? options.liveDurationMinutes * 60_000 : 15 * 60_000);
    confirming = true;
    render();
    let confirmation;
    try { confirmation = await confirmAction({
      title: `Start Presence for @${account.accountId}?`,
      message: options.mode === 'live'
        ? `Run Presence for up to ${durationLabelFor(options.liveDurationMinutes)} in this loaded tab.`
        : `Allow up to ${options.maxActions} action${options.maxActions === 1 ? '' : 's'} in this tab.`,
      detail: options.mode === 'live'
        ? 'Live Like Me stops on Instagram restrictions, an account change, three unconfirmed results in a row, or when you press Stop. A single unconfirmed result is skipped.'
        : 'Presence stops on Instagram restrictions, an account change, an uncertain result, or when you press Stop.',
      confirmLabel: 'Start Presence',
      facts: [
        { label: 'Account', value: `@${account.accountId}` },
        { label: 'Actions', value: enabled.map(([, label]) => label).join(', ') },
        { label: 'Run style', value: options.mode === 'live' ? 'Live Like Me' : 'Quick session' },
        ...(options.mode === 'session' ? [{ label: 'Maximum', value: String(options.maxActions) }] : []),
        ...(options.mode === 'live' ? [
          { label: 'Rhythm', value: options.scheduledBreaks
            ? `${options.liveBurstActions} actions, then ${options.quietMinutes} minutes quiet`
            : options.pace === 'normal' ? 'Continuous, with normal spacing between actions'
              : `Continuous, ${PRESENCE_PACES[options.pace].label.toLowerCase()} pace (${PACE_HINTS[options.pace]})` },
          { label: 'Hourly limits', value: options.hourlyLimits ? 'On: stays under a safe pace per activity' : 'Off' },
        ] : []),
      ],
      binding: { action: 'presence', accountId: account.accountId, expiresAt,
        maxActions: options.maxActions, options: reviewedSignature },
    }); } catch {
      onStatus('The confirmation could not open. Nothing changed. Try again.');
      return false;
    } finally {
      confirming = false;
      render();
    }
    if (disposed || busy() || sessionActive()) return false;
    if (!confirmation) { render(); onStatus('Presence canceled. Nothing changed.'); return false; }
    const current = inspectAccount();
    let currentOptions;
    try { currentOptions = readOptions(); } catch {
      render(); onStatus('The Presence choices changed. Check them and start again.'); return false;
    }
    if (current?.accountVerified !== true || current.usable !== true
      || current.accountId !== account.accountId || signature(currentOptions) !== reviewedSignature
      || (createHistoryStore && current.accountKey !== account.accountKey)
      || confirmation.action !== 'presence' || confirmation.accountId !== account.accountId
      || confirmation.maxActions !== options.maxActions || confirmation.options !== reviewedSignature
      || Number(confirmation.expiresAt) !== expiresAt || expiresAt <= now()) {
      render();
      onStatus('The account or Presence choices changed. Start again.');
      return false;
    }
    const review = session.createReview({ accountId: account.accountId, options, expiresAt });
    const runLog = Object.freeze({ accountId: current.accountId, binding: binding || scopedLog(verifiedLogAccount(current)) });
    currentRunLog = runLog;
    runLogs.set(runLog.accountId, runLog);
    appendLog({ eventId: `${review.reviewedDigest}:started`, at: now(), kind: 'session',
      outcome: 'started', detail: options.mode === 'live' ? 'Live Like Me started' : 'Presence started' }, runLog.binding);
    render(session.snapshot());
    let outcome;
    try {
      outcome = await session.start(review);
    } catch (error) {
      render(session.snapshot());
      onStatus(error?.message === 'presence-account-busy'
        ? 'Another Presence or Ghost run is already active.'
        : 'Presence could not start safely in this browser.');
      appendLog({ eventId: `${review.reviewedDigest}:start-failed`, at: now(), kind: 'session',
        outcome: 'needs-attention', detail: clean(error?.message) || 'Presence could not start' }, runLog.binding);
      return false;
    }
    logResultEntries(outcome, runLog);
    appendLog({ eventId: `${review.reviewedDigest}:${outcome.status}`, at: now(), kind: 'session',
      outcome: ['completed', 'stopped', 'expired', 'needs-attention'].includes(outcome.status)
        ? outcome.status : 'needs-attention', detail: describe(outcome)[0] }, runLog.binding);
    render(outcome);
    if (!disposed) onStatus(describe(outcome).join('. '));
    return outcome.status === 'completed';
  }

  load();
  listen(logDetails, 'toggle', () => {
    if (!logDetails.open) return;
    const binding = refreshLog();
    if (binding) void refreshHistory(binding);
  });
  listen(start, 'click', () => { void begin(); });
  listen(pause, 'click', () => { if (session.pause()) { const state = session.snapshot(); appendLog({ eventId: `${state.runId}:paused:${now()}`, at: now(), kind: 'session', outcome: 'paused', detail: 'Paused' }, logRunFor(state)?.binding); render(); onStatus('Presence paused.'); } });
  listen(resume, 'click', () => { if (session.resume()) { const state = session.snapshot(); appendLog({ eventId: `${state.runId}:resumed:${now()}`, at: now(), kind: 'session', outcome: 'resumed', detail: 'Resumed' }, logRunFor(state)?.binding); render(); onStatus('Presence resumed.'); } });
  listen(stop, 'click', () => { if (session.stop()) { const state = session.snapshot(); appendLog({ eventId: `${state.runId}:stopped:${now()}`, at: now(), kind: 'session', outcome: 'stopped', detail: 'Stop requested' }, logRunFor(state)?.binding); render(); onStatus('Stopping Presence.'); } });
  const saveChanges = () => {
    try { save(); } catch { onStatus('Choose an action limit from 1 to 50 for One session.'); }
    render();
  };
  for (const input of controls.values()) listen(input, 'change', saveChanges);
  listen(limit, 'change', saveChanges);
  for (const input of [mode, duration, breaks, burst, quiet, pace, hourly]) listen(input, 'change', saveChanges);
  for (const [value, choice] of modeButtons) {
    listen(choice, 'click', () => {
      if (choice.disabled || mode.value === value) return;
      mode.value = value;
      saveChanges();
    });
  }
  listen(openLog, 'click', () => {
    const binding = refreshLog();
    if (!binding) return;
    try { logWindow = window?.open?.('', 'insta-toolbox-presence-log', 'popup=yes,width=620,height=760,resizable=yes,scrollbars=yes') || null; }
    catch { logWindow = null; }
    if (!logWindow) {
      historyUi.get(binding).notice = 'The log window was blocked. Allow pop-ups and try again, or use Activity log here.';
      renderLog(); return;
    }
    logWindow.addEventListener?.('load', () => renderLogWindow(), { once: true });
    renderLogWindow();
    window.setTimeout?.(() => renderLogWindow(), 0);
    void refreshHistory(binding);
  });
  listen(exportLog, 'click', () => exportHistory());
  listen(clearLog, 'click', () => clearHistory());
  render();

  return Object.freeze({
    begin,
    render,
    refreshLog: () => Boolean(refreshLog()),
    stop: () => session.stop(),
    busy: () => !disposed && (confirming || sessionActive()),
    snapshot: () => session.snapshot(),
    dispose() {
      if (disposed) return;
      session.stop();
      disposed = true;
      if (ticker) { clearInterval(ticker); ticker = null; }
      confirming = false;
      historyStart = null;
      unsubscribeLog?.();
      for (const binding of logs.values()) binding.log.dispose?.();
      listeners.splice(0).forEach((remove) => remove());
      root.remove();
    },
  });
}
