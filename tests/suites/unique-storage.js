'use strict';

// The reservations of the unique keys the storage checks (`createDatabase({ unique: 'storage' })`, a key's own
// `check`), over one engine: a reservation per value a live record holds, moved with its value at every landing
// (an update, a delete, a deferred write), the smallest sid of a value's holders holding it, a key backfilled when it
// comes to be checked and dropped when it no longer is, an engine that keeps none refused.
//
// `make()` → `{ engine, path }`; `deps.createDatabase` opens with the schema plugin (`/all`'s, or the lean core's).

const { it } = require('node:test');
const assert = require('node:assert/strict');

// What the storage holds of a key: the holders, in the order of their values.
const holders = async (raw, entity, key) => {
  const rows = await raw.uniques.list(entity, key);
  const sids = [];
  for (let i = 0; i < rows.length; i++) sids.push(rows[i][1]);
  return sids;
};

// Waited for by polling a number of times, not until a time: a count lands in the background, and a test here moves
// the clock for a moment.
const settled = async (check, what) => {
  for (let i = 0; i < 600; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out: ${what}`);
};

const runUniqueStorageTests = (make, deps) => {
  // The database and a handle of the engine of its own, to read the reservations through; both closed after.
  const open = async (t, options = {}) => {
    const { engine, path } = await make();
    const db = await deps.createDatabase({ engine, path, logger: false, defer: 0, ...options });
    const raw = await engine.open(path, { logger: null });
    t.after(async () => {
      await raw.close();
      await db.close();
    });
    return { db, raw, engine, path };
  };
  const users = { User: { unique: ['email', { fields: ['org', 'handle'], check: 'catalog' }] } };

  it('should keep a reservation per value of a key the storage checks, the record that holds it its holder', async (t) => {
    const { db, raw } = await open(t, { unique: 'storage', schema: { entities: users } });
    const ann = await db.insert({ $type: 'User', email: 'ann@x', org: 'a', handle: 'ann' });
    const bob = await db.insert({ $type: 'User', email: 'bob@x', org: 'a', handle: 'bob' });
    await db.insert({ $type: 'User', org: 'a', handle: 'nobody' });
    assert.deepStrictEqual(await holders(raw, 'User', 'email'), [ann, bob], 'a record without the field holds none');
    const [[annValue]] = await raw.uniques.list('User', 'email');
    assert.strictEqual(await raw.uniques.get('User', 'email', annValue), ann);
    assert.strictEqual(await raw.uniques.get('User', 'email', `${annValue}?`), null);
    // A key of its own check stays the catalog's: no reservation.
    assert.deepStrictEqual(await raw.uniques.list('User', 'org,handle'), []);
  });

  it('should move a reservation with its value: a change lets the old go, a delete and a purge let it go', async (t) => {
    const { db, raw } = await open(t, { unique: 'storage', schema: { entities: users } });
    const ann = await db.insert({ $type: 'User', email: 'ann@x' });
    const bob = await db.insert({ $type: 'User', email: 'bob@x' });
    await db.update(ann, { email: 'zed@x' });
    assert.deepStrictEqual(await holders(raw, 'User', 'email'), [bob, ann], 'ann@x let go of, zed@x taken');
    // The value let go of is free again, the catalog's map and the storage alike.
    const carl = await db.insert({ $type: 'User', email: 'ann@x' });
    assert.deepStrictEqual(await holders(raw, 'User', 'email'), [carl, bob, ann]);
    await db.delete(bob);
    await db.purge(carl);
    assert.deepStrictEqual(await holders(raw, 'User', 'email'), [ann]);
  });

  it('should refuse a local write of a held value as the catalog does, the reservations as they were', async (t) => {
    const { db, raw } = await open(t, { unique: 'storage', schema: { entities: users } });
    const ann = await db.insert({ $type: 'User', email: 'ann@x' });
    await assert.rejects(db.insert({ $type: 'User', email: 'ann@x' }), (error) => {
      assert.strictEqual(error.name, 'ValidationError');
      assert.strictEqual(error.issues[0].code, 'unique');
      assert.strictEqual(error.issues[0].conflict, ann);
      return true;
    });
    assert.deepStrictEqual(await holders(raw, 'User', 'email'), [ann]);
  });

  it('should keep the reservations of writes landed late in step: a deferred insert changed twice before it landed', async (t) => {
    const { db, raw } = await open(t, { unique: 'storage', schema: { entities: users }, defer: 50 });
    const ann = await db.insert({ $type: 'User', email: 'one@x' });
    await db.update(ann, { email: 'two@x' });
    await db.update(ann, { email: 'three@x' });
    await db.flush();
    const rows = await raw.uniques.list('User', 'email');
    assert.strictEqual(rows.length, 1, 'only the value it lands with');
    assert.strictEqual(rows[0][1], ann);
    assert.strictEqual((await db.get(ann)).email, 'three@x');
  });

  it('should hand a value two records hold to the smallest sid, told as a conflict, and to the next once it lets go', async (t) => {
    const { db, raw } = await open(t, { unique: 'storage' });
    // Two records of one email made before any key was declared — as two peers that wrote apart would leave them.
    const a = 'm-a';
    const b = 'm-b';
    await db.set(b, { $type: 'Member', email: 'same@x' });
    await db.set(a, { $type: 'Member', email: 'same@x' });
    const conflicts = [];
    db.on('conflict', (event) => conflicts.push(event));
    await db.addCollections({ Member: { unique: ['email'] } });
    assert.deepStrictEqual(await holders(raw, 'Member', 'email'), [a]);
    assert.deepStrictEqual(conflicts.length, 1);
    assert.strictEqual(db.stats().uniques.duplicates, 1, 'counted, whoever listens');
    assert.deepStrictEqual(
      { kind: conflicts[0].kind, entity: conflicts[0].entity, sid: conflicts[0].sid, other: conflicts[0].other },
      { kind: 'unique', entity: 'Member', sid: b, other: a },
    );
    await db.delete(a);
    assert.deepStrictEqual(await holders(raw, 'Member', 'email'), [b], 'the next holder by sid');
  });

  it('should say in stats() who checks the unique keys and how many reservations the storage holds, counted a minute apart', async (t) => {
    const { db } = await open(t, { unique: 'storage', schema: { entities: users } });
    // Asked for the first time: nothing counted yet — the count is started, in the background.
    const first = { storage: 1, catalog: 1, duplicates: 0, reservations: null, countedAt: null };
    assert.deepStrictEqual(db.stats().uniques, first);
    await settled(() => db.stats().uniques.reservations === 0, 'the first count');
    const counted = db.stats().uniques.countedAt;
    assert.ok(Number.isSafeInteger(counted) && counted <= Date.now(), `when it was counted: ${counted}`);
    await db.insert({ $type: 'User', email: 'ann@x', org: 'a', handle: 'ann' });
    await db.insert({ $type: 'User', email: 'bob@x', org: 'a', handle: 'bob' });
    // Within the minute the number is the one counted: stats() reads memory, the medium is not asked again.
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepStrictEqual([db.stats().uniques.reservations, db.stats().uniques.countedAt], [0, counted]);
    // A minute on — the clock moved for the one call that reads it — the count is asked for again.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 });
    db.stats();
    t.mock.timers.reset();
    await settled(() => db.stats().uniques.reservations === 2, 'the count a minute on');
    assert.ok(db.stats().uniques.countedAt >= counted);
  });

  it('should backfill a key that came to be checked by the storage, and drop one that no longer is', async (t) => {
    const { engine, path } = await make();
    const first = await deps.createDatabase({ engine, path, logger: false, defer: 0, schema: { entities: users } });
    const ann = await first.insert({ $type: 'User', email: 'ann@x' });
    const bob = await first.insert({ $type: 'User', email: 'bob@x' });
    await first.close();
    const raw = await engine.open(path, { logger: null });
    t.after(() => raw.close());
    assert.deepStrictEqual(await holders(raw, 'User', 'email'), [], 'the catalog checked it: no reservation');
    const second = await deps.createDatabase({
      engine,
      path,
      logger: false,
      defer: 0,
      unique: 'storage',
      schema: { entities: users },
    });
    assert.deepStrictEqual(await holders(raw, 'User', 'email'), [ann, bob], 'backfilled at the open');
    await second.close();
    const third = await deps.createDatabase({ engine, path, logger: false, defer: 0, schema: { entities: users } });
    assert.deepStrictEqual(await holders(raw, 'User', 'email'), [], 'dropped once the catalog checks it again');
    await third.removeCollection('User');
    await third.close();
  });

  it('should refuse a key checked by the storage over an engine that keeps no reservations', async () => {
    const { engine, path } = await make();
    // The engine as one that keeps none would say it: its databases' capabilities.
    const keepsNone = {
      ...engine,
      capabilities: { ...engine.capabilities, uniques: false },
      open: async (at, options) => {
        const db = await engine.open(at, options);
        return { ...db, capabilities: { ...db.capabilities, uniques: false } };
      },
    };
    await assert.rejects(
      deps.createDatabase({ engine: keepsNone, path, logger: false, unique: 'storage', schema: { entities: users } }),
      { name: 'ArgumentError', message: /keeps no reservations/ },
    );
    // A key the catalog checks opens there as before.
    const db = await deps.createDatabase({ engine: keepsNone, path, logger: false, schema: { entities: users } });
    // Nothing kept, nothing counted: the engine is not asked, whatever store it has.
    const none = { storage: 0, catalog: 2, duplicates: 0, reservations: null, countedAt: null };
    assert.deepStrictEqual(db.stats().uniques, none);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepStrictEqual(db.stats().uniques, none);
    await db.close();
  });
};

module.exports = { runUniqueStorageTests };
