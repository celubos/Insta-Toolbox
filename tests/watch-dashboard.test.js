import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WIZARD_STEPS,
  buildSettingsPatch,
  clearConfirmed,
  dmTrackingReady,
  droppedRows,
  eventPeople,
  feedEvents,
  filterEvents,
  groupByDay,
  importSummary,
  jobName,
  keptEvents,
  logExport,
  logRows,
  mergeSettings,
  personSummary,
  profileUrl,
  requestRows,
  retentionChoice,
  searchDirectory,
  sectionFromHash,
  settingPatch,
  summarizeLog,
  uncapMessage,
  validateWizard,
  validateWizardStep,
  wizardDraft,
} from '../browser-extension/dashboard-model.js';

const MINUTE = 60_000;
// Local dates, so the tests pass in any time zone. Day 0 is 30 November.
const NOW = new Date(2026, 11, 1, 15, 0).getTime();
const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

const owner = { id: '100', username: 'me', isOwner: true };
const alex = { id: '200', username: 'alex', isOwner: false };

const follow = (id, when, extra = {}) => ({
  id, at: when, type: 'follow', change: 'added', status: 'confirmed', seen: false,
  subject: owner, list: 'followers', account: { id: '900', username: 'sam' }, text: '@sam followed you', ...extra,
});

const EVENTS = [
  follow('e1', at(-1, 9)),
  follow('e2', at(0, 23, 50), { subject: alex, list: 'following', text: '@alex followed @sam' }),
  follow('e3', at(1, 8), { change: 'removed', status: 'maybe', text: 'Maybe: @sam unfollowed you' }),
  follow('e4', at(1, 9), { change: 'removed', status: 'dropped', droppedAt: at(1, 9, 30), text: '@sam unfollowed you' }),
  { id: 'e5', at: at(1, 10), type: 'dm', change: 'unsent', status: 'confirmed', seen: true, thread: { fbid: '1', isGroup: false },
    account: { id: '900', username: 'sam' }, fromYou: false, message: { id: 'm1', ts: at(1, 9), contentType: 'text', text: 'see you at 8' }, text: '@sam unsent a message' },
  { id: 'e6', at: at(1, 11), type: 'story', change: 'deleted', status: 'confirmed', seen: true,
    account: { id: '200', username: 'alex' }, story: { mediaId: '1', takenAt: at(1, 7) }, text: '@alex deleted a story' },
  { id: 'e7', at: at(1, 12), type: 'post', change: 'fewer-posts', status: 'confirmed', seen: false,
    account: { id: '200', username: 'alex' }, posts: { before: 10, after: 9 }, text: '@alex has fewer posts (10 to 9): deleted or archived' },
  { id: 'e8', at: at(1, 13), type: 'account', change: 'came-back', status: 'confirmed', seen: false,
    account: { id: '901', username: 'kim' }, since: at(-10, 9), text: '@kim is back (account available again)' },
];

test('the hash picks the section, and setup comes first until it is done', () => {
  assert.equal(sectionFromHash('#people', true), 'people');
  assert.equal(sectionFromHash('#LOG', false), 'log');
  assert.equal(sectionFromHash('', false), 'setup');
  assert.equal(sectionFromHash('', true), 'feed');
  assert.equal(sectionFromHash('#nowhere', true), 'feed');
  assert.equal(sectionFromHash('#setup', true), 'setup');
});

test('events group by day, newest day and newest event first', () => {
  const groups = groupByDay(filterEvents(EVENTS), { now: NOW, locale: 'en-US' });
  assert.deepEqual(groups.map((group) => group.label), ['Today', 'Yesterday', 'Sunday, November 29']);
  assert.deepEqual(groups[0].events.map((event) => event.id), ['e8', 'e7', 'e6', 'e5', 'e3']);
  assert.deepEqual(groups[1].events.map((event) => event.id), ['e2']);
  // Another year names the year.
  const old = groupByDay([follow('x', new Date(2025, 5, 3, 12).getTime())], { now: NOW, locale: 'en-US' });
  assert.equal(old[0].label, 'Tuesday, June 3, 2025');
});

test('equal times keep the later-saved event first', () => {
  const same = [follow('first', at(1, 9)), follow('second', at(1, 9))];
  assert.deepEqual(filterEvents(same).map((event) => event.id), ['second', 'first']);
});

test('feed filters', () => {
  const ids = (filter) => filterEvents(EVENTS, filter).map((event) => event.id);
  assert.deepEqual(ids('all'), ['e8', 'e7', 'e6', 'e5', 'e3', 'e2', 'e1']);
  assert.deepEqual(ids('you'), ['e3', 'e1']);
  assert.deepEqual(ids('friends'), ['e2']);
  assert.deepEqual(ids('dms'), ['e5']);
  assert.deepEqual(ids('deletions'), ['e7', 'e6', 'e5']);
});

test('dropped maybes never reach the feed or Kept, only the log', () => {
  assert.equal(feedEvents(EVENTS).some((event) => event.id === 'e4'), false);
  for (const filter of ['all', 'you', 'friends', 'dms', 'deletions']) {
    assert.equal(filterEvents(EVENTS, filter).some((event) => event.status === 'dropped'), false, filter);
  }
  const droppedDm = { ...EVENTS[4], id: 'e9', status: 'dropped' };
  assert.equal(keptEvents([...EVENTS, droppedDm]).some((event) => event.id === 'e9'), false);
  const rows = droppedRows(EVENTS);
  assert.deepEqual(rows, [{ kind: 'dropped', at: at(1, 9, 30), name: 'Maybe dropped: @sam unfollowed you', ok: true }]);
});

test('Kept lists unsent DMs, deleted stories and fewer posts, with search over text and usernames', () => {
  assert.deepEqual(keptEvents(EVENTS).map((event) => event.id), ['e7', 'e6', 'e5']);
  assert.deepEqual(keptEvents(EVENTS, 'AT 8').map((event) => event.id), ['e5']);
  assert.deepEqual(keptEvents(EVENTS, '@alex').map((event) => event.id), ['e7', 'e6']);
  assert.deepEqual(keptEvents(EVENTS, 'nobody'), []);
});

test('profile links only for clean usernames, never the old name of a rename', () => {
  assert.equal(profileUrl('@alex.b_1'), 'https://www.instagram.com/alex.b_1/');
  assert.equal(profileUrl('a/../b'), null);
  assert.equal(profileUrl('<img src=x>'), null);
  assert.deepEqual(eventPeople(EVENTS[1]), ['alex', 'sam']);
  assert.deepEqual(eventPeople(EVENTS[0]), ['sam']);
  const renamed = follow('r', at(1, 9), { change: 'renamed', account: { id: '900', username: 'sam2', previousUsername: 'sam' } });
  assert.deepEqual(eventPeople(renamed), ['sam2']);
});

test('the settings patch keeps valid choices and maps retention', () => {
  const draft = wizardDraft({});
  assert.deepEqual(buildSettingsPatch(draft), {
    cadence: 'adaptive',
    fixedMinutes: 30,
    track: { yourLists: true, friendLists: true, dms: true, stories: true, posts: true },
    dmPollMinutes: 5,
    dmScope: 'all',
    dmChosen: [],
    keep: 'thumbnail',
    retention: { feedDays: null, logDays: 30 },
    alerts: { notification: true, badge: true, sound: false, dailySummary: false, summaryHour: 20 },
    runWhenChromeClosed: false,
    desktopMirror: false,
  });
  assert.deepEqual(buildSettingsPatch({ retentionChoice: 'year' }).retention, { feedDays: 365, logDays: 30 });
  assert.deepEqual(buildSettingsPatch({ retentionChoice: 'custom', customDays: '7' }).retention, { feedDays: 7, logDays: 7 });
  assert.deepEqual(buildSettingsPatch({ retentionChoice: 'custom', customDays: '400' }).retention, { feedDays: 400, logDays: 30 });
  assert.equal(buildSettingsPatch({ retentionChoice: 'custom', customDays: '0' }).retention, undefined);
});

test('the settings patch drops values the worker would refuse', () => {
  assert.deepEqual(buildSettingsPatch({
    cadence: 'sometimes', fixedMinutes: 45, dmPollMinutes: 3, dmScope: 'groups', keep: 'everything',
    requestsPerHour: 20, track: { dms: 'yes', stories: false, extra: true }, alerts: { summaryHour: 24, sound: true },
    dmChosen: ['123', 'bad id', '123'], uncapped: 'true', extra: 1,
  }), { track: { stories: false }, alerts: { sound: true }, dmChosen: ['123'] });
  assert.deepEqual(buildSettingsPatch({ requestsPerHour: '1000' }), { requestsPerHour: 1000 });
  assert.deepEqual(buildSettingsPatch({ requestsPerHour: 1001 }), {});
  assert.deepEqual(buildSettingsPatch({ requestsPerHour: '' }), {});
});

test('one Settings control becomes one small patch', () => {
  assert.deepEqual(settingPatch('alerts.sound', true), { alerts: { sound: true } });
  assert.deepEqual(settingPatch('track.dms', false), { track: { dms: false } });
  assert.deepEqual(settingPatch('requestsPerHour', '120'), { requestsPerHour: 120 });
  assert.equal(settingPatch('requestsPerHour', '5000'), null);
  assert.deepEqual(settingPatch('retentionChoice', 'forever'), { retention: { feedDays: null, logDays: 30 } });
  assert.deepEqual(settingPatch('retentionChoice', 'custom', { retention: { feedDays: null } }), { retention: { feedDays: 90, logDays: 30 } });
  assert.deepEqual(settingPatch('retentionChoice', 'custom', { retention: { feedDays: 14 } }), { retention: { feedDays: 14, logDays: 14 } });
  assert.deepEqual(settingPatch('customDays', '60'), { retention: { feedDays: 60, logDays: 30 } });
  assert.equal(settingPatch('customDays', 'ten'), null);
  assert.equal(retentionChoice({ feedDays: null, logDays: 30 }), 'forever');
  assert.equal(retentionChoice({ feedDays: 365 }), 'year');
  assert.equal(retentionChoice({ feedDays: 60 }), 'custom');
  const merged = mergeSettings({ keep: 'text', alerts: { sound: false, badge: true } }, { alerts: { sound: true } });
  assert.deepEqual(merged.alerts, { sound: true, badge: true });
  assert.equal(merged.keep, 'text');
});

test('the wizard starts from the saved settings with recommended defaults', () => {
  const draft = wizardDraft({ keep: 'record', retention: { feedDays: 45, logDays: 30 }, cadence: 'fixed', fixedMinutes: 60 });
  assert.equal(draft.keep, 'record');
  assert.equal(draft.retentionChoice, 'custom');
  assert.equal(draft.customDays, 45);
  assert.equal(draft.cadence, 'fixed');
  assert.equal(draft.track.dms, true);
  assert.equal(wizardDraft({}).keep, 'thumbnail');
  assert.equal(WIZARD_STEPS.length, 10);
});

test('wizard validation', () => {
  const good = wizardDraft({});
  assert.equal(validateWizard(good).ok, true);
  for (const step of WIZARD_STEPS) assert.equal(validateWizardStep(step.id, good).ok, true, step.id);

  const nothing = { ...good, track: { yourLists: false, friendLists: false, dms: false, stories: false, posts: false } };
  assert.deepEqual(validateWizardStep('track', nothing), { ok: false, message: 'Pick at least one thing to watch.' });
  const chosenNone = { ...good, dmScope: 'chosen', dmChosen: [] };
  assert.equal(validateWizardStep('track', chosenNone).ok, false);
  assert.equal(validateWizardStep('track', { ...chosenNone, dmChosen: ['42'] }).ok, true);
  assert.equal(validateWizardStep('track', { ...chosenNone, track: { ...good.track, dms: false } }).ok, true);

  assert.equal(validateWizardStep('keep', { ...good, keep: 'all' }).ok, false);
  assert.equal(validateWizardStep('alerts', { ...good, alerts: { dailySummary: true, summaryHour: 30 } }).ok, false);
  assert.equal(validateWizardStep('alerts', { ...good, alerts: { dailySummary: false, summaryHour: 30 } }).ok, true);
  assert.match(validateWizardStep('retention', { ...good, retentionChoice: 'custom', customDays: '' }).message, /1 to 3650/);
  assert.equal(validateWizardStep('retention', { ...good, retentionChoice: 'custom', customDays: '30' }).ok, true);
  assert.equal(validateWizardStep('cadence', { ...good, cadence: 'fixed', fixedMinutes: 45 }).ok, false);
  assert.equal(validateWizardStep('cadence', { ...good, cadence: 'fixed', fixedMinutes: 360 }).ok, true);
  assert.equal(validateWizardStep('cadence', { ...good, dmPollMinutes: 1 }).ok, false);
  assert.equal(validateWizardStep('people', good, { peopleCount: 11, limit: 10, uncapped: false }).ok, false);
  assert.equal(validateWizardStep('people', good, { peopleCount: 11, limit: 10, uncapped: true }).ok, true);

  const result = validateWizard({ ...nothing, keep: 'all' });
  assert.deepEqual(result, { ok: false, step: 2, message: 'Pick at least one thing to watch.' });
});

const LOG = [
  { kind: 'request', at: at(1, 9, 0), method: 'GET', route: '/api/v1/friendships/100/followers/', label: 'you followers', status: 200, ms: 340, bytes: 12_800, outcome: 'ok' },
  { kind: 'job', at: at(1, 9, 0), job: 'lists:100', outcome: 'ok', ms: 4200 },
  { kind: 'job', at: at(1, 9, 5), job: 'lists:200', outcome: 'rate-limited', ms: 900 },
  { kind: 'request', at: at(1, 9, 5), method: 'GET', route: '/api/v1/friendships/200/following/', label: '@alex following', status: 429, ms: 120, bytes: 80, outcome: 'rate-limited' },
  { kind: 'job', at: at(1, 9, 10), job: 'dm-thread:555', outcome: 'ok', ms: 300 },
  { kind: 'job', at: at(1, 9, 11), job: 'recheck:901', outcome: 'not-found', ms: 300 },
  { kind: 'job', at: at(1, 9, 12), job: 'profile:200', outcome: 'ok', ms: 300 },
];

test('the log has one plain row per job, newest first', () => {
  const context = { people: [owner, alex], unavailable: { 901: { username: 'kim' } } };
  const rows = summarizeLog(LOG, context);
  assert.deepEqual(rows.map((row) => row.name), [
    '@alex\'s post count', 'Rechecking @kim', 'One DM chat', '@alex\'s follows and followers', 'Your follows and followers',
  ]);
  assert.deepEqual(rows.map((row) => row.outcomeText), ['Done', 'Account not found.', 'Done', 'Instagram asked to slow down.', 'Done']);
  assert.equal(rows[3].ok, false);
  assert.equal(rows[4].duration, '4.2 s');
  assert.equal(jobName('lists:777', context), 'Follows and followers');
  assert.equal(jobName('stories'), 'Stories');
  assert.equal(jobName('classify:removed-1'), 'Checking a removed account');
  assert.equal(jobName('dm-inbox'), 'DM inbox');
});

test('requests show only when asked for, and dropped maybes always show', () => {
  const snapshot = { log: LOG, events: EVENTS, people: [owner, alex], meta: { unavailable: {} } };
  const quiet = logRows(snapshot);
  assert.equal(quiet.some((row) => row.kind === 'request'), false);
  assert.equal(quiet.filter((row) => row.kind === 'dropped').length, 1);
  assert.equal(quiet.length, 6);
  const loud = logRows(snapshot, { showRequests: true });
  assert.equal(loud.filter((row) => row.kind === 'request').length, 2);
  const [limited] = requestRows(LOG);
  assert.equal(limited.name, 'GET /api/v1/friendships/200/following/');
  assert.equal(limited.detail, '@alex following · 429 · 120 ms · 80 B · Instagram asked to slow down.');
  assert.equal(requestRows([{ kind: 'request', at: 1, method: 'GET', route: '/', status: null, ms: 5, bytes: 0, outcome: 'network' }])[0].detail,
    'no answer · 5 ms · 0 B · Network error.');
  const exported = logExport(snapshot, NOW);
  assert.equal(exported.entries.length, LOG.length);
  assert.deepEqual(exported.droppedMaybes, [{ at: at(1, 9, 30), text: 'Maybe dropped: @sam unfollowed you' }]);
});

test('people cards say when someone was read and whether a read was partial', () => {
  const summary = personSummary({
    ...alex,
    counts: { followers: 1204, following: null },
    status: {
      followers: { at: NOW - 5 * MINUTE, whole: true, reason: 'clean-pass', count: 1204 },
      following: { at: NOW - 90 * MINUTE, whole: false, reason: 'withheld', count: 310 },
      error: { list: 'following', kind: 'network', text: 'Network error.', at: NOW },
    },
  }, { now: NOW, locale: 'en-US' });
  assert.equal(summary.countsText, '1,204 followers · at least 310 following');
  assert.equal(summary.readText, 'Read 5 min ago.');
  assert.equal(summary.errorText, 'Following: Network error. Will retry.');
  assert.equal(summary.partialNote, 'Following was a partial read (Instagram held some accounts back), so nobody is marked as removed from it.');
  assert.equal(personSummary({ ...alex, counts: {}, status: null }).countsText, 'Waiting for the first read.');
  const failedFirst = personSummary({ ...alex, counts: {}, status: { error: { list: 'followers', text: 'Instagram asked to slow down.' } } });
  assert.equal(failedFirst.countsText, '', 'an error replaces "waiting" instead of contradicting it');
  assert.equal(failedFirst.errorText, 'Followers: Instagram asked to slow down. Will retry.');
});

test('picking people searches the directory and skips anyone watched', () => {
  const directory = [
    { id: '1', username: 'zoe_alex', followers: true },
    { id: '2', username: 'alex', following: true },
    { id: '3', username: 'bob' },
    { id: '4', username: 'not valid!' },
  ];
  assert.deepEqual(searchDirectory(directory, '@ALEX').map((entry) => entry.id), ['2', '1']);
  assert.deepEqual(searchDirectory(directory, 'alex', { exclude: ['2'] }).map((entry) => entry.id), ['1']);
  assert.deepEqual(searchDirectory(directory, '').map((entry) => entry.id), ['2', '3', '1']);
  assert.equal(searchDirectory(directory, '', { limit: 1 }).length, 1);
});

test('small words', () => {
  assert.equal(uncapMessage(20, 1.5), 'With 20 people, each friend would be read about every 1.5 hours. More people means more requests to Instagram, which raises the chance it asks Watch to slow down.');
  assert.match(uncapMessage(20, null), /^More people means/);
  assert.equal(importSummary({ people: 1, lists: 4, events: 0 }), 'Imported 1 person, 4 lists and 0 changes.');
  assert.equal(clearConfirmed(' Clear '), true);
  assert.equal(clearConfirmed('clear all'), false);
  assert.equal(dmTrackingReady({ queries: { PolarisDirectInboxQuery: {} } }), false);
  assert.equal(dmTrackingReady({ queries: { PolarisDirectInboxQuery: {}, IGDThreadDetailQuery: {} } }), true);
});
