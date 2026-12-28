'use strict';

// The named locks (@alexify/syncom/locks) over one engine: one holder of a name at a time among the instances over
// one medium — the database's `db.locks` and a second store over another handle of the engine (`[OVER](db)`, what
// `/shared` opens for itself), which stands for another instance — a token above every one before, the requests of
// one instance in order, `ifAvailable`, `timeout`, `signal`, a loss, `close()`.
//
// `make()` → `{ engine, path, steal(raw, name), browser }`: `steal` makes another holder of a held name behind the
// store's back (the kv lock removed and made again by the other store, or the engine's document taken), `browser`
// says the half has no async context.

const { it } = require('node:test');
const assert = require('node:assert/strict');

const OVER = Symbol.for('syncom.locks.over');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await pause(5);
  }
};

// `deps`: `{ createDatabase, locks }`, read when a test runs (a browser twin has them only once its halves are primed).
const runLockTests = (make, deps) => {
  // The database with the plugin, and another store over a handle of its own; all closed after the test. `lock`: its
  // options, or a function of the shortest lease the medium answers within (`lease`, ms: a server's is longer).
  const open = async (t, lock = undefined) => {
    const { engine, path, steal, browser = false, lease = 150 } = await make();
    const options = { engine, path, plugins: [deps.locks], logger: false, defer: 0 };
    const db = await deps.createDatabase({ ...options, lock: typeof lock === 'function' ? lock(lease) : lock });
    const raw = await engine.open(path, { logger: null });
    const other = db.locks[OVER](raw);
    t.after(async () => {
      await other.close();
      await raw.close();
      await db.close();
    });
    return { db, mine: db.locks, other, raw, steal, browser };
  };

  it('should hold a name while fn runs, answer what fn answers and hand a token above every one before', async (t) => {
    const { mine, other } = await open(t);
    const first = await mine.request('nightly', (lock) => {
      assert.strictEqual(lock.name, 'nightly');
      assert.strictEqual(lock.signal.aborted, false);
      assert.ok(Object.isFrozen(lock));
      return lock.token;
    });
    const second = await other.request('nightly', async (lock) => lock.token);
    const third = await mine.request('nightly', { timeout: 1000 }, (lock) => lock.token);
    assert.ok(Number.isSafeInteger(first) && first >= 1);
    assert.ok(
      second > first && third > second,
      `above every one before, whoever holds it: ${first} ${second} ${third}`,
    );
    // Another name counts on its own — from the clock in ms, never from 1: a name whose count is gone (swept once
    // long unused) is granted above what it handed out before.
    // The clock is the medium's where it has one (MongoDB's `$$NOW`): this machine's to minutes, not to the ms.
    const asked = Date.now() - 300_000;
    const backup = await mine.request('backup', (lock) => lock.token);
    assert.ok(Number.isSafeInteger(backup) && backup >= asked, `the clock, or the count above it: ${backup}`);
    await assert.rejects(
      mine.request('nightly', () => {
        throw new Error('the job failed');
      }),
      { message: 'the job failed' },
    );
    assert.ok((await other.request('nightly', (lock) => lock.token)) > third, 'let go of after a throw');
  });

  it('should name who holds a name in what refuses a wait for it, where the medium says who', async (t) => {
    const { mine, other, browser } = await open(t);
    const holding = Promise.withResolvers();
    const letGo = Promise.withResolvers();
    const held = mine.request('job', async () => {
      holding.resolve();
      await letGo.promise;
    });
    await holding.promise;
    await assert.rejects(
      other.request('job', { timeout: 150 }, () => 'never'),
      (error) => {
        assert.strictEqual(error.code, 'ALX_ERR_LOCKED');
        assert.match(error.message, /still held after 150 ms/);
        // Web Locks name nobody; a lease that names its process does: the one holding it, here.
        if (browser) assert.strictEqual(error.holder, undefined);
        else assert.deepStrictEqual([error.holder?.pid, typeof error.holder?.since], [process.pid, 'number']);
        return true;
      },
    );
    letGo.resolve();
    await held;
  });

  it('should queue the requests of one name in one instance, first come first served', async (t) => {
    const { mine } = await open(t);
    const order = [];
    // Holders by name: another name is held beside it.
    const active = new Map();
    const job =
      (label, name = 'job') =>
      async () => {
        active.set(name, (active.get(name) ?? 0) + 1);
        assert.strictEqual(active.get(name), 1, 'one holder of a name at a time');
        order.push(label);
        await pause(5);
        active.set(name, active.get(name) - 1);
        return label;
      };
    const answers = await Promise.all([
      mine.request('job', job('a')),
      mine.request('job', job('b')),
      mine.request('job', job('c')),
      mine.request('other', job('x', 'other')),
    ]);
    assert.deepStrictEqual(answers, ['a', 'b', 'c', 'x']);
    assert.deepStrictEqual(
      order.filter((label) => label !== 'x'),
      ['a', 'b', 'c'],
    );
  });

  it('should hold a name for one instance at a time over one medium, the other waiting for it', async (t) => {
    const { mine, other } = await open(t);
    let active = 0;
    let most = 0;
    const work = async () => {
      active++;
      most = Math.max(most, active);
      await pause(3);
      active--;
    };
    const runs = [];
    for (let i = 0; i < 6; i++) {
      runs.push(mine.request('shared', work));
      runs.push(other.request('shared', work));
    }
    await Promise.all(runs);
    assert.strictEqual(most, 1, 'never two holders at once');
  });

  it('should answer fn(null) under ifAvailable where the name is held, here or by another instance', async (t) => {
    const { mine, other } = await open(t);
    const held = Promise.withResolvers();
    const holding = mine.request('report', () => held.promise);
    await until(() => mine.query().held.length === 1, 'the lock held');
    assert.strictEqual(await mine.request('report', { ifAvailable: true }, (lock) => lock), null, 'held here');
    assert.strictEqual(await other.request('report', { ifAvailable: true }, (lock) => lock), null, 'held elsewhere');
    held.resolve('done');
    assert.strictEqual(await holding, 'done');
    const token = await other.request('report', { ifAvailable: true }, (lock) => lock.token);
    assert.ok(token >= 2, 'free again: granted at once');
  });

  it('should give up a wait past its timeout with LOCKED naming the lock, and cut one short on its signal', async (t) => {
    // A poll far longer than the wait: a wait that slept a poll past its deadline is told apart from one that did not.
    const poll = 600;
    const { mine, other, db } = await open(t, { poll });
    const held = Promise.withResolvers();
    const holding = mine.request('slow', () => held.promise);
    await until(() => mine.query().held.length === 1, 'the lock held');
    const started = Date.now();
    await assert.rejects(
      other.request('slow', { timeout: 40 }, () => 1),
      (error) => {
        assert.strictEqual(error.code, 'ALX_ERR_LOCKED');
        assert.strictEqual(error.lock, 'slow');
        assert.strictEqual(error.path, db.path);
        assert.match(error.message, /still held after 40 ms/);
        return true;
      },
    );
    assert.ok(Date.now() - started < poll, `not a poll late: ${Date.now() - started} ms of a ${poll} ms poll`);
    // A wait in this instance's own queue times out the same.
    await assert.rejects(
      mine.request('slow', { timeout: 20 }, () => 1),
      { code: 'ALX_ERR_LOCKED', lock: 'slow' },
    );
    // No time to wait: one try — a name held is the timeout's answer, a free one is granted.
    await assert.rejects(
      other.request('slow', { timeout: 0 }, () => 1),
      {
        code: 'ALX_ERR_LOCKED',
        message: /still held after 0 ms/,
      },
    );
    assert.ok((await other.request('free', { timeout: 0 }, (lock) => lock.token)) >= 1);
    const controller = new AbortController();
    const cut = [
      assert.rejects(
        other.request('slow', { signal: controller.signal }, () => 1),
        { message: 'not now' },
      ),
      assert.rejects(
        mine.request('slow', { signal: controller.signal }, () => 1),
        { message: 'not now' },
      ),
    ];
    controller.abort(new Error('not now'));
    await Promise.all(cut);
    held.resolve();
    await holding;
    assert.deepStrictEqual(mine.query(), { held: [], pending: [] });
  });

  it('should refuse a request of a name from inside its own fn, a malformed name and an unknown option', async (t) => {
    const { mine, browser } = await open(t);
    if (!browser) {
      await mine.request('outer', async () => {
        await assert.rejects(
          mine.request('outer', () => 1),
          { name: 'ArgumentError', message: /would wait for itself/ },
        );
        // Another name is no deadlock.
        assert.strictEqual(await mine.request('inner', () => 2), 2);
        // Two names deep: the outer one is told from inside the inner one's fn, and the inner from inside itself.
        await mine.request('inner', async () => {
          for (const name of ['outer', 'inner']) {
            await assert.rejects(
              mine.request(name, () => 1),
              { name: 'ArgumentError', message: /would wait for itself/ },
              name,
            );
          }
          assert.strictEqual(await mine.request('third', () => 3), 3);
        });
        // The inner one let go of: asked for again from inside the outer one alone.
        assert.strictEqual(await mine.request('inner', () => 4), 4);
      });
      // What a fn started and left running is not inside it once it settled.
      let later = null;
      await mine.request('outer', () => {
        later = new Promise((resolve) => setTimeout(resolve, 5)).then(() => mine.request('outer', () => 5));
      });
      assert.strictEqual(await later, 5);
    }
    for (const name of ['', '.hidden', '@slot.0', 'a/b', 'a~b', 'x'.repeat(129), 7]) {
      await assert.rejects(
        mine.request(name, () => 1),
        { name: 'ArgumentError' },
        String(name),
      );
    }
    await assert.rejects(
      mine.request('ok', { wait: true }, () => 1),
      { name: 'ArgumentError', message: /'wait'/ },
    );
    await assert.rejects(
      mine.request('ok', { timeout: -1 }, () => 1),
      { name: 'ArgumentError' },
    );
    await assert.rejects(
      mine.request('ok', { signal: {} }, () => 1),
      { name: 'ArgumentError' },
    );
    await assert.rejects(mine.request('ok', {}), { name: 'ArgumentError', message: /fn is a function/ });
  });

  it('should abort a held lock and reject LOCK_LOST once another instance took it, whatever fn answered', async (t) => {
    const { mine, other, raw, steal, db } = await open(t, (staleAfter) => ({ staleAfter }));
    const taken = Promise.withResolvers();
    const holding = mine.request('migration', async (lock) => {
      await steal(raw, 'migration', other);
      await new Promise((resolve) => lock.signal.addEventListener('abort', resolve, { once: true }));
      taken.resolve(lock.signal.reason);
      return 'finished anyway';
    });
    await assert.rejects(holding, (error) => {
      assert.strictEqual(error.code, 'ALX_ERR_LOCK_LOST');
      assert.strictEqual(error.lock, 'migration');
      assert.strictEqual(error.path, db.path);
      assert.strictEqual(error.reason, 'taken');
      return true;
    });
    assert.strictEqual((await taken.promise).code, 'ALX_ERR_LOCK_LOST', 'the signal says why');
    assert.deepStrictEqual(mine.query().held, []);
  });

  it('should let go of what it holds and refuse what waits at close', async (t) => {
    const { db, other } = await open(t);
    const mine = db.locks;
    const seen = Promise.withResolvers();
    const holding = mine.request('long', async (lock) => {
      await new Promise((resolve) => lock.signal.addEventListener('abort', resolve, { once: true }));
      seen.resolve(lock.signal.reason);
      return 'too late';
    });
    await until(() => mine.query().held.length === 1, 'the lock held');
    const waiting = mine.request('long', () => 'never');
    // Heard before the close: both are refused while it runs.
    const refused = [
      assert.rejects(holding, { code: 'ALX_ERR_CLOSED' }),
      assert.rejects(waiting, { code: 'ALX_ERR_CLOSED' }),
    ];
    await db.close();
    await Promise.all(refused);
    assert.strictEqual((await seen.promise).code, 'ALX_ERR_CLOSED');
    await assert.rejects(
      mine.request('long', () => 1),
      { code: 'ALX_ERR_CLOSED' },
    );
    // Let go of on the medium: another instance takes it at once.
    assert.ok((await other.request('long', { ifAvailable: true }, (lock) => lock?.token ?? null)) >= 2);
  });

  it('should say what it holds and what waits in query(): held as granted, waiting as asked', async (t) => {
    const { db, mine } = await open(t);
    assert.deepStrictEqual(mine.query(), { held: [], pending: [] });
    assert.deepStrictEqual(db.stats().locks, { held: 0, pending: 0 });
    const asked = Date.now();
    const gates = [Promise.withResolvers(), Promise.withResolvers()];
    const first = mine.request('a', () => gates[0].promise);
    const second = mine.request('b', () => gates[1].promise);
    await until(() => mine.query().held.length === 2, 'both held');
    const third = mine.request('a', () => 3);
    const snapshot = mine.query();
    assert.deepStrictEqual(snapshot.held.map((lock) => lock.name).sort(), ['a', 'b']);
    assert.ok(snapshot.held.every((lock) => Number.isSafeInteger(lock.token)));
    assert.deepStrictEqual(Object.keys(snapshot.held[0]), ['name', 'token', 'since', 'expiresAt']);
    const now = Date.now();
    for (const lock of snapshot.held) {
      assert.ok(lock.since >= asked && lock.since <= now, 'since: when the lock was granted');
      // A lease lapses later unless renewed; a lock that never lapses (Web Locks) says null.
      assert.ok(lock.expiresAt === null || lock.expiresAt > lock.since, `expiresAt: ${lock.expiresAt}`);
    }
    assert.strictEqual(snapshot.pending.length, 1);
    assert.deepStrictEqual(Object.keys(snapshot.pending[0]), ['name', 'since']);
    assert.strictEqual(snapshot.pending[0].name, 'a');
    assert.ok(snapshot.pending[0].since >= asked && snapshot.pending[0].since <= now, 'since: when it was asked');
    assert.deepStrictEqual(db.stats().locks, { held: 2, pending: 1 }, 'the counts of stats(), never a name');
    gates[0].resolve();
    gates[1].resolve();
    await Promise.all([first, second, third]);
    assert.deepStrictEqual(mine.query(), { held: [], pending: [] });
    assert.deepStrictEqual(db.stats().locks, { held: 0, pending: 0 });
  });

  it('should say when a lease lapses where a lock is one, and null where a lock never lapses', async (t) => {
    const { mine, browser } = await open(t);
    const expiresAt = await mine.request('leased', () => mine.query().held[0].expiresAt);
    if (browser) return void assert.strictEqual(expiresAt, null, 'Web Locks: held until let go of');
    assert.ok(Number.isSafeInteger(expiresAt) && expiresAt > Date.now(), `a lease still running: ${expiresAt}`);
  });
};

module.exports = { runLockTests };
