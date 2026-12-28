'use strict';

// A REAL pause of a process past its lease (SIGSTOP, as a container frozen or a laptop asleep would be): the holder
// of a slot — a process of its own, tests/utils/paused-writer.js — is stopped, this process takes the slot over once
// the lease lapsed and writes, and the holder is woken with a write already waiting for it: before a beat of its own
// could tell it anything, so what refuses the write is the medium's own check of who holds the slot. POSIX signals:
// the callers skip on Windows.

const assert = require('node:assert/strict');
const path = require('node:path');
const { fork } = require('node:child_process');

// The lease the holder and its taker ask for: long enough that a loaded machine keeps it while it is held, short
// enough that a test waits it out.
const STALE = 1500;
const INSTANCE = 'web-1';

// The holder, open: `ask(message)` answers what it says back; a holder that exits instead rejects with what it said.
const hold = async (options, staleAfter) => {
  const args = [JSON.stringify({ ...options, instance: INSTANCE, staleAfter })];
  const child = fork(path.join(__dirname, 'paused-writer.js'), args, { stdio: 'pipe' });
  let said = '';
  child.stderr.on('data', (chunk) => (said += chunk));
  const next = () =>
    new Promise((resolve, reject) => {
      const onExit = (code) => reject(new Error(`the holder exited ${code}: ${said}`));
      child.once('exit', onExit);
      child.once('message', (message) => {
        child.off('exit', onExit);
        if (message?.error === undefined) resolve(message);
        else reject(new Error(message.error));
      });
    });
  const hello = await next();
  const ask = (message) => {
    const answer = next();
    child.send(message);
    return answer;
  };
  const exited = new Promise((resolve) => child.once('exit', resolve));
  return { child, origin: hello.origin, ask, exited };
};

// The ops of a log as a walk of it found them: the sids in log order, and how many (origin, scope, seq) came twice.
const walked = (entries) => {
  const seen = new Set();
  const sids = [];
  let twice = 0;
  for (let i = 0; i < entries.length; i++) {
    const { op } = entries[i];
    const key = `${op.origin}@${op.scope ?? ''}:${op.seq}`;
    if (seen.has(key)) twice++;
    seen.add(key);
    sids.push(op.sid);
  }
  return { sids, twice };
};

/**
 * Stops the holder of the slot past its lease, takes the slot over here and wakes it. `options` are the holder's
 * (`{ engine: 'sqlite', file, path }` or `{ url, name, path }`), `open(lock, writers)` opens the same database in
 * this process, `staleAfter` the lease of both. Answers what happened: `{ sameOrigin, before, woken, again, sids, twice, held }` — the holder's
 * writes before the stop, at its waking and after (`{ ok, code }`), the log's sids in order as a fresh open of the
 * instance reads it, how many ops it holds twice, and whether the records `before`, `after-1` and `after-2` are there.
 */
const pausedPastLease = async (t, { options, open, staleAfter = STALE }) => {
  const lock = { mode: 'wait', staleAfter, poll: 25, timeout: 60_000 };
  const writers = { mode: 'many', instance: INSTANCE };
  const holder = await hold(options, staleAfter);
  let isStopped = false;
  t.after(() => {
    // Never left stopped, whatever failed: a stopped process outlives its parent.
    if (isStopped) process.kill(holder.child.pid, 'SIGCONT');
    holder.child.kill('SIGKILL');
  });
  const before = (await holder.ask({ write: 'before' })).wrote;
  process.kill(holder.child.pid, 'SIGSTOP');
  isStopped = true;
  // Waited for, not slept: the open returns once the holder's lease lapsed — nothing of the holder runs, no beat.
  const mine = await open(lock, writers);
  t.after(() => mine.close().catch(() => {}));
  const sameOrigin = mine.stats().writers.origin === holder.origin;
  for (let i = 0; i < 3; i++) await mine.set(`taker-${i}`, { by: 'taker' });
  // Asked while stopped: the write is what the holder does first when it wakes.
  const waking = holder.ask({ write: 'after-1' });
  process.kill(holder.child.pid, 'SIGCONT');
  isStopped = false;
  const woken = (await waking).wrote;
  const again = (await holder.ask({ write: 'after-2' })).wrote;
  await mine.set('taker-3', { by: 'taker' });
  holder.child.send({ stop: true });
  await holder.exited;
  await mine.close();
  const fresh = await open(lock, writers);
  t.after(() => fresh.close().catch(() => {}));
  const { sids, twice } = walked(fresh.log.since(null) ?? []);
  const held = {};
  for (const sid of ['before', 'after-1', 'after-2', 'taker-0', 'taker-3']) held[sid] = (await fresh.get(sid)) !== null;
  // Closed here: a caller's medium (a driver's client) may close before the hooks above run.
  await fresh.close();
  return { sameOrigin, before, woken, again, sids, twice, held };
};

/** What `pausedPastLease` must have found, whatever the medium: the holder fenced, the log the taker's from its first op. */
const assertTakenOver = (told) => {
  assert.strictEqual(told.sameOrigin, true, 'the slot taken over is the same node');
  assert.deepStrictEqual(told.before, { ok: true, code: null }, 'the holder wrote while it held its slot');
  // The write that waited for it: refused by the medium (the lease lost there), or by the instance where its own
  // beat came first — never landed.
  assert.strictEqual(told.woken.ok, false);
  assert.ok(['ALX_ERR_LEASE_LOST', 'ALX_ERR_READ_ONLY'].includes(told.woken.code), told.woken.code);
  assert.deepStrictEqual(told.again, { ok: false, code: 'ALX_ERR_READ_ONLY' }, 'read-only from the loss on');
  const there = { before: true, 'after-1': false, 'after-2': false, 'taker-0': true, 'taker-3': true };
  assert.deepStrictEqual(told.held, there);
  assert.strictEqual(told.twice, 0, 'no op of an origin and seq twice');
  assert.deepStrictEqual(
    told.sids.slice(told.sids.indexOf('taker-0')),
    ['taker-0', 'taker-1', 'taker-2', 'taker-3'],
    'nothing of the woken holder after the first op of the taker',
  );
};

module.exports = { pausedPastLease, assertTakenOver };
