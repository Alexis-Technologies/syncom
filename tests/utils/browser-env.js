'use strict';

// Runs the SHARED modules (storage.js, log.js, ...) the way a bundler that
// honours package.json#browser would: every `./src/x.js` the map redirects is
// primed in require.cache with its `x.browser.js` twin BEFORE the shared
// module is loaded, so its nested requires resolve to the browser halves.
// Requiring `src/index.browser.js` alone does not do that under Node — it
// names the browser variants directly, but log.js still says
// `require('./fsi.js')`, which Node resolves literally.
//
// Use this from a test file that never loads the node barrel: the cache
// priming is process-wide, and `node --test` gives every file its own process.

const path = require('node:path');
const Module = require('node:module');
const { webcrypto } = require('node:crypto');
const { installMockOpfs } = require('./mock-opfs.js');

const ROOT = path.join(__dirname, '..', '..');
const pkg = require('../../package.json');

// A browser has Web Locks: the halves lock a path through them, as in every browser OPFS runs in (a lock file
// there would need an exclusive create OPFS lacks). `{ locks: false }` leaves them out.
const installBrowserGlobals = ({ locks = true } = {}) => {
  const opfs = installMockOpfs();
  const webLocks = locks ? installMockLocks() : null;
  const prevCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', {
    value: webcrypto,
    configurable: true,
    writable: true,
    enumerable: true,
  });
  if (typeof globalThis.btoa !== 'function') {
    globalThis.btoa = (s) => Buffer.from(s, 'latin1').toString('base64');
  }
  if (typeof globalThis.atob !== 'function') {
    globalThis.atob = (s) => Buffer.from(s, 'base64').toString('latin1');
  }
  const uninstall = () => {
    webLocks?.uninstall();
    opfs.uninstall();
    if (prevCrypto) {
      Object.defineProperty(globalThis, 'crypto', prevCrypto);
    } else {
      delete globalThis.crypto;
    }
  };
  return { opfs, uninstall };
};

// Primes the cache from the package.json#browser map, ONCE, before any shared
// module is loaded: a twin calls `prime()` right after requiring this helper
// and before its suite (whatever the suite loads — the mesh, a memory link,
// src/utils.js among them — then resolves to the browser halves too); a shared
// module loaded before the priming is a throw, never a browser run that runs
// on a node half unseen (review №6, M-4). The browser halves touch no global
// at load (navigator.storage, crypto.subtle are read inside their
// functions), so `installBrowserGlobals()` may come before or after.
let primed = false;
const prime = () => {
  if (primed) {
    return;
  }
  primed = true;
  for (const [from, to] of Object.entries(pkg.browser)) {
    // Only the split leaves are primed; the barrel itself is required LAST,
    // once every twin is in place — requiring it first would load the whole
    // graph with the node halves before the loop reached them.
    if (!from.startsWith('./src/') || from === './src/index.js') {
      continue;
    }
    const nodePath = path.join(ROOT, from);
    if (require.cache[nodePath]) {
      throw new Error(`browser-env: ${from} was loaded before the priming — call prime() before requiring the suite`);
    }
    const twin = new Module(nodePath, module);
    twin.filename = nodePath;
    twin.paths = Module._nodeModulePaths(path.dirname(nodePath));
    twin.exports = require(path.join(ROOT, to));
    twin.loaded = true;
    require.cache[nodePath] = twin;
  }
};

// The browser barrel — the same module graph a browser bundle contains; primed first where no one did.
const requireBrowserBarrel = () => {
  prime();
  return require('../../src/index.browser.js');
};

// The same graph with every shipped plugin registered (src/all/all.js): the
// barrel it requires is primed with the browser one first.
const requireBrowserAll = () => {
  const browser = requireBrowserBarrel();
  const nodePath = path.join(ROOT, 'src', 'index.js');
  if (!require.cache[nodePath]) {
    const twin = new Module(nodePath, module);
    twin.filename = nodePath;
    twin.paths = Module._nodeModulePaths(path.dirname(nodePath));
    twin.exports = browser;
    twin.loaded = true;
    require.cache[nodePath] = twin;
  }
  return require('../../src/all/all.js');
};

// A Web Locks API on the mock navigator: exclusive, by name, with the
// `ifAvailable` answer of `null`, `steal` (the holder's request rejects with an
// AbortError, its callback runs on), and `query()`'s snapshot of what is held —
// what src/lock.js reads of the real one.
const installMockLocks = () => {
  const held = new Map();
  // The rejection of each holder's request, by name: what a steal calls.
  const holders = new Map();
  const request = async (name, options, callback) => {
    if (typeof options === 'function') {
      [options, callback] = [{}, options];
    }
    if (options.steal && held.has(name)) {
      const holder = holders.get(name);
      held.delete(name);
      holders.delete(name);
      holder?.(Object.assign(new Error('The lock was stolen'), { name: 'AbortError' }));
    }
    while (held.has(name)) {
      if (options.ifAvailable) {
        return callback(null);
      }
      // A wait ends with its signal, as the platform's: the request rejects with the signal's reason.
      const signal = options.signal;
      if (signal?.aborted) throw signal.reason;
      const aborted = new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      await Promise.race([held.get(name), aborted]);
    }
    let release = null;
    held.set(name, new Promise((resolve) => (release = resolve)));
    const stolen = Promise.withResolvers();
    holders.set(name, stolen.reject);
    const mine = held.get(name);
    try {
      return await Promise.race([callback({ name, mode: 'exclusive' }), stolen.promise]);
    } finally {
      // A request stolen from lets go of nothing: the name is the thief's.
      if (held.get(name) === mine) {
        held.delete(name);
        holders.delete(name);
      }
      release();
    }
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis.navigator, 'locks');
  const query = async () => {
    const snapshot = { held: [], pending: [] };
    for (const name of held.keys()) snapshot.held.push({ name, mode: 'exclusive' });
    return snapshot;
  };
  globalThis.navigator.locks = { request, query, held: () => [...held.keys()] };
  // What tells src/lock.js it is in a browser (Node has navigator.locks too).
  const hadSelf = Object.hasOwn(globalThis, 'self');
  if (!hadSelf) {
    globalThis.self = globalThis;
  }
  return {
    uninstall: () => {
      if (previous === undefined) delete globalThis.navigator.locks;
      else Object.defineProperty(globalThis.navigator, 'locks', previous);
      if (!hadSelf) {
        delete globalThis.self;
      }
    },
  };
};

module.exports = { installBrowserGlobals, requireBrowserBarrel, requireBrowserAll, installMockLocks, prime };
