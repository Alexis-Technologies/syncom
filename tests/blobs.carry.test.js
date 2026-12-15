'use strict';

// The attachments' bytes on their way between two databases (src/blobs/carry.js) — a fork, a merge, an import, a move:
// several at once where both stores stream, stopped by a signal with nothing half done, told as they go.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const syncom = require('../src/all/all.js');
const { memoryEngine } = require('../src/memory/memory.js');
const { blobsEngine, memoryBlobs } = require('../src/blobs/blobs.js');
const { attachments } = require('../src/attachments/attachments.js');
const { branch, merge, branchInfo } = require('../src/branch/branch.js');
const { exportJSON, exportBlobs, importJSON, migrateStorage } = require('../src/dump/dump.js');
const { SOURCE } = require('../src/symbols.js');
const { waitUntil } = require('./utils/mesh.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const DELAY = 10;

// A store a round trip away: every ask of it, and every commit, takes DELAY; `peak` is the most readings and commits
// under way at once — a blob carried is one, then the other, so it counts what goes at once, whatever the machine's pace.
const distant = (control) => {
  const store = memoryBlobs();
  const slow =
    (fn) =>
    async (...args) => {
      await sleep(DELAY);
      return fn(...args);
    };
  const underWay = async (run) => {
    control.open = (control.open ?? 0) + 1;
    control.peak = Math.max(control.peak ?? 0, control.open);
    try {
      return await run();
    } finally {
      control.open--;
    }
  };
  return {
    name: 'distant',
    remove: (path) => store.remove(path),
    async open(path) {
      const blobs = await store.open(path);
      const read = (...args) =>
        underWay(async () => {
          control.reads = (control.reads ?? 0) + 1;
          await sleep(DELAY);
          await control.onRead?.(...args);
          return blobs.read(...args);
        });
      const write = async (...args) => {
        const session = await blobs.write(...args);
        const { write: put, commit, abort } = session;
        return { write: put, abort, commit: (...more) => underWay(() => slow(commit)(...more)) };
      };
      return { ...blobs, has: slow(blobs.has), read, write };
    },
  };
};
const openAt = async (t, path, control = {}, plugins = [attachments()]) => {
  const engine = blobsEngine(memoryEngine(), distant(control));
  const db = await syncom.createDatabase({ engine, path, logger: false, defer: 0, plugins });
  t.after(() => db.close().catch(() => {}));
  return db;
};
const filled = async (t, count, control) => {
  const db = await openAt(t, 'P', control);
  const puts = [];
  for (let i = 0; i < count; i++) {
    const id = await db.insert({ n: i });
    puts.push(db.attachments.put(id, 'f', Buffer.from(`file ${i}`)));
  }
  const entries = await Promise.all(puts);
  return { db, digests: entries.map(({ digest }) => digest) };
};
const stored = async (db) => (await db[SOURCE].blobStore().list()).length;

describe('attachments carried between two databases', () => {
  it('should go some at once, and no more than that, at a fork, an import and a move', async (t) => {
    const control = {};
    const { db } = await filled(t, 40, control);
    const dump = await exportJSON(db);
    const files = new Map();
    for await (const { digest, chunks } of exportBlobs(db, dump)) {
      files.set(digest, Buffer.concat(await Array.fromAsync(chunks)));
    }
    // The targets count with the source: an import's bytes come from a function, so its commits are what goes at once.
    const ways = {
      fork: () => branch(db, { path: 'F' }),
      move: async () => migrateStorage({ from: db, to: await openAt(t, 'M', control), mode: 'merge' }),
      import: async () => importJSON(await openAt(t, 'I', control), dump, { blobs: (digest) => files.get(digest) }),
    };
    for (const [name, way] of Object.entries(ways)) {
      control.peak = 0;
      const result = await way();
      if (name === 'fork') t.after(() => result.close());
      // Not a time: one CI runner at half the pace of the others took 697 ms for a fork a bound of 480 ms expected.
      assert.ok(control.peak > 1 && control.peak <= 4, `${name}: ${control.peak} at once`);
    }
  });

  it('should go one at a time to a store that holds a blob whole', async (t) => {
    const control = {};
    const { db } = await filled(t, 6, control);
    const engine = memoryEngine();
    const whole = {
      ...engine,
      async open(...args) {
        const opened = await engine.open(...args);
        const { get, put, has, remove, list } = opened.blobs;
        return { ...opened, blobs: { get, put, has, remove, list } };
      },
    };
    const to = await syncom.createDatabase({ engine: whole, path: 'W', logger: false, plugins: [attachments()] });
    t.after(() => to.close());
    const { blobs, missing } = await migrateStorage({ from: db, to, mode: 'merge' });
    assert.deepStrictEqual([blobs, missing, control.peak], [6, [], 1]);
  });

  it('should tell of each as it comes, a listener that throws stopping nothing', async (t) => {
    const { db, digests } = await filled(t, 5);
    const told = [];
    const fork = await branch(db, { path: 'F', onProgress: (event) => void told.push(event) });
    t.after(() => fork.close());
    assert.deepStrictEqual(
      told.map(({ blobs }) => blobs),
      [1, 2, 3, 4, 5],
    );
    assert.deepStrictEqual(told.map(({ digest }) => digest).sort(), [...digests].sort());
    assert.ok(told.every(({ size }) => size === 6));
    const listeners = [
      () => {
        throw new Error('a listener');
      },
      () => Promise.reject(new Error('a listener')),
    ];
    for (const onProgress of listeners) {
      const to = await openAt(t, `T${listeners.indexOf(onProgress)}`);
      assert.strictEqual((await migrateStorage({ from: db, to, mode: 'merge', onProgress })).blobs, 5);
    }
  });

  it('should stop at the signal with no record landed and nothing held, and go on from there', async (t) => {
    const control = {};
    const { db } = await filled(t, 20, control);
    const dump = await exportJSON(db);
    const to = await openAt(t, 'T');
    const controller = new AbortController();
    const reason = new Error('enough');
    control.reads = 0;
    control.onRead = () => control.reads >= 8 && controller.abort(reason);
    const read = db.attachments[SOURCE].read;
    const blobs = async (digest) => (await read(digest)).chunks;
    await assert.rejects(importJSON(to, dump, { blobs, signal: controller.signal }), reason);
    assert.deepStrictEqual(await to.list(), []);
    assert.strictEqual(to.attachments.stats().pending, 0, 'no digest is held from a sweep');
    const kept = await stored(to);
    assert.ok(kept > 0 && kept < 20, `${kept} came before`);
    assert.ok(control.reads <= 12, 'and no more was asked for');
    control.onRead = null;
    assert.strictEqual((await importJSON(to, dump, { blobs })).blobs, 20 - kept);
    assert.strictEqual((await to.list()).length, 20);
  });

  it('should leave nothing of a fork that was stopped, and a merge where it stood', async (t) => {
    const control = {};
    const { db } = await filled(t, 10, control);
    const reason = new Error('enough');
    let controller = new AbortController();
    control.reads = 0;
    control.onRead = () => control.reads >= 5 && controller.abort(reason);
    await assert.rejects(branch(db, { path: 'F', signal: controller.signal }), reason);
    control.onRead = null;
    const fork = await branch(db, { path: 'F' });
    t.after(() => fork.close());
    assert.strictEqual((await fork.list()).length, 10);
    controller = new AbortController();
    controller.abort(reason);
    await db.insert({ n: 'late' });
    await assert.rejects(merge(db, { into: fork, signal: controller.signal }), reason);
    assert.strictEqual((await fork.list()).length, 10);
    assert.strictEqual((await merge(db, { into: fork })).ops, 1);
  });

  it('should stop the others where one fails, and throw what failed first', async (t) => {
    const { db } = await filled(t, 8);
    const dump = await exportJSON(db);
    const to = await openAt(t, 'T');
    const broken = new Error('the source is gone');
    const closed = [];
    let asked = 0;
    const blobs = (digest) => {
      if (asked++ === 2) return sleep(20).then(() => Promise.reject(broken));
      // Bytes that never end: only a stop lets go of them.
      return (async function* endless() {
        try {
          for (;;) yield await sleep(1, new Uint8Array(1));
        } finally {
          closed.push(digest);
        }
      })();
    };
    await assert.rejects(importJSON(to, dump, { blobs }), broken);
    // A stream asked for a chunk lets go once it answered.
    await waitUntil(() => closed.length === 3);
    assert.deepStrictEqual([await stored(to), await to.list()], [0, []]);
  });

  it('should be a span with what was lacked, ended by what ended it, and a count of what came and what is nowhere', async (t) => {
    const { db } = await filled(t, 3);
    const dump = await exportJSON(db);
    const spans = [];
    const carried = [];
    const telemetry = {
      enabled: true,
      withSpan(name, attributes, fn) {
        const span = { name, attributes, error: null, ended: 0 };
        if (name === 'syncom.blobs.carry') spans.push(span);
        return fn(span);
      },
      recordError: (span, error) => void (span.error = error),
      endSpan: (span) => void span.ended++,
      recordCarry: (brought, missing) => void carried.push([brought, missing]),
    };
    const engine = blobsEngine(memoryEngine(), memoryBlobs());
    const to = await syncom.createDatabase({ engine, path: 'T', logger: false, telemetry, plugins: [attachments()] });
    t.after(() => to.close());
    const broken = new Error('gone');
    await assert.rejects(importJSON(to, dump, { blobs: () => Promise.reject(broken) }), broken);
    const read = db.attachments[SOURCE].read;
    let asked = 0;
    await importJSON(to, dump, { blobs: async (digest) => (asked++ === 0 ? null : (await read(digest)).chunks) });
    assert.deepStrictEqual(
      spans.map(({ attributes, error, ended }) => [attributes['syncom.blobs.lacked'], error, ended]),
      [
        [3, broken, 1],
        [3, null, 1],
      ],
    );
    assert.deepStrictEqual(carried, [[2, 1]]);
  });

  it('should take a signal and a listener alone', async (t) => {
    const { db } = await filled(t, 1);
    const to = await openAt(t, 'T');
    const dump = await exportJSON(db);
    for (const wrong of [{ signal: {} }, { signal: 1 }, { onProgress: 'each' }]) {
      await assert.rejects(importJSON(to, dump, wrong), INVALID_ARGUMENT);
      await assert.rejects(merge(db, { into: to, ...wrong }), INVALID_ARGUMENT);
      await assert.rejects(branch(db, { path: 'B', ...wrong }), INVALID_ARGUMENT);
      await assert.rejects(migrateStorage({ from: db, to, mode: 'merge', ...wrong }), INVALID_ARGUMENT);
    }
  });

  it('should count what a fork is without, and name the first hundred', async (t) => {
    const { db, digests } = await filled(t, 120);
    const fork = await branch(db, { path: 'F', attachments: false });
    t.after(() => fork.close());
    const { missing } = await branchInfo(fork);
    assert.strictEqual(missing.count, 120);
    assert.deepStrictEqual(missing.sample, [...digests].sort().slice(0, 100));
  });
});
