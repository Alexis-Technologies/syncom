'use strict';

// Which process and thread this is, for a lock key (src/lock.js): the host's name, when the process started — the
// same in every thread of it (uptime is the process's), another for the next process that gets this pid, which is
// what tells a lock key of a pid's last incarnation — the thread's id, and the SPACE the process's pid is a pid of;
// and a task's async context (`taskScope`, Node's AsyncLocalStorage). src/runtime.browser.js in the browser, where
// the locks are Web Locks, a tab can tell none of it and there is no async context. Requires node:fs, node:os,
// node:worker_threads and node:async_hooks only.

const fs = require('node:fs');
const os = require('node:os');
const { threadId } = require('node:worker_threads');
const { AsyncLocalStorage } = require('node:async_hooks');

const STARTED = Math.round(Date.now() - process.uptime() * 1000);

/**
 * The space a pid of this process is a pid of, read through `files` (node:fs's two calls): the kernel's boot and the
 * pid namespace, as Linux names them — two processes of one space see each other's pids, and a start time of the one
 * means something to the other. Two containers given one host name over one volume are two spaces, each with a pid
 * 1 of its own; so is one machine before and after a reboot. Null where the platform tells neither.
 */
const spaceFrom = (files) => {
  try {
    const boot = files.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const pids = files.readlinkSync('/proc/self/ns/pid');
    return boot === '' || pids === '' ? null : `${boot} ${pids}`;
  } catch {
    return null;
  }
};

// Read once, at the first lock: nothing of it moves while the process runs.
let space;

/** `{ host, started, threadId, space }` of this process and thread. */
const processInfo = () => {
  if (space === undefined) space = spaceFrom(fs);
  return { host: os.hostname(), started: STARTED, threadId, space };
};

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
// A frame may carry a `tag` — `run(fn, tag)` — and `holds(tag)` says whether
// a function run under that tag is still running around the caller, however
// many frames up: ONE scope then tells the functions of many names apart (the
// named locks': a scope a name was a context a name, kept for good).
const taskScope = () => {
  const store = new AsyncLocalStorage();
  return {
    run: (fn, tag) => {
      const frame = { active: true, tag, outer: store.getStore() };
      return store.run(frame, () => runInFrame(fn, frame));
    },
    inside: () => store.getStore()?.active === true,
    holds: (tag) => {
      for (let frame = store.getStore(); frame !== undefined; frame = frame.outer) {
        if (frame.active && frame.tag === tag) return true;
      }
      return false;
    },
  };
};

module.exports = { spaceFrom, processInfo, taskScope };
