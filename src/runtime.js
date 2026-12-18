'use strict';

// Which process and thread this is, for a lock key (src/lock.js): the host's name, when the process started — the
// same in every thread of it (uptime is the process's), another for the next process that gets this pid, which is
// what tells a lock key of a pid's last incarnation — and the thread's id; and a task's async context (`taskScope`,
// Node's AsyncLocalStorage). src/runtime.browser.js in the browser, where the locks are Web Locks, a tab can tell none
// of it and there is no async context. Requires node:os, node:worker_threads and node:async_hooks only.

const os = require('node:os');
const { threadId } = require('node:worker_threads');
const { AsyncLocalStorage } = require('node:async_hooks');

const STARTED = Math.round(Date.now() - process.uptime() * 1000);

/** `{ host, started, threadId }` of this process and thread. */
const processInfo = () => ({ host: os.hostname(), started: STARTED, threadId });

const runInFrame = async (fn, frame) => {
  try {
    return await fn();
  } finally {
    frame.active = false;
  }
};

// A task's async context: `run(fn)` runs `fn` inside it, `inside()` says
// whether the caller is — what tells a write made from inside a transaction's
// function (which would wait for the queue the function holds) from one
// made meanwhile by anyone else. The context follows every timer and promise
// the function makes, so it carries a frame that is active only while the
// function runs: a write scheduled inside and made after it is not inside.
const taskScope = () => {
  const store = new AsyncLocalStorage();
  return {
    run: (fn) => {
      const frame = { active: true };
      return store.run(frame, () => runInFrame(fn, frame));
    },
    inside: () => store.getStore()?.active === true,
  };
};

module.exports = { processInfo, taskScope };
