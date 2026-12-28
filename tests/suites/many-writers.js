'use strict';

// Several instances writing one database at once (`writers: 'many'`), over one engine of several writers
// (`capabilities.concurrent`): a slot each (its own node over the shared records), a local write landed with its log
// group in one transaction at the rev it read, made again from its prepare where another instance moved a record
// first, a unique value claimed in the set, the others heard through the change stream, what one writer alone may
// do refused, the maintenance on one instance.
//
// `medium()` → an engine over a fresh medium: every `open()` of a test is another instance of one database over it.
// `lapse(engine, path, slot)` → makes the slot's lease lapse on a medium that holds the lock itself (MongoDB), as a
// holder away past its lease would leave it; a kv lease is aged here.

const { it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, dropDatabase, memoryEngine } = require('../../src/all/all.js');
const { versions } = require('../../src/versions/versions.js');
const { cleanup } = require('../../src/cleanup/cleanup.js');
const { createPipeline } = require('../../src/pipeline/pipeline.js');
const { replicate } = require('../../src/connector/connector.js');
const { branch } = require('../../src/branch/branch.js');
const { openShared } = require('../../src/shared/shared.js');
const { exportJSON, importJSON } = require('../../src/dump/dump.js');
const { attachments } = require('../../src/attachments/attachments.js');
const { createServer } = require('../../src/testing/mesh.js');
const { waitUntil } = require('../utils/mesh.js');
const { turn } = require('../utils/clock.js');
const { MemoryLink } = require('../utils/memory-link.js');
const { packOps } = require('../../src/sync/wire.js');
const { createMemorySharedLog } = require('../utils/shared-log.js');
const { SOURCE } = require('../../src/symbols.js');
const { copyEngine } = require('../../src/engines/copy.js');
const { acquireNamed } = require('../../src/named-lock.js');
const { isRefusal } = require('../utils/refusal.js');

let n = 0;

const runManyWriterTests = (medium, { lapse = null } = {}) => {
  // The slot's lease lapsed on the medium, as its holder away past it would leave it — a process stopped, a loop
  // blocked — and before its next renewal: the engine's own lease by `lapse`, a kv lease by its holder's beat, two
  // minutes old. False where the medium has neither (Web Locks: a lock there never lapses, it is lost to another
  // context's `steal` alone — tests/suites/locks.js and tests/lock.browser.test.js hold that).
  const lapsed = async (engine, path, slot) => {
    if (lapse !== null) return lapse(engine, path, slot);
    const raw = await engine.open(path);
    const name = `@slot.${slot}`;
    const text = await raw.kv.get('locks', name);
    if (text === null) return false;
    await raw.kv.put('locks', `${name}~${JSON.parse(text).id}~beat`, JSON.stringify({ at: Date.now() - 120_000 }));
    return true;
  };

  // One medium, and an instance over it at a time: `open()` is another instance of the same database.
  const cluster = (t, { path = `many-${process.pid}-${++n}`, ...given } = {}) => {
    const engine = medium();
    const open = async (options = {}) => {
      const db = await createDatabase({ engine, path, logger: false, writers: 'many', ...given, ...options });
      t.after(() => db.close().catch(() => {}));
      return db;
    };
    return { engine, path, open };
  };

  it('should follow a database several instances write without a slot: the rows read, the writes heard, nothing written', async (t) => {
    // A schema too: each writer keeps its version file under its slot, and a follower reads a root without one.
    const { engine, path, open } = cluster(t, { defer: 0, lock: { poll: 20 }, schema: { entities: { Task: {} } } });
    const a = await open({ writers: { mode: 'many', slots: 1 } });
    const first = await a.insert({ by: 'a', n: 1 });
    const raw = await engine.open(path);
    const before = (await raw.kv.list('')).toSorted();
    // A follower by the mark alone (no `writers` given) and one that says it: neither takes the pool's one slot.
    const follower = await open({ readOnly: true, writers: undefined });
    const named = await open({ readOnly: true });
    for (const db of [follower, named]) {
      assert.deepStrictEqual(db.stats().writers, { mode: 'many', slot: null, origin: null });
      assert.strictEqual(db.stats().readOnly, true);
      assert.deepStrictEqual(await db.get(first), { by: 'a', n: 1 });
    }
    // What another instance writes from here on is heard and read.
    const second = await a.insert({ by: 'a', n: 2 });
    await a.update(first, { n: 3 });
    await waitUntil(async () => (await follower.get(second)) !== null && (await follower.get(first))?.n === 3);
    assert.strictEqual((await named.list()).length, 2);
    // It writes nothing: no slot, no node, no name, no mark of its own — and a write is refused.
    await assert.rejects(follower.insert({ by: 'follower' }), { code: 'ALX_ERR_READ_ONLY' });
    assert.deepStrictEqual((await raw.kv.list('')).toSorted(), before);
    await raw.close();
    // The pool is the writers': the one slot is still the writer's, and nobody waits for it.
    await assert.rejects(open({ writers: { mode: 'many', slots: 1 } }), { code: 'ALX_ERR_LOCKED' });
  });

  it('should keep the scope of a tombstone where every instance reads it: heard, and at the next open', async (t) => {
    const scope = (id, data) => data.tenant ?? '*';
    const { open } = cluster(t, { defer: 0, lock: { poll: 20 }, sync: { scope } });
    const a = await open();
    const b = await open();
    const ours = await a.insert({ tenant: 'A', n: 1 });
    const theirs = await a.insert({ tenant: 'B', n: 1 });
    await a.delete(ours);
    await a.delete(theirs);
    await waitUntil(async () => (await b.snapshot()).records.length === 2 && (await b.list()).length === 0);
    const third = await open();
    for (const db of [a, b, third]) {
      const { records } = await db.snapshot({ scopes: ['B'] });
      assert.deepStrictEqual(
        records.map((record) => [record.sid, record.scope]),
        [[theirs, 'B']],
      );
    }
  });

  it('should give a node to one user of two that greet two instances as it at once', async (t) => {
    const log = createMemorySharedLog();
    const { open } = cluster(t, { lock: { poll: 20 }, sync: { sharedLog: log } });
    const units = [];
    for (let i = 0; i < 2; i++) units.push((await open()).sync.unit({ access: 'public' }));
    const greet = (unit, id) =>
      new MemoryLink(unit, { principal: { id } }).call('syncom/hello', { node: 'phone', version: 1 });
    const answers = await Promise.allSettled([greet(units[0], 'ann'), greet(units[1], 'eve'), greet(units[1], 'bob')]);
    const statuses = answers.map(({ status, reason }) => (status === 'fulfilled' ? status : reason.details.check));
    assert.deepStrictEqual(statuses.toSorted(), ['NODE_CLAIMED', 'NODE_CLAIMED', 'fulfilled']);
    // The same user at the other instance, at once: nothing is told between them, the medium is one.
    const owner = ['ann', 'eve', 'bob'][statuses.indexOf('fulfilled')];
    for (const unit of units) await greet(unit, owner);
  });

  it('should undo a refused write in the record several instances share, and keep what another of them wrote of it', async (t) => {
    const host = await createDatabase({ engine: memoryEngine(), path: 'center', logger: false, defer: 0 });
    t.after(() => host.close());
    const unit = host.sync.unit({ access: 'public', authorizeWrite: ({ op }) => op.actor !== 'no' });
    const { open } = cluster(t, {
      defer: 0,
      lock: { poll: 20 },
      sync: { autoStart: false, connect: async () => new MemoryLink(unit) },
    });
    const a = await open();
    const b = await open();
    const refused = [];
    a.sync.on('error', (error) => refused.push(error));
    await a.set('k', { title: 'T', n: 1 });
    await a.inc('k', 'hits', 5);
    await a.add('k', 'tags', ['x']);
    await a.sync.addNode({ url: 'mem://center' });
    await a.sync.start();
    await a.sync.awaitInSync();
    // B's are in the shared record and in no log of A's; nobody pushed them yet.
    await waitUntil(async () => (await b.get('k'))?.hits === 5);
    await b.inc('k', 'hits', 10);
    await b.add('k', 'tags', ['y']);
    await b.update('k', { by: 'b' });
    await waitUntil(async () => (await a.get('k')).by === 'b');
    await a.transact(
      async (tx) => {
        await tx.inc('k', 'hits', 1);
        await tx.update('k', { title: 'X' });
        await tx.add('k', 'tags', ['z']);
      },
      { actor: 'no' },
    );
    await waitUntil(() => refused.length === 3);
    const kept = { title: 'T', n: 1, hits: 15, tags: ['x', 'y'], by: 'b' };
    assert.deepStrictEqual(await a.get('k'), kept);
    await waitUntil(async () => (await b.get('k')).title === 'T');
    assert.deepStrictEqual(await b.get('k'), kept);
  });

  it('should refuse a push on a hub that follows several writers: no instance of them reads the inbox', async (t) => {
    const log = createMemorySharedLog();
    const { open } = cluster(t, { defer: 0, lock: { poll: 20 }, sync: { sharedLog: log } });
    const writer = await open();
    writer.on('error', () => {});
    const follower = await open({ readOnly: true });
    follower.on('error', () => {});
    const link = new MemoryLink(follower.sync.unit({ access: 'public' }));
    await link.call('syncom/hello', { node: 'probe', version: 1 });
    await assert.rejects(
      () =>
        link.call('syncom/push', {
          ops: packOps([{ origin: 'probe', seq: 1, ts: Date.now(), type: 'write', sid: 'x', data: {} }]),
        }),
      (error) => isRefusal(error, 503, 'READ_ONLY'),
    );
  });

  it('should take the rows of what two builds both define and of what one does not, and lay a row only where it leads', async (t) => {
    // The records each open reads to make a row: the sids asked of `records.getMany`.
    let read = 0;
    const inner = medium();
    const engine = {
      ...inner,
      open: async (at, options) => {
        const db = await inner.open(at, options);
        const getMany = (sids, ...rest) => {
          read += sids.length;
          return db.records.getMany(sids, ...rest);
        };
        return { ...db, records: { ...db.records, getMany } };
      },
    };
    const { open } = cluster(t, { engine, defer: 0, lock: { poll: 20 } });
    if (inner.capabilities?.catalogRows !== true) return void t.skip('the engine lands no catalog rows with a set');
    const api = { entities: { Task: { index: ['done'] } } };
    const worker = { entities: { Task: { index: ['done'] }, Job: { index: ['state'] } } };
    const first = await open({ schema: worker });
    for (let i = 0; i < 20; i++) {
      await first.set(`task-${i}`, { $type: 'Task', done: false });
      await first.set(`job-${i}`, { $type: 'Job', state: 'new' });
    }
    await first.close();
    // An API server and a worker, open in turn: neither reads a record for a row the other laid.
    for (const schema of [api, worker, api]) {
      read = 0;
      const db = await open({ schema });
      assert.strictEqual(read, 0, `${read} records read for their rows`);
      assert.strictEqual(await db.Task.count({ done: false }), 20);
      await db.close();
    }
    // A build that defines Task anew (a rolling deploy) derives its rows, and lays none while another leads.
    const leader = await open({ schema: worker });
    leader.maintenance.live(() => null);
    await waitUntil(() => leader.maintenance.isLeader());
    const next = { entities: { Task: { index: ['done'], unique: ['title'] } } };
    read = 0;
    const rolled = await open({ schema: next });
    assert.ok(read >= 20, `${read} records read for their rows`);
    await rolled.close();
    await leader.close();
    read = 0;
    const again = await open({ schema: worker });
    assert.strictEqual(read, 0, 'the rows are still the worker’s: the build that led laid none of its own');
    await again.close();
  });

  it('should relay from the maintenance leader what a slot no instance holds left out of the shared log', async (t) => {
    const log = createMemorySharedLog();
    const { open } = cluster(t, { defer: 0, lock: { poll: 20 }, sync: { sharedLog: log } });
    const writers = (instance) => ({ writers: { mode: 'many', instance, relay: 50 } });
    const a = await open(writers('api-1'));
    a.on('error', () => {});
    const b = await open(writers('api-2'));
    b.on('error', () => {});
    const unit = b.sync.unit({ access: 'public' });
    const client = await createDatabase({
      path: `client-${++n}`,
      engine: memoryEngine(),
      logger: false,
      defer: 0,
      sync: { connect: () => new MemoryLink(unit), autoStart: false },
    });
    t.after(() => client.close().catch(() => {}));
    await client.sync.addNode({ url: 'mem://b' });
    await client.sync.start();
    const first = await a.insert({ by: 'a', n: 0 });
    await waitUntil(async () => (await client.get(first)) !== null);
    // The broker is away for api-1's next appends; api-1 confirms a write, then its process ends — and nobody opens
    // `api-1` again (a pod back under another name, a pool that shrank).
    log.fail('syncom', 50);
    const sid = await a.insert({ by: 'a', n: 1 });
    // And what it had to say beside its ops.
    await a.sync.revoke('phone', ['x']);
    await waitUntil(async () => (await b.get(sid)) !== null);
    await a.close().catch(() => {});
    // The broker is back: the countdown spent by one append that fails and lays nothing.
    log.fail('syncom', 1);
    await log.append('syncom', 'spent', {}).catch(() => {});
    // B leads the maintenance now: it takes api-1's slot for the while, appends its tail, lets the slot go.
    await waitUntil(async () => (await client.get(sid))?.n === 1);
    assert.deepStrictEqual(await client.get(sid), { by: 'a', n: 1 });
    await waitUntil(() => log.entries('syncom').some((entry) => entry.value.includes('"revoked"')));
    // The slot's watermark moved: a hub opened under api-1 later appends nothing of it again.
    const relayed = log.entries('syncom').length;
    // The leader lets go of the slot a moment after the last entry it appends.
    const again = await open({ ...writers('api-1'), lock: { mode: 'wait', poll: 20, timeout: 10_000 } });
    again.on('error', () => {});
    await turn(100);
    assert.strictEqual(log.entries('syncom').length, relayed, 'nothing of the tail twice');
  });

  it('should keep one row of what was taken from a node and given back, whichever instance says it, and tell the peers of each', async (t) => {
    const log = createMemorySharedLog();
    const { open } = cluster(t, { defer: 0, lock: { poll: 20 }, sync: { sharedLog: log, scope: () => 'x' } });
    const hubs = [];
    for (const instance of ['api-1', 'api-2']) {
      hubs.push(await open({ writers: { mode: 'many', instance } }));
      hubs.at(-1).on('error', () => {});
    }
    const greet = async (hub) => {
      const link = new MemoryLink(hub.sync.unit({ access: 'public', scopes: '*' }), { server: createServer() });
      const told = [];
      for (const name of ['revoke', 'greet']) link.on(`syncom/${name}`, () => told.push(name));
      const hello = { node: 'phone', version: 1, scopes: ['x', 'y'], scoped: true };
      const { revoked } = await link.call('syncom/hello', hello);
      return { revoked, told };
    };
    const peers = await Promise.all(hubs.map(greet));
    await hubs[0].sync.revoke('phone', ['x']);
    assert.deepStrictEqual((await greet(hubs[1])).revoked, ['x'], 'by the medium, whatever it heard');
    await waitUntil(() => peers.every(({ told }) => told.join() === 'revoke'));
    assert.deepStrictEqual(await hubs[1].sync.unrevoke('phone', ['x']), ['x']);
    assert.strictEqual((await greet(hubs[0])).revoked, undefined);
    await waitUntil(() => peers.every(({ told }) => told.join() === 'revoke,greet'));
    // At once on both: a revoke is there before its instance says so, and what it did not hear of nobody gives back.
    for (let i = 0; i < 5; i++) {
      await Promise.all([hubs[i % 2].sync.unrevoke('phone', ['*']), hubs[(i + 1) % 2].sync.revoke('phone', ['y'])]);
      const [one, two] = await Promise.all(hubs.map(greet));
      assert.deepStrictEqual(one.revoked, two.revoked);
    }
    await hubs[0].sync.revoke('phone', ['y']);
    assert.deepStrictEqual((await greet(hubs[1])).revoked, ['y']);
  });

  it('should hear another instance’s records without reading their chain blocks: a record read cold is checked', async (t) => {
    const { open, engine } = cluster(t);
    // The reads of the chain's blocks B makes, counted: a block read and hashed twice a record heard.
    let blockReads = 0;
    const counted = {
      ...engine,
      open: async (path, options) => {
        const db = await engine.open(path, options);
        const get = (ns, key) => {
          if (ns === 'blockchain') blockReads++;
          return db.kv.get(ns, key);
        };
        return { ...db, kv: { ...db.kv, get } };
      },
    };
    const a = await open();
    const b = await open({ engine: counted });
    let last = null;
    for (let i = 0; i < 200; i++) last = await a.insert({ n: i });
    await a.flush();
    await waitUntil(() => b.hasRecord(last));
    await waitUntil(async () => (await b.get(last))?.n === 199);
    assert.ok(blockReads <= 4, `${blockReads} block reads for 200 records heard`);
    assert.strictEqual(await b.validate({ last: 5 }), true, 'what was heard checks');
  });

  it('should wait for the lock of the unique keys’ marker as long as the database waits for its own, no longer', async (t) => {
    const { open, engine, path } = cluster(t);
    const first = await open({ schema: { entities: { User: {} } } });
    await first.insert({ $type: 'User', email: 'ann@x' });
    // Another instance holds the marker's lock and never lets go (a process that hung over it).
    const raw = await engine.open(path, { logger: null });
    const held = await acquireNamed({ db: raw, path, name: '@uniques', mode: 'fail' });
    t.after(async () => {
      await held.release().catch(() => {});
      await raw.close();
    });
    // An instance whose schema adds a unique key moves the marker: it waits for the lock `lock.timeout` ms, not forever.
    const started = Date.now();
    const schema = { entities: { User: { unique: ['email'] } } };
    await assert.rejects(open({ schema, lock: { timeout: 200 } }), { code: 'ALX_ERR_LOCKED' });
    assert.ok(Date.now() - started < 5000);
  });

  it('should count nothing of the catalog several writers keep: each instance’s reading, never saved', async (t) => {
    const { open } = cluster(t);
    const a = await open();
    const b = await open();
    let last = null;
    for (let i = 0; i < 20; i++) last = await a.insert({ n: i });
    await a.flush();
    await waitUntil(async () => (await b.get(last))?.n === 19);
    // Counted, the sids were kept for a save that never comes: 101 bytes a record, for good.
    assert.deepStrictEqual([a.stats().catalog.dirty, b.stats().catalog.dirty], [0, 0]);
    assert.strictEqual(a.stats().catalog.entries, 20);
  });

  it('should run what writes for the whole database on one instance: the maintenance lock, handed on at a close', async (t) => {
    const { open } = cluster(t, { lock: { poll: 20 } });
    const a = await open();
    const b = await open();
    const made = [];
    a.maintenance.live((db) => void made.push(['a', a.maintenance.isLeader(), db === a]));
    b.maintenance.live((db) => void made.push(['b', b.maintenance.isLeader(), db === b]));
    await waitUntil(() => a.maintenance.isLeader() !== b.maintenance.isLeader());
    const [holder, other] = a.maintenance.isLeader() ? [a, b] : [b, a];
    assert.ok(
      made.every((one) => one[2]),
      'made over its own database',
    );
    // The sweeps, the pipelines and the connectors of several writers are one instance's.
    assert.throws(() => cleanup(other), { name: 'ArgumentError', message: /leader: db\.maintenance/ });
    assert.throws(() => createPipeline(other, { name: 'p', source: 'Task', handler: () => {} }), {
      name: 'ArgumentError',
      message: /leader: db\.maintenance/,
    });
    assert.throws(() => replicate(other, { collection: 'Task', pull: { handler: async () => ({ documents: [] }) } }), {
      code: 'ALX_ERR_MANY_WRITERS',
    });
    const sweeper = cleanup(other, { leader: other.maintenance });
    assert.strictEqual((await sweeper.run()).folded ?? 0, 0, 'the other instance sweeps nothing');
    await holder.close();
    await waitUntil(() => other.maintenance.isLeader(), { timeout: 3000 });
  });

  it('should give each instance a slot of its own: its own node over the records they share', async (t) => {
    const { open } = cluster(t);
    const a = await open();
    const b = await open();
    const ws = [a.stats().writers, b.stats().writers];
    assert.deepStrictEqual([ws[0].mode, ws[1].mode], ['many', 'many']);
    assert.notStrictEqual(ws[0].slot, ws[1].slot);
    assert.notStrictEqual(ws[0].origin, ws[1].origin, 'an origin each: their seqs never meet');
    const sid = await a.insert({ title: 'from a' });
    await waitUntil(async () => (await b.get(sid))?.title === 'from a');
    await b.update(sid, { done: true });
    await waitUntil(async () => (await a.get(sid))?.done === true);
    assert.deepStrictEqual(await a.get(sid), { title: 'from a', done: true });
  });

  it('should lose no update when two instances write one record at once', async (t) => {
    // One record written 60 times over by both at once, the hottest a record gets: more tries than the default.
    const { open } = cluster(t, { writers: { retries: 16 } });
    const a = await open();
    const b = await open();
    const sid = await a.insert({ title: 'board' });
    await waitUntil(async () => (await b.get(sid)) !== null);
    const writes = [];
    for (let i = 0; i < 20; i++) {
      writes.push(a.inc(sid, 'votes', 1));
      writes.push(b.inc(sid, 'votes', 1));
      writes.push((i % 2 === 0 ? a : b).add(sid, 'tags', [`t${i}`]));
    }
    await Promise.all(writes);
    // Both instances read what both wrote, once the change stream brought the other's last write.
    const whole = async (db) => {
      const record = await db.get(sid);
      return record?.votes === 40 && record.tags.length === 20;
    };
    await waitUntil(async () => (await whole(a)) && (await whole(b)));
    assert.deepStrictEqual(await a.get(sid), await b.get(sid));
  });

  it("should decide an insert's absence against what the storage holds: one of two inserts of a sid lands", async (t) => {
    const schema = { entities: { Note: { sidField: 'code' } } };
    const { open } = cluster(t, { schema });
    const a = await open();
    const b = await open();
    const results = await Promise.allSettled([
      a.insert({ $type: 'Note', code: 'x', by: 'a' }),
      b.insert({ $type: 'Note', code: 'x', by: 'b' }),
    ]);
    const refused = results.filter((result) => result.status === 'rejected');
    assert.strictEqual(refused.length, 1, 'never both');
    assert.strictEqual(refused[0].reason.code, 'ALX_ERR_EXISTS');
    const kept = results.find((result) => result.status === 'fulfilled');
    await waitUntil(async () => (await a.get('x')) !== null && (await b.get('x')) !== null);
    assert.deepStrictEqual((await a.get('x')).by, (await b.get('x')).by);
    assert.ok(kept !== undefined);
  });

  it('should claim a unique value in the write set: two instances never both take one', async (t) => {
    const schema = { entities: { User: { unique: ['email'] } } };
    const { open } = cluster(t, { schema });
    const a = await open();
    const b = await open();
    const results = await Promise.allSettled([
      a.insert({ $type: 'User', email: 'ann@x' }),
      b.insert({ $type: 'User', email: 'ann@x' }),
    ]);
    const taken = results.filter((result) => result.status === 'fulfilled');
    const refused = results.filter((result) => result.status === 'rejected');
    assert.strictEqual(taken.length, 1, 'one of them');
    assert.strictEqual(refused.length, 1);
    assert.strictEqual(refused[0].reason.name, 'ValidationError');
    assert.strictEqual(refused[0].reason.issues[0].code, 'unique');
    // What stats() says of the keys is each instance's own; the reservations are the medium's, whoever wrote them.
    assert.strictEqual(a.stats().uniques.storage, 1);
    await waitUntil(() => b.stats().uniques.reservations === 1);
  });

  it('should take a slot by its instance name, refuse a second holder of it, and free it at close', async (t) => {
    const { open } = cluster(t);
    const a = await open({ writers: { instance: 'web-1' } });
    assert.strictEqual(a.stats().writers.slot, 'web-1');
    await assert.rejects(open({ writers: { instance: 'web-1' } }), { code: 'ALX_ERR_LOCKED' });
    const origin = a.stats().writers.origin;
    await a.close();
    const again = await open({ writers: { instance: 'web-1' } });
    assert.strictEqual(again.stats().writers.origin, origin, "the slot's node, the same across opens");
    // A pool of one, held: the next instance is refused at once.
    const pooled = await open({ writers: { slots: 1 } });
    await assert.rejects(open({ writers: { slots: 1 } }), { code: 'ALX_ERR_LOCKED' });
    await pooled.close();
  });

  it('should keep one name for the database, whichever slot opens it', async (t) => {
    const { open } = cluster(t);
    const a = await open({ name: 'orders' });
    assert.strictEqual(a.name, 'orders');
    // Another slot under another name is the mismatch one writer is told of; one that names none takes the name.
    await assert.rejects(open({ name: 'billing' }), (error) => {
      assert.strictEqual(error.code, 'ALX_ERR_NAME_MISMATCH');
      assert.deepStrictEqual(
        { name: error.details.name, stored: error.details.stored },
        { name: 'billing', stored: 'orders' },
      );
      return true;
    });
    const b = await open();
    assert.strictEqual(b.name, 'orders');
    assert.notStrictEqual(b.stats().writers.slot, a.stats().writers.slot);
  });

  it("should take a peer's op that names a sibling slot's origin as the database's own: neither applied nor logged", async (t) => {
    const { engine, path, open } = cluster(t);
    const x = await open({ writers: { instance: 'x' } });
    const y = await open({ writers: { instance: 'y' } });
    await x.set('real-1', { by: 'x' });
    const { origin } = x.stats().writers;
    // What a peer made, sent to Y under X's origin: the seq X holds, and the next one.
    const peer = await createDatabase({ engine: memoryEngine(), path: `peer-${++n}`, logger: false, defer: 0 });
    t.after(() => peer.close().catch(() => {}));
    const made = [];
    peer.on('commit', (commit) => made.push(commit.op));
    await peer.set('forged-1', { by: 'peer' });
    await peer.set('forged-2', { by: 'peer' });
    const forged = (op, seq) => {
      const { prev: _prev, sig: _sig, ...rest } = structuredClone(op);
      return { ...rest, origin, seq };
    };
    for (const seq of [1, 2]) {
      const told = await y.applyRemote([forged(made[seq - 1], seq)]);
      assert.strictEqual(told.applied, 0, `seq ${seq} applied`);
      assert.strictEqual(told.duplicates, 1, `seq ${seq}: the database's own`);
    }
    assert.strictEqual(await y.get('forged-1'), null);
    assert.strictEqual(await y.get('forged-2'), null);
    // X writes on at the seq the page claimed, and Y's log holds nothing of X's stream.
    await x.set('real-2', { by: 'x' });
    const raw = await engine.open(path, { slot: 'y' });
    const { entries } = await raw.log.load({ readOnly: true });
    for (const entry of entries) assert.notStrictEqual(entry.op.origin, origin, `logged ${entry.op.sid}`);
    // A slot taken after Y opened is learnt of at the first page that names it.
    const z = await open({ writers: { instance: 'z' } });
    const late = forged(made[0], 1);
    late.origin = z.stats().writers.origin;
    assert.strictEqual((await y.applyRemote([late])).duplicates, 1);
  });

  it('should keep one writer and several apart over one database: a mark, and each reading the other', async (t) => {
    const { engine, path, open } = cluster(t);
    const many = await open();
    await many.set('r', { by: 'many' });
    // A default open — a script, a tool — over a database several instances write: refused before it takes anything.
    const plain = { engine, path, logger: false };
    await assert.rejects(createDatabase(plain), (error) => {
      assert.strictEqual(error.code, 'ALX_ERR_MANY_WRITERS');
      assert.deepStrictEqual(error.details, { feature: 'one', path });
      return true;
    });
    // One writer by name, while a slot is held: refused too, and the instance writes on.
    await assert.rejects(createDatabase({ ...plain, writers: 'one' }), { code: 'ALX_ERR_LOCKED' });
    await assert.rejects(dropDatabase(path, { engine }), { code: 'ALX_ERR_LOCKED' });
    await many.set('r', { by: 'many', n: 2 });
    await many.close();
    // Closed, the mark stays: a default open is refused still, one writer by name makes it one writer's again.
    await assert.rejects(createDatabase(plain), { code: 'ALX_ERR_MANY_WRITERS' });
    const one = await createDatabase({ ...plain, writers: 'one' });
    t.after(() => one.close().catch(() => {}));
    assert.deepStrictEqual(await one.get('r'), { by: 'many', n: 2 });
    // And several are refused while one writer holds it: nothing marked, nothing taken.
    await assert.rejects(open(), { code: 'ALX_ERR_LOCKED' });
    await one.set('r', { by: 'one' });
    await one.close();
    const again = await createDatabase(plain);
    t.after(() => again.close().catch(() => {}));
    assert.deepStrictEqual(await again.get('r'), { by: 'one' });
    await again.close();
    // Several once more, then dropped while none is open.
    await (await open()).close();
    await dropDatabase(path, { engine });
    const fresh = await open();
    assert.strictEqual(await fresh.get('r'), null);
  });

  it('should tell of the slot’s lease as of one writer’s lock: late while its beats fail, renewed once one lands', async (t) => {
    const { engine, path, open } = cluster(t, { lock: { staleAfter: 300, poll: 20 } });
    // The slot's beats fail while `failing`: the kv key of a beat is the one refused.
    let failing = false;
    const flaky = {
      ...engine,
      open: async (at, options) => {
        const db = await engine.open(at, options);
        const put = (ns, key, ...rest) =>
          failing && ns === 'locks' && key.endsWith('~beat')
            ? Promise.reject(new Error('EIO: the medium failed a write'))
            : db.kv.put(ns, key, ...rest);
        return { ...db, kv: { ...db.kv, put } };
      },
    };
    const a = await open({ engine: flaky });
    a.on('error', () => {});
    // A slot of a medium that leases by its own mutex (MongoDB) or Web Locks beats no kv key.
    const raw = await engine.open(path);
    const isBeaten = (await raw.kv.get('locks', `@slot.${a.stats().writers.slot}`)) !== null;
    await raw.close();
    if (!isBeaten) return void t.skip('a slot of this medium beats no kv key: its lease is the engine’s own');
    const states = [];
    a.on('lease', (event) => states.push(event.state));
    failing = true;
    await waitUntil(() => states.includes('late'), { timeout: 3000 });
    assert.strictEqual(a.stats().lock.late, true);
    failing = false;
    await waitUntil(() => states.includes('renewed'), { timeout: 3000 });
    assert.strictEqual(a.stats().lock.late, false);
    assert.strictEqual(a.stats().lock.lost, false);
  });

  it('should give up the maintenance with the slot: an instance that lost its slot leads nothing, another leads', async (t) => {
    const { engine, path, open } = cluster(t, { lock: { poll: 20 } });
    const a = await open();
    a.on('error', () => {});
    // Something lives on the maintenance of each: the lock is asked for only then.
    const ran = { a: 0, b: 0 };
    a.maintenance.live((db) => {
      if (db.maintenance.isLeader()) ran.a++;
      return null;
    });
    await waitUntil(() => a.maintenance.isLeader());
    const { slot } = a.stats().writers;
    if (!(await lapsed(engine, path, slot))) return void t.skip('a lock of this medium never lapses');
    const b = await open();
    b.on('error', () => {});
    b.maintenance.live((db) => {
      if (db.maintenance.isLeader()) ran.b++;
      return null;
    });
    // A writes once more: the medium refuses it, the slot is B's — and A's lead goes with it.
    await assert.rejects(a.set('r', { by: 'a' }), { code: 'ALX_ERR_LEASE_LOST' });
    await waitUntil(() => !a.maintenance.isLeader() && b.maintenance.isLeader(), { timeout: 5000 });
    assert.strictEqual(a.stats().readOnly, true);
    assert.ok(ran.b >= 1, 'what lives on the maintenance runs where it leads now');
  });

  it("should refuse a write of a slot's former holder where it lands: the log keeps the next holder's ops", async (t) => {
    const { engine, path, open } = cluster(t);
    const a = await open();
    await a.set('r1', { by: 'a' });
    const { slot, origin } = a.stats().writers;
    // A is away past its lease, and the next instance takes its slot: the same node.
    if (!(await lapsed(engine, path, slot))) return void t.skip('a lock of this medium never lapses');
    const told = [];
    a.on('error', (error) => told.push(error.code));
    const b = await open();
    assert.deepStrictEqual(b.stats().writers, { mode: 'many', slot, origin }, "the slot's node, the next holder's");
    await b.set('r2', { by: 'b' });
    // A is back and writes before its lease's next renewal says the slot is gone: the medium refuses the write.
    await assert.rejects(a.set('r3', { by: 'a' }), { code: 'ALX_ERR_LEASE_LOST' });
    assert.deepStrictEqual(told, ['ALX_ERR_LEASE_LOST'], 'told once, at the refusal');
    assert.strictEqual(a.stats().lock.lost, true);
    await assert.rejects(a.set('r3', { by: 'a' }), { code: 'ALX_ERR_READ_ONLY' });
    await b.set('r4', { by: 'b' });
    assert.strictEqual(await b.get('r3'), null, 'nothing of the refused write landed');
    // The slot's log holds what its holders were answered for, each seq once.
    const raw = await engine.open(path, { slot });
    const { entries } = await raw.log.load({ readOnly: true });
    const logged = [];
    for (const entry of entries) logged.push(`${entry.seq}:${entry.op.sid}`);
    assert.deepStrictEqual(logged, ['1:r1', '2:r2', '3:r4']);
  });

  it("should hold a peer's page whose landing failed: unapplied in the log, landed at the next open", async (t) => {
    const base = medium();
    // The medium's write set fails while `isFailing` (a disk full, a quota): the log's group landed before it.
    let isFailing = false;
    const flaky = {
      ...base,
      open: async (at, options) => {
        const db = await base.open(at, options);
        const write = async (batch) => {
          if (isFailing && batch?.records !== undefined) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
          return db.write(batch);
        };
        return { ...db, write };
      },
    };
    const path = `held-${process.pid}-${++n}`;
    const opened = (engine) => createDatabase({ engine, path, logger: false, writers: { instance: 'a' } });
    const hub = await opened(flaky);
    t.after(() => hub.close().catch(() => {}));
    const told = [];
    hub.on('error', (error) => told.push(error.code));
    // A peer's op, handed over as a page of its feed would be.
    const peer = await createDatabase({ engine: memoryEngine(), path: `peer-${++n}`, logger: false, defer: 0 });
    t.after(() => peer.close().catch(() => {}));
    const made = [];
    peer.on('commit', (commit) => made.push(commit.op));
    await peer.set('from-peer', { by: 'peer' });
    isFailing = true;
    assert.strictEqual((await hub.applyRemote(made)).applied, 1, "the page is the log's");
    await waitUntil(() => told.includes('ALX_ERR_UNPERSISTED'));
    isFailing = false;
    assert.strictEqual(hub.stats().log.unapplied, 1, 'the group stays unapplied: the next open replays it');
    assert.deepStrictEqual(await hub.get('from-peer'), { by: 'peer' }, 'held in memory meanwhile');
    await hub.close();
    const again = await opened(base);
    t.after(() => again.close().catch(() => {}));
    assert.deepStrictEqual(await again.get('from-peer'), { by: 'peer' });
    assert.strictEqual(again.stats().log.unapplied, 0);
  });

  it('should remove a record of a set only at the rev it was judged at, the set whole or nothing', async () => {
    const db = await medium().open(`judged-${process.pid}-${++n}`, { slot: 'a' });
    const record = (data) => ({
      data,
      meta: { clock: {}, base: 0, deleted: 0 },
      encrypted: false,
      timestamp: 1,
      block: null,
    });
    await db.write({ records: [{ sid: 'a', stored: record({ n: 1 }), rev: 0 }] });
    await db.write({ records: [{ sid: 'a', stored: record({ n: 2 }), rev: 1 }] });
    // Judged at rev 1, the record is at 2 by now: nothing of the set lands — not its kv put either.
    const stale = { remove: [['a', 1]], kv: { put: [['tombstones', 'a', '{}']] } };
    await assert.rejects(db.write(stale), (error) => {
      assert.strictEqual(error.code, 'ALX_ERR_WRITE_CONFLICT');
      assert.deepStrictEqual(error.sids, ['a']);
      return true;
    });
    assert.strictEqual((await db.records.get('a')).data.n, 2);
    assert.strictEqual(await db.kv.get('tombstones', 'a'), null);
    // An absent record judged as one that is there is a conflict too; at its rev the record goes.
    await assert.rejects(db.write({ remove: [['never', 3]] }), { code: 'ALX_ERR_WRITE_CONFLICT' });
    await db.write({ remove: [['a', 2]], kv: { put: [['tombstones', 'a', '{}']] } });
    assert.strictEqual(await db.records.get('a'), null);
    assert.strictEqual(await db.kv.get('tombstones', 'a'), '{}');
    await assert.rejects(db.write({ remove: [['a', -1]] }), { name: 'ArgumentError' });
  });

  it('should leave a record another instance revived while its tombstone was being folded', async (t) => {
    const base = medium();
    // Each instance hears the others late on demand: what `held` keeps back is told once it is let go.
    const gates = [];
    const late = (gate) => ({
      ...base,
      open: async (at, options) => {
        const db = await base.open(at, options);
        if (db.changes === undefined) return db;
        const subscribe = (listener) =>
          db.changes.subscribe((message) =>
            gate.isHeld ? void gate.queue.push(() => listener(message)) : listener(message),
          );
        return { ...db, changes: { subscribe } };
      },
    });
    const path = `folded-${process.pid}-${++n}`;
    const dbs = [];
    for (let i = 0; i < 2; i++) {
      gates.push({ isHeld: false, queue: [] });
      const db = await createDatabase({
        engine: late(gates[i]),
        path,
        logger: false,
        writers: 'many',
        lock: { poll: 20 },
      });
      t.after(() => db.close().catch(() => {}));
      dbs.push(db);
    }
    const sweepers = [];
    for (const db of dbs) {
      sweepers.push(cleanup(db, { leader: db.maintenance, minimumDeletedTime: 0, awaitSync: false }));
      db.maintenance.live(() => null);
    }
    await waitUntil(() => dbs[0].maintenance.isLeader() !== dbs[1].maintenance.isLeader());
    const lead = dbs[0].maintenance.isLeader() ? 0 : 1;
    const leader = dbs[lead];
    const other = dbs[1 - lead];
    const sid = await other.insert({ title: 'first life' });
    await waitUntil(async () => (await leader.get(sid)) !== null);
    await leader.delete(sid);
    await waitUntil(async () => (await other.get(sid)) === null);
    // The other instance revives the record; the leader, which has not heard of it yet, sweeps.
    gates[lead].isHeld = true;
    await other.set(sid, { title: 'revived' });
    const swept = await sweepers[lead].run();
    assert.strictEqual(swept.folded, 0, 'the record moved since it was read: left for the next pass');
    gates[lead].isHeld = false;
    for (const tell of gates[lead].queue.splice(0)) tell();
    await waitUntil(async () => (await leader.get(sid)) !== null);
    assert.deepStrictEqual(await leader.get(sid), { title: 'revived' });
    assert.deepStrictEqual(await other.get(sid), { title: 'revived' });
  });

  it('should take an orphan reservation only from the holder it judged: a value claimed meanwhile stays claimed', async (t) => {
    const base = medium();
    const schema = { entities: { User: { unique: ['email'] } } };
    // Instance A's engine: deaf to the others (what they write reaches it by its own reads alone), with a step
    // before its reread of a conflict and one before its removal of the orphan.
    const steps = { beforeReread: null, beforeRepair: null };
    const once = async (name) => {
      const step = steps[name];
      steps[name] = null;
      if (step !== null) await step();
    };
    const stepped = {
      ...base,
      open: async (at, options) => {
        const db = await base.open(at, options);
        const getMany = async (sids) => {
          await once('beforeReread');
          return db.records.getMany(sids);
        };
        const write = async (batch) => {
          if (batch?.uniques?.remove !== undefined && batch.records === undefined) await once('beforeRepair');
          return db.write(batch);
        };
        const stepping = { ...db, records: { ...db.records, getMany }, write };
        if (db.changes !== undefined) stepping.changes = { subscribe: () => () => {} };
        return stepping;
      },
    };
    const path = `orphan-${process.pid}-${++n}`;
    const opened = async (engine) => {
      const db = await createDatabase({ engine, path, logger: false, writers: 'many', schema });
      t.after(() => db.close().catch(() => {}));
      return db;
    };
    const a = await opened(stepped);
    const b = await opened(base);
    const c = await opened(base);
    const first = await c.insert({ $type: 'User', email: 'ann@x', by: 'c' });
    // A's claim meets C's reservation; before A reads again, C lets the value go — the reservation an orphan in
    // A's eyes — and before A removes it, B claims the value.
    let claimed = null;
    steps.beforeReread = () => c.update(first, { email: 'other@x' });
    steps.beforeRepair = async () => {
      // B claims it once it has heard that C let it go: until then its own catalog would refuse the value.
      await waitUntil(async () => (await b.get(first))?.email === 'other@x');
      claimed = await b.insert({ $type: 'User', email: 'ann@x', by: 'b' });
    };
    await assert.rejects(a.insert({ $type: 'User', email: 'ann@x', by: 'a' }), { name: 'ValidationError' });
    assert.notStrictEqual(claimed, null, 'B claimed the value while A judged it an orphan');
    const raw = await base.open(path);
    assert.strictEqual(await raw.uniques.get('User', 'email', JSON.stringify(['ann@x'])), claimed, "B's still");
    await waitUntil(async () => (await c.User.select({ email: 'ann@x' }).fetch()).length === 1);
    assert.deepStrictEqual(
      (await c.User.select({ email: 'ann@x' }).fetch()).map((row) => row.by),
      ['b'],
    );
  });

  it("should keep the reservations of a key an opening instance's schema does not name: an open only adds", async (t) => {
    const { engine, path, open } = cluster(t);
    const keyed = { entities: { User: { unique: ['email'] } } };
    const first = await open({ schema: keyed });
    for (let i = 0; i < 5; i++) await first.insert({ $type: 'User', email: `u${i}@x` });
    const raw = await engine.open(path);
    assert.strictEqual((await raw.uniques.list('User', 'email')).length, 5);
    // An instance of a build whose schema has no such key — a deploy rolling — leaves them where they are.
    const plain = await open({ schema: { entities: { User: {} } } });
    assert.strictEqual((await raw.uniques.list('User', 'email')).length, 5, 'kept: another instance checks the key');
    await assert.rejects(first.insert({ $type: 'User', email: 'u0@x' }), { name: 'ValidationError' });
    // And the next instance that names the key finds it reserved: nothing is backfilled again.
    let reserved = 0;
    const counting = {
      ...engine,
      open: async (at, options) => {
        const db = await engine.open(at, options);
        const write = (batch) => {
          reserved += batch?.uniques?.put?.length ?? 0;
          return db.write(batch);
        };
        return { ...db, write };
      },
    };
    const third = await createDatabase({ engine: counting, path, logger: false, writers: 'many', schema: keyed });
    t.after(() => third.close().catch(() => {}));
    assert.strictEqual(reserved, 0, 'the key is in the marker still');
    await assert.rejects(third.insert({ $type: 'User', email: 'u1@x' }), { name: 'ValidationError' });
    await plain.close();
  });

  it('should take a dump as any other write: imported by one instance, read by the next', async (t) => {
    const source = await createDatabase({ engine: memoryEngine(), path: `dumped-${++n}`, logger: false, defer: 0 });
    t.after(() => source.close().catch(() => {}));
    await source.set('a', { n: 1 });
    await source.inc('a', 'hits', 3);
    await source.set('b', { n: 2 });
    const dump = await exportJSON(source);
    const { open } = cluster(t);
    const first = await open();
    const second = await open();
    await importJSON(first, dump);
    await waitUntil(async () => (await second.get('b')) !== null);
    assert.deepStrictEqual(await second.get('a'), await source.get('a'));
    assert.deepStrictEqual(await second.get('b'), { n: 2 });
    // And it is a write like any other afterwards: the next instance's change lands over it.
    await second.inc('a', 'hits', 1);
    await waitUntil(async () => (await first.get('a')).hits === 4);
  });

  it('should cut a wait for a slot short by lock.signal, and wait no longer than its timeout', async (t) => {
    const { open } = cluster(t, { writers: { slots: 1 } });
    await open();
    const stop = new AbortController();
    const reason = new Error('stop');
    setTimeout(() => stop.abort(reason), 40);
    const startedMs = Date.now();
    await assert.rejects(open({ lock: { mode: 'wait', poll: 10, timeout: 5000, signal: stop.signal } }), reason);
    assert.ok(Date.now() - startedMs < 1500, `waited ${Date.now() - startedMs} ms past the signal`);
    await assert.rejects(open({ lock: { mode: 'wait', poll: 10, timeout: 60 } }), { code: 'ALX_ERR_LOCKED' });
  });

  it('should host over a shared log alone: a client reads through one instance what every instance wrote', async (t) => {
    const { open } = cluster(t);
    // One slot's log is one instance's writes: a feed served from it would hand a client a part as the database.
    const bare = await open();
    assert.throws(() => bare.sync.unit({ access: 'public' }), {
      name: 'DataError',
      code: 'ALX_ERR_MANY_WRITERS',
      details: { feature: 'hosting' },
    });
    await bare.close();
    const log = createMemorySharedLog();
    const a = await open({ sync: { sharedLog: log } });
    const b = await open({ sync: { sharedLog: log } });
    const unit = a.sync.unit({ access: 'public' });
    const reader = await createDatabase({
      path: `reader-${++n}`,
      engine: memoryEngine(),
      logger: false,
      defer: 0,
      sync: { connect: () => new MemoryLink(unit), autoStart: false },
    });
    t.after(() => reader.close().catch(() => {}));
    await reader.sync.addNode({ url: 'mem://a' });
    await reader.sync.start();
    // B makes a record, A changes it: the client of A holds the record whole — its making and its change.
    const made = await b.insert({ by: 'b' });
    await waitUntil(async () => (await a.get(made)) !== null);
    await a.update(made, { touchedBy: 'a' });
    await waitUntil(async () => (await reader.get(made))?.touchedBy === 'a');
    assert.deepStrictEqual(await reader.get(made), { by: 'b', touchedBy: 'a' });
  });

  it("should hand a pipeline every instance's writes from the shared log, and read on from its position under the next leader", async (t) => {
    const schema = { entities: { Task: {} } };
    const { open } = cluster(t, { schema, lock: { poll: 20 } });
    // One instance's log holds its slot's ops alone: a pipeline of several writers follows the log they share.
    const bare = await open();
    assert.throws(
      () => createPipeline(bare, { name: 'audit', source: 'Task', handler: () => {}, leader: bare.maintenance }),
      { name: 'DataError', code: 'ALX_ERR_MANY_WRITERS', details: { feature: 'pipeline' } },
    );
    await bare.close();
    const log = createMemorySharedLog();
    const dbs = [await open({ sync: { sharedLog: log } }), await open({ sync: { sharedLog: log } })];
    const handled = [[], []];
    const pipes = [];
    for (let i = 0; i < dbs.length; i++) {
      const handler = async (batch, tx) => {
        // The record as the handler reads it: whole, whichever instance made it — this one may not have heard yet.
        for (const sid of batch.sids) handled[i].push({ sid, by: (await tx.get(sid))?.by, batch });
      };
      pipes.push(createPipeline(dbs[i], { name: 'audit', source: 'Task', handler, leader: dbs[i].maintenance }));
      t.after(() => pipes[i].stop());
      await pipes[i].start();
    }
    await waitUntil(() => dbs[0].maintenance.isLeader() !== dbs[1].maintenance.isLeader());
    const lead = dbs[0].maintenance.isLeader() ? 0 : 1;
    const other = 1 - lead;
    const made = new Map();
    // The order the writes landed in, one after another: the order the topic holds them, and the pipeline hands them.
    const order = [];
    for (let i = 0; i < 10; i++) {
      const mine = await dbs[lead].insert({ $type: 'Task', by: 'leader', i });
      made.set(mine, 'leader');
      order.push(mine);
      const theirs = await dbs[other].insert({ $type: 'Task', by: 'other', i });
      made.set(theirs, 'other');
      order.push(theirs);
    }
    const sidsOf = (list) => new Set(list.map((entry) => entry.sid));
    await waitUntil(() => sidsOf(handled[lead]).size === 20, { timeout: 5000 });
    // In one order: each record once, as the writes landed — the shared log's, whichever instance wrote it.
    const firsts = [];
    for (const entry of handled[lead]) if (!firsts.includes(entry.sid)) firsts.push(entry.sid);
    assert.deepStrictEqual(firsts, order, 'the order the writes landed in');
    for (const entry of handled[lead]) {
      assert.strictEqual(entry.by, made.get(entry.sid), `${entry.sid} read whole`);
      assert.deepStrictEqual(
        [entry.batch.changes, entry.batch.replay, entry.batch.rebuilt],
        [null, false, false],
        'a turn of the topic names the records, and is no rebuild',
      );
      // Its newest op's stamp rides along: what the pipeline's lag is measured from.
      assert.strictEqual(typeof entry.batch.ts, 'number', 'a turn carries its stamp');
    }
    assert.strictEqual(handled[other].length, 0, 'one instance handles');
    // The leader goes: the next reads on from the position the database keeps, and is handed what is new alone.
    await pipes[lead].awaitIdle();
    pipes[lead].stop();
    await dbs[lead].close();
    await waitUntil(() => dbs[other].maintenance.isLeader(), { timeout: 3000 });
    const late = await dbs[other].insert({ $type: 'Task', by: 'other', i: 99 });
    await waitUntil(() => handled[other].some((entry) => entry.sid === late), { timeout: 5000 });
    assert.deepStrictEqual([...sidsOf(handled[other])], [late]);
    assert.strictEqual(pipes[other].rebuilt, false);
    assert.strictEqual(pipes[other].stopped, false);
  });

  it('should read a turn of a pipeline again whose records did not read, never pass it', async (t) => {
    const schema = { entities: { Task: {} } };
    const { open, engine } = cluster(t, { schema, lock: { poll: 20 } });
    const log = createMemorySharedLog();
    // The instance that follows reads through an engine whose reads fail while `failing` counts down.
    let failing = 0;
    const flaky = {
      ...engine,
      open: async (path, options) => {
        const db = await engine.open(path, options);
        const away = () => {
          failing--;
          return Promise.reject(new Error('the medium is away'));
        };
        const getMany = (sids) => (failing > 0 ? away() : db.records.getMany(sids));
        const get = (sid) => (failing > 0 ? away() : db.records.get(sid));
        return { ...db, records: { ...db.records, getMany, get } };
      },
    };
    const follower = await open({ engine: flaky, sync: { sharedLog: log } });
    follower.on('error', () => {});
    const writer = await open({ sync: { sharedLog: log } });
    const handled = new Set();
    const pipe = createPipeline(follower, {
      name: 'audit',
      source: 'Task',
      handler: (batch) => {
        for (const sid of batch.sids) handled.add(sid);
      },
      leader: follower.maintenance,
    });
    t.after(() => pipe.stop());
    await pipe.start();
    // Opened first, the follower leads the maintenance: the pipeline runs there.
    await waitUntil(() => follower.maintenance.isLeader());
    const before = await writer.insert({ $type: 'Task', n: 0 });
    await waitUntil(() => handled.has(before), { timeout: 5000 });
    // The writer's next record lands while the follower cannot read it: its turn is read again, not passed.
    failing = 2;
    const during = await writer.insert({ $type: 'Task', n: 1 });
    await waitUntil(() => handled.has(during), { timeout: 10_000 });
    assert.strictEqual(pipe.stopped, false);
    const after = await writer.insert({ $type: 'Task', n: 2 });
    await waitUntil(() => handled.has(after), { timeout: 5000 });
  });

  it('should read the topic on while a rebuild drains, so a rebuild longer than the topic keeps reaches the live turns', async (t) => {
    const schema = { entities: { Task: {} } };
    const log = createMemorySharedLog({ maxEntries: 50 });
    const rebuilds = [];
    const logger = {
      debug() {},
      info: (record) => void (record.event === 'pipeline.rebuild' && rebuilds.push(record)),
      warn() {},
      error() {},
    };
    const { open } = cluster(t, { schema, lock: { poll: 20 }, sync: { sharedLog: log } });
    const lead = await open({ logger });
    lead.on('error', () => {});
    const writer = await open();
    for (let i = 0; i < 20; i++) await writer.insert({ $type: 'Task', i });
    const handled = new Set();
    // A rebuild's page is held until the topic moved past everything the hub's ring and the topic keep (1 024, 50).
    const held = Promise.withResolvers();
    const pipe = createPipeline(lead, {
      name: 'audit',
      source: 'Task',
      handler: async (batch) => {
        if (batch.rebuilt) await held.promise;
        for (const sid of batch.sids) handled.add(sid);
      },
      leader: lead.maintenance,
    });
    t.after(() => pipe.stop());
    t.after(() => held.resolve());
    await pipe.start();
    await waitUntil(() => rebuilds.length === 1);
    const live = [];
    const { topic } = lead.sync.shared();
    for (let i = 0; i < 1500; i++) {
      live.push(await writer.insert({ $type: 'Task', i: 100 + i }));
      // No faster than the hub reads: one that falls behind the fifty the topic keeps has lost its place, and so has
      // the pipeline — another rebuild, and rightly.
      if (i % 20 === 19) await waitUntil(() => lead.sync.shared().cursor.topic === log.entries(topic).at(-1).id);
    }
    held.resolve();
    await waitUntil(() => live.every((sid) => handled.has(sid)), { timeout: 60_000 });
    await pipe.awaitIdle();
    // One rebuild: its position fell out of the topic while it drained, and it began again, and again.
    assert.strictEqual(rebuilds.length, 1);
    assert.strictEqual(handled.size, 1520);
  });

  it('should rebuild a pipeline once from a position of its own, however far the hub is behind the topic', async (t) => {
    const schema = { entities: { Task: {} } };
    const { open } = cluster(t, { schema, lock: { poll: 20 } });
    const log = createMemorySharedLog();
    const first = await open({ sync: { sharedLog: log } });
    const other = await open({ sync: { sharedLog: log } });
    const sids = [await first.insert({ $type: 'Task', i: 0 })];
    const { topic } = first.sync.shared();
    const last = () => log.entries(topic).at(-1).id;
    const isRead = (db) => db.sync.shared().cursor.topic === last();
    const relayed = async (db, sid) => {
      await waitUntil(() => log.entries(topic).some(({ value }) => value.includes(sid)) && isRead(db));
    };
    await relayed(first, sids[0]);
    await first.close();
    // The hub opens on the position it saved, which the topic has no more, and its broker does not answer it yet.
    for (let i = 1; i < 4; i++) sids.push(await other.insert({ $type: 'Task', i }));
    await relayed(other, sids.at(-1));
    await other.close();
    log.trim(topic, 1);
    const held = Promise.withResolvers();
    t.after(() => held.resolve());
    let reads = 0;
    const slow = {
      ...log,
      read(name, options) {
        const inner = log.read(name, options);
        const isHub = reads++ === 0;
        const entries = async function* () {
          if (isHub) await held.promise;
          yield* inner;
        };
        return { ready: inner.ready, [Symbol.asyncIterator]: entries };
      },
    };
    const lead = await open({ sync: { sharedLog: slow } });
    lead.on('error', () => {});
    lead.sync.on('error', () => {});
    await waitUntil(() => reads === 1 && lead.maintenance.isLeader());
    const { cursor } = lead.sync.shared();
    assert.ok(cursor.topic !== null && cursor.topic !== last(), 'on a position the topic does not have');
    const handled = [];
    let rebuilds = 0;
    const pipe = createPipeline(lead, {
      name: 'audit',
      source: 'Task',
      handler: (batch) => {
        if (batch.rebuilt) rebuilds++;
        // On a hot loop nothing else has a turn: stopped here, or the test would never end.
        if (rebuilds > 5) throw new Error('rebuilt again and again');
        handled.push(...batch.sids);
      },
      leader: lead.maintenance,
    });
    t.after(() => pipe.stop());
    await pipe.start();
    await waitUntil(() => handled.length >= sids.length);
    const live = await lead.insert({ $type: 'Task', i: 4 });
    await waitUntil(() => handled.includes(live));
    await pipe.awaitIdle();
    assert.strictEqual(rebuilds, 1);
    assert.deepStrictEqual([...new Set(handled)].toSorted(), [...sids, live].toSorted());
    assert.strictEqual(typeof pipe.checkpoint, 'string', 'a position of the topic');
  });

  it('should hand a pipeline every record once where the shared log no longer has its position', async (t) => {
    const schema = { entities: { Task: {} } };
    const { open } = cluster(t, { schema, lock: { poll: 20 } });
    const log = createMemorySharedLog();
    const batches = [];
    const handler = (batch) =>
      void batches.push({ sids: [...batch.sids], replay: batch.replay, rebuilt: batch.rebuilt });
    const handledSids = () => new Set(batches.flatMap((batch) => batch.sids));
    const follow = async (db) => {
      const pipe = createPipeline(db, { name: 'audit', source: 'Task', handler, leader: db.maintenance });
      t.after(() => pipe.stop());
      await pipe.start();
      // With no position to read from it hands over what there is first: a record written meanwhile is of that.
      await waitUntil(() => pipe.rebuilt);
      return pipe;
    };
    const db = await open({ sync: { sharedLog: log } });
    const pipe = await follow(db);
    const first = [];
    for (let i = 0; i < 3; i++) first.push(await db.insert({ $type: 'Task', i }));
    await waitUntil(() => handledSids().size === 3, { timeout: 5000 });
    assert.strictEqual(
      batches.some((batch) => batch.rebuilt),
      false,
      'no record to rebuild from at the first start',
    );
    await pipe.awaitIdle();
    assert.strictEqual(typeof pipe.checkpoint, 'string', 'a position of the topic');
    pipe.stop();
    // While nobody follows, more is written and the log is trimmed past the position: no entry it can read says
    // what fell between.
    const more = [];
    for (let i = 3; i < 6; i++) more.push(await db.insert({ $type: 'Task', i }));
    const { topic } = db.sync.shared();
    await waitUntil(() => log.entries(topic).length >= 6, { timeout: 5000 });
    await db.close();
    log.trim(topic, 1);
    batches.length = 0;
    // The next instance has the position the database kept, and a log that no longer has it: every record, once.
    const next = await open({ sync: { sharedLog: log } });
    const again = await follow(next);
    await waitUntil(() => handledSids().size === 6, { timeout: 5000 });
    assert.deepStrictEqual([...handledSids()].sort(), [...first, ...more].sort());
    assert.strictEqual(again.rebuilt, true);
    const rebuild = batches.find((batch) => batch.rebuilt);
    assert.deepStrictEqual([rebuild.replay, rebuild.sids.length], [true, 6]);
    // And from there on it follows the topic again.
    const late = await next.insert({ $type: 'Task', i: 6 });
    await waitUntil(() => handledSids().has(late), { timeout: 5000 });
  });

  it('should open over the records without a chain block read a record, and still check a record when it is read', async (t) => {
    const inner = medium();
    // The chain blocks read (the blocks are the database's; a slot's index of them is under its own namespace).
    let blockReads = 0;
    const engine = {
      ...inner,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        const get = (ns, key) => {
          if (ns === 'blockchain') blockReads++;
          return db.kv.get(ns, key);
        };
        return { ...db, kv: { ...db.kv, get } };
      },
    };
    const path = `rebuild-${process.pid}-${++n}`;
    const open = async () => {
      const db = await createDatabase({ engine, path, logger: false, writers: 'many' });
      t.after(() => db.close().catch(() => {}));
      return db;
    };
    const first = await open();
    const sids = [];
    for (let i = 0; i < 40; i++) sids.push(await first.insert({ i }));
    // Every instance builds its catalog from the records at its open: their rows, not a check of each against its
    // block — with several writers a block a record, read and hashed, which was most of an open.
    blockReads = 0;
    const second = await open();
    assert.ok(blockReads <= 2, `the open read ${blockReads} chain blocks over 40 records`);
    assert.strictEqual(await second.has(sids[39]), true);
    // The check is the read's: a record is held to its block the first time it is read.
    blockReads = 0;
    assert.strictEqual((await second.get(sids[3])).i, 3);
    assert.strictEqual(blockReads, 1);
    // So one edited under its block is refused where it is read, whatever row an open put for it.
    const raw = await inner.open(path);
    const stored = await raw.records.get(sids[7]);
    await raw.write({ records: [{ sid: sids[7], stored: { ...stored, data: { ...stored.data, i: -1 } } }] });
    const third = await open();
    assert.strictEqual((await third.get(sids[0])).i, 0);
    await assert.rejects(third.get(sids[7]), { code: 'ALX_ERR_INTEGRITY' });
  });

  it('should read what another instance wrote a page at a time, not a record a read', async (t) => {
    const inner = medium();
    // The reads of records the hearing instance makes, each with how many it asked for.
    const reads = [];
    let isCounting = false;
    const counted = {
      ...inner,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        const getMany = (sids) => {
          if (isCounting) reads.push(sids.length);
          return db.records.getMany(sids);
        };
        return { ...db, records: { ...db.records, getMany } };
      },
    };
    const path = `heard-${process.pid}-${++n}`;
    const writer = await createDatabase({ engine: inner, path, logger: false, writers: 'many' });
    t.after(() => writer.close().catch(() => {}));
    const hearer = await createDatabase({ engine: counted, path, logger: false, writers: 'many' });
    t.after(() => hearer.close().catch(() => {}));
    isCounting = true;
    const sids = [];
    await writer.transact(async (tx) => {
      for (let i = 0; i < 1000; i++) sids.push(await tx.insert({ i }));
    });
    await waitUntil(async () => (await hearer.has(sids[0])) && (await hearer.has(sids[999])), { timeout: 10_000 });
    await waitUntil(() => reads.reduce((sum, count) => sum + count, 0) >= 1000, { timeout: 10_000 });
    isCounting = false;
    // A medium may tell of one record a message: the thousand are read in pages all the same.
    assert.ok(reads.length <= 4, `${reads.length} reads for a transaction of 1000 records`);
    assert.strictEqual((await hearer.get(sids[500])).i, 500);
  });

  it('should tell of a change stream that keeps ending once, ask for it again after a pause, and say when it follows again', async (t) => {
    const inner = medium();
    // The hearing instance's stream, in the test's hands: `end()` ends the one it has, `failing` ends the next ones
    // as soon as they are asked for — a medium that is down.
    const streams = { asked: 0, failing: 0, end: null };
    const reads = { pages: 0 };
    const faulty = {
      ...inner,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        const subscribe = (listener) => {
          streams.asked++;
          streams.end = () => listener({ error: new Error('the stream ended') });
          if (streams.failing > 0) {
            streams.failing--;
            queueMicrotask(streams.end);
          }
          return db.changes.subscribe(listener);
        };
        const sids = (range) => {
          reads.pages++;
          return db.records.sids(range);
        };
        return { ...db, changes: { ...db.changes, subscribe }, records: { ...db.records, sids } };
      },
    };
    const path = `lost-${process.pid}-${++n}`;
    const events = [];
    const say = (record) => void events.push(record.event);
    const logger = { debug() {}, info: say, warn: say, error: say };
    const writer = await createDatabase({ engine: inner, path, logger: false, writers: 'many' });
    t.after(() => writer.close().catch(() => {}));
    const hearer = await createDatabase({ engine: faulty, path, logger, writers: 'many' });
    t.after(() => hearer.close().catch(() => {}));
    const errors = [];
    hearer.on('error', (error) => errors.push(error.code));
    const before = await writer.insert({ n: 1 });
    await waitUntil(() => hearer.has(before));
    // The stream ends, and the two asked for after it end at once: one loss, told once.
    streams.asked = 0;
    reads.pages = 0;
    events.length = 0;
    streams.failing = 2;
    streams.end();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepStrictEqual(errors, ['ALX_ERR_FOLLOW_LOST']);
    assert.strictEqual(streams.asked, 1, 'asked for again at once, then after a pause — not in a loop');
    assert.ok(reads.pages <= 2, `every record read again ${reads.pages} times in 100 ms`);
    // What lands while it is deaf is read once it follows again, and the recovery is said with how long it took.
    const during = await writer.insert({ n: 2 });
    await waitUntil(() => events.includes('follow.recovered'), { timeout: 5000 });
    assert.strictEqual(streams.asked, 3);
    assert.deepStrictEqual(errors, ['ALX_ERR_FOLLOW_LOST'], 'still told once');
    assert.strictEqual(events.filter((event) => event === 'follow.lost').length, 1);
    assert.strictEqual(await hearer.has(during), true);
    const after = await writer.insert({ n: 3 });
    await waitUntil(() => hearer.has(after));
    // A stream that ends after that is another loss.
    streams.end();
    await waitUntil(() => events.filter((event) => event === 'follow.recovered').length === 2, { timeout: 5000 });
    assert.deepStrictEqual(errors, ['ALX_ERR_FOLLOW_LOST', 'ALX_ERR_FOLLOW_LOST']);
  });

  it("should open from the rows the records carry where the engine lands them: no record read, another build's rows read again", async (t) => {
    const inner = medium();
    // What an opening instance reads of the records: its pages of whole records.
    const reads = { records: 0 };
    const counted = {
      ...inner,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        const getMany = (sids) => {
          reads.records += sids.length;
          return db.records.getMany(sids);
        };
        return { ...db, records: { ...db.records, getMany } };
      },
    };
    const path = `rows-${process.pid}-${++n}`;
    const schema = { entities: { Task: { index: ['status'] } } };
    const open = async (options = {}) => {
      const db = await createDatabase({ engine: counted, path, logger: false, writers: 'many', schema, ...options });
      t.after(() => db.close().catch(() => {}));
      return db;
    };
    const first = await open();
    const sids = [];
    for (let i = 0; i < 30; i++) {
      sids.push(await first.insert({ $type: 'Task', status: i % 3 === 0 ? 'open' : 'done', i }));
    }
    await first.update(sids[1], { status: 'open' });
    await first.delete(sids[0]);
    await first.purge(sids[3]);
    const opened = async (db) => (await db.Task.select({ status: 'open' }).fetch()).map((task) => task.i);
    const expected = await opened(first);
    assert.strictEqual(expected.length, 9, 'ten open at first, one more, two gone');
    // One more instance: its catalog is the rows the writes landed — queries answered, the storage's ids known — and
    // where the engine carries the rows no record is read for them.
    reads.records = 0;
    const second = await open();
    if (inner.capabilities.catalogRows === true) assert.strictEqual(reads.records, 0, 'opened from the rows');
    assert.deepStrictEqual((await opened(second)).sort(), [...expected].sort());
    assert.strictEqual(await second.has(sids[0]), false, 'a tombstone is a row too');
    assert.strictEqual(await second.has(sids[3]), false);
    assert.strictEqual(second.localIdOf(sids[5]), first.localIdOf(sids[5]));
    assert.strictEqual(await second.Task.count({}), 28);
    // What it writes rides too: a third reads none of it either.
    const late = await second.insert({ $type: 'Task', status: 'open', i: 99 });
    await second.close();
    // (The first instance reads what it hears of it: counted once it has — its catalog says so, a `has()` would
    // read the record itself.)
    await waitUntil(() => first.hasRecord(late));
    reads.records = 0;
    const third = await open();
    if (inner.capabilities.catalogRows === true) assert.strictEqual(reads.records, 0);
    assert.strictEqual((await opened(third)).includes(99), true);
    assert.strictEqual(third.localIdOf(late) !== undefined, true);
    await third.close();
    // An instance of another build — an index more — takes no row made under the other definitions: it reads the
    // records, and answers by its own index.
    const wider = { entities: { Task: { index: ['status', 'i'] } } };
    reads.records = 0;
    const other = await open({ schema: wider });
    assert.ok(reads.records >= 29, `another build read ${reads.records} records`);
    assert.deepStrictEqual(
      (await other.Task.select({ i: 99 }).fetch()).map((task) => task.status),
      ['open'],
    );
    assert.deepStrictEqual((await opened(other)).sort(), [...expected, 99].sort());
  });

  it('should lay the rows of what one writer wrote at the first open of several, and leave one writer a catalog to rebuild', async (t) => {
    const inner = medium();
    const reads = { records: 0 };
    const counted = {
      ...inner,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        const getMany = (sids) => {
          reads.records += sids.length;
          return db.records.getMany(sids);
        };
        return { ...db, records: { ...db.records, getMany } };
      },
    };
    const path = `laid-${process.pid}-${++n}`;
    const schema = { entities: { Task: { index: ['status'] } } };
    const open = async (writers) => {
      const db = await createDatabase({ engine: counted, path, logger: false, schema, defer: 0, writers });
      t.after(() => db.close().catch(() => {}));
      return db;
    };
    const isRiding = inner.capabilities.catalogRows === true;
    // One writer's catalog is one as of a log position, saved now and then: its rows are not the records' own.
    const alone = await open('one');
    const sids = [];
    for (let i = 0; i < 20; i++) sids.push(await alone.insert({ $type: 'Task', status: i < 5 ? 'open' : 'done', i }));
    await alone.close();
    // The first instance of several reads the records — none has a row it can take — and lays their rows.
    reads.records = 0;
    const first = await open('many');
    assert.ok(reads.records >= 20, `the first of several read ${reads.records} records`);
    assert.strictEqual((await first.Task.select({ status: 'open' }).fetch()).length, 5);
    await first.update(sids[0], { status: 'done' });
    // The next opens from them.
    reads.records = 0;
    const second = await open('many');
    if (isRiding) assert.strictEqual(reads.records, 0, 'the rows were laid');
    assert.strictEqual((await second.Task.select({ status: 'open' }).fetch()).length, 4);
    await first.close();
    await second.close();
    // One writer again, by name: the rows several wrote are no catalog as of its log — it builds its own, and reads
    // what they left.
    const back = await open('one');
    assert.deepStrictEqual(
      (await back.Task.select({ status: 'open' }).fetch()).map((task) => task.i).sort(),
      [1, 2, 3, 4],
    );
    assert.strictEqual(await back.Task.count({}), 20);
  });

  it('should make every live thing again at a change of the maintenance, one that throws said and the rest made', async (t) => {
    const { open } = cluster(t, { lock: { poll: 20 } });
    const events = [];
    const say = (level) => (record) => void events.push(`${level} ${record.event}`);
    const logger = { debug() {}, info: say('info'), warn: say('warn'), error: say('error') };
    const a = await open();
    const b = await open({ logger });
    a.maintenance.live(() => null);
    await waitUntil(() => a.maintenance.isLeader());
    assert.deepStrictEqual(a.stats().maintenance, { leader: true, changes: 1, live: 1 });
    // Three live things on the instance that will take over: one throws as it is made on the leader, one promises
    // a stop that fails, one is as it should be.
    const made = [];
    b.maintenance.live(() => {
      if (b.maintenance.isLeader()) throw new Error('task 1 could not start');
      return () => {
        throw new Error('task 1 could not stop');
      };
    });
    b.maintenance.live(() => (b.maintenance.isLeader() ? Promise.reject(new Error('task 2 failed late')) : null));
    b.maintenance.live(() => {
      made.push(b.maintenance.isLeader());
      return null;
    });
    assert.deepStrictEqual(b.stats().maintenance, { leader: false, changes: 0, live: 3 });
    events.length = 0;
    await a.close();
    await waitUntil(() => b.maintenance.isLeader(), { timeout: 3000 });
    await waitUntil(() => events.filter((event) => event === 'warn maintenance.live.failed').length === 2);
    // The one after the two that failed was made on the leader all the same; each failure is said once, and none
    // of them is the process's (an unhandled rejection fails this test).
    assert.deepStrictEqual(made, [false, true]);
    assert.strictEqual(events.filter((event) => event === 'info maintenance.leader').length, 1);
    assert.strictEqual(events.filter((event) => event === 'warn maintenance.stop.failed').length, 1);
    assert.deepStrictEqual(b.stats().maintenance, { leader: true, changes: 1, live: 3 });
  });

  it('should lose no element and no keystroke where two instances edit one list and one text at once', async (t) => {
    const { open } = cluster(t, { writers: { retries: 32 } });
    const a = await open();
    const b = await open();
    const sid = await a.insert({ title: 'shared' });
    await waitUntil(() => b.hasRecord(sid));
    const ROUNDS = 12;
    const edit = async (db, tag) => {
      for (let i = 0; i < ROUNDS; i++) {
        await db.push(sid, 'items', [`${tag}${i}`]);
        await db.updateText(sid, 'body', `${(await db.get(sid)).body ?? ''}${tag}`);
        await db.add(sid, 'tags', [`${tag}${i}`]);
      }
    };
    await Promise.all([edit(a, 'a'), edit(b, 'b')]);
    const settled = async () => {
      const [one, other] = [await a.get(sid), await b.get(sid)];
      return one.items.length === 2 * ROUNDS && JSON.stringify(one) === JSON.stringify(other);
    };
    await waitUntil(settled, { timeout: 10_000 });
    const read = await a.get(sid);
    for (const tag of ['a', 'b']) {
      // Each writer's elements in the order it pushed them, each of its keystrokes kept.
      const mine = read.items.filter((item) => item.startsWith(tag));
      assert.deepStrictEqual(
        mine,
        Array.from({ length: ROUNDS }, (unused, i) => `${tag}${i}`),
      );
      assert.strictEqual(read.body.split(tag).length - 1, ROUNDS, `${tag}: ${read.body}`);
    }
    assert.strictEqual(read.tags.length, 2 * ROUNDS);
  });

  it('should let one of two instances win a swap and an insert-if-absent made at once, and the other see it lost', async (t) => {
    const schema = { entities: { Seat: { sid: { fields: ['code'] } } } };
    const { open } = cluster(t, { schema });
    const a = await open();
    const b = await open();
    for (let round = 0; round < 4; round++) {
      // An insert of one named record from both at once: one lands, the other is told the record is there.
      const code = `seat-${round}`;
      const made = await Promise.allSettled([a.Seat.insert({ code, by: 'a' }), b.Seat.insert({ code, by: 'b' })]);
      const landed = made.filter((outcome) => outcome.status === 'fulfilled');
      assert.strictEqual(landed.length, 1, `round ${round}: ${made.map((outcome) => outcome.status)}`);
      const lost = made.find((outcome) => outcome.status === 'rejected');
      assert.strictEqual(lost.reason.code, 'ALX_ERR_EXISTS');
      const by = made[0].status === 'fulfilled' ? 'a' : 'b';
      await waitUntil(async () => (await a.Seat.get(code))?.by === by && (await b.Seat.get(code))?.by === by);
    }
    for (let round = 0; round < 8; round++) {
      const sid = await a.insert({ state: 'free', by: null });
      await waitUntil(() => b.hasRecord(sid));
      const claims = await Promise.all([
        a.swap(sid, { state: 'taken', by: 'a' }, { state: 'free' }),
        b.swap(sid, { state: 'taken', by: 'b' }, { state: 'free' }),
      ]);
      assert.strictEqual(claims.filter(Boolean).length, 1, `round ${round}: ${claims}`);
      const winner = claims[0] ? 'a' : 'b';
      await waitUntil(async () => (await a.get(sid)).by === winner && (await b.get(sid)).by === winner);
    }
  });

  it('should converge three instances whatever they write at once: a seeded walk over registers, counters, sets and deletes', async (t) => {
    const { open } = cluster(t, { writers: { retries: 64 } });
    const dbs = [await open(), await open(), await open()];
    const SIDS = ['r0', 'r1', 'r2', 'r3'];
    for (const sid of SIDS) await dbs[0].set(sid, { n: 0 });
    await waitUntil(() => dbs.every((db) => SIDS.every((sid) => db.hasRecord(sid))));
    let seed = 20_261_220;
    const roll = (count) => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let mixed = Math.imul(seed ^ (seed >>> 15), seed | 1);
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
      return ((mixed ^ (mixed >>> 14)) >>> 0) % count;
    };
    const incs = new Map(SIDS.map((sid) => [sid, 0]));
    const walk = async (db, tag) => {
      for (let step = 0; step < 30; step++) {
        const sid = SIDS[roll(SIDS.length)];
        const kind = roll(5);
        if (kind === 0) await db.update(sid, { [`f${roll(3)}`]: `${tag}${step}` });
        else if (kind === 1) {
          await db.inc(sid, 'hits', 1);
          incs.set(sid, incs.get(sid) + 1);
        } else if (kind === 2) await db.add(sid, 'tags', [`${tag}${roll(4)}`]);
        else if (kind === 3) await db.remove(sid, 'tags', [`${tag}${roll(4)}`]);
        else await db.set(sid, { n: step, by: tag });
      }
    };
    await Promise.all(dbs.map((db, i) => walk(db, `w${i}`)));
    const readings = async () =>
      Promise.all(dbs.map(async (db) => JSON.stringify(await Promise.all(SIDS.map((sid) => db.get(sid))))));
    await waitUntil(async () => new Set(await readings()).size === 1, { timeout: 15_000 });
    // Nothing a counter was given is lost to a whole write beside it… unless the write came after: what holds for
    // certain is that every instance reads one state, and that a counter no whole write reset holds every inc.
    const [state] = await readings();
    assert.strictEqual(new Set(await readings()).size, 1, state);
    for (const db of dbs) assert.strictEqual(db.stats().lock.lost, false);
    // And deletes are written, and agreed on: one more of each record, from one instance, read gone by all.
    await dbs[1].delete('r0');
    await waitUntil(async () => (await Promise.all(dbs.map((db) => db.get('r0')))).every((data) => data === null));
    // A counter no whole write reset after its last inc holds every inc of it: incs of r1 alone from here on.
    const before = (await dbs[0].get('r1'))?.hits ?? 0;
    await Promise.all(dbs.map((db) => db.inc('r1', 'hits', 1)));
    await waitUntil(async () =>
      (await Promise.all(dbs.map((db) => db.get('r1')))).every((data) => data?.hits === before + 3),
    );
  });

  it('should keep a chain a slot over blocks they share: each instance’s walk holds, and a record another wrote is checked where it is read', async (t) => {
    const { open } = cluster(t);
    const a = await open();
    const b = await open();
    if (a.stats().chain === null) return void t.skip('no chain here');
    const sid = await a.insert({ title: 'by a' });
    await waitUntil(() => b.hasRecord(sid));
    await b.update(sid, { done: true });
    await waitUntil(async () => (await a.get(sid))?.done === true);
    await a.update(sid, { n: 1 });
    await waitUntil(async () => (await b.get(sid))?.n === 1);
    // Each slot's index walks whole: a block one instance wrote is none of the other's chain to break.
    assert.deepStrictEqual([await a.validate(), await b.validate()], [true, true]);
    assert.notStrictEqual(a.stats().chain.tail, b.stats().chain.tail, 'a tail a slot');
    // A third instance reads the record cold: checked against the block its last writer made, whichever slot's.
    const c = await open();
    assert.deepStrictEqual(await c.get(sid), { title: 'by a', done: true, n: 1 });
    assert.strictEqual(await c.validate(), true);
  });

  it("should carry an attachment's bytes between the instances: put by one, read by the other", async (t) => {
    const { engine, open } = cluster(t);
    if (engine.capabilities.blobs !== true) return void t.skip('the engine keeps no blobs');
    const a = await open({ plugins: [attachments()] });
    const b = await open({ plugins: [attachments()] });
    const sid = await a.insert({ title: 'with a file' });
    const bytes = new TextEncoder().encode('the bytes of an attachment');
    await a.attachments.put(sid, 'note.txt', bytes, { type: 'text/plain' });
    await waitUntil(async () => (await b.attachments.list(sid)).length === 1);
    const read = await b.attachments.get(sid, 'note.txt', { fetch: false });
    assert.deepStrictEqual([new Uint8Array(read.bytes), read.type], [bytes, 'text/plain']);
  });

  it('should refuse what one writer alone may do', async (t) => {
    const { open, engine, path } = cluster(t);
    // A tag's copies are one writer's: a tag is refused (`/all` registers the versions plugin: history reads on).
    const tagged = await open({ plugins: [versions] });
    await assert.rejects(tagged.tag('v1'), {
      name: 'DataError',
      code: 'ALX_ERR_MANY_WRITERS',
      details: { feature: 'tags' },
    });
    await tagged.close();
    await assert.rejects(open({ defer: 16 }), { name: 'ArgumentError', message: /defer: 0/ });
    await assert.rejects(open({ unique: 'catalog' }), { name: 'ArgumentError' });
    // What several writers would not act on is refused, not ignored: no lock (a slot is held by one), a duplicate
    // to close (another instance of the process is another slot's), a slot's options with one writer.
    await assert.rejects(open({ lock: false }), { name: 'ArgumentError', message: /lock: false/ });
    await assert.rejects(open({ closeDuplicates: true }), { name: 'ArgumentError', message: /closeDuplicates/ });
    for (const writers of [
      { mode: 'one', slots: 2 },
      { mode: 'one', instance: 'a' },
      { mode: 'one', retries: 3 },
    ]) {
      await assert.rejects(open({ writers }), { name: 'ArgumentError', message: /several writers'/ });
    }
    // A unique key the catalog alone would check is checked by nobody: each instance has a catalog of its own.
    const loose = { entities: { Claim: { unique: [{ fields: ['value'], check: 'catalog' }] } } };
    await assert.rejects(open({ schema: loose }), { name: 'ArgumentError', message: /check: 'catalog'/ });
    const db = await open();
    await assert.rejects(db.addCollections(loose.entities), { name: 'ArgumentError', message: /check: 'catalog'/ });
    // A fork is read off one writer's log; a leader with its followers is one writer.
    await assert.rejects(branch(db, { path: `${path}-fork` }), {
      code: 'ALX_ERR_MANY_WRITERS',
      details: { feature: 'branch' },
    });
    assert.throws(() => openShared({ createDatabase, engine, path, writers: 'many' }), {
      code: 'ALX_ERR_MANY_WRITERS',
      details: { feature: 'shared' },
    });
    assert.throws(() => openShared({ createDatabase, engine, path, writers: { slots: 2 } }), {
      code: 'ALX_ERR_MANY_WRITERS',
    });
    await assert.rejects(db.drop(), { code: 'ALX_ERR_MANY_WRITERS' });
    // An engine one instance writes: refused, whatever its other gifts.
    const inner = medium();
    const single = { ...inner, capabilities: { ...inner.capabilities, concurrent: false } };
    await assert.rejects(createDatabase({ engine: single, path, logger: false, writers: 'many' }), {
      name: 'ArgumentError',
      message: /capabilities\.concurrent/,
    });
    assert.strictEqual(engine.capabilities.concurrent, true);
  });

  // An engine whose landings meet a conflict as many times as `refuse(n)` says: as if another instance moved the
  // record between every prepare and its landing. `tried()` counts the landings tried since the last `refuse`.
  const conflicting = (inner) => {
    let conflicts = 0;
    let tried = 0;
    const engine = {
      ...inner,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        if (options?.slot === undefined) return db;
        const log = Object.create(db.log);
        log.append = (entries, headers, appendOptions) => {
          if (appendOptions?.with === undefined) return db.log.append(entries, headers, appendOptions);
          tried++;
          if (conflicts === 0) return db.log.append(entries, headers, appendOptions);
          conflicts--;
          const sids = [];
          for (let i = 0; i < entries.length; i++) sids.push(entries[i].op.sid);
          const error = Object.assign(new Error('rev moved'), { code: 'ALX_ERR_WRITE_CONFLICT', sids, uniques: [] });
          appendOptions.onFail(error);
          return Promise.resolve(false);
        };
        return { ...db, log };
      },
    };
    const refuse = (count) => {
      conflicts = count;
      tried = 0;
    };
    return { engine, refuse, tried: () => tried };
  };

  it('should make a write again from its prepare after a conflict, and give up after its retries', async (t) => {
    const { engine, refuse, tried } = conflicting(medium());
    const db = await createDatabase({ engine, path: `conflict-${++n}`, logger: false, writers: { retries: 3 } });
    t.after(() => db.close());
    const sid = await db.insert({ n: 1 });
    refuse(2);
    await db.update(sid, { n: 2 });
    assert.strictEqual(tried(), 3, 'twice refused, then landed');
    assert.strictEqual((await db.get(sid)).n, 2);
    refuse(5);
    await assert.rejects(db.update(sid, { n: 3 }), (error) => {
      assert.strictEqual(error.code, 'ALX_ERR_WRITE_CONFLICT');
      assert.strictEqual(error.sid, sid);
      assert.strictEqual(error.attempts, 3);
      return true;
    });
    assert.strictEqual(tried(), 3);
    assert.strictEqual((await db.get(sid)).n, 2, 'nothing of the write landed');
    refuse(0);
    await db.update(sid, { n: 4 });
    assert.strictEqual((await db.get(sid)).n, 4, 'the seqs taken back: the next write goes on');
  });

  it('should make a write that met a conflict again outside the queue: the others go on, a later write of its record waits', async (t) => {
    // The appends that name `hot` conflict while `left` says so.
    let left = 0;
    const inner = medium();
    const engine = {
      ...inner,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        if (options?.slot === undefined) return db;
        const log = Object.create(db.log);
        log.append = (entries, headers, appendOptions) => {
          const isHot = appendOptions?.with !== undefined && entries.some((entry) => entry.op.sid === 'hot');
          if (!isHot || left === 0) return db.log.append(entries, headers, appendOptions);
          left--;
          const error = Object.assign(new Error('rev moved'), {
            code: 'ALX_ERR_WRITE_CONFLICT',
            sids: ['hot'],
            uniques: [],
          });
          appendOptions.onFail(error);
          return Promise.resolve(false);
        };
        return { ...db, log };
      },
    };
    // Every pause the most the backoff allows: 150 ms.
    t.mock.method(Math, 'random', () => 1);
    const writers = { mode: 'many', retries: 40, backoff: { step: 150, max: 150 } };
    const db = await createDatabase({ engine, path: `hot-${++n}`, logger: false, writers });
    t.after(() => db.close());
    await db.set('hot', { n: 0 });
    left = Infinity;
    let isHotOver = false;
    const hot = db.set('hot', { n: 1 }).finally(() => (isHotOver = true));
    hot.catch(() => {});
    // While the hot record's write waits out its pauses — six seconds of them before it gives up —, the other records'
    // land: told by which was over first, not by how long they took.
    for (let i = 0; i < 5; i++) await db.set(`cold-${i}`, { i });
    assert.strictEqual(isHotOver, false, "the other records landed behind the hot one's pauses");
    left = 0;
    await hot;
    assert.deepStrictEqual(await db.get('hot'), { n: 1 });
    // Two writes of the record asked one after the other: the second waits for the first, made again or not.
    left = 2;
    const first = db.set('hot', { n: 2 });
    const second = db.set('hot', { n: 3 });
    await Promise.all([first, second]);
    assert.deepStrictEqual(await db.get('hot'), { n: 3 }, 'in the order they were asked');
  });

  it('should take a logger that throws for its own failure: the open resolves, the maintenance moves, nothing unhandled', async (t) => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));
    const throwing = () => {
      throw new Error('the log transport is closed');
    };
    const logger = { debug: throwing, info: throwing, warn: throwing, error: throwing };
    const { open } = cluster(t, { lock: { poll: 10 } });
    const db = await open({ logger });
    const made = [];
    db.maintenance.live(() => void made.push(db.maintenance.isLeader()));
    await waitUntil(() => made.includes(true));
    await db.insert({ n: 1 });
    await db.close();
    assert.deepStrictEqual(unhandled, []);
  });

  it('should leave every instance writing where a drop is refused, and refuse a copy of a database several write', async (t) => {
    const { engine, path, open } = cluster(t);
    const a = await open();
    a.on('error', () => {});
    await a.set('r1', { by: 'a' });
    // Neither takes the engine's lease of a database several instances write: taken, it fenced every instance
    // opened before it (MongoDB), each read-only from its next write on.
    await assert.rejects(dropDatabase(path, { engine }), { code: 'ALX_ERR_LOCKED' });
    await assert.rejects(copyEngine(engine, memoryEngine(), { path }), {
      code: 'ALX_ERR_MANY_WRITERS',
      details: { feature: 'copy', path },
    });
    const b = await open();
    await b.set('r1', { by: 'b' });
    await waitUntil(async () => (await a.get('r1'))?.by === 'b');
    await a.set('r2', { by: 'a' });
    assert.strictEqual(a.readOnly, false, 'the instance opened before writes on');
    await waitUntil(async () => (await b.get('r2'))?.by === 'a');
  });

  it('should take off the mark an open of several writers made and then failed, while no slot is held', async (t) => {
    const inner = medium();
    let isFailing = true;
    // The slot's handle fails once to open: the open fails after it marked the database several instances'.
    const failing = {
      ...inner,
      open: (at, options) => {
        if (options?.slot !== undefined && isFailing) {
          isFailing = false;
          return Promise.reject(Object.assign(new Error('the medium is away'), { code: 'EIO' }));
        }
        return inner.open(at, options);
      },
    };
    const path = `unmark-${process.pid}-${++n}`;
    await assert.rejects(createDatabase({ engine: failing, path, logger: false, writers: 'many' }), { code: 'EIO' });
    // Nobody wrote it as several instances: one writer opens it as ever.
    const one = await createDatabase({ engine: inner, path, logger: false });
    t.after(() => one.close());
    assert.deepStrictEqual(one.stats().writers, { mode: 'one' });
  });

  it('should refuse an encrypted record under several writers, and say which record a node’s key does not open', async (t) => {
    const engine = medium();
    const path = `sealed-${process.pid}-${++n}`;
    const one = await createDatabase({ engine, path, logger: false });
    const sealed = await one.insert({ pin: '1234' }, { encrypted: true });
    await one.close();
    const many = await createDatabase({ engine, path, logger: false, writers: 'many' });
    t.after(() => many.close());
    // A sealed record is one node's: under several writers every instance is a node of its own, with its own keys.
    await assert.rejects(many.insert({ pin: '5678' }, { encrypted: true }), {
      code: 'ALX_ERR_MANY_WRITERS',
      details: { feature: 'encrypted' },
    });
    // What another node sealed is not this one's to open — said with a code and the record, never the cipher's words.
    await assert.rejects(many.get(sealed), { code: 'ALX_ERR_DECRYPT_FAILED', sid: sealed, reason: 'key' });
  });

  it('should warn once an instance that keeps a node’s own state in a slot it did not name', async (t) => {
    const told = [];
    const logger = { debug() {}, info() {}, warn: (record) => told.push(record), error() {} };
    const { open } = cluster(t);
    const unnamed = await open({ logger });
    await unnamed.local.set('cursor', 1);
    await unnamed.local.set('cursor', 2);
    await unnamed.sync.addNode({ url: 'mem://elsewhere' });
    const said = told.filter((record) => record.event === 'storage.slot.unnamed');
    assert.strictEqual(said.length, 1, JSON.stringify(said));
    assert.deepStrictEqual([said[0].slot, said[0].what], [unnamed.stats().writers.slot, 'a local document']);
    told.length = 0;
    const named = await open({ logger, writers: { mode: 'many', instance: 'worker' } });
    await named.local.set('cursor', 1);
    await named.sync.addNode({ url: 'mem://elsewhere' });
    assert.deepStrictEqual(
      told.filter((record) => record.event === 'storage.slot.unnamed'),
      [],
      'a slot the process names is its own',
    );
  });

  it('should lay nothing a failed group staged, whatever group comes next at its seqs: a peer page, a reopen', async (t) => {
    // The group of a write given up after a conflict staged its records; its seqs go to the next group — here a
    // peer's page, which stages nothing. That group once took the failed one's staged set for its own: the instance
    // read a write that never landed, and its slot's chain named a block that never landed.
    const { engine, refuse } = conflicting(medium());
    const path = `staged-${process.pid}-${++n}`;
    const db = await createDatabase({
      engine,
      path,
      logger: false,
      writers: { mode: 'many', instance: 'a', retries: 1 },
    });
    t.after(() => db.close().catch(() => {}));
    const sid = await db.insert({ n: 1, title: 'landed' });
    const peer = await createDatabase({ engine: memoryEngine(), path: `peer-${++n}`, logger: false, defer: 0 });
    t.after(() => peer.close());
    const ops = [];
    peer.on('commit', (event) => ops.push(event.op));
    await peer.insert({ from: 'peer' });
    refuse(1);
    await assert.rejects(db.update(sid, { n: 2, title: 'never landed' }), { code: 'ALX_ERR_WRITE_CONFLICT' });
    assert.strictEqual((await db.applyRemote(JSON.parse(JSON.stringify(ops)))).applied, 1);
    assert.deepStrictEqual(await db.get(sid), { n: 1, title: 'landed' }, 'what the medium holds');
    if (db.stats().chain !== null) assert.strictEqual(await db.validate(), true, 'no block that never landed');
    const other = await createDatabase({ engine, path, logger: false, writers: { mode: 'many', instance: 'b' } });
    t.after(() => other.close().catch(() => {}));
    assert.deepStrictEqual(await other.get(sid), { n: 1, title: 'landed' });
  });

  it('should judge an orphan reservation only from what its reread read: a reread that fails takes no holder’s value', async (t) => {
    const base = medium();
    const schema = { entities: { User: { unique: ['email'] } } };
    const path = `orphan-read-${process.pid}-${++n}`;
    // B's engine: deaf to A (what A writes reaches B by B's own reads alone), and the read of records right after its
    // landing met a conflict fails — the medium away for the reread of a claim.
    const hazard = { armed: false, failReads: 0 };
    const away = () =>
      Promise.reject(
        Object.assign(new Error('the medium is away'), { code: 'ALX_ERR_ENGINE_UNREACHABLE', reason: 'busy' }),
      );
    const deaf = {
      ...base,
      open: async (at, options) => {
        const db = await base.open(at, options);
        if (options?.slot === undefined || db.changes === undefined) return db;
        const changes = { subscribe: () => () => {} };
        const reading = (read) => (hazard.failReads > 0 ? (hazard.failReads--, away()) : read());
        const records = {
          ...db.records,
          get: (sid) => reading(() => db.records.get(sid)),
          getMany: (sids) => reading(() => db.records.getMany(sids)),
        };
        const log = Object.create(db.log);
        log.append = (entries, headers, appendOptions) => {
          if (appendOptions?.onFail === undefined) return db.log.append(entries, headers, appendOptions);
          const onFail = (error) => {
            if (error?.code === 'ALX_ERR_WRITE_CONFLICT' && hazard.armed) {
              hazard.armed = false;
              hazard.failReads = 1;
            }
            return appendOptions.onFail(error);
          };
          return db.log.append(entries, headers, { ...appendOptions, onFail });
        };
        return { ...db, changes, records, log };
      },
    };
    const open = (engine, instance) =>
      createDatabase({ engine, path, logger: false, writers: { mode: 'many', instance }, schema, unique: 'storage' });
    const a = await open(base, 'a');
    t.after(() => a.close().catch(() => {}));
    const b = await open(deaf, 'b');
    t.after(() => b.close().catch(() => {}));
    await a.insert({ $type: 'User', email: 'ann@x', by: 'a' });
    hazard.armed = true;
    // B never heard A's record: its reread of the conflict fails, and the write fails with it — no reservation of a
    // record B could not read is judged an orphan.
    await assert.rejects(b.insert({ $type: 'User', email: 'ann@x', by: 'b' }), { code: 'ALX_ERR_ENGINE_UNREACHABLE' });
    // The medium answers again: the reread reads A's record, and the value is A's.
    await assert.rejects(b.insert({ $type: 'User', email: 'ann@x', by: 'b' }), { name: 'ValidationError' });
    const c = await open(base, 'c');
    t.after(() => c.close().catch(() => {}));
    let holders = 0;
    for (const sid of await c.list()) if ((await c.get(sid))?.email === 'ann@x') holders++;
    assert.strictEqual(holders, 1, 'one record holds the value');
  });

  it('should never lay over its own landed write a record it read before that write landed', async (t) => {
    const base = medium();
    const path = `late-page-${process.pid}-${++n}`;
    // A's engine answers one read of records late: once armed, the read is made and its answer held.
    const slow = { armed: false, release: null, reading: null };
    const lagging = {
      ...base,
      open: async (at, options) => {
        const db = await base.open(at, options);
        if (options?.slot === undefined) return db;
        const getMany = async (sids) => {
          const found = await db.records.getMany(sids);
          if (!slow.armed) return found;
          slow.armed = false;
          await new Promise((resolve) => {
            slow.release = resolve;
            slow.reading();
          });
          return found;
        };
        return { ...db, records: { ...db.records, getMany } };
      },
    };
    const a = await createDatabase({ engine: lagging, path, logger: false, writers: { mode: 'many', instance: 'a' } });
    t.after(() => a.close().catch(() => {}));
    const b = await createDatabase({ engine: base, path, logger: false, writers: { mode: 'many', instance: 'b' } });
    t.after(() => b.close().catch(() => {}));
    const sid = await a.insert({ state: 'new' });
    await waitUntil(async () => (await b.get(sid)) !== null);
    const read = new Promise((resolve) => {
      slow.reading = resolve;
    });
    slow.armed = true;
    await b.update(sid, { touchedBy: 'b' });
    // A heard B's write and read the record; the answer waits while A's own write lands.
    await read;
    await a.update(sid, { state: 'done' });
    assert.deepStrictEqual(await a.get(sid), { state: 'done', touchedBy: 'b' });
    slow.release();
    await a[SOURCE].refresh([]);
    assert.deepStrictEqual(await a.get(sid), { state: 'done', touchedBy: 'b' }, 'the newer stays');
    await waitUntil(async () => (await b.get(sid))?.state === 'done');
  });

  it('should write a record it holds after a failed landing, and land what it holds again without a reopen', async (t) => {
    const base = medium();
    const path = `held-${process.pid}-${++n}`;
    // A's engine: the medium full for a write set with records while `full` is on.
    const disk = { full: false };
    const full = {
      ...base,
      open: async (at, options) => {
        const db = await base.open(at, options);
        if (options?.slot === undefined) return db;
        const write = (batch) =>
          disk.full && batch.records !== undefined
            ? Promise.reject(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }))
            : db.write(batch);
        return { ...db, write };
      },
    };
    const a = await createDatabase({ engine: full, path, logger: false, writers: { mode: 'many', instance: 'a' } });
    t.after(() => a.close().catch(() => {}));
    const errors = [];
    a.on('error', (error) => errors.push(error.code));
    const mine = [];
    a.on('commit', (event) => mine.push(event.op));
    const first = await a.insert({ title: 'first' });
    const second = await a.insert({ title: 'second' });
    // A peer has both records and changes them; its page lands at A while A's medium is full: held.
    const peer = await createDatabase({ engine: memoryEngine(), path: `peer-${++n}`, logger: false, defer: 0 });
    t.after(() => peer.close());
    await peer.applyRemote(JSON.parse(JSON.stringify(mine)));
    const theirs = [];
    peer.on('commit', (event) => theirs.push(event.op));
    await peer.update(first, { fromPeer: 1 });
    await peer.update(second, { fromPeer: 2 });
    disk.full = true;
    await a.applyRemote(JSON.parse(JSON.stringify(theirs)));
    assert.deepStrictEqual(errors, ['ALX_ERR_UNPERSISTED']);
    assert.strictEqual(a.stats().held, 2);
    disk.full = false;
    // A local write of a held record lands: what it holds is landed first, the write made over it.
    await a.update(first, { local: true });
    assert.deepStrictEqual(await a.get(first), { title: 'first', fromPeer: 1, local: true });
    // The record nobody writes lands too, in the background.
    await waitUntil(() => a.stats().held === 0, { timeout: 10_000 });
    const b = await createDatabase({ engine: base, path, logger: false, writers: { mode: 'many', instance: 'b' } });
    t.after(() => b.close().catch(() => {}));
    assert.deepStrictEqual(await b.get(first), { title: 'first', fromPeer: 1, local: true });
    assert.deepStrictEqual(await b.get(second), { title: 'second', fromPeer: 2 });
  });

  it('should let go of a reservation it leaves only where it names the holder judged: another’s stays', async (t) => {
    const base = medium();
    const schema = { entities: { User: { unique: ['email'] } } };
    const path = `leave-${process.pid}-${++n}`;
    const db = await createDatabase({ engine: base, path, logger: false, writers: 'many', schema, unique: 'storage' });
    t.after(() => db.close().catch(() => {}));
    const mine = await db.insert({ $type: 'User', email: 'ann@x' });
    const raw = await base.open(path);
    t.after(() => raw.close());
    // The value as the key's text names it, read off the medium's own listing.
    const [[ann]] = await raw.uniques.list('User', 'email');
    // Another instance's record has come to hold the value on the medium, and this one has not heard it yet.
    await raw.write({ uniques: { put: [['User', 'email', ann, 'another-sid']] } });
    await db.update(mine, { email: 'bob@x' });
    assert.strictEqual(await raw.uniques.get('User', 'email', ann), 'another-sid', 'another instance’s stays');
    const held = await raw.uniques.list('User', 'email');
    assert.deepStrictEqual(held.length, 2, JSON.stringify(held));
    assert.ok(
      held.some((pair) => pair[1] === mine && pair[0] !== ann),
      'the value it took is its own',
    );
  });

  it('should say every conflict a write meets: counted, recorded with its path and tries, a hook told which try it runs in, a transaction’s commits counted once', async (t) => {
    const { engine, refuse } = conflicting(medium());
    const recorded = { conflicts: [], commits: [] };
    // A writer of the application's own, as the core takes one: what it is told of a write of several writers.
    const telemetry = {
      enabled: true,
      withSpan: (name, attributes, fn) => fn(null),
      recordWriteConflict: (...args) => recorded.conflicts.push(args),
      recordCommit: (type, result) => recorded.commits.push(`${type}:${result}`),
    };
    const attempts = [];
    const hooks = { beforeWrite: (ctx) => void attempts.push(ctx.attempt) };
    const options = { logger: false, writers: { retries: 3 }, telemetry, hooks };
    const db = await createDatabase({ engine, path: `said-${++n}`, ...options });
    t.after(() => db.close().catch(() => {}));
    const sid = await db.insert({ n: 1 });
    assert.deepStrictEqual(db.stats().conflicts, { retried: 0, exhausted: 0 });
    attempts.length = 0;
    // Twice refused, landed at the third try: each conflict said as it is met, the tries once the write is settled.
    refuse(2);
    await db.update(sid, { n: 2 });
    assert.deepStrictEqual(recorded.conflicts, [
      ['retried', 'write', 1, null],
      ['retried', 'write', 2, null],
      ['landed', 'write', 3, null],
    ]);
    assert.deepStrictEqual(attempts, [1, 2, 3], 'beforeWrite runs at every try, and is told which');
    assert.deepStrictEqual(db.stats().conflicts, { retried: 2, exhausted: 0 });
    // Given up: why, and after how many tries.
    recorded.conflicts.length = 0;
    refuse(5);
    await assert.rejects(db.update(sid, { n: 3 }), { code: 'ALX_ERR_WRITE_CONFLICT', reason: 'retries' });
    assert.deepStrictEqual(recorded.conflicts[recorded.conflicts.length - 1], ['exhausted', 'write', 3, 'retries']);
    assert.deepStrictEqual(db.stats().conflicts, { retried: 4, exhausted: 1 });
    // A transaction made again counts its ops once, for the try that landed: two inserts met by two conflicts
    // once read as six commits.
    recorded.conflicts.length = 0;
    recorded.commits.length = 0;
    attempts.length = 0;
    refuse(2);
    await db.transact(async (tx) => {
      await tx.set(`t1-${n}`, { n: 1 });
      await tx.set(`t2-${n}`, { n: 2 });
    });
    assert.deepStrictEqual(recorded.commits, ['write:applied', 'write:applied']);
    assert.deepStrictEqual(attempts, [1, 1, 2, 2, 3, 3], 'the hook is told the transaction’s try');
    assert.deepStrictEqual(recorded.conflicts, [
      ['retried', 'transact', 1, null],
      ['retried', 'transact', 2, null],
      ['landed', 'transact', 3, null],
    ]);
    // One writer's database says no conflicts, and its hooks are told the one try there is.
    const lone = await createDatabase({ engine: medium(), path: `lone-${++n}`, logger: false, hooks });
    t.after(() => lone.close().catch(() => {}));
    attempts.length = 0;
    await lone.insert({ n: 1 });
    assert.deepStrictEqual([attempts, lone.stats().conflicts], [[1], null]);
  });

  it("should take a call's own tries over the database's: one try for a transaction whose fn must run once", async (t) => {
    const { engine, refuse, tried } = conflicting(medium());
    const db = await createDatabase({ engine, path: `tries-${++n}`, logger: false, writers: { retries: 8 } });
    t.after(() => db.close().catch(() => {}));
    await db.set('a', { n: 0 });
    // One try asked of the call: the conflict at once, the database's eight tries not taken.
    refuse(1);
    await assert.rejects(db.update('a', { n: 1 }, { retries: 1 }), (error) => {
      assert.strictEqual(error.code, 'ALX_ERR_WRITE_CONFLICT');
      assert.deepStrictEqual([error.sid, error.attempts, error.reason], ['a', 1, 'retries']);
      assert.ok(error.elapsed >= 0);
      return true;
    });
    assert.strictEqual(tried(), 1);
    // More asked of a call than it needs: it lands at its third try — a counter's, a set's, a document's alike.
    refuse(2);
    await db.inc('a', 'hits', 1, { retries: 3 });
    assert.strictEqual(tried(), 3);
    refuse(1);
    await db.set('b', { n: 0 }, { retries: 2 });
    assert.strictEqual(tried(), 2);
    // A transaction whose function has effects outside it runs once, or not at all.
    let runs = 0;
    refuse(1);
    const once = db.transact(
      async (tx) => {
        runs++;
        await tx.update('a', { n: 2 });
      },
      { retries: 1 },
    );
    await assert.rejects(once, { code: 'ALX_ERR_WRITE_CONFLICT', reason: 'retries', attempts: 1 });
    assert.strictEqual(runs, 1);
    assert.strictEqual((await db.get('a')).n, 0, 'nothing of it landed');
    await assert.rejects(db.update('a', { n: 1 }, { retries: 0 }), { name: 'ArgumentError' });
    await assert.rejects(
      db.transact(() => {}, { retryFor: -1 }),
      { name: 'ArgumentError' },
    );
  });

  it("should give a write up at its time or at onConflict's word, and pause between tries as writers.backoff says", async (t) => {
    const { engine, refuse, tried } = conflicting(medium());
    let answer = () => true;
    const writers = { retries: 50, backoff: { step: 0, max: 0 }, onConflict: (info) => answer(info) };
    const db = await createDatabase({ engine, path: `levers-${++n}`, logger: false, writers });
    t.after(() => db.close().catch(() => {}));
    await db.set('a', { n: 0 });
    // The application's word on every conflict: what it is told, and `false` gives the write up there.
    const asked = [];
    answer = (info) => {
      asked.push(info);
      return info.attempt < 2;
    };
    refuse(50);
    await assert.rejects(db.update('a', { n: 1 }), { code: 'ALX_ERR_WRITE_CONFLICT', reason: 'refused', attempts: 2 });
    const { elapsed, ...first } = asked[0];
    assert.deepStrictEqual(first, { kind: 'write', sid: 'a', sids: ['a'], uniques: [], attempt: 1 });
    assert.ok(elapsed >= 0);
    assert.strictEqual(asked.length, 2);
    // A transaction is told it is one; a word that throws is the hook's failure, and the next write is as ever.
    answer = (info) => info.kind !== 'transact';
    refuse(50);
    await assert.rejects(
      db.transact((tx) => tx.update('a', { n: 1 })),
      { code: 'ALX_ERR_WRITE_CONFLICT', reason: 'refused', attempts: 1 },
    );
    answer = () => {
      throw new Error('no word');
    };
    refuse(50);
    await assert.rejects(db.update('a', { n: 1 }), { code: 'ALX_ERR_HOOK_FAILED', hook: 'onConflict' });
    // It runs inside the write: a write to the database from it would wait for itself, and is refused.
    answer = () => db.set('other', { n: 1 });
    refuse(50);
    await assert.rejects(db.update('a', { n: 1 }), (error) => {
      assert.deepStrictEqual(
        [error.code, error.hook, error.cause.code],
        ['ALX_ERR_HOOK_FAILED', 'onConflict', 'ALX_ERR_IN_HOOK'],
      );
      return true;
    });
    assert.strictEqual(await db.get('other'), null);
    // No pause asked: twenty conflicts in a row cost twenty tries and no time to speak of.
    answer = () => true;
    refuse(20);
    const startedMs = Date.now();
    await db.update('a', { n: 2 });
    assert.strictEqual(tried(), 21);
    assert.ok(Date.now() - startedMs < 1000, `took ${Date.now() - startedMs} ms`);
    // A time to give up at, the database's or the call's: whichever of the tries and the time comes first.
    const slow = { retries: 10_000, backoff: { step: 10, max: 10 }, retryFor: 60 };
    const timed = await createDatabase({ engine, path: `timed-${++n}`, logger: false, writers: slow });
    t.after(() => timed.close().catch(() => {}));
    await timed.set('a', { n: 0 });
    for (const options of [undefined, { retryFor: 30 }]) {
      refuse(10_000);
      await assert.rejects(timed.update('a', { n: 1 }, options), (error) => {
        assert.deepStrictEqual([error.code, error.reason], ['ALX_ERR_WRITE_CONFLICT', 'time']);
        assert.ok(error.elapsed >= (options?.retryFor ?? 60), `gave up after ${error.elapsed} ms`);
        assert.ok(error.attempts < 10_000);
        return true;
      });
    }
    refuse(0);
    // What the levers may be is checked at the door.
    const open = (given) => createDatabase({ engine, path: `door-${++n}`, logger: false, writers: given });
    for (const given of [
      { backoff: { step: 5, max: 1 } },
      { backoff: { step: -1 } },
      { backoff: { nope: 1 } },
      { backoff: 4 },
      { retryFor: 0 },
      { retryFor: '1s' },
      { onConflict: true },
      { mode: 'one', retryFor: 10 },
    ]) {
      await assert.rejects(async () => open(given), { name: 'ArgumentError' }, JSON.stringify(given));
    }
  });

  it("should take a call's own tries in every write method: the kinds', a patch's, a cursor's, a collection's", async (t) => {
    const { engine, refuse, tried } = conflicting(medium());
    const schema = { entities: { Note: { sidField: 'code' } } };
    const writers = { retries: 8, backoff: { step: 0, max: 0 } };
    const db = await createDatabase({ engine, path: `every-${++n}`, logger: false, schema, writers });
    t.after(() => db.close().catch(() => {}));
    await db.set('a', { n: 0, gone: 1 });
    await db.add('a', 'tags', ['x']);
    await db.splice('a', 'body', 0, 0, 'hello');
    await db.push('a', 'items', [1, 2, 3]);
    await db.treeMove('a', 'outline', 'n1');
    await db.Note.insert({ code: 'k1', n: 0 });
    const note = await db.Note.document('k1');
    const once = { retries: 1 };
    const calls = {
      set: () => db.set('a', { n: 1 }, once),
      insert: () => db.insert({ n: 1 }, once),
      update: () => db.update('a', { n: 1 }, once),
      operators: () => db.update('a', { $set: { n: 1 } }, once),
      swap: () => db.swap('a', { n: 1 }, { n: 0 }, once),
      modify: () => db.modify('a', (data) => ({ ...data, n: 1 }), once),
      unset: () => db.unset('a', 'gone', once),
      inc: () => db.inc('a', 'hits', 1, once),
      add: () => db.add('a', 'tags', ['y'], once),
      remove: () => db.remove('a', 'tags', ['x'], once),
      splice: () => db.splice('a', 'body', 5, 0, '!', once),
      push: () => db.push('a', 'items', [4], once),
      setAt: () => db.setAt('a', 'items', 0, 9, once),
      move: () => db.move('a', 'items', 0, 2, once),
      updateText: () => db.updateText('a', 'body', 'hello there', once),
      mark: () => db.mark('a', 'body', 0, 2, 'bold', true, once),
      unmark: () => db.unmark('a', 'body', 0, 2, 'bold', once),
      applyDelta: () => db.applyDelta('a', 'body', [{ retain: 5 }, { insert: '?' }], once),
      treeMove: () => db.treeMove('a', 'outline', 'n2', null, once),
      treeRemove: () => db.treeRemove('a', 'outline', 'n1', once),
      applyPatches: () => db.applyPatches('a', [{ action: 'put', field: 'n', value: 5 }], once),
      compact: () => db.compact('a', once),
      delete: () => db.delete('a', once),
      'collection.insert': () => db.Note.insert({ code: 'k2', n: 0 }, once),
      'collection.upsert': () => db.Note.upsert({ code: 'k1', n: 1 }, once),
      'collection.insertIfAbsent': () => db.Note.insertIfAbsent({ code: 'k3', n: 0 }, once),
      'collection.bulkInsert': () => db.Note.bulkInsert([{ code: 'k4', n: 0 }], once),
      'collection.remove': () => db.Note.remove(once),
      'cursor.update': () => db.Note.select({}).update({ n: 2 }, once),
      'cursor.delete': () => db.Note.select({}).delete(once),
      'document.save': () => {
        note.n = 3;
        return note.save(once);
      },
      'mql.updateOne': () => db.Note.updateOne({ sid: 'k1' }, { $set: { n: 4 } }, once),
      'mql.insertMany': () => db.Note.insertMany([{ code: 'k5', n: 0 }], once),
      'mql.deleteMany': () => db.Note.deleteMany({}, once),
    };
    for (const name of Object.keys(calls)) {
      refuse(1);
      await assert.rejects(calls[name](), { code: 'ALX_ERR_WRITE_CONFLICT', reason: 'retries', attempts: 1 }, name);
      assert.strictEqual(tried(), 1, `${name}: tried once`);
    }
    // Nothing of them landed, and the same calls without a bound of their own go through at the second try.
    assert.deepStrictEqual(await db.get('a'), {
      n: 0,
      gone: 1,
      tags: ['x'],
      body: 'hello',
      items: [1, 2, 3],
      outline: [{ id: 'n1', children: [] }],
    });
    refuse(1);
    await db.splice('a', 'body', 5, 0, '!');
    assert.strictEqual(tried(), 2);
    assert.strictEqual((await db.get('a')).body, 'hello!');
  });

  it('should tell what a transaction did once, however often a conflict made it run again', async (t) => {
    const { engine, refuse, tried } = conflicting(medium());
    const db = await createDatabase({
      engine,
      path: `recount-${++n}`,
      logger: false,
      writers: { retries: 3 },
      schema: { entities: { Task: {} } },
    });
    t.after(() => db.close());
    refuse(2);
    const bulk = await db.Task.bulkInsert([{ title: 'a' }, { title: 'b' }]);
    assert.strictEqual(tried(), 3, 'the transaction ran three times');
    assert.deepStrictEqual([bulk.success.length, bulk.error.length], [2, 0], 'the verdicts of the try that landed');
    refuse(1);
    const one = await db.Task.updateOne({ sid: bulk.success[0] }, { $set: { done: true } });
    assert.deepStrictEqual([one.matchedCount, one.modifiedCount], [1, 1]);
    refuse(1);
    const all = await db.Task.updateMany({}, { $set: { seen: true } });
    assert.deepStrictEqual([all.matchedCount, all.modifiedCount], [2, 2]);
    refuse(1);
    const inserted = await db.Task.insertMany([{ title: 'c' }, { title: 'd' }]);
    assert.strictEqual(inserted.insertedCount, 2);
    assert.strictEqual(Object.keys(inserted.insertedIds).length, 2);
    refuse(1);
    const removed = await db.Task.deleteMany({ title: { $in: ['c', 'd'] } });
    assert.strictEqual(removed.deletedCount, 2);
    assert.strictEqual(await db.Task.countDocuments({}), 2);
  });
};

module.exports = { runManyWriterTests };
