'use strict';

// Browser twin of ./runtime.js, wired in through package.json#browser: a tab holds its locks through Web Locks and
// can tell nothing of a process. No requires.

/** `{ host, started, threadId }`, none of which a tab knows. */
const processInfo = () => ({ host: null, started: null, threadId: null });

module.exports = { processInfo };
