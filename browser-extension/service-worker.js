// Entry point for the extension's background worker. The build bundles this
// file with the Watch engine into one classic service-worker script.
import { createWatchHost } from './watch-host.js';

const host = createWatchHost({ chrome, fetchImpl: (url, init) => globalThis.fetch(url, init) });
host.attach();
