'use strict';

// A bootstrap goes on from the position of its first page: whatever is not on the pages has to come by the log from
// there. So the position, and the vector that says what a node has seen, are of a moment everything up to which is in
// the records — never the log's own, which run ahead of what lands.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { branch, merge } = require('../src/branch/branch.js');
const { exportJSON } = require('../src/dump/dump.js');
const { opKey } = require('../src/vector.js');
const { prng } = require('./utils/mesh.js');

// Writes at random — this node's own, a peer's — and the first pages of snapshots taken among them.
const taken = async (db) => {
  const random = prng(7);
  const writes = [];
  const pages = [];
  for (let i = 0; i < 200; i++) {
    const sid = `r${Math.floor(random() * 1e6)}`;
    const op = { origin: 'peer', seq: pages.length + 1, ts: Date.now(), type: 'write', sid, data: { i } };
    if (random() < 0.6) writes.push(db.set(sid, { i }));
    else if (random() < 0.3) writes.push(db.applyRemote([op]));
    else pages.push(db.snapshot({ limit: Infinity }));
    if (random() < 0.3) await new Promise((resolve) => setImmediate(resolve));
  }
  await Promise.all(writes);
  return Promise.all(pages);
};

// Every op up to the page's position is of a record on it, and the vector names the last of each stream.
const assertWhole = (db, { eventId, vector, records }) => {
  const at = Number(eventId.split('.')[1]);
  const on = new Set(records.map((record) => record.sid));
  const seen = {};
  for (const { op, seq } of db.log.scan()) {
    if (seq > at) continue;
    assert.ok(on.has(op.sid), `${op.sid}, logged at ${seq}, is on no page taken at ${at}`);
    seen[opKey(op)] = op.seq;
  }
  assert.deepStrictEqual({ ...vector }, seen);
};

// An engine whose log takes nothing between `hold()` and `release()`.
const heldEngine = () => {
  const inner = memoryEngine();
  let gate = Promise.resolve();
  let release = null;
  const open = async (...args) => {
    const db = await inner.open(...args);
    const append = (...batch) => gate.then(() => db.log.append(...batch));
    return { ...db, log: Object.create(db.log, { append: { value: append } }) };
  };
  return {
    engine: { name: inner.name, capabilities: inner.capabilities, open, remove: (path) => inner.remove(path) },
    hold: () => (gate = new Promise((resolve) => (release = resolve))),
    release: () => release(),
  };
};

// A database of one record at rest, and a write of another the medium does not answer.
const stuck = async (t) => {
  const { engine, hold, release } = heldEngine();
  const db = await createDatabase({ engine, path: 'held', logger: false, defer: 0 });
  t.after(() => {
    release();
    return db.close();
  });
  await db.set('a', { n: 1 });
  const at = db.log.lastEventId;
  hold();
  const pending = db.set('b', { n: 2 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.notStrictEqual(db.log.lastEventId, at, 'its seq is taken');
  const land = () => {
    release();
    return pending;
  };
  return { db, at, vector: { [db.nodeId]: 1 }, land };
};

describe('The position of a snapshot', () => {
  const walk = async (t, defer, signatures) => {
    const db = await createDatabase({
      engine: memoryEngine(),
      path: 'cut',
      logger: false,
      defer,
      sync: { signatures },
    });
    t.after(() => db.close());
    for (const page of await taken(db)) assertWhole(db, page);
  };

  it('should be one every op up to which is on its pages, whatever is being written, the vector the same (defer: 0, signatures: false)', (t) =>
    walk(t, 0, false));

  it('should be one every op up to which is on its pages, whatever is being written, the vector the same (defer: 0, signatures: verify)', (t) =>
    walk(t, 0, 'verify'));

  it('should be one every op up to which is on its pages, whatever is being written, the vector the same (defer: 16, signatures: false)', (t) =>
    walk(t, 16, false));

  it('should be one every op up to which is on its pages, whatever is being written, the vector the same (defer: 16, signatures: verify)', (t) =>
    walk(t, 16, 'verify'));

  it('should wait for no write: a medium that does not answer holds up neither a snapshot nor a dump, both before it', async (t) => {
    const { db, at, vector, land } = await stuck(t);
    for (const { records, ...position } of [await db.snapshot(), await exportJSON(db)]) {
      assert.deepStrictEqual([position.eventId, position.vector], [at, vector]);
      assert.deepStrictEqual(
        records.map(({ sid }) => sid),
        ['a'],
      );
    }
    assert.strictEqual(db.log.appliedEventId, at);
    await land();
    assert.deepStrictEqual(db.log.landed(), { eventId: db.log.lastEventId, vector: { [db.nodeId]: 2 } });
  });

  it('should be what a branch goes on from: a write in flight as it was forked comes with the next merge', async (t) => {
    const { db, vector, land } = await stuck(t);
    const child = await branch(db, { path: 'child', engine: memoryEngine() });
    t.after(() => child.close());
    assert.deepStrictEqual([child.hasRecord('a'), child.hasRecord('b')], [true, false]);
    assert.strictEqual(child.vector[db.nodeId], vector[db.nodeId]);
    await land();
    await merge(db, { into: child });
    assert.deepStrictEqual(await child.get('b'), { n: 2 });
  });
});
