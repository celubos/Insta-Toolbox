// Loads the built 5.0 extension (dist/browser-extension) into a fresh Google
// Chrome profile and checks that:
// - the worker starts, installs its header rule (limited to its own requests)
//   and its check alarm;
// - first install opens Watch setup, and every dashboard section renders with
//   one live region and no page errors;
// - nothing is sent to Instagram before the user asks (setup not finished).
// It never opens Instagram.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { PipeCdpClient, attachToTarget, evaluate, findChrome, waitFor } from './lib/cdp-pipe.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = path.join(root, 'test-results', 'browser-extension-acceptance');
const profile = path.join(results, 'profile');
const extensionRoot = path.join(root, 'dist', 'browser-extension');

async function run() {
  const chromePath = await findChrome();
  await rm(results, { recursive: true, force: true });
  await mkdir(profile, { recursive: true });
  const args = [
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
    '--disable-default-apps', '--enable-unsafe-extension-debugging', '--remote-debugging-pipe',
    `--user-data-dir=${profile}`, '--window-position=-32000,-32000', '--window-size=1280,900', 'about:blank',
  ];
  if (process.platform === 'linux' && process.env.INSTA_TOOLBOX_CHROME_ACCEPTANCE_NO_SANDBOX === '1') args.unshift('--no-sandbox');
  const chrome = spawn(chromePath, args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true });
  const browser = new PipeCdpClient(chrome.stdio[4], chrome.stdio[3]);
  const instagramRequests = [];
  try {
    await browser.send('Browser.getVersion', {}, 15_000);
    const { id } = await browser.send('Extensions.loadUnpacked', { path: extensionRoot });
    assert.match(id, /^[a-p]{32}$/);
    const targets = async () => (await browser.send('Target.getTargets')).targetInfos;

    // Worker: rule and alarm.
    const workerTarget = await waitFor(async () => (await targets()).find((target) => target.type === 'service_worker'
      && target.url === `chrome-extension://${id}/service-worker.js`), 'extension service worker');
    const worker = await attachToTarget(browser, workerTarget.targetId);
    await worker.send('Network.enable').catch(() => {});
    browser.onEvent((message) => {
      if (message.method === 'Network.requestWillBeSent' && /instagram\.com/.test(message.params?.request?.url || '')) {
        instagramRequests.push(message.params.request.url);
      }
    });
    const rules = await waitFor(async () => {
      const value = await evaluate(worker, 'chrome.declarativeNetRequest.getSessionRules()');
      return value?.length ? value : null;
    }, 'the header rule');
    assert.equal(rules.length, 1);
    assert.deepEqual(rules[0].condition.initiatorDomains, [id], 'the rule touches only this extension\'s requests');
    assert.deepEqual(rules[0].action.requestHeaders.map((header) => header.header).sort(), ['origin', 'referer', 'sec-fetch-site']);
    const alarm = await waitFor(() => evaluate(worker, "chrome.alarms.get('watch-tick')"), 'the check alarm');
    assert.equal(alarm.periodInMinutes, 1);

    // Setup opens by itself on first install.
    const setupTarget = await waitFor(async () => (await targets()).find((target) => target.type === 'page'
      && target.url.startsWith(`chrome-extension://${id}/dashboard.html`)), 'the Watch setup page');
    assert.match(setupTarget.url, /#setup$/);
    const page = await attachToTarget(browser, setupTarget.targetId);
    const errors = [];
    browser.onEvent((message) => {
      if (message.sessionId !== page.sessionId) return;
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails?.exception?.description || 'exception');
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') errors.push(JSON.stringify(message.params.args?.map((arg) => arg.value)));
    });
    await page.send('Runtime.enable');
    await page.send('Page.reload');
    await waitFor(() => evaluate(page, "document.readyState === 'complete' && document.body.innerText.includes('Watch')"), 'dashboard render');
    const status = await waitFor(() => evaluate(page, `(() => {
      const live = [...document.querySelectorAll('[aria-live]')].filter((node) => node.offsetParent !== null || node.getClientRects().length);
      return live.length === 1 && live[0].textContent.trim() ? live[0].textContent.trim() : null;
    })()`), 'one live status region');
    assert.match(status, /Setting up/);
    for (const section of ['setup', 'feed', 'people', 'kept', 'log', 'settings']) {
      await evaluate(page, `location.hash = '#${section}'`);
      await waitFor(() => evaluate(page, `(() => {
        const panel = document.querySelector('#panel-${section}');
        return Boolean(panel && !panel.hidden && panel.getClientRects().length);
      })()`), `the ${section} section`);
      const small = await evaluate(page, `[...document.querySelectorAll('button, select, input:not([type=checkbox]):not([type=radio]):not([type=file])')]
        .filter((node) => node.getClientRects().length && node.getBoundingClientRect().height < 43.5).map((node) => node.textContent.trim() || node.name || node.id).slice(0, 5)`);
      assert.deepEqual(small, [], `${section}: controls are at least 44px tall`);
      const scroll = await evaluate(page, 'document.documentElement.scrollWidth <= innerWidth + 1');
      assert.equal(scroll, true, `${section}: no sideways scroll`);
    }
    // Give the alarm a moment: setup is not finished, so nothing goes out.
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    assert.deepEqual(instagramRequests, [], 'nothing is sent to Instagram before setup asks');
    assert.deepEqual(errors, [], 'the dashboard logged no errors');
    console.log(`Browser extension acceptance passed: worker rule and alarm, setup on install, six dashboard sections, no Instagram requests (${id}).`);
  } finally {
    chrome.kill();
  }
}

await run();
