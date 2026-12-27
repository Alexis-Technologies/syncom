'use strict';

// Exclusive open over a lockfile: a second instance is refused or waits, a
// stale file is taken over, a failed open lets go, and `lock: false` opts out.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const syncom = require('../src/all/all.js');
const { acquireLock, LOCK_FILE } = require('../src/lock.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');

const openTemp = async (t, options = {}) => {
  const dir = await createTemp();
  t.after(() => cleanupTemp(dir));
  return { dir, open: (more = {}) => syncom.createDatabase({ path: dir, logger: false, ...options, ...more }) };
};

describe('Exclusive open (lockfile)', () => {
  it('should refuse a second instance with LOCKED, and free the directory on close()', async (t2) => {
    const { dir, open: createDatabase } = await openTemp(t2);
    const first = await createDatabase();
    const lock = JSON.parse(await fs.readFile(path.join(dir, LOCK_FILE), 'utf8'));
    assert.strictEqual(lock.pid, process.pid);
    assert.strictEqual(typeof lock.id, 'string');
    assert.strictEqual(typeof lock.since, 'number');
    await assert.rejects(() => createDatabase(), {
      code: 'ALX_ERR_LOCKED',
      message: /is open in this process already/,
    });
    await assert.rejects(() => createDatabase({ lock: 'fail' }), { code: 'ALX_ERR_LOCKED' });
    await first.close();
    await assert.rejects(() => fs.stat(path.join(dir, LOCK_FILE)), { code: 'ENOENT' });
    const second = await createDatabase();
    await second.close();
  });

  it("should resolve 'wait' once the holder closes, and not look with false", async (t2) => {
    const { open: createDatabase } = await openTemp(t2);
    const first = await createDatabase();
    let resolved = false;
    const waiting = createDatabase({ lock: 'wait' }).then((storage) => {
      resolved = true;
      return storage;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.strictEqual(resolved, false, 'still held');
    await first.close();
    const second = await waiting;
    assert.strictEqual(resolved, true);
    const third = await createDatabase({ lock: false });
    await second.close();
    await third.close();
  });

  it('should take over a stale lockfile: a dead pid, or an old one with no pid', async (t2) => {
    const { dir, open: createDatabase } = await openTemp(t2);
    // A pid means something within one space of pids (src/runtime.js): the lock names this process's.
    const { space } = require('../src/runtime.js').processInfo();
    const gone = { pid: 2 ** 31 - 1, id: 'gone', since: Date.now(), space };
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify(gone));
    const takenOver = await createDatabase();
    assert.notStrictEqual(JSON.parse(await fs.readFile(path.join(dir, LOCK_FILE), 'utf8')).id, 'gone');
    await takenOver.close();
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify({ id: 'old', since: Date.now() - 3_600_000 }));
    const aged = await createDatabase();
    await aged.close();
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify({ id: 'fresh', since: Date.now() }));
    await assert.rejects(() => createDatabase(), { code: 'ALX_ERR_LOCKED' }, 'no pid and recent: held');
    await fs.writeFile(path.join(dir, LOCK_FILE), 'not json');
    const corrupt = await createDatabase();
    await corrupt.close();
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify({ pid: process.pid, id: 'mine', since: Date.now() }));
    await assert.rejects(() => createDatabase(), { code: 'ALX_ERR_LOCKED' }, 'this pid, beaten lately: held');
    // pid 1 is alive and (almost always) not ours to signal: EPERM means alive. Windows has no pid 1 (no init).
    if (process.platform === 'win32') return;
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify({ pid: 1, id: 'init', since: Date.now() }));
    await assert.rejects(() => createDatabase(), { code: 'ALX_ERR_LOCKED' }, 'a live pid, beaten lately: held');
    // A live pid that has not beaten for its lease is a pid another process took: stale, whoever runs under it now.
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify({ pid: 1, id: 'init', since: 0 }));
    const reused = await createDatabase();
    await reused.close();
  });

  it('should leave a lock that is not ours alone on close, and release ours on a failed open', async (t2) => {
    const { dir, open: createDatabase } = await openTemp(t2);
    const storage = await createDatabase();
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify({ id: 'theirs', since: Date.now() }));
    await storage.close();
    assert.strictEqual(JSON.parse(await fs.readFile(path.join(dir, LOCK_FILE), 'utf8')).id, 'theirs');
    await fs.rm(path.join(dir, LOCK_FILE));
    // An open that fails after the lock was taken: the lock goes with it.
    const fsi = require('../src/fsi.js');
    const failing = {
      ...fsi,
      read: async (d, name) => {
        if (name === 'node.json') throw new Error('unreadable');
        return fsi.read(d, name);
      },
    };
    await createDatabase().then((s) => s.close());
    await assert.rejects(() => createDatabase({ fsi: failing }), /unreadable/);
    await assert.rejects(() => fs.stat(path.join(dir, LOCK_FILE)), { code: 'ENOENT' });
    const again = await createDatabase();
    await again.close();
  });

  it('should check the option, and settle two racing openers of a stale lock on one', async (t2) => {
    const { dir, open: createDatabase } = await openTemp(t2);
    await assert.rejects(async () => createDatabase({ lock: 'maybe' }), {
      name: 'ArgumentError',
      message: "createDatabase({ lock }): lock must be 'fail', 'wait', false or an object",
    });
    const fsi = require('../src/fsi.js');
    const results = await Promise.allSettled([
      acquireLock({ fsi, path: dir, mode: 'fail' }),
      acquireLock({ fsi, path: dir, mode: 'fail' }),
    ]);
    const held = results.filter((r) => r.status === 'fulfilled');
    assert.strictEqual(held.length >= 1, true);
    for (const r of held) await r.value.release();
    await assert.rejects(() => fs.stat(path.join(dir, LOCK_FILE)), { code: 'ENOENT' });
  });
});

describe('Exclusive open: the knobs, the race, the timeout', () => {
  const { memory } = require('../src/memory/memory.js');

  it('should release the lock and close the engine when a step of close() fails, every failure thrown after', async () => {
    const fsi = memory();
    const db = await syncom.createDatabase({ path: 'closing', fsi, logger: false, defer: 0 });
    await db.insert({ n: 1 });
    db.sync.close = async () => {
      throw new Error('the sync stop failed');
    };
    const heard = [];
    db.on('close', () => heard.push('close'));
    await assert.rejects(() => db.close(), /the sync stop failed/);
    assert.deepStrictEqual(heard, ['close'], 'close was said all the same');
    assert.strictEqual(await fsi.exists('closing', LOCK_FILE), false, 'the lock was released');
    const again = await syncom.createDatabase({ path: 'closing', fsi, logger: false });
    assert.strictEqual((await again.list()).length, 1, 'the log was sealed past the failure');
    await again.close();
  });

  it('should let exactly one of the openers racing for a free lock win, on a backend with create()', async () => {
    const fsi = memory();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => acquireLock({ fsi, path: 'store', mode: 'fail' })),
    );
    const won = results.filter((r) => r.status === 'fulfilled');
    assert.strictEqual(won.length, 1, 'one holder');
    assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'ALX_ERR_LOCKED'));
    await won[0].value.release();
    assert.strictEqual(await fsi.exists('store', LOCK_FILE), false);
    // Without create() two openers could each write the lock and read their own back: refused, never a lock in name.
    const plain = { ...fsi, create: undefined };
    await assert.rejects(() => acquireLock({ fsi: plain, path: 'store', mode: 'fail' }), {
      name: 'DataError',
      code: 'ALX_ERR_LOCK_UNSUPPORTED',
      details: { path: 'store' },
    });
    assert.strictEqual(await fsi.exists('store', LOCK_FILE), false);
  });

  it('should let exactly one of the openers racing for a stale lock take it over, under the claim on what it read', async () => {
    const fsi = memory();
    // A lock whose process is gone (no such pid) is stale; six openers read it at once.
    for (let round = 0; round < 5; round++) {
      await fsi.write('stale', LOCK_FILE, JSON.stringify({ pid: 2 ** 30 + round, id: 'gone', since: 1 }));
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, () => acquireLock({ fsi, path: 'stale', mode: 'fail' })),
      );
      const won = results.filter((r) => r.status === 'fulfilled');
      assert.strictEqual(won.length, 1, `round ${round}: one holder`);
      assert.strictEqual(await fsi.exists('stale', 'lock.json.takeover.gone'), false, 'the claim is let go of');
      await won[0].value.release();
    }
    // A claim an opener left as it died mid-takeover is stale too: moved in turn, under a claim of its own.
    await fsi.write('stale', LOCK_FILE, JSON.stringify({ pid: 2 ** 30, id: 'gone', since: 1 }));
    await fsi.write('stale', 'lock.json.takeover.gone', JSON.stringify({ pid: 2 ** 30 + 1, id: 'dead', since: 1 }));
    const holder = await acquireLock({ fsi, path: 'stale', mode: 'fail' });
    assert.deepStrictEqual(
      (await fsi.list('stale')).filter((name) => name.includes('.takeover.')),
      [],
      'neither claim left',
    );
    await holder.release();
  });

  it("should cut a lock: 'wait' short with its signal, the open rejected with the signal's reason", async () => {
    const fsi = memory();
    const holder = await acquireLock({ fsi, path: 'held', mode: 'fail' });
    const controller = new AbortController();
    const waiting = acquireLock({
      fsi,
      path: 'held',
      mode: 'wait',
      poll: 10,
      timeout: 60_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('gave up')), 30);
    await assert.rejects(waiting, /gave up/);
    const opening = syncom.createDatabase({
      path: 'held',
      fsi,
      logger: false,
      lock: { mode: 'wait', poll: 10, signal: AbortSignal.abort(new Error('never')) },
    });
    await assert.rejects(opening, /never/);
    assert.throws(() => require('../src/options.js').normalizeStorageOptions({ lock: { signal: 'soon' } }), {
      name: 'ArgumentError',
    });
    await holder.release();
  });

  it("should wait 60 seconds by default under lock: 'wait', Infinity only when asked", () => {
    const { normalizeStorageOptions } = require('../src/options.js');
    assert.deepStrictEqual(normalizeStorageOptions({ lock: 'wait' }).lock, { mode: 'wait', timeout: 60000 });
    assert.deepStrictEqual(normalizeStorageOptions({ lock: { mode: 'wait', poll: 5 } }).lock, {
      mode: 'wait',
      poll: 5,
      timeout: 60000,
    });
    assert.deepStrictEqual(normalizeStorageOptions({ lock: { mode: 'wait', timeout: Infinity } }).lock, {
      mode: 'wait',
      timeout: Infinity,
    });
    assert.deepStrictEqual(normalizeStorageOptions({ lock: 'fail' }).lock, { mode: 'fail' });
  });

  it("should give up 'wait' after `timeout`, with LOCKED", async () => {
    const fsi = memory();
    const holder = await acquireLock({ fsi, path: 'store', mode: 'fail' });
    const started = Date.now();
    await assert.rejects(() => acquireLock({ fsi, path: 'store', mode: 'wait', poll: 10, timeout: 60 }), {
      code: 'ALX_ERR_LOCKED',
      message: /still locked after 60 ms/,
    });
    assert.ok(Date.now() - started >= 50);
    await holder.release();
    const next = await acquireLock({ fsi, path: 'store', mode: 'wait', poll: 10, timeout: 60 });
    await next.release();
  });

  it('should take an object in open({ lock }): mode, staleAfter, poll, timeout', async (t2) => {
    const { dir, open: createDatabase } = await openTemp(t2);
    const first = await createDatabase({ lock: { mode: 'fail' } });
    await assert.rejects(() => createDatabase({ lock: { mode: 'wait', poll: 10, timeout: 50 } }), {
      code: 'ALX_ERR_LOCKED',
      message: /still locked/,
    });
    const { expiresAt, ...held } = first.stats().lock;
    assert.deepStrictEqual(held, { kind: 'kv', mode: 'fail', lost: false, late: false });
    assert.ok(expiresAt > Date.now() && expiresAt <= Date.now() + 30_000, 'the lease lapses within its 30 s');
    await first.close();
    // A stale lock by age: staleAfter tunable, pid absent.
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify({ id: 'old', since: Date.now() - 5_000 }));
    await assert.rejects(() => createDatabase({ lock: { staleAfter: 60_000 } }), { code: 'ALX_ERR_LOCKED' });
    const over = await createDatabase({ lock: { staleAfter: 1_000 } });
    await over.close();
    for (const lock of [{ mode: 'maybe' }, { poll: -1 }, { timeout: 'soon' }, { nope: 1 }, 'later', 1]) {
      assert.throws(() => syncom.createDatabase({ path: dir, logger: false, lock }), TypeError, JSON.stringify(lock));
    }
    // The lease's length and the poll are timers' periods: what no timer takes, or what would beat every ms, is
    // refused at the door — it once beat the lock a thousand times a second with a warning for each.
    for (const lock of [{ staleAfter: Infinity }, { staleAfter: 2 ** 33 }, { staleAfter: 0.5 }, { poll: 2 ** 31 }]) {
      assert.throws(
        () => syncom.createDatabase({ path: dir, logger: false, lock }),
        { name: 'ArgumentError', message: /must be \d+ to 2147483647 ms/ },
        JSON.stringify(lock),
      );
    }
    const waited = await createDatabase({ lock: { mode: 'wait', timeout: Infinity, staleAfter: 30, poll: 1 } });
    await waited.close();
  });
});

describe('Exclusive open: the lock key is a lease', () => {
  const { Worker } = require('node:worker_threads');
  const { memory } = require('../src/memory/memory.js');
  const { processInfo, spaceFrom } = require('../src/runtime.js');
  const { beatKeyOf, claimKeyOf, isLockKey } = require('../src/lock.js');
  // The claims on the lock (or on a claim) a directory holds now.
  const claimsIn = async (fsi, dir) => (await fsi.list(dir)).filter((name) => name.startsWith('lock.json.takeover.'));
  const me = processInfo();
  // A lock of this machine's own space unless a test says another: a pid and a start mean something within one.
  const bodyOf = (fields) =>
    JSON.stringify({ id: 'other', host: me.host, space: me.space, since: Date.now(), ttl: 60_000, ...fields });
  const waitFor = async (check, ms = 3000) => {
    const deadline = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error('timed out');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it('should name its holder in the lock and beat under a key of its own', async (t2) => {
    const { dir, open: createDatabase } = await openTemp(t2);
    const db = await createDatabase({ lock: { staleAfter: 300 } });
    const lock = JSON.parse(await fs.readFile(path.join(dir, LOCK_FILE), 'utf8'));
    assert.deepStrictEqual(Object.keys(lock).sort(), [
      'host',
      'id',
      'pid',
      'since',
      'space',
      'started',
      'threadId',
      'ttl',
    ]);
    assert.strictEqual(lock.space, me.space);
    assert.strictEqual(lock.host, me.host);
    assert.strictEqual(lock.started, me.started);
    assert.strictEqual(lock.ttl, 300);
    const beat = path.join(dir, beatKeyOf(lock.id));
    await waitFor(async () =>
      fs.stat(beat).then(
        () => true,
        () => false,
      ),
    );
    assert.ok(Date.now() - JSON.parse(await fs.readFile(beat, 'utf8')).at < 300);
    assert.strictEqual(
      JSON.parse(await fs.readFile(path.join(dir, LOCK_FILE), 'utf8')).since,
      lock.since,
      'never rewritten',
    );
    const events = [];
    db.on('lease', (event) => events.push(event.state));
    await waitFor(() => events.includes('renewed'));
    await db.close();
    await assert.rejects(() => fs.stat(beat), { code: 'ENOENT' }, 'the beat goes with the lock');
    assert.ok(
      isLockKey(LOCK_FILE) && isLockKey(claimKeyOf('x')) && isLockKey(beatKeyOf('x')) && !isLockKey('node.json'),
    );
    assert.ok(isLockKey(`${claimKeyOf('x')}.takeover.y`), 'a claim on a claim is the lock’s key too');
  });

  it('should free the lock a terminated worker thread held, once its lease lapsed', async (t2) => {
    const { dir, open: createDatabase } = await openTemp(t2);
    const worker = new Worker(
      `const { parentPort } = require('node:worker_threads');
       const syncom = require(${JSON.stringify(path.join(__dirname, '../src/all/all.js'))});
       syncom.createDatabase({ path: ${JSON.stringify(dir)}, logger: false, lock: { staleAfter: 300 } })
         .then(() => parentPort.postMessage('open'), (error) => parentPort.postMessage(String(error)));`,
      { eval: true },
    );
    assert.strictEqual(await new Promise((resolve) => worker.once('message', resolve)), 'open');
    await assert.rejects(() => createDatabase(), { code: 'ALX_ERR_LOCKED' }, 'held while the worker beats');
    await worker.terminate();
    const started = Date.now();
    const db = await createDatabase({ lock: { mode: 'wait', poll: 20, timeout: 5_000 } });
    assert.ok(Date.now() - started < 3_000, 'taken once the worker stopped beating, not at the restart of the process');
    await db.close();
  });

  it("should take over this pid's lock of an earlier start at once, within one space of pids", async (t2) => {
    const { dir, open: createDatabase } = await openTemp(t2);
    await fs.writeFile(path.join(dir, LOCK_FILE), bodyOf({ pid: process.pid, started: me.started - 60_000 }));
    const db = await createDatabase();
    assert.notStrictEqual(JSON.parse(await fs.readFile(path.join(dir, LOCK_FILE), 'utf8')).id, 'other');
    await db.close();
    // The same pid and start: another thread of this process, judged by its beat — fresh, held.
    await fs.writeFile(path.join(dir, LOCK_FILE), bodyOf({ pid: process.pid, started: me.started }));
    await assert.rejects(() => createDatabase(), { code: 'ALX_ERR_LOCKED' });
    await fs.writeFile(path.join(dir, beatKeyOf('other')), JSON.stringify({ at: Date.now() - 120_000 }));
    const after = await createDatabase();
    await after.close();
    await assert.rejects(() => fs.stat(path.join(dir, beatKeyOf('other'))), { code: 'ENOENT' }, 'its beat taken too');
  });

  it("should judge a lock of another space under this host's name by its beat alone: two containers of one hostname, each its own pid 1", async () => {
    const fsi = memory();
    const elsewhere = 'another-boot pid:[4026532999]';
    // The other container's lock: this host's name, this very pid, another start — and live, by its beat.
    for (const pid of [process.pid, 2 ** 31 - 1]) {
      await fsi.write('twin', LOCK_FILE, bodyOf({ pid, started: me.started - 60_000, space: elsewhere }));
      await assert.rejects(
        () => acquireLock({ fsi, path: 'twin', mode: 'fail' }),
        { code: 'ALX_ERR_LOCKED' },
        `pid ${pid}: neither "this pid's last incarnation" nor "no such process" across two spaces`,
      );
      await fsi.remove('twin', LOCK_FILE);
    }
    // A lock that names no space, read where this process has one (or one that names one, read where it has none).
    const other = me.space === null ? elsewhere : null;
    await fsi.write('twin', LOCK_FILE, bodyOf({ pid: process.pid, started: me.started - 60_000, space: other }));
    await assert.rejects(() => acquireLock({ fsi, path: 'twin', mode: 'fail' }), { code: 'ALX_ERR_LOCKED' });
    // Its beat alone decides: once it is past its lease, the lock is taken.
    await fsi.write('twin', beatKeyOf('other'), JSON.stringify({ at: Date.now() - 61_000 }));
    const taken = await acquireLock({ fsi, path: 'twin', mode: 'fail' });
    assert.strictEqual(JSON.parse(await fsi.read('twin', LOCK_FILE)).space, me.space, 'a lock names its space');
    await taken.release();
  });

  it('should name a space by the boot and the pid namespace where the platform tells them, and none where it does not', () => {
    const linux = {
      readFileSync: () => 'b6a4c1d2-0000-4000-8000-000000000001\n',
      readlinkSync: () => 'pid:[4026531836]',
    };
    assert.strictEqual(spaceFrom(linux), 'b6a4c1d2-0000-4000-8000-000000000001 pid:[4026531836]');
    const container = { ...linux, readlinkSync: () => 'pid:[4026532999]' };
    assert.notStrictEqual(spaceFrom(container), spaceFrom(linux), 'another pid namespace of one kernel');
    const absent = () => {
      throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
    };
    assert.strictEqual(spaceFrom({ readFileSync: absent, readlinkSync: absent }), null);
    assert.strictEqual(spaceFrom({ ...linux, readlinkSync: absent }), null, 'half an answer is none');
    assert.strictEqual(spaceFrom({ ...linux, readFileSync: () => '\n' }), null);
    // This process reads its own once, and every thread of it reads the same.
    assert.strictEqual(processInfo().space, me.space);
    assert.ok(me.space === null || / pid:\[\d+\]$/.test(me.space), String(me.space));
  });

  it("should judge another host's lock by its beat alone, and keep to the holder's own lease", async () => {
    const fsi = memory();
    await fsi.write('far', LOCK_FILE, bodyOf({ pid: 2 ** 31 - 1, host: 'elsewhere' }));
    await assert.rejects(
      () => acquireLock({ fsi, path: 'far', mode: 'fail' }),
      { code: 'ALX_ERR_LOCKED' },
      'a dead pid there says nothing here',
    );
    await fsi.write('far', beatKeyOf('other'), JSON.stringify({ at: Date.now() - 61_000 }));
    const taken = await acquireLock({ fsi, path: 'far', mode: 'fail' });
    await taken.release();
    // A holder that promised to beat within a minute keeps its lock against an opener whose own lease is shorter.
    await fsi.write('far', LOCK_FILE, bodyOf({ pid: process.pid, started: me.started, since: Date.now() - 5_000 }));
    await assert.rejects(() => acquireLock({ fsi, path: 'far', mode: 'fail', staleAfter: 1_000 }), {
      code: 'ALX_ERR_LOCKED',
    });
  });

  it('should take its lock again under its claim once it could not beat in time, and write on: a blocked event loop, a clock that jumped', async () => {
    const fsi = memory();
    const db = await syncom.createDatabase({
      path: 'blocked',
      fsi,
      logger: false,
      defer: 0,
      lock: { staleAfter: 300 },
    });
    const errors = [];
    db.on('error', (error) => errors.push(error));
    await db.insert({ n: 1 });
    const until = Date.now() + 260;
    while (Date.now() < until);
    await db.insert({ n: 2 });
    const real = Date.now;
    Date.now = () => real() + 31_000;
    try {
      await db.insert({ n: 3 });
    } finally {
      Date.now = real;
    }
    assert.deepStrictEqual(errors, [], 'nobody took the lock: nothing lost');
    assert.strictEqual(db.stats().lock.lost, false);
    assert.deepStrictEqual(await claimsIn(fsi, 'blocked'), [], 'the claim let go of');
    assert.strictEqual((await db.list()).length, 3);
    await db.close();
  });

  it('should say a beat that failed as late, try again every poll, and beat on once the medium answers', async (t2) => {
    // The lease's clock is the mock's. The first beat goes a third of the lease after the lock is taken, and the open
    // goes on after that: on a slow machine it made its keys for longer than that, and the first `late` was told
    // before the listener below was there to hear it.
    t2.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const passed = async (ms) => {
      t2.mock.timers.tick(ms);
      // The memory answers in microtasks: a turn of the loop is past them.
      await new Promise((resolve) => setImmediate(resolve));
    };
    const fsi = memory();
    let failing = 2;
    const flaky = {
      ...fsi,
      write: async (dir, name, text) => {
        if (name.endsWith('.beat') && failing > 0) {
          failing--;
          throw Object.assign(new Error('the disk said no'), { code: 'EIO' });
        }
        return fsi.write(dir, name, text);
      },
    };
    const db = await syncom.createDatabase({
      path: 'flaky',
      fsi: flaky,
      logger: false,
      defer: 0,
      lock: { staleAfter: 600, poll: 20 },
    });
    const events = [];
    db.on('lease', (event) => events.push(event.state));
    await passed(199);
    assert.deepStrictEqual([events, failing], [[], 2], 'a third of the lease: no beat yet');
    await passed(1);
    assert.deepStrictEqual([events, failing], [['late'], 1]);
    await passed(20);
    assert.deepStrictEqual([events, failing], [['late'], 0], 'one late for the run of two failures');
    await passed(20);
    assert.deepStrictEqual(events, ['late', 'renewed'], 'a poll after each failure');
    await passed(200);
    assert.deepStrictEqual(events, ['late', 'renewed', 'renewed'], 'and by the lease again');
    await db.insert({ n: 1 });
    assert.strictEqual(db.stats().lock.lost, false);
    await db.close();
  });

  it("should refuse a write with the store's error while it cannot take its lock again, and write on once the store answers: no lease lost", async () => {
    const fsi = memory();
    let isDown = false;
    const down = () => {
      throw Object.assign(new Error('the disk said no'), { code: 'EIO' });
    };
    // The lock's own keys alone fail: the claim cannot be made, the beat cannot be laid.
    const flaky = {
      ...fsi,
      create: async (dir, name, text) => (isDown && name.startsWith('lock.') ? down() : fsi.create(dir, name, text)),
      write: async (dir, name, text) => (isDown && name.startsWith('lock.') ? down() : fsi.write(dir, name, text)),
    };
    const db = await syncom.createDatabase({
      path: 'down',
      fsi: flaky,
      logger: false,
      defer: 0,
      lock: { staleAfter: 300, poll: 20 },
    });
    const errors = [];
    const states = [];
    db.on('error', (error) => errors.push(error));
    db.on('lease', (event) => states.push(event.state));
    await db.insert({ n: 1 });
    const real = Date.now;
    Date.now = () => real() + 31_000;
    try {
      isDown = true;
      await assert.rejects(() => db.insert({ n: 2 }), { code: 'EIO' }, 'the write hears the store');
      assert.strictEqual(db.readOnly, false, 'nobody took the lock');
      isDown = false;
      await db.insert({ n: 3 });
    } finally {
      Date.now = real;
    }
    assert.deepStrictEqual(errors, [], 'a store that failed is no lost lease');
    assert.strictEqual(db.stats().lock.lost, false);
    assert.ok(states.includes('late') && !states.includes('lost'), states.join(','));
    assert.strictEqual((await db.list()).length, 2);
    await db.close();
  });

  it("should lose the lease at its reclaim when the lock or the claim on it is another opener's", async () => {
    for (const taker of ['lock', 'claim']) {
      const fsi = memory();
      const db = await syncom.createDatabase({
        path: 'reclaim',
        fsi,
        logger: false,
        defer: 0,
        lock: { staleAfter: 300 },
      });
      const errors = [];
      db.on('error', (error) => errors.push(error));
      const theirs = bodyOf({ pid: process.pid, started: me.started, id: 'theirs' });
      if (taker === 'lock') {
        await fsi.remove('reclaim', LOCK_FILE);
        await fsi.write('reclaim', LOCK_FILE, theirs);
      } else {
        // A taker that judged this holder's lock stale holds the claim on its incarnation.
        const { id } = JSON.parse(await fsi.read('reclaim', LOCK_FILE));
        await fsi.write('reclaim', claimKeyOf(id), theirs);
      }
      const real = Date.now;
      Date.now = () => real() + 31_000;
      try {
        await assert.rejects(() => db.insert({ n: 1 }), { code: 'ALX_ERR_READ_ONLY', lease: true }, taker);
      } finally {
        Date.now = real;
      }
      assert.strictEqual(errors.length, 1, taker);
      assert.strictEqual(errors[0].code, 'ALX_ERR_LEASE_LOST');
      assert.strictEqual(errors[0].cause.reason, 'taken');
      assert.deepStrictEqual(db.stats().lock, { kind: 'kv', mode: 'fail', expiresAt: null, lost: true, late: false });
      await db.close();
      if (taker === 'lock') assert.strictEqual(await fsi.read('reclaim', LOCK_FILE), theirs, 'theirs left as it was');
    }
  });

  it('should lose the lease, never beat over it, once another opener took the lock', async () => {
    const fsi = memory();
    const db = await syncom.createDatabase({ path: 'taken', fsi, logger: false, defer: 0, lock: { staleAfter: 300 } });
    const errors = [];
    db.on('error', (error) => errors.push(error));
    const theirs = bodyOf({ pid: process.pid, started: me.started, id: 'theirs' });
    await fsi.remove('taken', LOCK_FILE);
    await fsi.write('taken', LOCK_FILE, theirs);
    await waitFor(() => errors.length === 1);
    assert.strictEqual(errors[0].cause.reason, 'taken');
    await assert.rejects(() => db.insert({ n: 1 }), { code: 'ALX_ERR_READ_ONLY' });
    await db.close();
    assert.strictEqual(await fsi.read('taken', LOCK_FILE), theirs, 'the lock that is not its own stays as it was');
  });
});
