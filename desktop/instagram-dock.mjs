// Instagram inside the app: one page, docked in the Watch window's Instagram
// tab or popped out into a window of its own.
//
// - The page is a WebContentsView with the same rules as before: its own
//   persistent session (persist:instagram), sandboxed, context-isolated, no
//   preload, navigation kept on https://www.instagram.com and every other
//   link sent to the system browser (see watch-window.mjs).
// - Docked, it sits exactly over the Instagram tab's frame, whose position
//   the dashboard reports. On other tabs it stays in the window, hidden, at
//   its last size, so Live Like Me can keep working in it.
// - Pop out moves the same page (nothing reloads) into its own window.
//   Closing that window docks it back.
//
// Electron classes come in as arguments, so this runs under plain Node in
// tests with fakes.

import {
  INSTAGRAM_HOME, INSTAGRAM_WEB_PREFERENCES, allowInstagramNavigation, guardInstagramContents,
} from './watch-window.mjs';

export const DOCK_FALLBACK_BOUNDS = Object.freeze({ x: 0, y: 0, width: 1100, height: 820 });
export const POPOUT_SIZE = Object.freeze({ width: 1100, height: 900 });
const MAX_SIDE = 20_000;
const NAV_ACTIONS = Object.freeze(['back', 'forward', 'reload', 'home']);

// The frame's rectangle from the dashboard (CSS pixels), scaled to the
// window's zoom, as whole numbers; null when it is missing or empty.
export function dockBounds(rect, zoom = 1) {
  if (!rect || typeof rect !== 'object') return null;
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const value = (key) => Number(rect[key]);
  if (!['x', 'y', 'width', 'height'].every((key) => Number.isFinite(value(key)))) return null;
  const bounds = {
    x: Math.max(0, Math.round(value('x') * scale)),
    y: Math.max(0, Math.round(value('y') * scale)),
    width: Math.min(MAX_SIDE, Math.round(value('width') * scale)),
    height: Math.min(MAX_SIDE, Math.round(value('height') * scale)),
  };
  return bounds.width >= 1 && bounds.height >= 1 ? bounds : null;
}

export function createInstagramDock({
  WebContentsView,
  BaseWindow,
  shell,
  iconPath,
  // Applies the session rules before the first page loads.
  ensureSession = () => {},
  // The Watch window: getHost({ create, show }) returns it (creating it
  // hidden when asked), or null.
  getHost,
  // Shows the Watch window on its Instagram tab.
  showTab = () => {},
  // Called when Instagram docks or pops out.
  onState = () => {},
  log = () => {},
}) {
  if (typeof WebContentsView !== 'function' || typeof BaseWindow !== 'function' || typeof getHost !== 'function') {
    throw new TypeError('createInstagramDock needs WebContentsView, BaseWindow and getHost');
  }
  let view = null;
  let parent = null;
  let popout = null;
  let frame = null;
  let lastBounds = { ...DOCK_FALLBACK_BOUNDS };

  const alive = (window) => Boolean(window) && !window.isDestroyed?.();
  const viewAlive = () => Boolean(view) && !view.webContents.isDestroyed?.();

  function load(url) {
    const target = allowInstagramNavigation(url) ? url : INSTAGRAM_HOME;
    void Promise.resolve(view.webContents.loadURL(target)).catch((error) => log(`Instagram did not load: ${error?.message || error}`));
  }

  function ensureView() {
    if (viewAlive()) return view;
    ensureSession();
    view = new WebContentsView({ webPreferences: { ...INSTAGRAM_WEB_PREFERENCES } });
    parent = null;
    guardInstagramContents(view.webContents, { shell, open: (url) => load(url) });
    view.webContents.on?.('page-title-updated', (_event, title) => {
      if (alive(popout)) popout.setTitle(`${title || 'Instagram'} · Insta Toolbox`);
    });
    load(INSTAGRAM_HOME);
    return view;
  }

  function moveTo(window) {
    if (parent === window) return;
    if (alive(parent)) {
      try { parent.contentView.removeChildView(view); } catch { /* the old window is going away */ }
    }
    window.contentView.addChildView(view);
    parent = window;
  }

  // Puts the page where it belongs: in the pop-out, over the tab's frame,
  // or hidden in the Watch window. `create` builds a hidden Watch window
  // when none exists (Live Like Me needs a laid-out page).
  function place({ create = false } = {}) {
    if (!viewAlive()) return;
    if (alive(popout)) {
      moveTo(popout);
      const { width, height } = popout.getContentBounds();
      view.setBounds({ x: 0, y: 0, width, height });
      view.setVisible(true);
      return;
    }
    const host = getHost({ create, show: false });
    if (!alive(host)) return;
    moveTo(host);
    const bounds = frame ? dockBounds(frame, host.webContents?.getZoomFactor?.() ?? 1) : null;
    if (bounds) lastBounds = bounds;
    view.setBounds(bounds || lastBounds);
    view.setVisible(Boolean(bounds));
  }

  function reveal(window) {
    if (window.isMinimized?.()) window.restore();
    window.show();
    window.focus();
  }

  function state() {
    return { mode: alive(popout) ? 'popped' : 'docked' };
  }

  // `closing`: the pop-out is already closing itself.
  function dockBack({ closing = false } = {}) {
    if (!popout) return state();
    const window = popout;
    popout = null;
    place();
    if (alive(window)) {
      try { window.contentView.removeChildView(view); } catch { /* closing anyway */ }
      if (parent === window) parent = null;
      if (!closing) window.close();
    }
    onState(state());
    return state();
  }

  function popOut() {
    ensureView();
    if (alive(popout)) {
      reveal(popout);
      return state();
    }
    const window = new BaseWindow({
      ...POPOUT_SIZE,
      minWidth: 420,
      minHeight: 560,
      title: 'Instagram · Insta Toolbox',
      icon: iconPath,
      autoHideMenuBar: true,
      backgroundColor: '#000000',
      show: false,
    });
    popout = window;
    window.on('resize', () => { if (popout === window) place(); });
    // Closing the pop-out brings Instagram back into its tab.
    window.on('close', () => { if (popout === window) dockBack({ closing: true }); });
    window.on('closed', () => { if (parent === window) parent = null; });
    place();
    window.show();
    onState(state());
    return state();
  }

  return Object.freeze({
    // The Instagram tab's frame: a rectangle while the tab is on screen,
    // null when another tab is.
    setFrame(rect) {
      frame = rect && typeof rect === 'object' ? { ...rect } : null;
      if (frame) ensureView();
      place();
      return state();
    },
    // Show Instagram where it is: the pop-out, or the Watch window's tab.
    show(url) {
      ensureView();
      if (url && allowInstagramNavigation(url)) load(url);
      if (alive(popout)) reveal(popout);
      else showTab();
      return state();
    },
    popOut,
    dockBack: () => dockBack(),
    navigate(action) {
      if (!NAV_ACTIONS.includes(action)) throw new Error('Unknown action.');
      ensureView();
      const contents = view.webContents;
      const history = contents.navigationHistory;
      if (action === 'back' && history?.canGoBack?.()) history.goBack();
      else if (action === 'forward' && history?.canGoForward?.()) history.goForward();
      else if (action === 'reload') contents.reload();
      else if (action === 'home') load(INSTAGRAM_HOME);
      return state();
    },
    // For Live Like Me: the page, laid out even while nobody looks at it.
    forLive({ create = true } = {}) {
      if (!viewAlive()) {
        if (!create) return null;
        ensureView();
      }
      place({ create });
      return { webContents: view.webContents, isDestroyed: () => !viewAlive() };
    },
    // The Watch window is going away: keep the page out of it.
    hostClosed(window) {
      if (parent === window) parent = null;
    },
    state,
    dispose() {
      if (alive(popout)) {
        const window = popout;
        popout = null;
        window.destroy();
      }
      if (viewAlive()) view.webContents.close?.();
      view = null;
      parent = null;
    },
  });
}
