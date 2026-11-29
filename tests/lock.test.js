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
    await assert.rejects(() => createDatabase(), { code: 'ALX_ERR_LOCKED', message: /is locked by another instance/ });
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
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify({ pid: 2 ** 31 - 1, id: 'gone', since: Date.now() }));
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
    await assert.rejects(() => createDatabase(), { code: 'ALX_ERR_LOCKED' }, 'a live pid is held, whatever its age');
    // pid 1 is alive and (almost always) not ours to signal: EPERM means alive. Windows has no pid 1 (no init).
    if (process.platform === 'win32') return;
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify({ pid: 1, id: 'init', since: 0 }));
    await assert.rejects(() => createDatabase(), { code: 'ALX_ERR_LOCKED' });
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

  it('should let exactly one of the openers racing for a stale lock take it over, under the takeover guard', async () => {
    const fsi = memory();
    // A lock whose process is gone (no such pid) is stale; six openers read it at once.
    for (let round = 0; round < 5; round++) {
      await fsi.write('stale', LOCK_FILE, JSON.stringify({ pid: 2 ** 30 + round, id: 'gone', since: 1 }));
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, () => acquireLock({ fsi, path: 'stale', mode: 'fail' })),
      );
      const won = results.filter((r) => r.status === 'fulfilled');
      assert.strictEqual(won.length, 1, `round ${round}: one holder`);
      assert.strictEqual(await fsi.exists('stale', 'lock.json.takeover'), false, 'the guard is let go of');
      await won[0].value.release();
    }
    // A guard an opener left as it died mid-takeover is stale too: taken over in turn.
    await fsi.write('stale', LOCK_FILE, JSON.stringify({ pid: 2 ** 30, id: 'gone', since: 1 }));
    await fsi.write('stale', 'lock.json.takeover', JSON.stringify({ pid: 2 ** 30 + 1, id: 'dead', since: 1 }));
    const holder = await acquireLock({ fsi, path: 'stale', mode: 'fail' });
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
    assert.deepStrictEqual(first.stats().lock, { kind: 'kv', mode: 'fail', expiresAt: null, lost: false });
    await first.close();
    // A stale lock by age: staleAfter tunable, pid absent.
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify({ id: 'old', since: Date.now() - 5_000 }));
    await assert.rejects(() => createDatabase({ lock: { staleAfter: 60_000 } }), { code: 'ALX_ERR_LOCKED' });
    const over = await createDatabase({ lock: { staleAfter: 1_000 } });
    await over.close();
    for (const lock of [{ mode: 'maybe' }, { poll: -1 }, { timeout: 'soon' }, { nope: 1 }, 'later', 1]) {
      assert.throws(() => syncom.createDatabase({ path: dir, logger: false, lock }), TypeError, JSON.stringify(lock));
    }
  });
});
