'use strict';

// Which process and thread this is, for a lock key (src/lock.js): the host's name, when the process started — the
// same in every thread of it (uptime is the process's), another for the next process that gets this pid, which is
// what tells a lock key of a pid's last incarnation — and the thread's id. src/runtime.browser.js in the browser,
// where the locks are Web Locks and a tab can tell none of it. Requires node:os and node:worker_threads only.

const os = require('node:os');
const { threadId } = require('node:worker_threads');

const STARTED = Math.round(Date.now() - process.uptime() * 1000);

/** `{ host, started, threadId }` of this process and thread. */
const processInfo = () => ({ host: os.hostname(), started: STARTED, threadId });

module.exports = { processInfo };
