'use strict';

// Several instances writing one database at once (`writers: 'many'`) over SQLite: the generic suite over a file of
// its own per medium — every instance a handle of one engine, one connection — and over `:memory:`; two engines over
// one file in this process (two connections, the file's one lane); and several PROCESSES over one file, each its own
// connection, hearing the others where `PRAGMA data_version` moved.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { createDatabase } = require('../src/all/all.js');
const { runManyWriterTests } = require('./suites/many-writers.js');
const { waitUntil } = require('./utils/mesh.js');
const { pausedPastLease, assertTakenOver } = require('./utils/pause.js');

require('./utils/quiet-sqlite.js');
const { sqliteEngine } = require('../src/sqlite/sqlite.js');

let n = 0;

// A directory of this file's own under the system's temporary one, every engine made over it closed at the end.
const scratch = () => {
  const held = { dir: null, engines: [] };
  before(async () => {
    held.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'syncom-many-'));
  });
  after(async () => {
    for (const engine of held.engines) await engine.close();
    await fs.rm(held.dir, { recursive: true, force: true });
  });
  held.engine = (options = {}) => {
    const engine = sqliteEngine({ file: path.join(held.dir, `many-${++n}.sqlite`), poll: 10, ...options });
    held.engines.push(engine);
    return engine;
  };
  return held;
};

describe('Several writers (SQLite, a file)', () => {
  const held = scratch();
  runManyWriterTests(() => held.engine());
});

describe('Several writers (SQLite, in memory)', () => {
  // `:memory:` is the one connection's: the instances are the handles of one engine.
  runManyWriterTests(() => sqliteEngine({ poll: 10 }));
});

describe('Several writers (SQLite, two engines over one file in one process)', () => {
  const held = scratch();

  it('should lose no update of two engines over one file, each hearing the other through the file', async (t) => {
    const first = held.engine();
    const second = sqliteEngine({ file: first.file, poll: 10 });
    held.engines.push(second);
    const open = async (engine) => {
      const db = await createDatabase({ engine, path: 'board', logger: false, writers: { retries: 32 } });
      t.after(() => db.close().catch(() => {}));
      return db;
    };
    const a = await open(first);
    const b = await open(second);
    assert.notStrictEqual(a.stats().writers.slot, b.stats().writers.slot);
    const sid = await a.insert({ title: 'board' });
    await waitUntil(async () => (await b.get(sid)) !== null);
    const writes = [];
    for (let i = 0; i < 15; i++) {
      writes.push(a.inc(sid, 'votes', 1));
      writes.push(b.inc(sid, 'votes', 1));
    }
    await Promise.all(writes);
    await waitUntil(async () => (await a.get(sid))?.votes === 30 && (await b.get(sid))?.votes === 30);
  });
});

// One writer process over the file: the child of tests/utils/many-writer.js, told what to write, telling what it did.
// `ready` settles once it is open (under `barrier`, it waits for `go()` to write).
const spawn = (options) => {
  const child = fork(path.join(__dirname, 'utils', 'many-writer.js'), [JSON.stringify(options)], { stdio: 'pipe' });
  let isReady = null;
  const ready = new Promise((resolve) => (isReady = resolve));
  const done = new Promise((resolve, reject) => {
    let told = null;
    let said = '';
    child.stderr.on('data', (chunk) => (said += chunk));
    child.on('message', (message) => {
      if (message?.ready === true) isReady();
      else told = message;
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      isReady();
      if (told?.error !== undefined) reject(new Error(told.error));
      else if (code !== 0 || told === null) reject(new Error(`a writer exited ${code}: ${said}`));
      else resolve(told);
    });
  });
  return { ready, done, go: () => child.send('go') };
};

describe('Several processes writing one SQLite file', () => {
  const held = scratch();
  const WRITERS = 3;
  const COUNT = 25;

  it('should lose no update and take no unique value twice, whatever the processes interleave', async (t) => {
    const engine = held.engine();
    const dbPath = 'board';
    const db = await createDatabase({ engine, path: dbPath, logger: false, writers: 'many' });
    const sid = await db.insert({ title: 'board' });
    await db.close();
    const writers = [];
    for (let k = 0; k < WRITERS; k++) {
      const options = { engine: 'sqlite', file: engine.file, path: dbPath, sid, count: COUNT, tag: `w${k}` };
      writers.push(spawn({ ...options, barrier: true }));
    }
    // Every one open before any writes: they write at once.
    await Promise.all(writers.map((writer) => writer.ready));
    for (const writer of writers) writer.go();
    const told = await Promise.all(writers.map((writer) => writer.done));
    assert.strictEqual(new Set(told.map((one) => one.slot)).size, WRITERS, 'a slot each');
    const schema = { entities: { Claim: { unique: ['value'] } } };
    const reader = await createDatabase({ engine, path: dbPath, logger: false, writers: 'many', schema });
    t.after(() => reader.close().catch(() => {}));
    const board = await reader.get(sid);
    assert.strictEqual(board.votes, WRITERS * COUNT, 'every inc');
    assert.strictEqual(board.tags.length, WRITERS * COUNT, 'every add');
    for (let k = 0; k < WRITERS; k++) {
      for (let i = 0; i < COUNT; i++) assert.deepStrictEqual(await reader.get(`w${k}-${i}`), { by: `w${k}`, i });
    }
    let claimed = 0;
    for (const one of told) claimed += one.claimed;
    assert.strictEqual(claimed, COUNT, 'every value taken once');
    assert.strictEqual(await reader.Claim.count({}), COUNT);
    // What the writers heard of each other while they wrote: every one heard another's records.
    for (const one of told) assert.ok(one.heard > 0, `${one.tag} heard the others`);
  });

  it('should hear what another process writes while it runs: a live document refreshed, a watcher woken', async (t) => {
    const engine = held.engine();
    const dbPath = 'live';
    const schema = { entities: { Claim: { unique: ['value'] } } };
    const db = await createDatabase({ engine, path: dbPath, logger: false, writers: 'many', schema });
    t.after(() => db.close().catch(() => {}));
    const sid = await db.insert({ title: 'live' });
    const live = await db.document(sid);
    const counts = [];
    const stop = db.Claim.select({}).watch((rows) => counts.push(rows.length));
    t.after(stop);
    await spawn({ engine: 'sqlite', file: engine.file, path: dbPath, sid, count: 5, tag: 'other' }).done;
    await waitUntil(() => live.votes === 5 && live.tags.length === 5);
    await waitUntil(() => counts[counts.length - 1] === 5);
    assert.deepStrictEqual(await db.get('other-4'), { by: 'other', i: 4 });
  });
});

describe('A run of writes that never waits (SQLite, in memory)', () => {
  it('should let the event loop run while it writes: a timer fires, and the slot’s beats keep it from an opener that waits', async () => {
    const engine = sqliteEngine({ file: ':memory:', poll: 10 });
    const lock = { staleAfter: 600, poll: 20 };
    const open = (given) =>
      createDatabase({
        engine,
        path: 'busy',
        logger: false,
        defer: 0,
        writers: { mode: 'many', instance: 'w' },
        ...given,
      });
    const a = await open({ lock });
    // An opener of the same slot that waits for it: it takes the slot once its beats stop.
    const waiting = open({ lock: { ...lock, mode: 'wait', timeout: 5000 } });
    waiting.catch(() => {});
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    // Writes awaited one after the other for well past the lease: node:sqlite answers at once.
    const until = Date.now() + 1500;
    try {
      for (let i = 0; Date.now() < until; i++) await a.set(`r${i}`, { i });
    } finally {
      clearInterval(timer);
    }
    assert.ok(ticks > 10, `${ticks} timer ticks in 1.5 s of writes`);
    // Its beats went on: the slot is still this instance's, and the opener still waits.
    await a.set('after', { done: true });
    assert.strictEqual(a.stats().lock.lost, false);
    await a.close();
    const b = await waiting;
    await b.close();
  });
});

describe('The slots of a database read at an open (SQLite, in memory)', () => {
  it('should read every slot’s node by one listing of their prefix and many files at a time, never one after another', async () => {
    const inner = sqliteEngine({ file: ':memory:', poll: 10 });
    // What the root is asked: its listings and how many slot files are read at once.
    const asked = { lists: [], most: 0, now: 0 };
    const engine = {
      ...inner,
      open: async (at, options) => {
        const db = await inner.open(at, options);
        const list = (ns, ...rest) => {
          if (ns === '') asked.lists.push(rest[0]?.prefix ?? null);
          return db.kv.list(ns, ...rest);
        };
        const get = async (ns, key) => {
          const isSlot = ns === '' && key.startsWith('slot.');
          if (isSlot) asked.most = Math.max(asked.most, ++asked.now);
          try {
            return await db.kv.get(ns, key);
          } finally {
            if (isSlot) asked.now--;
          }
        };
        return { ...db, kv: { ...db.kv, list, get } };
      },
    };
    // Two hundred instances once wrote here, each its slot's node.
    const raw = await inner.open('fleet');
    for (let i = 0; i < 200; i++) await raw.kv.put('', `slot.api-${i}.json`, JSON.stringify({ origin: `node${i}` }));
    await raw.close();
    const db = await createDatabase({
      engine,
      path: 'fleet',
      logger: false,
      writers: { mode: 'many', instance: 'api-0' },
    });
    await db.close();
    assert.ok(asked.lists.includes('slot.'), `the root listed: ${JSON.stringify(asked.lists)}`);
    assert.ok(asked.most > 1, `${asked.most} slot files read at once`);
  });
});

// SIGSTOP and SIGCONT: a process frozen for real. Windows has neither.
describe(
  'A process stopped past its lease (SQLite, a file)',
  { skip: process.platform === 'win32' ? 'no SIGSTOP on Windows' : false },
  () => {
    const held = scratch();

    it('should refuse the writes of a holder woken after another process took its slot, nothing of it in the log after', async (t) => {
      const engine = held.engine();
      const open = (lock, writers) => createDatabase({ engine, path: 'board', logger: false, lock, writers });
      const told = await pausedPastLease(t, { options: { engine: 'sqlite', file: engine.file, path: 'board' }, open });
      assertTakenOver(told);
    });
  },
);
