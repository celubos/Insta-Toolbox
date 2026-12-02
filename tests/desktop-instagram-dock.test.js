import assert from 'node:assert/strict';
import test from 'node:test';

import { DOCK_FALLBACK_BOUNDS, createInstagramDock, dockBounds } from '../desktop/instagram-dock.mjs';
import { INSTAGRAM_WEB_PREFERENCES } from '../desktop/watch-window.mjs';

function fakeElectron() {
  const views = [];
  const windows = [];
  class FakeContentView {
    constructor(owner) { this.owner = owner; this.children = []; }
    addChildView(view) { this.children.push(view); }
    removeChildView(view) {
      const index = this.children.indexOf(view);
      if (index < 0) throw new Error('not a child');
      this.children.splice(index, 1);
    }
  }
  class FakeWebContentsView {
    constructor(options) {
      this.options = options;
      this.bounds = null;
      this.visible = true;
      this.loaded = [];
      this.events = {};
      this.destroyed = false;
      this.webContents = {
        on: (name, handler) => { this.events[name] = handler; },
        setWindowOpenHandler: (handler) => { this.openHandler = handler; },
        loadURL: (url) => { this.loaded.push(url); return Promise.resolve(); },
        isDestroyed: () => this.destroyed,
        reload: () => this.loaded.push('reload'),
        close: () => { this.destroyed = true; },
        navigationHistory: { canGoBack: () => true, goBack: () => this.loaded.push('back'), canGoForward: () => false, goForward: () => {} },
      };
      views.push(this);
    }
    setBounds(bounds) { this.bounds = bounds; }
    setVisible(value) { this.visible = value; }
  }
  class FakeWindow {
    constructor(options = {}) {
      this.options = options;
      this.contentView = new FakeContentView(this);
      this.events = {};
      this.destroyed = false;
      this.shown = 0;
      this.title = '';
      this.webContents = { getZoomFactor: () => 1.25 };
      windows.push(this);
    }
    on(name, handler) { this.events[name] = handler; }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    getContentBounds() { return { x: 50, y: 50, width: 900, height: 700 }; }
    setTitle(title) { this.title = title; }
    show() { this.shown += 1; }
    focus() {}
    close() { this.events.close?.({}); this.destroyed = true; this.events.closed?.(); }
    destroy() { this.destroyed = true; }
  }
  return { FakeWebContentsView, FakeWindow, views, windows };
}

function dockFor(fake, { host = new fake.FakeWindow({ watch: true }) } = {}) {
  const calls = [];
  let current = host;
  const dock = createInstagramDock({
    WebContentsView: fake.FakeWebContentsView,
    BaseWindow: fake.FakeWindow,
    shell: { openExternal: async () => {} },
    ensureSession: () => calls.push('session'),
    getHost: ({ create }) => {
      if (!current && create) {
        current = new fake.FakeWindow({ watch: true, hidden: true });
        calls.push('host-created');
      }
      return current;
    },
    showTab: () => calls.push('tab'),
    onState: (state) => calls.push(['state', state.mode]),
  });
  return { dock, calls, host: () => current };
}

test('the frame rectangle is scaled to the window zoom and must have a size', () => {
  assert.deepEqual(dockBounds({ x: 10.4, y: 120, width: 800, height: 600 }, 1.5), { x: 16, y: 180, width: 1200, height: 900 });
  assert.equal(dockBounds({ x: 0, y: 0, width: 0, height: 600 }), null);
  assert.equal(dockBounds({ x: 'a', y: 0, width: 10, height: 10 }), null);
  assert.equal(dockBounds(null), null);
  assert.deepEqual(dockBounds({ x: -5, y: -5, width: 10, height: 10 }), { x: 0, y: 0, width: 10, height: 10 });
});

test('Instagram sits over the tab\'s frame, and stays in the window, hidden, on other tabs', () => {
  const fake = fakeElectron();
  const { dock, calls, host } = dockFor(fake);
  assert.equal(fake.views.length, 0, 'nothing loads before Instagram is shown');
  dock.setFrame({ x: 0, y: 100, width: 800, height: 500 });
  const [view] = fake.views;
  assert.deepEqual(view.options.webPreferences, { ...INSTAGRAM_WEB_PREFERENCES }, 'the same sandboxed, preload-free page as before');
  assert.equal(calls[0], 'session', 'the session rules apply before the first page');
  assert.deepEqual(view.loaded, ['https://www.instagram.com/']);
  assert.deepEqual(host().contentView.children, [view]);
  assert.deepEqual(view.bounds, { x: 0, y: 125, width: 1000, height: 625 }, 'scaled by the window zoom');
  assert.equal(view.visible, true);
  dock.setFrame(null);
  assert.equal(view.visible, false);
  assert.deepEqual(view.bounds, { x: 0, y: 125, width: 1000, height: 625 }, 'it keeps its size, so its page stays laid out');
  assert.deepEqual(host().contentView.children, [view]);
  assert.equal(typeof view.openHandler, 'function', 'the navigation rules are in place');
});

test('Pop out moves the same page into its own window; closing that window docks it back', () => {
  const fake = fakeElectron();
  const { dock, calls, host } = dockFor(fake);
  dock.setFrame({ x: 0, y: 100, width: 800, height: 500 });
  const [view] = fake.views;
  assert.deepEqual(dock.popOut(), { mode: 'popped' });
  const popout = fake.windows.at(-1);
  assert.equal(popout.options.title, 'Instagram · Insta Toolbox');
  assert.deepEqual(popout.contentView.children, [view]);
  assert.deepEqual(host().contentView.children, []);
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 900, height: 700 });
  assert.equal(view.visible, true);
  assert.equal(fake.views.length, 1, 'nothing reloads');
  assert.deepEqual(view.loaded, ['https://www.instagram.com/']);
  view.events['page-title-updated']({}, '(2) Instagram');
  assert.equal(popout.title, '(2) Instagram · Insta Toolbox');
  assert.deepEqual(dock.show('https://www.instagram.com/someone/'), { mode: 'popped' });
  assert.equal(popout.shown, 2, 'Show brings the pop-out forward');
  assert.ok(!calls.includes('tab'));

  popout.close();
  assert.deepEqual(dock.state(), { mode: 'docked' });
  assert.deepEqual(host().contentView.children, [view], 'back in the Watch window');
  assert.deepEqual(popout.contentView.children, []);
  assert.deepEqual(calls.filter((call) => Array.isArray(call)), [['state', 'popped'], ['state', 'docked']]);

  dock.popOut();
  const second = fake.windows.at(-1);
  assert.deepEqual(dock.dockBack(), { mode: 'docked' });
  assert.equal(second.destroyed, true, 'Bring it back closes the pop-out');
  assert.deepEqual(host().contentView.children, [view]);
});

test('Show switches to the tab; Live Like Me gets a laid-out page even with no window open', () => {
  const fake = fakeElectron();
  const { dock, calls, host } = dockFor(fake, { host: null });
  assert.equal(dock.forLive({ create: false }), null);
  const page = dock.forLive();
  assert.ok(calls.includes('host-created'), 'a hidden Watch window holds the page');
  const [view] = fake.views;
  assert.equal(page.webContents, view.webContents);
  assert.deepEqual(host().contentView.children, [view]);
  assert.deepEqual(view.bounds, { ...DOCK_FALLBACK_BOUNDS });
  assert.equal(view.visible, false);
  assert.equal(page.isDestroyed(), false);

  dock.show('https://www.instagram.com/p/AbCdE1/');
  assert.ok(calls.includes('tab'));
  assert.equal(view.loaded.at(-1), 'https://www.instagram.com/p/AbCdE1/');
  dock.show('https://evil.example/');
  assert.equal(view.loaded.at(-1), 'https://www.instagram.com/p/AbCdE1/', 'other sites never load here');

  dock.navigate('back');
  dock.navigate('reload');
  dock.navigate('home');
  assert.deepEqual(view.loaded.slice(-3), ['back', 'reload', 'https://www.instagram.com/']);
  assert.throws(() => dock.navigate('javascript'), /Unknown action/);

  // The Watch window closing for good takes the page with it; the next use
  // builds a fresh one.
  dock.hostClosed(host());
  view.destroyed = true;
  assert.equal(page.isDestroyed(), true);
  dock.forLive();
  assert.equal(fake.views.length, 2);
});
