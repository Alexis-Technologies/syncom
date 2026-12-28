'use strict';

// Pipelines (src/pipeline/pipeline.js): every change of a collection handled
// once, in order, inside one transaction per turn; the checkpoint after the
// write; a reopen replays from it, or rebuilds where the log cannot resume.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { memory } = require('../src/memory/memory.js');
const { createPipeline } = require('../src/pipeline/pipeline.js');
const { openShared } = require('../src/shared/shared.js');
const { memoryEngine } = require('../src/memory/engine.js');
const { createFakeLocks } = require('./utils/fake-locks.js');
const { waitUntil } = require('./utils/mesh.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');
const { SOURCE, DB, LISTEN } = require('../src/symbols.js');
const { SyncomError } = require('../src/errors.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const schema = { entities: { Order: { index: ['customer'] }, Total: {} } };

describe('pipelines', () => {
  it('should stop with its database: a batch waiting at the close is left for the next start, never a failure', async (t2) => {
    const tasks = { entities: { Task: {} } };
    const db = await syncom.createDatabase({ path: '/closing', fsi: memory(), defer: 0, logger: false, schema: tasks });
    const errors = [];
    db.on('error', (error) => errors.push(error.code));
    const handled = [];
    const pipeline = createPipeline(db, {
      name: 'slow',
      source: 'Task',
      handler: async (batch) => {
        handled.push(batch.sids.length);
        await new Promise((resolve) => setTimeout(resolve, 30));
      },
    });
    await pipeline.start();
    await db.Task.insert({ n: 1 });
    await waitUntil(() => handled.length === 1);
    await db.Task.insert({ n: 2 });
    await db.close();
    assert.deepStrictEqual(errors, [], 'no ALX_ERR_PIPELINE_FAILED for a database that closed');
    assert.strictEqual(pipeline.stopped, true);
    assert.deepStrictEqual(pipeline.errors, []);
  });

  it('should resume a pipeline from its checkpoint after a reopen and handle every change once', async (t2) => {
    const fsi = memory();
    const openDb = async (options = {}) =>
      syncom.createDatabase({ path: '/p', fsi, defer: 0, logger: false, schema, ...options });
    // The handler keeps, per customer, the sum of the orders — a derived collection — and counts what it saw.
    const seen = [];
    const handler = async ({ sids, changes, replay }, tx) => {
      for (const id of sids) {
        seen.push(id);
        const order = await tx.get(id);
        const customer = order === null ? null : order.customer;
        if (customer === null) continue;
        const totalId = `total.${customer}`;
        const total = (await tx.get(totalId)) ?? { $type: 'Total', customer, sum: 0, orders: {} };
        const orders = { ...total.orders, [id]: order.amount };
        let sum = 0;
        for (const key of Object.keys(orders)) sum += orders[key];
        await tx.set(totalId, { ...total, sum, orders });
      }
      if (replay) seen.push('replay');
      void changes;
    };
    let db = await openDb();
    const pipeline = createPipeline(db, { name: 'totals', source: 'Order', handler });
    assert.strictEqual(pipeline.checkpoint, null);
    await pipeline.start();
    await pipeline.awaitIdle();
    assert.strictEqual(pipeline.rebuilt, true, 'no checkpoint: a rebuild of nothing');
    const a = (await db.Order.insert({ customer: 'ann', amount: 10 })).sid;
    const b = (await db.Order.insert({ customer: 'ann', amount: 5 })).sid;
    await db.Total.insert({ customer: 'nobody', sum: 0 });
    await db.transact(async (tx) => {
      await tx.update(a, { amount: 20 });
      await tx.insert({ $type: 'Order', customer: 'bob', amount: 1 });
    });
    await pipeline.awaitIdle();
    assert.ok(pipeline.idle());
    assert.deepStrictEqual(await db.get('total.ann'), {
      $type: 'Total',
      customer: 'ann',
      sum: 25,
      orders: { [a]: 20, [b]: 5 },
    });
    assert.strictEqual((await db.get('total.bob')).sum, 1);
    assert.strictEqual(seen.length, 4, 'two inserts, then one turn with two sids: each once');
    // The checkpoint is the last turn of the source; the handler's own writes (the totals) lie past it.
    assert.ok(pipeline.checkpoint !== null);
    assert.ok(db.log.since(pipeline.checkpoint).every((entry) => entry.op.sid.startsWith('total.')));
    // Stopped: the changes meanwhile wait for the next start, in the log.
    pipeline.stop();
    const c = (await db.Order.insert({ customer: 'ann', amount: 100 })).sid;
    await db.Order.update(b, { amount: 6 });
    await db.close();
    // Reopened: the turns since the checkpoint replayed — the sids, once each — then the live ones.
    db = await openDb();
    const again = createPipeline(db, { name: 'totals', source: 'Order', handler });
    await again.start();
    await again.awaitIdle();
    assert.strictEqual(again.rebuilt, false, 'resumed from the checkpoint');
    assert.deepStrictEqual(seen.slice(4).sort(), [b, c, 'replay'].sort());
    assert.strictEqual((await db.get('total.ann')).sum, 126);
    await db.Order.update(c, { amount: 101 });
    await again.awaitIdle();
    assert.strictEqual((await db.get('total.ann')).sum, 127);
    assert.strictEqual(seen.length, 8);
    // A handler that throws stops the pipeline before the turn: the error kept, the checkpoint not moved, nothing
    // handed over meanwhile; `start()` hands the failed turn over again.
    const errors = [];
    db.on('error', (error) => errors.push([error.code, error.pipeline, error.cause.message]));
    let arm = true;
    const broken = createPipeline(db, {
      name: 'broken',
      source: 'Order',
      handler: async ({ sids }) => {
        if (arm && sids.includes(c)) throw new Error('boom');
      },
    });
    assert.strictEqual(broken.stopped, true, 'not started');
    await broken.start();
    await broken.awaitIdle();
    assert.strictEqual(broken.stopped, true, 'stopped by the failure');
    assert.strictEqual(broken.checkpoint, null, 'nothing past the failed turn');
    await db.Order.update(c, { amount: 102 });
    await broken.awaitIdle();
    assert.deepStrictEqual(
      broken.errors.map((error) => error.message),
      ['boom'],
      'once: nothing is handed over while stopped',
    );
    assert.deepStrictEqual(errors, [['ALX_ERR_PIPELINE_FAILED', 'broken', 'boom']]);
    arm = false;
    await broken.start();
    await broken.awaitIdle();
    assert.strictEqual(broken.stopped, false);
    assert.ok(broken.checkpoint !== null, 'the turn handed over again, and handled');
    broken.stop();
    assert.strictEqual(broken.stopped, true);
    again.stop();
    await db.close();
    // A checkpoint the log cannot resume from: every record of the source, once.
    db = await openDb({ sync: { retention: { ops: 2 } } });
    for (let i = 0; i < 40; i++) await db.Order.insert({ customer: 'cat', amount: 1 });
    await db.log.flush();
    const rebuilt = [];
    const third = createPipeline(db, {
      name: 'totals',
      source: 'Order',
      handler: ({ sids, rebuilt: whole }) => rebuilt.push([sids.length, whole]),
    });
    await third.start();
    await third.awaitIdle();
    assert.strictEqual(third.rebuilt, true);
    assert.deepStrictEqual(rebuilt, [[await db.Order.count(), true]]);
    third.stop();
    await db.close();
    assert.throws(() => createPipeline(db, { name: 'x', source: 'Order' }), INVALID_ARGUMENT);
    assert.throws(() => createPipeline(db, { name: 'bad name', source: 'Order', handler }), INVALID_ARGUMENT);
  });

  it('should hand a rebuild and a replay over 500 records at a time with the checkpoint after the last page, and join the turns that come while one is handled as one batch', async () => {
    // The checkpoint's write (the `pipeline` namespace) held while `gate` is set: what lands meanwhile queues up.
    const fsi = memory();
    let gate = null;
    const slow = {
      read: (dir, name) => fsi.read(dir, name),
      write: (dir, name, content, options) =>
        gate !== null && dir.endsWith('pipeline')
          ? gate.then(() => fsi.write(dir, name, content, options))
          : fsi.write(dir, name, content, options),
      append: (dir, name, content) => fsi.append(dir, name, content),
      exists: (dir, name) => fsi.exists(dir, name),
      remove: (dir, name) => fsi.remove(dir, name),
      list: (dir) => fsi.list(dir),
      create: (dir, name, content) => fsi.create(dir, name, content),
    };
    const db = await syncom.createDatabase({ path: '/r', fsi: slow, defer: 0, logger: false, schema });
    const rows = [];
    for (let i = 0; i < 1200; i++) rows.push({ customer: `c${i % 7}`, amount: i });
    await db.Order.bulkInsert(rows);
    const batches = [];
    let failAt = 1;
    const live = [];
    let firstLive = null;
    const handled = new Promise((resolve) => (firstLive = resolve));
    const pipeline = createPipeline(db, {
      name: 'pages',
      source: 'Order',
      handler: async ({ sids, changes, replay, rebuilt }) => {
        if (replay) {
          if (batches.length === failAt) throw new Error(`page ${failAt + 1}`);
          batches.push([sids.length, rebuilt]);
          return;
        }
        live.push([sids.slice(), changes.length]);
        if (live.length === 1) firstLive();
      },
    });
    // A rebuild (no checkpoint): page 2 fails — page 1 was handled, nothing is checkpointed.
    await pipeline.start();
    await pipeline.awaitIdle();
    assert.deepStrictEqual(batches, [[500, true]]);
    assert.strictEqual(pipeline.stopped, true);
    assert.strictEqual(pipeline.checkpoint, null, 'no page of a rebuild moves the checkpoint but the last');
    // Started again: the rebuild from the start, every page, then the checkpoint.
    failAt = -1;
    batches.length = 0;
    await pipeline.start();
    await pipeline.awaitIdle();
    assert.deepStrictEqual(batches, [
      [500, true],
      [500, true],
      [200, true],
    ]);
    const after = pipeline.checkpoint;
    assert.ok(after !== null);
    // Live: the first turn is handled and its checkpoint held; the three turns that land meanwhile join as one
    // batch — the sids each once, every change — handed over after it.
    let open = null;
    gate = new Promise((resolve) => (open = resolve));
    const a = (await db.Order.insert({ customer: 'live', amount: 1 })).sid;
    await handled;
    const b = (await db.Order.insert({ customer: 'live', amount: 2 })).sid;
    const c = (await db.Order.insert({ customer: 'live', amount: 3 })).sid;
    await db.Order.update(b, { amount: 20 });
    open();
    await pipeline.awaitIdle();
    gate = null;
    // A change per field written: three of an insert, one of the update.
    assert.deepStrictEqual(live, [
      [[a], 3],
      [[b, c], 7],
    ]);
    assert.notStrictEqual(pipeline.checkpoint, after);
    // Stopped, 600 records written: the replay hands them over in pages too.
    pipeline.stop();
    batches.length = 0;
    const more = [];
    for (let i = 0; i < 600; i++) more.push({ customer: 'later', amount: i });
    await db.Order.bulkInsert(more);
    await pipeline.start();
    await pipeline.awaitIdle();
    assert.deepStrictEqual(batches, [
      [500, false],
      [100, false],
    ]);
    assert.strictEqual(pipeline.rebuilt, false);
    pipeline.stop();
    await db.close();
  });

  it('should say so of an unreadable checkpoint and rebuild, never read it as a position', async () => {
    const fsi = memory();
    const warned = [];
    const logger = { warn: (entry) => warned.push([entry.event, entry.name]), info() {}, debug() {}, error() {} };
    const db = await syncom.createDatabase({ path: '/u', fsi, defer: 0, logger, schema });
    await db.Order.insert({ customer: 'x', amount: 1 });
    const seen = [];
    const first = createPipeline(db, {
      name: 'totals',
      source: 'Order',
      handler: ({ sids }) => seen.push(sids.length),
    });
    await first.start();
    await first.awaitIdle();
    first.stop();
    assert.ok(first.checkpoint !== null);
    await fsi.write('/u/pipeline', 'totals', '{nope');
    const again = createPipeline(db, {
      name: 'totals',
      source: 'Order',
      handler: ({ sids }) => seen.push(sids.length),
    });
    await again.start();
    await again.awaitIdle();
    assert.strictEqual(again.rebuilt, true);
    assert.deepStrictEqual(warned, [['pipeline.checkpoint.unreadable', 'totals']]);
    assert.deepStrictEqual(seen, [1, 1]);
    again.stop();
    await db.close();
  });

  it('should let a pipeline hear a plain delete and a purge of its source', async () => {
    const db = await syncom.createDatabase({ path: '/d', fsi: memory(), defer: 0, logger: false, schema });
    const heard = [];
    const pipeline = createPipeline(db, {
      name: 'deletes',
      source: 'Order',
      handler: ({ sids, changes }) => {
        for (const id of sids) {
          const actions = changes.filter((change) => change.sid === id).map((change) => change.action);
          heard.push([id, actions]);
        }
      },
    });
    await pipeline.start();
    const id = (await db.Order.insert({ customer: 'ann', amount: 1 })).sid;
    await db.delete(id);
    const other = (await db.Order.insert({ customer: 'bob', amount: 2 })).sid;
    await db.purge(other);
    await db.Total.insert({ customer: 'nobody', sum: 0 });
    await pipeline.awaitIdle();
    // The insert, then the delete (a tombstone's row keeps the collection), then a purge (the change names it); a
    // record of another collection is not heard of.
    assert.deepStrictEqual(
      heard.map(([one, actions]) => [one, actions.includes('delete'), actions.includes('purge')]),
      [
        [id, false, false],
        [id, true, false],
        [other, false, false],
        [other, false, true],
      ],
    );
    pipeline.stop();
    await db.close();
  });

  it('should run the pipeline with leader on the leading instance alone; the next leader resumes it from the checkpoint, no turn handled twice', async (t2) => {
    const engine = memoryEngine();
    const locks = createFakeLocks();
    const open = async () => {
      const shared = await openShared({
        createDatabase: syncom.createDatabase,
        engine,
        path: 'shop',
        schema,
        logger: false,
        defer: 0,
        election: { locks },
        grace: 20,
      });
      t2.after(() => shared.close().catch(() => {}));
      return shared;
    };
    const seen = { a: [], b: [] };
    // The handler writes through the transaction: only a leader's database takes it.
    const pipelineOf = (shared, key) =>
      createPipeline(shared.db, {
        name: 'orders',
        source: 'Order',
        leader: shared,
        handler: async ({ sids, replay }, tx) => {
          for (const id of sids) {
            seen[key].push(replay ? `replay:${id}` : id);
            await tx.set(`seen.${id}`, { $type: 'Total', order: id });
          }
        },
      });
    const a = await open();
    const b = await open();
    assert.strictEqual(a.isLeader(), true);
    assert.strictEqual(b.isLeader(), false);
    const onA = pipelineOf(a, 'a');
    const onB = pipelineOf(b, 'b');
    await onA.start();
    await onB.start();
    assert.strictEqual(onB.stopped, false, 'started on the follower: it waits for the lead');
    const first = await a.insert({ $type: 'Order', customer: 'ann', amount: 1 });
    const second = await a.insert({ $type: 'Order', customer: 'bob', amount: 2 });
    await onA.awaitIdle();
    await sleep(30);
    assert.deepStrictEqual(seen.a, [first, second]);
    assert.deepStrictEqual(seen.b, [], 'the follower runs nothing');
    assert.deepStrictEqual(onB.errors, []);
    // A turn written while no pipeline follows: the next leader's start hands it over from the checkpoint.
    onA.stop();
    const third = await a.insert({ $type: 'Order', customer: 'cid', amount: 3 });
    await a.close();
    await b.waitForLeadership();
    await waitUntil(() => seen.b.length === 1);
    await onB.awaitIdle();
    assert.deepStrictEqual(seen.b, [`replay:${third}`], 'resumed from the checkpoint the old leader wrote');
    assert.strictEqual(onB.rebuilt, false);
    const fourth = await b.insert({ $type: 'Order', customer: 'dan', amount: 4 });
    await onB.awaitIdle();
    assert.deepStrictEqual(seen.b, [`replay:${third}`, fourth]);
    assert.deepStrictEqual(seen.a, [first, second], 'the old leader handled nothing more');
    for (const id of [first, second, third, fourth]) assert.ok(await b.db.has(`seen.${id}`), id);
    onB.stop();
  });

  it('should have the pipeline with leader follow while the handle leads and let go when it stops; the options are checked', async () => {
    const db = await syncom.createDatabase({ path: '/lead', fsi: memory(), defer: 0, logger: false, schema });
    // A handle of openShared()'s shape (`db`, `isLeader`, `live`) whose lead the test moves.
    let leading = false;
    let make = null;
    let stop = null;
    const handle = {
      db,
      isLeader: () => leading,
      live(fn) {
        make = fn;
        stop = fn(db);
        return () => {
          if (typeof stop === 'function') stop();
          stop = null;
          make = null;
        };
      },
    };
    const lead = (to) => {
      if (typeof stop === 'function') stop();
      leading = to;
      stop = make(db);
    };
    const seen = [];
    const pipeline = createPipeline(db, {
      name: 'lead',
      source: 'Order',
      leader: handle,
      handler: ({ sids, replay, rebuilt }) => void seen.push([sids.length, replay, rebuilt]),
    });
    await pipeline.start();
    await db.Order.insert({ customer: 'ann', amount: 1 });
    await pipeline.awaitIdle();
    assert.deepStrictEqual(seen, [], 'not leading: nothing followed');
    lead(true);
    await waitUntil(() => seen.length === 1);
    assert.deepStrictEqual(seen, [[1, true, true]], 'leading: no checkpoint, every record once');
    await db.Order.insert({ customer: 'bob', amount: 2 });
    await pipeline.awaitIdle();
    assert.deepStrictEqual(seen[1], [1, false, false]);
    lead(false);
    await db.Order.insert({ customer: 'cid', amount: 3 });
    await pipeline.awaitIdle();
    assert.strictEqual(seen.length, 2, 'the lead lost: nothing followed');
    lead(true);
    await waitUntil(() => seen.length === 3);
    assert.deepStrictEqual(seen[2], [1, true, false], 'the lead again: replayed from the checkpoint');
    pipeline.stop();
    assert.strictEqual(make, null, 'stop() lets go of the handle');
    await db.Order.insert({ customer: 'dan', amount: 4 });
    await pipeline.awaitIdle();
    assert.strictEqual(seen.length, 3);
    const handler = () => {};
    assert.throws(() => createPipeline(db, { name: 'x', source: 'Order', handler, leader: true }), INVALID_ARGUMENT);
    assert.throws(() => createPipeline(db, { name: 'x', source: 'Order', handler, leader: {} }), INVALID_ARGUMENT);
    const other = { ...handle, db: {} };
    assert.throws(() => createPipeline(db, { name: 'x', source: 'Order', handler, leader: other }), {
      name: 'ArgumentError',
      message: /leader\.db/,
    });
    // A handle that refuses the subscription (a closed facade): start() rejects and the pipeline stays stopped.
    const closed = {
      db,
      isLeader: () => true,
      live() {
        throw new Error('closed');
      },
    };
    const refused = createPipeline(db, { name: 'refused', source: 'Order', handler, leader: closed });
    await assert.rejects(() => refused.start(), /closed/);
    assert.strictEqual(refused.stopped, true);
    await db.close();
  });

  it('should follow a shared topic under several writers: a failed read read again, a turn of another collection passed, a lost position rebuilt from', async (t2) => {
    const inner = await syncom.createDatabase({ path: '/topic', fsi: memory(), defer: 0, logger: false, schema });
    t2.after(() => inner.close());
    const first = [
      (await inner.Order.insert({ customer: 'a', amount: 1 })).sid,
      (await inner.Order.insert({ customer: 'b', amount: 2 })).sid,
    ];
    // The topic, scripted: each read of it is the next step — a failure, a run of turns that then ends, or (none
    // left) a tail that waits. `position()` is a marker of the hub's: where a rebuild reads on from.
    const script = [];
    const reads = [];
    let marks = 0;
    const topic = {
      topic: 'bus',
      position: async () => `m.${++marks}`,
      async *turns(after, signal) {
        reads.push(after);
        const step = script.shift();
        if (step instanceof Error) throw step;
        if (step !== undefined) return yield* step;
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      },
    };
    // The database as a pipeline of several writers reads it: its seam with the topic, its records read again on
    // demand (here they are this instance's own, nothing to read again).
    const events = [];
    const say = (record) => void events.push(record.event);
    const seam = { ...inner[SOURCE], topic: () => topic, refresh: async () => {} };
    const db = {
      [SOURCE]: seam,
      [DB]: inner[DB],
      [LISTEN]: (name, listener) => inner[LISTEN](name, listener),
      logger: { debug: say, info: say, warn: say, error: say },
      stats: () => ({ writers: { mode: 'many', slot: '0', origin: 'me' } }),
      transact: (fn, options) => inner.transact(fn, options),
      on: (name, listener) => inner.on(name, listener),
      off: (name, listener) => inner.off(name, listener),
    };
    const leader = { db, isLeader: () => true, live: (make) => make(db) };
    const batches = [];
    const handler = (batch) =>
      void batches.push({ sids: [...batch.sids], replay: batch.replay, rebuilt: batch.rebuilt });
    const pipe = createPipeline(db, { name: 'audit', source: 'Order', handler, leader });
    t2.after(() => pipe.stop());
    const saved = async () => JSON.parse(await inner[DB].kv.get('pipeline', 'audit'));

    // No position: every record once, then the topic from a marker made before they were read — whose first read fails.
    const third = (await inner.Order.insert({ customer: 'c', amount: 3 })).sid;
    const other = (await inner.Total.insert({ customer: 'c', sum: 3 })).sid;
    const passed = [];
    for (let i = 0; i < 70; i++) passed.push({ id: `e.${i + 3}`, node: 'other', sids: [other] });
    script.push(new Error('the broker is down'));
    script.push([
      { id: 'e.1', node: 'other', sids: [third] },
      { id: 'e.2', node: 'me', sids: [other, 'unheard'] },
      ...passed,
    ]);
    const gone = new SyncomError('The shared log bus no longer has e.72', {
      code: 'ALX_ERR_SHARED_LOG_FAILED',
      reason: 'gone',
    });
    script.push(gone);
    await pipe.start();
    await waitUntil(() => batches.length >= 1);
    assert.deepStrictEqual(batches[0], { sids: [...first, third].sort(), replay: true, rebuilt: true });
    // Saved once the page landed: the position the rebuild was taken at.
    await waitUntil(async () => (await saved()) !== null);
    assert.deepStrictEqual(await saved(), { topic: 'bus', at: 'm.1' });
    // The read that failed is read again from the same position; the turn of the source is handed over, and the
    // turns that name another collection — or a record that is nowhere — move the position alone.
    await waitUntil(() => batches.length >= 2, { timeout: 5000 });
    assert.deepStrictEqual(batches[1], { sids: [third], replay: false, rebuilt: false });
    assert.deepStrictEqual(reads.slice(0, 2), ['m.1', 'm.1']);
    assert.strictEqual(events.filter((event) => event === 'pipeline.read.failed').length, 1);
    // Sixty-four turns passed with nothing handed over: the position saved (turns that joined one batch save its last).
    await waitUntil(async () => Number(((await saved()).at ?? 'e.0').slice(2)) >= 65, { timeout: 5000 });
    // The run of turns ended (a tail that ends): read again from the last, which the log no longer has — every
    // record again, as where a log cannot resume.
    await waitUntil(() => batches.length >= 3, { timeout: 5000 });
    assert.deepStrictEqual(reads.slice(2, 3), ['e.72']);
    assert.deepStrictEqual(batches[2], { sids: [...first, third].sort(), replay: true, rebuilt: true });
    assert.strictEqual(events.filter((event) => event === 'pipeline.position.lost').length, 1);
    assert.strictEqual(events.filter((event) => event === 'pipeline.rebuild').length, 2);
    await waitUntil(() => reads.length === 4);
    assert.strictEqual(pipe.stopped, false);
    assert.strictEqual(pipe.errors.length, 0);
    // A checkpoint of one writer's, or of another topic, is no position of this one.
    pipe.stop();
    await inner[DB].kv.put('pipeline', 'audit', JSON.stringify({ eventId: 'x.1' }));
    batches.length = 0;
    await pipe.start();
    await waitUntil(() => batches.length >= 1);
    assert.strictEqual(batches[0].rebuilt, true);
  });
});
