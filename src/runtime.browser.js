'use strict';

// Browser twin of ./runtime.js, wired in through package.json#browser: a tab holds its locks through Web Locks and
// can tell nothing of a process, and has no async context. No requires.

/** `{ host, started, threadId, space }`, none of which a tab knows. */
const processInfo = () => ({ host: null, started: null, threadId: null, space: null });

// No async context in the browser: a write from inside a transaction's function is not told apart
// from one made meanwhile (it waits for the queue the function holds — the documented caveat).
const taskScope = () => ({ run: (fn) => fn(), inside: () => false, holds: () => false });

module.exports = { processInfo, taskScope };
