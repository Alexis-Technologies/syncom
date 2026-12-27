'use strict';

// createDatabase({ defer }): a local write's record file lags the log by at most the
// window — the log is durable at once, reads see every write, tag() and
// close() flush first, a peer's write of the record settles what waited.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const syncom = require('../src/all/all.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { waitUntil } = require('./utils/mesh.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const openTemp = async (t, options = {}) => {
  const dir = await createTemp();
  t.after(() => cleanupTemp(dir));
  const storage = await syncom.createDatabase({ path: dir, logger: false, ...options });
  t.after(() => storage.close().catch(() => {}));
  return { dir, storage };
};
const file = async (dir, id) => {
  try {
    return JSON.parse(await fs.readFile(path.join(dir, 'data', `${id}.json`), 'utf8')).data;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('open({ defer }): record files lag the log by the window, never the reads', () => {
  it('should coalesce writes within the window into one file and one block, reads seeing every write at once', async (t2) => {
    // A window wide enough that the six writes fit in it on a busy machine: at 40 ms a loaded run landed the
    // record between two of them, and the file was there with one letter.
    const { dir, storage } = await openTemp(t2, { defer: 400 });
    const id = await storage.insert({ title: 'doc' });
    for (const ch of 'hello') await storage.push(id, 'body', ch);
    assert.deepStrictEqual(await storage.get(id), { title: 'doc', body: 'hello' }, 'the cache reads every write');
    assert.strictEqual(await file(dir, id), null, 'no file yet');
    assert.deepStrictEqual([storage.stats().deferred, storage.stats().held], [1, 1]);
    assert.strictEqual(storage.log.length, 6, 'six ops in the log already');
    // The window, then the flush: waited for, not slept — a busy machine stretches both.
    await waitUntil(async () => (await file(dir, id)) !== null);
    assert.deepStrictEqual(await file(dir, id), { title: 'doc', body: 'hello' }, 'one file, the final state');
    assert.deepStrictEqual([storage.stats().deferred, storage.stats().held], [0, 0]);
    assert.strictEqual(await storage.validate(), true, 'one block covers the six ops');
  });

  it('should land the window of a writer that never yields to the timers by count, the cache staying by its bound', async (t2) => {
    const { memory } = require('../src/memory/memory.js');
    // Over memory() every await settles in a microtask: the window's timer never fires inside the loop.
    const storage = await syncom.createDatabase({
      path: '/busy',
      fsi: memory(),
      logger: false,
      defer: 16,
      cache: { max: 200 },
    });
    t2.after(() => storage.close().catch(() => {}));
    const id = await storage.insert({});
    let most = { deferred: 0, held: 0, cache: 0 };
    for (let i = 0; i < 3000; i++) {
      await storage.insert({ n: i });
      await storage.splice(id, 'body', i, 0, 'x');
      const { deferred, held, cache } = storage.stats();
      most = {
        deferred: Math.max(most.deferred, deferred),
        held: Math.max(most.held, held),
        cache: Math.max(most.cache, cache.size),
      };
    }
    assert.ok(most.deferred <= 1024, `the window held ${most.deferred} records`);
    assert.ok(most.held <= 1025, `${most.held} held`);
    assert.ok(most.cache <= 200 + 1025, `the cache grew to ${most.cache}`);
    assert.strictEqual((await storage.get(id)).body.length, 3000);
    assert.strictEqual((await storage.list()).length, 3001);
  });

  it('should flush first on tag() and close(), the file whole on disk after close', async (t2) => {
    const { dir, storage } = await openTemp(t2, { defer: 10_000 });
    const id = await storage.insert({ n: 1 });
    await storage.update(id, { n: 2 });
    assert.strictEqual(await file(dir, id), null);
    const tag = await storage.tag('t');
    assert.deepStrictEqual(await file(dir, id), { n: 2 }, 'flushed ahead of the tag');
    await storage.update(id, { n: 3 });
    assert.deepStrictEqual(await file(dir, id), { n: 2 }, 'deferred again');
    await storage.close();
    assert.deepStrictEqual(await file(dir, id), { n: 3 }, 'flushed by close');
    const again = await syncom.createDatabase({ path: dir, logger: false, defer: 10_000 });
    t2.after(() => again.close().catch(() => {}));
    assert.deepStrictEqual(await again.get(id), { n: 3 });
    assert.deepStrictEqual(
      await again.at('t').get(id),
      { n: 2 },
      'the tag copied the file before the flush changed it',
    );
    assert.deepStrictEqual(again.tags(), [tag]);
  });

  it('should write the file whole on a peer’s op on a deferred record and settle what waited', async (t2) => {
    const { dir, storage } = await openTemp(t2, { defer: 60 });
    const id = await storage.insert({ n: 1 });
    await storage.update(id, { local: true });
    assert.strictEqual(await file(dir, id), null);
    const peer = { origin: 'peer', seq: 1, ts: Date.now() + 1, type: 'set', sid: id, data: { peer: true } };
    await storage.applyRemote([peer]);
    const written = await file(dir, id);
    assert.deepStrictEqual(
      written,
      { n: 1, local: true, peer: true },
      'the page wrote the record, local writes included',
    );
    assert.strictEqual(storage.stats().deferred, 0, 'nothing waits any more');
    await sleep(150);
    assert.deepStrictEqual(await file(dir, id), written, 'no older entry was laid over the file');
  });

  it('should keep the slot of a write landing while the window flushes, the file ending whole', async (t2) => {
    // Record files take 30 ms to write: the window's flush is still writing
    // the file when later keystrokes land (outside the queue), and their
    // slot must not be settled by a file that does not hold them.
    const node = require('../src/fsi.js');
    const slow = {
      ...node,
      write: async (dir, name, text) => {
        if (dir.endsWith('data')) await sleep(30);
        return node.write(dir, name, text);
      },
    };
    const { dir, storage } = await openTemp(t2, { defer: 20, fsi: slow });
    const id = await storage.insert({ title: 'doc' });
    for (const ch of 'hello') {
      await storage.push(id, 'body', ch);
      await sleep(8);
    }
    // Waited for, never timed: a slow runner lands the last window later. A record file is written in place, so a
    // read may meet one half written: not landed yet.
    const landed = async () => {
      try {
        return (await file(dir, id))?.body === 'hello';
      } catch {
        return false;
      }
    };
    await waitUntil(landed, { timeout: 5000 });
    assert.deepStrictEqual(await file(dir, id), { title: 'doc', body: 'hello' }, 'every keystroke on disk');
    await waitUntil(() => storage.stats().deferred + storage.stats().held + storage.stats().inflight === 0);
    assert.deepStrictEqual([storage.stats().deferred, storage.stats().held, storage.stats().inflight], [0, 0, 0]);
  });

  it('should never run a flush slower than the window back to back with the next: the window stretches to what it took', async (t2) => {
    // A record file takes 40 ms to write, the window is 5: a window armed while a flush was
    // queued or writing fired inside it, and the flushes ran back to back, each with a
    // keystroke or two, each writing the whole record while the writer waited behind it.
    // What is held is the time between two flushes, never how many there were: the count is
    // how long the keystrokes took, and a 1 ms sleep is about 15 ms on a Windows runner —
    // 60 keystrokes there took a second, and 11 files were right (a bound of 10 failed).
    // Back to back, two flushes were 5 ms apart wherever the sleeps run; stretched, 40 and more.
    const { memory } = require('../src/memory/memory.js');
    const inner = memory();
    const writeMs = 40;
    let writes = [];
    const slow = {
      ...inner,
      write: async (dir, name, text) => {
        if (dir.endsWith('/data')) {
          const write = { start: performance.now(), end: Infinity };
          writes.push(write);
          await sleep(writeMs);
          write.end = performance.now();
        }
        return inner.write(dir, name, text);
      },
    };
    const storage = await syncom.createDatabase({ path: '/slow', fsi: slow, logger: false, defer: 5 });
    t2.after(() => storage.close().catch(() => {}));
    const id = await storage.insert({ title: 'doc' });
    await storage.flush();
    writes = [];
    for (let i = 0; i < 60; i++) {
      await storage.splice(id, 'body', 0, 0, 'x');
      await sleep(1);
    }
    // The flushes the windows ran; the one asked for below follows the last of them at once, as it should.
    const windowed = writes.length;
    await storage.flush();
    assert.strictEqual((await storage.get(id)).body.length, 60);
    assert.strictEqual(JSON.parse(await inner.read('/slow/data', `${id}.json`)).data.body.length, 60);
    for (let i = 1; i < windowed; i++) {
      // The window after a flush is as long as the flush took (40 ms and more); a timer may fire
      // a few ms early against performance.now(), the loop's clock read at the turn's start.
      const gap = writes[i].start - writes[i - 1].end;
      assert.ok(
        gap >= writeMs - 10,
        `flush ${i + 1} of ${writes.length} began ${gap.toFixed(1)} ms after the one before`,
      );
    }
  });

  it('should say in stats() what the window, the log groups and the plugins are, a deferred landing timed', async (t2) => {
    const durations = [];
    const telemetry = {
      enabled: true,
      withSpan: (_name, _attributes, fn) => fn(null),
      recordFlush: (elapsed, records) => durations.push([typeof elapsed, records]),
    };
    const { storage } = await openTemp(t2, { defer: 20, telemetry });
    const id = await storage.insert({ n: 1 });
    storage.observe(id, () => {});
    const stats = storage.stats();
    assert.deepStrictEqual(stats.plugins, storage.plugins);
    assert.deepStrictEqual([stats.defer.window, stats.defer.positions >= 1, stats.observers], [20, true, 1]);
    assert.deepStrictEqual(
      [stats.log.journaled, stats.log.torn, stats.log.lost, stats.log.appendFailures],
      [true, 0, false, 0],
    );
    assert.ok(stats.log.open >= 1 && stats.log.unapplied >= 1, 'the write is open and not applied to its file yet');
    await storage.flush();
    assert.deepStrictEqual(durations, [['number', 1]]);
    const after = storage.stats();
    assert.deepStrictEqual([after.defer.positions, after.log.unapplied], [0, 0]);
    assert.ok(after.defer.flushCost >= 0);
  });

  it('should take the option as a non-negative integer of milliseconds', async (t2) => {
    const dir = await createTemp();
    t2.after(() => cleanupTemp(dir));
    assert.throws(() => syncom.createDatabase({ path: dir, logger: false, defer: -1 }), INVALID_ARGUMENT);
    assert.throws(() => syncom.createDatabase({ path: dir, logger: false, defer: '50' }), INVALID_ARGUMENT);
  });

  it('should take a slot a peer’s page settles out of the count of waiting positions, the overflow flush reading what waits', async (t) => {
    const { storage } = await openTemp(t, { defer: 60_000 });
    const id = await storage.insert({ n: 1 });
    assert.strictEqual(storage.stats().defer.positions, 1);
    await storage.applyRemote([{ origin: 'peer', seq: 1, ts: Date.now() + 1, type: 'set', sid: id, data: { m: 1 } }]);
    assert.deepStrictEqual([storage.stats().deferred, storage.stats().defer.positions], [0, 0]);
  });
});
