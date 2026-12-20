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
const { pausedPastLease } = require('./utils/pause.js');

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

// SIGSTOP and SIGCONT: a process frozen for real. Windows has neither.
describe('A process stopped past its lease (SQLite, a file)', { skip: process.platform === 'win32' }, () => {
  const held = scratch();

  it('should refuse the writes of a holder woken after another process took its slot, nothing of it in the log after', async (t) => {
    const engine = held.engine();
    const open = (lock, writers) => createDatabase({ engine, path: 'board', logger: false, lock, writers });
    const told = await pausedPastLease(t, { options: { engine: 'sqlite', file: engine.file, path: 'board' }, open });
    assert.strictEqual(told.sameOrigin, true, 'the slot taken over is the same node');
    assert.deepStrictEqual(told.before, { ok: true, code: null }, 'the holder wrote while it held its slot');
    // The write that waited for it: refused by the medium (the lease lost there), or by the instance where its own
    // beat came first — never landed.
    assert.strictEqual(told.woken.ok, false);
    assert.ok(['ALX_ERR_LEASE_LOST', 'ALX_ERR_READ_ONLY'].includes(told.woken.code), told.woken.code);
    assert.deepStrictEqual(told.again, { ok: false, code: 'ALX_ERR_READ_ONLY' }, 'read-only from the loss on');
    assert.deepStrictEqual(told.held, {
      before: true,
      'after-1': false,
      'after-2': false,
      'taker-0': true,
      'taker-3': true,
    });
    assert.strictEqual(told.twice, 0, 'no op of an origin and seq twice');
    assert.deepStrictEqual(
      told.sids.slice(told.sids.indexOf('taker-0')),
      ['taker-0', 'taker-1', 'taker-2', 'taker-3'],
      'nothing of the woken holder after the first op of the taker',
    );
  });
});
