'use strict';

// Several instances over one database (@alexify/syncom/shared): one leads, the
// others follow and write through it; the leader gone, a follower takes its
// place with the same node and every live thing is made again. Over the
// memory engine with a fake Web Locks and an in-process port, over the
// IndexedDB engine with a fake BroadcastChannel; the heartbeat election on
// its own.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const syncom = require('../src/all/all.js');
const { idbEngine } = require('../src/idb/idb.js');
const {
  openShared,
  Shared,
  SharedDocument,
  MUTATORS,
  TX_WRITERS,
  COLLECTION_WRITERS,
  PROCEDURES,
} = require('../src/shared/shared.js');
const { COLLECTION_WRITERS: WRITERS_OF_COLLECTION } = require('../src/collection.js');
const { attachments } = require('../src/attachments/attachments.js');
const { local } = require('../src/local/local.js');
const { elect } = require('../src/shared/election.js');
const { describe: describeError, revive, answerOf, unwrap, isChannel } = require('../src/shared/channel.js');
const { createSharedChannel } = require('../src/wrpc/wrpc.js');
const { SyncomError, ArgumentError, DataError } = require('../src/errors.js');
const { createState } = require('../src/state/state.js');
const { createFakeLocks } = require('./utils/fake-locks.js');
const { createLeaderPort, createBroadcastChannels } = require('./utils/fake-port.js');
const { waitUntil } = require('./utils/mesh.js');
const { createPresignStore } = require('./utils/presign-store.js');
const { blobsEngine } = require('../src/blobs/blobs.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const schema = { entities: { Task: {} } };
// Resolves once the election leads (at once where it does already).
const led = (election) =>
  new Promise((resolve) => {
    if (election.leader) return void resolve();
    const off = election.onLead(() => {
      off();
      resolve();
    });
  });

// One "browser profile": an engine, its locks, the port the leader serves on; `open(name)` is a tab.
const profile = (
  t,
  { engine = syncom.memoryEngine(), path = 'shared', createDatabase = syncom.createDatabase, defer = 0 } = {},
) => {
  const locks = createFakeLocks();
  const port = createLeaderPort();
  const tabs = new Set();
  const open = async (options = {}) => {
    const shared = await openShared({
      createDatabase,
      engine,
      path,
      logger: false,
      defer,
      schema,
      channel: port.dial,
      election: { locks },
      grace: 20,
      failover: 3000,
      ...options,
    });
    // What the application wires: the leader mounts its writers on the port; a leader that goes unmounts.
    const mount = () => port.mount(shared.serve());
    if (shared.leader) mount();
    shared.on('leader', mount);
    tabs.add(shared);
    t.after(() => shared.close().catch(() => {}));
    return shared;
  };
  const closeTab = async (shared) => {
    tabs.delete(shared);
    if (shared.leader) port.mount(null);
    await shared.close();
  };
  return { engine, locks, port, open, closeTab };
};

describe('Shared database', () => {
  it('should run the heartbeat election: a claim, a lead, a bye; two leaders settle by token; the options are checked', async () => {
    const Channel = createBroadcastChannels();
    const name = 'syncom:leader:beat';
    const a = elect({ name, channel: new Channel(name), heartbeat: 10, misses: 2, token: 'a' });
    assert.strictEqual(a.mode, 'heartbeat');
    await led(a);
    assert.strictEqual(a.leader, true);
    const b = elect({ name, channel: new Channel(name), heartbeat: 10, misses: 2, token: 'b' });
    await sleep(80);
    assert.strictEqual(b.leader, false, 'a leader beats: B waits');
    // A says bye: B claims at the next beat.
    a.release();
    await led(b);
    assert.strictEqual(b.leader, true);
    // Two leaders at once (a partition healed): the smaller token stays, the other yields.
    // A candidate hears B leading and never leads while B does.
    const c = elect({ name, channel: new Channel(name), heartbeat: 10, misses: 2, token: 'a2' });
    await sleep(60);
    assert.strictEqual(c.leader, false);
    b.release();
    c.release();
    const d = elect({ name, channel: new Channel(name), heartbeat: 10, misses: 2, token: 'd' });
    const e = elect({ name, channel: new Channel(name), heartbeat: 10, misses: 2, token: 'e' });
    await Promise.race([led(d), led(e)]);
    // Two that claimed together settle within a beat or two: waited for, never timed.
    await waitUntil(() => d.leader !== e.leader, { timeout: 3000 });
    assert.strictEqual(d.leader && e.leader, false, 'one leader');
    assert.strictEqual(d.leader || e.leader, true);
    d.release();
    e.release();
    assert.throws(() => elect({}), { name: 'ArgumentError', message: /name/ });
    assert.throws(() => elect({ name, heartbeat: 0 }), { name: 'ArgumentError', message: /heartbeat/ });
    assert.throws(() => elect({ name, misses: 0 }), { name: 'ArgumentError', message: /misses/ });
    assert.throws(() => elect({ name, follower: 1 }), { name: 'ArgumentError', message: /follower/ });
    // Web Locks: released before it is granted, never leads.
    const locks = createFakeLocks();
    const first = elect({ name: 'l', locks });
    await led(first);
    const second = elect({ name: 'l', locks });
    second.release();
    first.release();
    await sleep(10);
    assert.strictEqual(second.leader, false);
    assert.strictEqual(locks.held('l'), false);
    // A follower never leads, whatever it asks.
    const never = elect({ name: 'l', follower: true, locks });
    assert.strictEqual(never.mode, 'follower');
    never.request();
    await sleep(10);
    assert.strictEqual(never.leader, false);
    assert.strictEqual(locks.held('l'), false);
    never.release();
  });

  it('should re-arm the heartbeat election: a leader that yielded claims again when the other says bye; a stolen lock is a loss', async (t) => {
    // The beats are the mock's, so nobody is quiet for longer than the test says: on the wall's clock a loop held up
    // past `misses` beats (a loaded CI) let A lead again — as it should — before the test had looked at its loss.
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    // What was posted is heard: the channel delivers on a microtask.
    const heard = () => new Promise((resolve) => setImmediate(resolve));
    const beats = async (count) => {
      for (let i = 0; i < count; i++) {
        t.mock.timers.tick(10);
        await heard();
      }
    };
    const Channel = createBroadcastChannels();
    const name = 'syncom:leader:rearm';
    const a = elect({ name, channel: new Channel(name), heartbeat: 10, misses: 2, token: 'b' });
    const leads = [];
    const losses = [];
    a.onLead(() => leads.push(Date.now()));
    a.onLost(() => losses.push(Date.now()));
    await beats(1);
    assert.deepStrictEqual([a.leader, leads.length], [true, 1]);
    // A smaller token leads too (a partition healed): A yields — once, told once, however long the other beats.
    const rival = new Channel(name);
    const say = async (kind) => {
      rival.postMessage({ syncom: name, t: kind, token: 'a' });
      await heard();
    };
    await say('lead');
    assert.deepStrictEqual([a.leader, losses.length], [false, 1]);
    for (let i = 0; i < 5; i++) {
      await beats(1);
      await say('lead');
    }
    assert.deepStrictEqual([a.leader, leads.length, losses.length], [false, 1, 1]);
    // The rival says bye: A claims again at the next beat, not after `misses` of them — the election is not one shot.
    await say('bye');
    await beats(1);
    assert.deepStrictEqual([a.leader, leads.length], [true, 2]);
    // yield() steps aside and claims nothing until request(); then it leads once nobody beats.
    a.yield();
    assert.strictEqual(a.leader, false);
    await beats(6);
    assert.strictEqual(a.leader, false, 'suspended: no claim');
    a.request();
    await beats(1);
    assert.strictEqual(a.leader, false, 'a beat of quiet is not `misses` of them');
    await beats(1);
    assert.deepStrictEqual([a.leader, leads.length], [true, 3]);
    a.release();
    rival.close();
    t.mock.timers.reset();
    // Web Locks: yield() lets the lock go to the next in line, request() asks again; a lock stolen is a loss.
    const locks = createFakeLocks();
    const first = elect({ name: 'w', locks, token: 'first' });
    const second = elect({ name: 'w', locks, token: 'second' });
    await led(first);
    assert.strictEqual(second.leader, false);
    let granted = 0;
    first.onLead(() => granted++);
    first.yield();
    await led(second);
    assert.strictEqual(first.leader, false);
    first.request();
    await sleep(10);
    assert.strictEqual(first.leader, false, 'queued behind the holder');
    second.release();
    await waitUntil(() => first.leader);
    assert.strictEqual(granted, 1);
    const lost = [];
    first.onLost(() => lost.push(1));
    await locks.request('w', { mode: 'exclusive', steal: true }, async () => 'stolen');
    await waitUntil(() => lost.length === 1);
    assert.strictEqual(first.leader, false);
    first.release();
    // A yield before the grant lets the lock go the moment it comes.
    const holder = elect({ name: 'y', locks });
    await led(holder);
    const early = elect({ name: 'y', locks });
    early.yield();
    holder.release();
    await sleep(10);
    assert.strictEqual(early.leader, false);
    assert.strictEqual(locks.held('y'), false);
    early.release();
  });

  it('should hear the first grant: onLead attached right after elect() fires once, under locks granted at once and alone', async () => {
    // Node's navigator.locks and the fake grant a free lock inside request(): elect() asks a microtask later, so a
    // listener attached in the same tick hears the first grant and `leader` is false until then.
    const elections = [
      ['navigator.locks', { locks: globalThis.navigator?.locks ?? null }],
      ['fake locks', { locks: createFakeLocks() }],
      ['alone', {}],
    ];
    for (let i = 0; i < elections.length; i++) {
      const [label, options] = elections[i];
      if (label === 'navigator.locks' && options.locks === null) continue;
      const election = elect({ name: `syncom:leader:first:${i}`, ...options });
      assert.strictEqual(election.leader, false, `${label}: not yet granted when elect() returns`);
      let heard = 0;
      election.onLead(() => heard++);
      await sleep(10);
      assert.strictEqual(election.leader, true, `${label}: it leads`);
      assert.strictEqual(heard, 1, `${label}: the first grant heard once`);
      // The documented pattern — onLead, then `leader` checked — runs the work once, attached late or not.
      let ran = 0;
      const lead = () => ran++;
      election.onLead(lead);
      if (election.leader) lead();
      assert.strictEqual(ran, 1, `${label}: attached late, the work runs once`);
      election.release();
    }
    // Released in the same tick, it never asks: nothing held, nothing heard.
    const locks = createFakeLocks();
    const gone = elect({ name: 'g', locks });
    let heard = 0;
    gone.onLead(() => heard++);
    gone.release();
    await sleep(10);
    assert.strictEqual(heard, 0);
    assert.strictEqual(locks.held('g'), false);
  });

  it('should send the first path set of app state on a follower through the recorded transaction and make the record', async (t2) => {
    const { open } = profile(t2);
    const a = await open();
    const b = await open();
    assert.strictEqual(b.leader, false);
    // The first write of a state is a path's alone (`update` with the core's CREATE): a symbol crosses no wire, so
    // the recorded batch carries it by name and the leader makes the record with a field set.
    const ui = createState(b, 'ui');
    assert.strictEqual(await ui.set('theme', 'dark'), 'dark');
    await waitUntil(async () => (await b.get('state.ui'))?.theme === 'dark');
    assert.deepStrictEqual(await createState(a, 'ui').get(), { theme: 'dark' });
    await ui.set('lang', 'uk');
    await waitUntil(async () => (await ui.get('lang')) === 'uk');
    assert.deepStrictEqual(await ui.get(), { theme: 'dark', lang: 'uk' });
    // Only the core's own symbol is carried: an option a follower names by that key on its own is not a create.
    await assert.rejects(
      () => b.transact(async (tx) => tx.update('state.other', { a: 1 }, { 'syncom.create': true })),
      { code: 'ALX_ERR_NOT_FOUND' },
    );
  });

  it('should let the first of two instances over one engine lead and the second follow and write through it; both read what lands; the leader’s alone', async (t2) => {
    const { open, port, locks } = profile(t2);
    const a = await open();
    const b = await open();
    assert.strictEqual(a.leader, true);
    assert.strictEqual(a.mode, 'locks');
    assert.strictEqual(b.leader, false);
    assert.strictEqual(b.db.readOnly, true, 'a follower is a read-only database over the same engine');
    assert.strictEqual(a.nodeId, b.nodeId, 'one directory, one node');
    // A write made on the follower lands through the leader and is read on both.
    const id = await b.insert({ $type: 'Task', title: 'through the leader' });
    assert.deepStrictEqual(await a.get(id), { $type: 'Task', title: 'through the leader' });
    await waitUntil(async () => (await b.get(id)) !== null);
    assert.deepStrictEqual(await b.get(id), { $type: 'Task', title: 'through the leader' });
    assert.ok(port.calls.includes('insert'));
    await b.update(id, { done: true });
    await waitUntil(async () => (await b.get(id))?.done === true);
    assert.strictEqual((await a.get(id)).done, true);
    // The leader's own write reaches the follower through the engine's change stream.
    const own = await a.insert({ $type: 'Task', title: 'the leader’s' });
    await waitUntil(() => b.hasRecord(own));
    assert.strictEqual((await b.collection('Task').select({}).fetch()).length, 2);
    assert.strictEqual(await b.db.Task.count({ done: true }), 1);
    assert.throws(() => b.collection('Nope'), { name: 'ArgumentError' });
    // A recorded transaction: the writers noted here, run as one transaction there; insert refused.
    const inTx = await b.transact(async (tx) => {
      assert.deepStrictEqual((await tx.get(id)).title, 'through the leader');
      await tx.update(id, { n: 1 });
      await tx.inc(id, 'hits', 2);
      await assert.rejects(() => tx.insert({ $type: 'Task' }), { name: 'ArgumentError', message: /insert/ });
      return 'done';
    });
    assert.strictEqual(inTx, 'done');
    await waitUntil(async () => (await b.get(id))?.hits === 2);
    assert.deepStrictEqual(await a.get(id).then(({ n, hits }) => ({ n, hits })), { n: 1, hits: 2 });
    // A refusal round-trips as it was thrown: a SyncomError with its code, a TypeError with its data code.
    await assert.rejects(
      () => b.update('missing', { a: 1 }),
      (error) => {
        assert.strictEqual(error.name, 'SyncomError');
        assert.strictEqual(error.code, 'ALX_ERR_NOT_FOUND');
        assert.ok(error instanceof SyncomError);
        return true;
      },
    );
    await assert.rejects(() => b.set('bad id!', { a: 1 }), { name: 'DataError', code: 'ALX_ERR_INVALID_SID' });
    await assert.rejects(
      () => b.transact(async (tx) => tx.update(id, 7)),
      (error) => error.name === 'TypeError' || error.code !== undefined,
    );
    // What is the leader's: sync, serve.
    assert.throws(() => b.sync, { code: 'ALX_ERR_NOT_LEADER' });
    assert.throws(() => b.serve(), { code: 'ALX_ERR_NOT_LEADER' });
    assert.ok(a.sync, 'the leader replicates');
    assert.deepStrictEqual(Object.keys(a.serve()).sort(), [...PROCEDURES].sort());
    assert.deepStrictEqual(
      [...PROCEDURES].sort(),
      [...MUTATORS, 'transact', 'collection', 'local', 'fetchBlob', 'attachment'].sort(),
    );
    // A follower's live document hears the leader's writes (a follower raises no transaction event: no observe).
    const doc = b.document(id);
    const updates = [];
    doc.on('update', (data) => updates.push(data?.title));
    await a.update(id, { title: 'renamed' });
    await waitUntil(() => updates.length >= 1);
    assert.strictEqual(updates.at(-1), 'renamed');
    assert.strictEqual(typeof b.observe, 'undefined');
    assert.strictEqual((await doc.data()).title, 'renamed');
    assert.strictEqual(doc.sid, id);
    assert.strictEqual(doc.document?.constructor?.name, 'Document');
    doc.close();
    assert.strictEqual(locks.held(`syncom:leader:shared`), true);
    await assert.rejects(() => b.waitForLeadership({ signal: AbortSignal.abort() }), { name: 'AbortError' });
  });

  it('should let a follower take the lock when the leader closes and lead with the same node id and vector; live things are made again once; a write in flight is tried again', async (t2) => {
    const { open, closeTab, port } = profile(t2, { path: 'failover' });
    const a = await open();
    const b = await open();
    const c = await open();
    const first = await a.insert({ $type: 'Task', title: 'before' });
    await waitUntil(() => b.hasRecord(first) && c.hasRecord(first));
    const nodeId = a.nodeId;
    const vector = { ...a.db.vector };
    // A live document and a live function on B, made again after the failover.
    const doc = b.document(first);
    const seen = [];
    doc.on('update', (data, delta) => seen.push([data?.title, delta]));
    let made = 0;
    const stopLive = b.live((db) => {
      made++;
      assert.ok(db);
      return () => {};
    });
    const events = [];
    b.on('leader', (event) => events.push(['leader', event.generation]));
    b.on('rebind', (event) => events.push(['rebind', event.generation]));
    c.on('leader', (event) => events.push(['c-leader', event.generation]));
    const leadership = b.waitForLeadership();
    // A goes. C writes while no leader answers: the write waits for one.
    await closeTab(a);
    const pending = c.set('late', { $type: 'Task', title: 'while the leader changed' });
    await leadership;
    assert.strictEqual(b.leader, true);
    assert.strictEqual(b.generation, 1);
    assert.strictEqual(b.nodeId, nodeId, 'the same node');
    assert.deepStrictEqual(b.db.vector, vector, 'the same log');
    assert.strictEqual(b.db.readOnly, false);
    await pending;
    assert.deepStrictEqual(await b.get('late'), { $type: 'Task', title: 'while the leader changed' });
    await waitUntil(async () => (await c.get('late')) !== null);
    assert.strictEqual(made, 2, 'the live function ran again over the new instance');
    await waitUntil(() => seen.some(([, delta]) => delta === null));
    assert.deepStrictEqual(seen.filter(([, delta]) => delta === null).length, 1, 're-read once');
    assert.strictEqual(seen.at(-1)[0], 'before');
    assert.deepStrictEqual(
      events.filter(([kind]) => kind !== 'c-leader'),
      [
        ['rebind', 1],
        ['leader', 1],
      ],
    );
    assert.strictEqual(c.leader, false, 'C still follows — the new leader');
    // The new leader writes on its own; the follower hears it.
    const second = await b.insert({ $type: 'Task', title: 'after' });
    await waitUntil(() => c.hasRecord(second));
    const viaC = await c.update(second, { done: true });
    assert.ok(viaC === undefined || viaC === null || typeof viaC === 'object');
    await waitUntil(async () => (await c.get(second))?.done === true);
    stopLive();
    doc.close();
    // The port unmounted for good: a follower's write past `failover` is ALX_ERR_LEADER_LOST.
    port.mount(null);
    const d = await open({ failover: 150 });
    assert.strictEqual(d.leader, false);
    await assert.rejects(() => d.set('never', { $type: 'Task' }), { code: 'ALX_ERR_LEADER_LOST' });
  });

  it('should apply once a forwarded write whose answer was lost: the leader answers the retry from what it kept, in flight or done', async (t2) => {
    // Under the default `defer`: the leader's landing is deferred, the follower hears it through the change stream.
    const { open, port } = profile(t2, { path: 'once', defer: undefined });
    const a = await open();
    // A channel that loses the answer of one call after the leader applied it, and of another while it still runs.
    let dropped = 0;
    let inFlight = 0;
    const seen = [];
    const flaky = async (info) => {
      const channel = await port.dial(info);
      return {
        call: async (method, payload) => {
          seen.push([method, payload.id, payload.retry]);
          if (method === 'inc' && payload.args[1] === 'hits' && dropped === 0) {
            dropped++;
            await channel.call(method, payload);
            throw Object.assign(new Error('socket closed before the answer'), { code: 'ECONNRESET' });
          }
          if (method === 'inc' && payload.args[1] === 'edits' && inFlight === 0) {
            inFlight++;
            channel.call(method, payload).catch(() => {});
            throw Object.assign(new Error('socket closed while the call ran'), { code: 'ECONNRESET' });
          }
          return channel.call(method, payload);
        },
        close: () => channel.close?.(),
      };
    };
    const b = await open({ channel: flaky });
    const id = await a.insert({ $type: 'Task' });
    await waitUntil(() => b.hasRecord(id));
    await b.inc(id, 'hits', 1);
    await b.inc(id, 'edits', 1);
    assert.deepStrictEqual(await a.get(id), { $type: 'Task', hits: 1, edits: 1 }, 'applied once each');
    await waitUntil(async () => (await b.get(id))?.edits === 1);
    // The wire: every call named `<token>:<n>`, the retry flagged, the id the same.
    const incs = seen.filter(([method]) => method === 'inc');
    assert.strictEqual(incs.length, 4);
    assert.strictEqual(incs[0][1], incs[1][1]);
    assert.notStrictEqual(incs[1][1], incs[2][1]);
    assert.strictEqual(incs[2][1], incs[3][1]);
    assert.deepStrictEqual(
      incs.map(([, , retry]) => retry),
      [false, true, false, true],
    );
    assert.ok(incs[0][1].startsWith(`${b.token}:`));
    // The leader's answers are kept: the same call asked again is the same answer, never a second write.
    const served = a.serve();
    const first = await served.insert.handler({}, { id: 'probe:1', args: [{ $type: 'Task', title: 'kept' }] });
    const again = await served.insert.handler(
      {},
      { id: 'probe:1', args: [{ $type: 'Task', title: 'kept' }], retry: true },
    );
    assert.deepStrictEqual(again, first);
    assert.strictEqual(await a.db.Task.count({ title: 'kept' }), 1);
    // A call that is none; a retry this leader never saw.
    assert.strictEqual((await served.set.handler({}, ['x', {}])).error.name, 'ArgumentError');
    assert.strictEqual((await served.set.handler({}, { id: 'nocolon', args: [] })).error.name, 'ArgumentError');
    const unknown = await served.set.handler({}, { id: 'probe:2', args: ['x', {}], retry: true });
    assert.strictEqual(unknown.error.code, 'ALX_ERR_CALL_UNKNOWN');
    assert.strictEqual(unknown.error.fields.id, 'probe:2');
    assert.strictEqual(await a.has('x'), false, 'never run');
  });

  it('should answer a retry a new leader never saw with LEADER_LOST and maybeApplied; a dial that reached nobody is tried again freely; NOT_LEADER answers do not mark a call sent', async (t2) => {
    const { open, closeTab, port } = profile(t2, { path: 'unknown' });
    const a = await open();
    const c = await open();
    // B's channel loses the answer of its first inc — and the leader goes before the retry: C leads, never saw it.
    let lost = false;
    const flaky = async (info) => {
      const channel = await port.dial(info);
      return {
        call: async (method, payload) => {
          const answer = await channel.call(method, payload);
          if (method === 'inc' && !lost) {
            lost = true;
            await closeTab(a);
            throw Object.assign(new Error('socket closed before the answer'), { code: 'ECONNRESET' });
          }
          return answer;
        },
        close: () => channel.close?.(),
      };
    };
    const b = await open({ channel: flaky });
    const id = await a.insert({ $type: 'Task' });
    await waitUntil(() => b.hasRecord(id) && c.hasRecord(id));
    await assert.rejects(
      () => b.inc(id, 'hits', 1),
      (error) => {
        assert.strictEqual(error.code, 'ALX_ERR_LEADER_LOST');
        assert.strictEqual(error.maybeApplied, true);
        assert.strictEqual(error.method, 'inc');
        assert.ok(error.id.startsWith(`${b.token}:`));
        assert.strictEqual(error.cause?.code, 'ALX_ERR_CALL_UNKNOWN');
        return true;
      },
    );
    assert.strictEqual(c.leader, true);
    assert.strictEqual((await c.get(id)).hits, 1, 'applied once, by the leader that went');
    // A dial that reached nobody (the port unmounted) sent nothing: the write goes once a leader mounts, as new.
    port.mount(null);
    const pending = b.set('later', { $type: 'Task', title: 'after the gap' });
    await sleep(120);
    port.mount(c.serve());
    await pending;
    assert.deepStrictEqual(await c.get('later'), { $type: 'Task', title: 'after the gap' });
    // An instance that follows answers ALX_ERR_NOT_LEADER: the call is tried again and lands as new once a leader
    // answers.
    const stale = c.serve();
    const d = await open();
    assert.strictEqual(d.leader, false);
    let answered = 0;
    const toFollower = async () => ({
      call: async (method, payload) => {
        answered++;
        if (answered < 3) {
          return { ok: false, error: describeError(new SyncomError('follows', { code: 'ALX_ERR_NOT_LEADER' })) };
        }
        return stale[method].handler({}, JSON.parse(JSON.stringify(payload)));
      },
    });
    const e = await open({ channel: toFollower });
    await e.set('via-not-leader', { $type: 'Task', title: 'landed once' });
    assert.strictEqual(answered, 3);
    assert.deepStrictEqual(await c.get('via-not-leader'), { $type: 'Task', title: 'landed once' });
  });

  it('should land a follower’s collection writes through the leader: insert answers the id, a bulk its verdicts revived, modify() and a write by query are the leader’s', async (t2) => {
    assert.deepStrictEqual([...COLLECTION_WRITERS], [...WRITERS_OF_COLLECTION], 'one list, kept in step');
    const { open } = profile(t2, { path: 'collections' });
    const a = await open({ schema: { entities: { Task: { unique: ['slug'] } } } });
    const b = await open({ schema: { entities: { Task: { unique: ['slug'] } } } });
    const tasks = b.collection('Task');
    assert.strictEqual(tasks.name, 'Task');
    assert.strictEqual(tasks.collection, b.db.Task, 'the current instance’s collection behind it');
    // The same calls, the same answers, on either role: an id, not a Document.
    const id = await tasks.insert({ title: 'from the follower', slug: 'one' });
    assert.strictEqual(typeof id, 'string');
    const own = await a.collection('Task').insert({ title: 'from the leader', slug: 'two' });
    assert.strictEqual(typeof own, 'string');
    assert.deepStrictEqual(await a.get(id), { $type: 'Task', title: 'from the follower', slug: 'one' });
    await waitUntil(() => b.hasRecord(id) && b.hasRecord(own));
    assert.strictEqual(await tasks.count({}), 2);
    assert.strictEqual((await tasks.get(id)).title, 'from the follower');
    assert.strictEqual((await tasks.findBySids([id, own])).size, 2);
    assert.deepStrictEqual(await tasks.distinct('slug'), ['one', 'two']);
    await tasks.update(id, { done: true });
    await tasks.unset(id, ['done']);
    await tasks.set(id, { title: 'set whole', slug: 'one' });
    assert.deepStrictEqual(await a.get(id), { $type: 'Task', title: 'set whole', slug: 'one' });
    const up = await tasks.upsert({ sid: 'fixed', title: 'upserted', slug: 'three' });
    assert.strictEqual(up, 'fixed');
    assert.strictEqual(await tasks.insertIfAbsent({ sid: 'fixed', title: 'again', slug: 'x' }), 'fixed');
    assert.strictEqual((await a.get('fixed')).title, 'upserted');
    // A bulk: one transaction on the leader, the verdicts back with the errors made again (a unique key taken).
    const bulk = await tasks.bulkInsert([{ title: 'ok', slug: 'four' }, { title: 'dup', slug: 'one' }, 7]);
    assert.strictEqual(bulk.success.length, 1);
    assert.strictEqual(bulk.error.length, 2);
    assert.strictEqual(bulk.error[0].index, 1);
    assert.strictEqual(bulk.error[0].error.code, 'ALX_ERR_VALIDATION_FAILED');
    assert.ok(bulk.error[0].error instanceof SyncomError);
    assert.strictEqual(bulk.error[1].error.name, 'ArgumentError');
    const removed = await tasks.bulkRemove([bulk.success[0], 'absent']);
    assert.deepStrictEqual(removed.success, [bulk.success[0]]);
    assert.strictEqual(removed.error[0].error.code, 'ALX_ERR_NOT_FOUND');
    await tasks.delete('fixed');
    assert.strictEqual(await a.has('fixed'), false);
    // The same shape from the leader's facade.
    const leaderBulk = await a.collection('Task').bulkUpsert([
      { sid: 'l1', slug: 'five' },
      { sid: 'l2', slug: 'one' },
    ]);
    assert.deepStrictEqual(leaderBulk.success, ['l1']);
    assert.strictEqual(leaderBulk.error[0].error.code, 'ALX_ERR_VALIDATION_FAILED');
    // A refusal crosses with its code; a collection or a writer that is not there is a TypeError.
    await assert.rejects(() => tasks.update('nope', { a: 1 }), { code: 'ALX_ERR_NOT_FOUND' });
    await assert.rejects(() => tasks.update(id, { $type: 'Other' }), { name: 'ArgumentError' });
    assert.throws(() => b.collection('Nope'), { name: 'ArgumentError' });
    const served = a.serve();
    const bad = await served.collection.handler({}, { id: 'p:1', args: ['Task', 'modify', [id, () => {}]] });
    assert.strictEqual(bad.error.name, 'ArgumentError');
    assert.strictEqual(
      (await served.collection.handler({}, { id: 'p:2', args: ['Nope', 'insert', [{}]] })).error.name,
      'ArgumentError',
    );
    // modify() and a write by query are the leader's: ALX_ERR_NOT_LEADER with the hint on a follower, the collection's
    // on the leader.
    await assert.rejects(
      () => tasks.modify(id, (data) => ({ ...data, n: 1 })),
      (error) => {
        assert.strictEqual(error.code, 'ALX_ERR_NOT_LEADER');
        assert.match(error.hint, /update\(\)/);
        return true;
      },
    );
    await assert.rejects(() => tasks.remove(), { code: 'ALX_ERR_NOT_LEADER' });
    await a.collection('Task').modify(id, (data) => ({ ...data, n: 1 }));
    assert.strictEqual((await a.get(id)).n, 1);
    assert.deepStrictEqual(await a.collection('Task').remove(), { removed: await a.db.Task.count({}).then(() => 3) });
    assert.strictEqual(await a.db.Task.count({}), 0);
  });

  it('should store a follower’s stream into the shared store itself, in pieces, and send the leader the register alone; stream() reads it and fetches through the leader', async (t2) => {
    const engine = syncom.memoryEngine();
    const plugins = [attachments()];
    const { open, port } = profile(t2, { engine, path: 'streams' });
    const a = await open({ plugins });
    // What crosses the follower's channel: every call, by its size as JSON.
    const crossed = [];
    const measured = async (info) => {
      const channel = await port.dial(info);
      return {
        call: (method, payload) => {
          crossed.push([method, JSON.stringify(payload).length]);
          return channel.call(method, payload);
        },
        close: () => channel.close?.(),
      };
    };
    const b = await open({ plugins, channel: measured });
    assert.strictEqual(b.leader, false);
    const id = await a.insert({ $type: 'Task', title: 'with a film' });
    await waitUntil(() => b.hasRecord(id));
    const bytes = new Uint8Array(3 * 1024 * 1024 + 5).map((unused, index) => (index * 7) % 251);
    const told = [];
    const entry = await b.attachments.put(id, 'film.bin', new Blob([bytes]), {
      type: 'video/mp4',
      onProgress: (progress) => told.push(progress),
    });
    assert.deepStrictEqual({ type: entry.type, length: entry.length }, { type: 'video/mp4', length: bytes.length });
    assert.deepStrictEqual(told.at(-1), { bytes: bytes.length, size: bytes.length });
    assert.deepStrictEqual(
      crossed.map(([method]) => method),
      ['update'],
      'one call: the register',
    );
    assert.ok(crossed[0][1] < 1024, `${crossed[0][1]} bytes over the channel for three mebibytes`);
    // The leader reads what the follower stored; the follower reads it as a stream, whole and by a range.
    assert.deepStrictEqual((await a.get(id))._attachments, { 'film.bin': entry });
    const whole = async (reading) => {
      const parts = [];
      for await (const chunk of reading.bytes) parts.push(Buffer.from(chunk));
      return Buffer.concat(parts);
    };
    assert.ok((await whole(await a.attachments.stream(id, 'film.bin'))).equals(Buffer.from(bytes)));
    await waitUntil(async () => (await b.get(id))?._attachments !== undefined);
    assert.ok((await whole(await b.attachments.stream(id, 'film.bin'))).equals(Buffer.from(bytes)));
    const part = await b.attachments.stream(id, 'film.bin', { start: 1024 * 1024, end: 1024 * 1024 + 4 });
    assert.deepStrictEqual([...(await whole(part))], [...bytes.subarray(1024 * 1024, 1024 * 1024 + 4)]);
    assert.strictEqual(await b.attachments.stream(id, 'no-such.bin'), null);
    // A register whose bytes are nowhere: the follower asks the leader to fetch them into the shared store — the
    // bytes do not come back over the channel — and reads them there.
    const digest = 'c'.repeat(64);
    await a.transact(async (tx) => tx.update(id, { '_attachments/elsewhere': { digest, type: 'x', length: 2 } }));
    await waitUntil(async () => (await b.get(id))?._attachments?.elsewhere !== undefined);
    await assert.rejects(b.attachments.stream(id, 'elsewhere', { fetch: false }), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
    await assert.rejects(b.attachments.stream(id, 'elsewhere'), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
    const sync = a.db.sync;
    const fetchBlob = sync.fetchBlob;
    const asked = [];
    sync.fetchBlob = async (wanted, named) => {
      asked.push({ digest: wanted, ...named });
      await (await engine.open('streams')).blobs.put(wanted, new Uint8Array([4, 2]));
      return { size: 2, via: 'mem://elsewhere' };
    };
    t2.after(() => {
      sync.fetchBlob = fetchBlob;
    });
    crossed.length = 0;
    assert.deepStrictEqual([...(await whole(await b.attachments.stream(id, 'elsewhere')))], [4, 2]);
    assert.deepStrictEqual(asked, [{ digest, sid: id, name: 'elsewhere' }]);
    assert.deepStrictEqual(
      crossed.map(([method]) => method),
      ['fetchBlob'],
    );
  });

  it('should hand a follower the URL to an attachment that its leader got: signed by the leader’s store, or refused as the leader was', async (t2) => {
    const signing = await createPresignStore(t2);
    const plugins = [attachments()];
    const { open, port } = profile(t2, { engine: blobsEngine(syncom.memoryEngine(), signing.store), path: 'links' });
    const a = await open({ plugins });
    const crossed = [];
    const watched = async (info) => {
      const channel = await port.dial(info);
      return {
        call: (method, payload) => {
          crossed.push([method, payload.args]);
          return channel.call(method, payload);
        },
        close: () => channel.close?.(),
      };
    };
    const b = await open({ plugins, channel: watched });
    assert.strictEqual(b.leader, false);
    const id = await a.insert({ $type: 'Task', title: 'with a photo' });
    const photo = new Uint8Array(300).map((unused, index) => index % 251);
    const entry = await a.attachments.put(id, 'photo.png', photo, { type: 'image/png' });
    await waitUntil(async () => (await b.get(id))?._attachments !== undefined);
    crossed.length = 0;
    const link = await b.attachments.url(id, 'photo.png', { expires: 30 });
    assert.deepStrictEqual(crossed, [['attachment', ['url', id, 'photo.png', { expires: 30 }]]]);
    assert.deepStrictEqual([link.public, Math.abs(link.expires - Date.now() - 30_000) < 5000], [false, true]);
    const response = await fetch(link.url);
    assert.deepStrictEqual([response.status, response.headers.get('content-type')], [200, 'image/png']);
    const digest = crypto
      .createHash('sha256')
      .update(new Uint8Array(await response.arrayBuffer()))
      .digest('hex');
    assert.strictEqual(digest, entry.digest);
    // The leader's own is the same call without the channel.
    crossed.length = 0;
    assert.strictEqual(typeof (await a.attachments.url(id, 'photo.png')).url, 'string');
    assert.deepStrictEqual(crossed, []);
    // The mark that makes an attachment public is a write, the leader's too: forwarded, the register read on both.
    crossed.length = 0;
    assert.strictEqual((await b.attachments.publish(id, 'photo.png')).access, 'public');
    assert.deepStrictEqual(crossed, [['attachment', ['publish', id, 'photo.png']]]);
    assert.strictEqual((await a.get(id))._attachments['photo.png'].access, 'public');
    assert.strictEqual((await b.attachments.unpublish(id, 'photo.png')).access, undefined);
    assert.strictEqual((await a.get(id))._attachments['photo.png'].access, undefined);
    assert.strictEqual((await a.attachments.publish(id, 'photo.png')).access, 'public');
    assert.strictEqual(await b.attachments.publish(id, 'no-such.png'), null);
    // What is public is the leader's rule: a rule of the call is a function, which crosses no channel — refused on a
    // follower before anything is sent, never dropped on the way; the leader's own call takes one.
    crossed.length = 0;
    for (const method of ['url', 'publish']) {
      await assert.rejects(b.attachments[method](id, 'photo.png', { isPublic: () => true }), {
        ...INVALID_ARGUMENT,
        message: /isPublic is the leader’s to decide/,
      });
    }
    assert.deepStrictEqual(crossed, []);
    assert.strictEqual((await a.attachments.url(id, 'photo.png', { isPublic: () => false })).public, false);
    assert.strictEqual((await a.attachments.publish(id, 'photo.png', { isPublic: () => false })).access, 'public');
    // The procedure does those three things of an attachment and nothing else of the plugin.
    const refused = await a.serve().attachment.handler({}, { id: 'p:9', args: ['sweep', id, 'photo.png'] });
    assert.deepStrictEqual([refused.ok, refused.error.code], [false, 'ALX_ERR_INVALID_ARGUMENT']);
    // What the leader answers or refuses is the follower's answer: no such attachment, a time that is none, no signer.
    assert.strictEqual(await b.attachments.url(id, 'no-such.png'), null);
    assert.strictEqual(typeof (await b.attachments.url(id, 'photo.png', null)).url, 'string', 'no options at all');
    await assert.rejects(b.attachments.url(id, 'photo.png', { expires: 0 }), INVALID_ARGUMENT);
    await a.transact(async (tx) =>
      tx.update(id, { '_attachments/elsewhere': { digest: 'd'.repeat(64), type: 'x', length: 2 } }),
    );
    await waitUntil(async () => (await b.get(id))?._attachments?.elsewhere !== undefined);
    await assert.rejects(b.attachments.url(id, 'elsewhere'), {
      code: 'ALX_ERR_BLOB_URL_UNAVAILABLE',
      digest: 'd'.repeat(64),
      asked: 0,
    });
  });

  it('should write the blob of a follower’s attachments.put into the shared store and forward the register; get fetches through the leader; local.set is forwarded', async (t2) => {
    const engine = syncom.memoryEngine();
    const plugins = [attachments(), local];
    const { open } = profile(t2, { engine, path: 'blobs' });
    const a = await open({ plugins });
    const b = await open({ plugins });
    const id = await a.insert({ $type: 'Task', title: 'with a file' });
    await waitUntil(() => b.hasRecord(id));
    // The follower puts: the blob lands in the shared store, the register through the leader.
    const bytes = new TextEncoder().encode('from the follower');
    const entry = await b.attachments.put(id, 'notes.txt', bytes, { type: 'text/plain' });
    assert.strictEqual(entry.type, 'text/plain');
    assert.deepStrictEqual((await a.get(id))._attachments, { 'notes.txt': entry });
    assert.deepStrictEqual([...(await a.attachments.get(id, 'notes.txt')).bytes], [...bytes]);
    await waitUntil(async () => (await b.get(id))?._attachments !== undefined);
    assert.deepStrictEqual([...(await b.attachments.get(id, 'notes.txt')).bytes], [...bytes]);
    assert.strictEqual(await b.attachments.has(id, 'notes.txt'), true);
    assert.deepStrictEqual((await b.attachments.list(id)).length, 1);
    // The leader's put, read on the follower; the follower's remove is a forwarded unset.
    await a.attachments.put(id, 'leader.bin', new Uint8Array([1, 2, 3]));
    await waitUntil(async () => (await b.attachments.list(id)).length === 2);
    await b.attachments.remove(id, 'leader.bin');
    assert.strictEqual(await a.attachments.get(id, 'leader.bin'), null);
    // A register the follower holds whose bytes are nowhere: the leader is asked to fetch (nobody to ask here).
    await a.transact(async (tx) =>
      tx.update(id, { '_attachments/elsewhere': { digest: 'a'.repeat(64), type: 'x', length: 1 } }),
    );
    await waitUntil(async () => (await b.get(id))?._attachments?.elsewhere !== undefined);
    await assert.rejects(() => b.attachments.get(id, 'elsewhere'), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
    await assert.rejects(() => b.attachments.get(id, 'elsewhere', { fetch: false }), {
      code: 'ALX_ERR_BLOB_NOT_FOUND',
    });
    // The fetch goes through the leader: its answer lands in the shared store, the follower reads it.
    const served = a.serve();
    let asked = null;
    const sync = a.db.sync;
    const fetchBlob = sync.fetchBlob;
    sync.fetchBlob = async (digest, named) => {
      asked = { digest, ...named };
      const blobs = (await engine.open('blobs')).blobs;
      await blobs.put(digest, new Uint8Array([9]));
      return { size: 1, via: 'mem://elsewhere' };
    };
    t2.after(() => {
      sync.fetchBlob = fetchBlob;
    });
    const answer = await served.fetchBlob.handler({}, { id: 'p:1', args: ['b'.repeat(64), id, 'elsewhere'] });
    assert.deepStrictEqual(answer, { ok: true, value: { length: 1 } });
    assert.deepStrictEqual(asked, { digest: 'b'.repeat(64), sid: id, name: 'elsewhere' });
    await a.transact(async (tx) =>
      tx.update(id, { '_attachments/elsewhere': { digest: 'b'.repeat(64), type: 'x', length: 1 } }),
    );
    await waitUntil(async () => (await b.get(id))?._attachments?.elsewhere?.digest === 'b'.repeat(64));
    assert.deepStrictEqual([...(await b.attachments.get(id, 'elsewhere')).bytes], [9]);
    // Local documents: reads this instance's, writes the leader's; set(key, fn) is not offered on either role.
    assert.strictEqual(b.local.local, true);
    assert.deepStrictEqual(await b.local.set('theme', { dark: true }), { dark: true });
    assert.deepStrictEqual(await a.db.local.get('theme'), { dark: true });
    assert.deepStrictEqual(await b.local.get('theme'), { dark: true }, 'the same kv namespace');
    await b.local.scoped('Task').set('filter', 'open');
    assert.strictEqual(await a.db.Task.local.get('filter'), 'open');
    assert.strictEqual(await b.local.scoped('Task').get('filter'), 'open');
    assert.deepStrictEqual(await b.local.scoped('Task').list(), ['filter']);
    await b.local.scoped('Task').delete('filter');
    assert.strictEqual(await a.db.Task.local.get('filter'), null);
    await assert.rejects(() => b.local.set('theme', () => 1), { name: 'ArgumentError' });
    await assert.rejects(() => a.local.set('theme', () => 1), { name: 'ArgumentError' });
    assert.throws(() => b.local.scoped('bad/prefix'), { name: 'ArgumentError' });
    await assert.rejects(() => b.local.set('bad/key', 1), { name: 'ArgumentError' });
    assert.strictEqual(
      (await served.local.handler({}, { id: 'p:2', args: ['observe', ['k']] })).error.name,
      'ArgumentError',
    );
    await a.local.delete('theme');
    assert.strictEqual(await b.local.get('theme'), null);
    // Without an engine given, a follower cannot put (nowhere to write the blob); without the plugin,
    // ALX_ERR_PLUGIN_MISSING.
    const bare = await open({ plugins: [] });
    assert.throws(() => bare.attachments, { code: 'ALX_ERR_PLUGIN_MISSING' });
    assert.strictEqual(bare.local.local, true, '/all ships the local plugin');
  });

  it('should yield the lock from an elected instance that cannot open, say PROMOTE_FAILED and lead once the database frees; openShared rejects and releases when the first open fails', async (t2) => {
    // A createDatabase that fails the next open as a writer: a disk on fire, a stale lock past LOCKED_RETRIES.
    let failNext = false;
    let opens = 0;
    const createDatabase = async (options) => {
      if (options.readOnly !== true) {
        opens++;
        if (failNext) {
          failNext = false;
          throw Object.assign(new Error('disk on fire'), { code: 'EIO' });
        }
      }
      return syncom.createDatabase(options);
    };
    const { open, closeTab, locks } = profile(t2, { path: 'promote', createDatabase });
    const a = await open();
    const b = await open();
    const c = await open();
    const errors = [];
    b.on('error', (error) => errors.push(error));
    const cLeads = c.waitForLeadership();
    failNext = true;
    await closeTab(a);
    // B was next in line and could not open: ALX_ERR_PROMOTE_FAILED, the lock yielded — C leads in its place.
    await cLeads;
    assert.strictEqual(c.leader, true);
    assert.strictEqual(b.leader, false);
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].code, 'ALX_ERR_PROMOTE_FAILED');
    assert.strictEqual(errors[0].attempt, 0);
    assert.strictEqual(errors[0].cause?.code, 'EIO');
    assert.strictEqual(errors[0].path, 'promote');
    assert.ok(b.db, 'the follower stands: never null');
    // B's writes go through C meanwhile.
    const id = await b.insert({ $type: 'Task', title: 'through C' });
    assert.deepStrictEqual(await c.get(id), { $type: 'Task', title: 'through C' });
    // C goes: B asked for the lock again after its backoff, is granted it and leads this time.
    const bLeads = b.waitForLeadership();
    await closeTab(c);
    await bLeads;
    assert.strictEqual(b.leader, true);
    assert.strictEqual((await b.get(id)).title, 'through C');
    assert.strictEqual(locks.held('syncom:leader:promote'), true);
    assert.ok(opens >= 3, `the writer opened ${opens} times`);
    // The first open fails: openShared rejects with it, and the election is released — the next instance leads.
    const fresh = createFakeLocks();
    let first = true;
    const failing = async (options) => {
      if (first) {
        first = false;
        throw new Error('no such flavour');
      }
      return syncom.createDatabase(options);
    };
    const engine = syncom.memoryEngine();
    await assert.rejects(
      () => openShared({ createDatabase: failing, engine, path: 'first', logger: false, election: { locks: fresh } }),
      { message: 'no such flavour' },
    );
    assert.strictEqual(fresh.held('syncom:leader:first'), false, 'the lock let go');
    const next = await openShared({
      createDatabase: syncom.createDatabase,
      engine,
      path: 'first',
      logger: false,
      election: { locks: fresh },
    });
    t2.after(() => next.close().catch(() => {}));
    assert.strictEqual(next.leader, true);
  });

  it('should let the first instance on a fresh path in heartbeat mode wait the election out and lead; a second one follows once node.json is there', async (t2) => {
    const Channel = createBroadcastChannels();
    const engine = syncom.memoryEngine();
    const port = createLeaderPort();
    const name = 'syncom:leader:beats';
    const open = async () => {
      const shared = await openShared({
        createDatabase: syncom.createDatabase,
        engine,
        path: 'beats',
        logger: false,
        defer: 0,
        schema,
        channel: port.dial,
        election: { channel: new Channel(name), heartbeat: 10, misses: 2 },
        grace: 5,
        failover: 3000,
      });
      t2.after(() => shared.close().catch(() => {}));
      if (shared.leader) port.mount(shared.serve());
      shared.on('leader', () => port.mount(shared.serve()));
      return shared;
    };
    // Two fresh instances at once: the election settles one leader, the other waits for its identity and follows.
    const [a, b] = await Promise.all([open(), open()]);
    assert.strictEqual(a.mode, 'heartbeat');
    assert.strictEqual(a.leader !== b.leader, true, 'one leader');
    const leader = a.leader ? a : b;
    const follower = a.leader ? b : a;
    assert.strictEqual(follower.db.readOnly, true);
    assert.strictEqual(leader.nodeId, follower.nodeId);
    const id = await follower.insert({ $type: 'Task', title: 'beaten' });
    assert.deepStrictEqual(await leader.get(id), { $type: 'Task', title: 'beaten' });
    // A third, later: follows at once.
    const c = await open();
    assert.strictEqual(c.leader, false);
    // The leader goes with a bye: the next claims and leads.
    const next = follower.waitForLeadership();
    await leader.close();
    await next;
    assert.strictEqual(follower.leader, true);
  });

  it('should close the database in close() before it lets the election go; concurrent follower writes share one dial; a transport’s TypeError and a CLOSED answer are tried again; serve() is session by default', async (t2) => {
    // The leader's close is slow; the next leader is granted the lock only once it is done.
    let closing = null;
    let granted = null;
    const createDatabase = async (options) => {
      const db = await syncom.createDatabase(options);
      if (options.readOnly === true) return db;
      if (closing === null) {
        closing = { done: false };
        const close = db.close.bind(db);
        db.close = async () => {
          await sleep(80);
          await close();
          closing.done = true;
        };
      } else granted = closing.done;
      return db;
    };
    const { open, closeTab, port } = profile(t2, { path: 'order', createDatabase });
    const a = await open();
    assert.strictEqual(a.serve().set.access, 'session');
    assert.strictEqual(a.serve({ access: 'public' }).set.access, 'public');
    const b = await open();
    const leads = b.waitForLeadership();
    await closeTab(a);
    await leads;
    assert.strictEqual(granted, true, 'the lock went to B after A’s database was closed');
    // Concurrent writes of a follower without a channel yet: one dial for all of them.
    let dials = 0;
    const c = await open({
      channel: async (info) => {
        dials++;
        return port.dial(info);
      },
    });
    const writes = [];
    for (let i = 0; i < 5; i++) writes.push(c.set(`c${i}`, { $type: 'Task', n: i }));
    await Promise.all(writes);
    assert.strictEqual(dials, 1);
    assert.strictEqual(await b.db.Task.count({}), 5);
    // A transport whose first call throws a TypeError (a fetch's, the request never sent) is tried again; so is a
    // ALX_ERR_CLOSED answer. A transport that cannot say the request never left makes the retry a `retry` — the leader
    // that saw it answers from what it kept, one that did not ALX_ERR_CALL_UNKNOWN (the test before this one).
    let failures = 0;
    const flaky = async (info) => {
      const channel = await port.dial(info);
      return {
        call: async (method, args) => {
          if (failures === 0) {
            failures++;
            throw Object.assign(new TypeError('fetch failed'), { sent: false });
          }
          if (failures === 1) {
            failures++;
            return {
              ok: false,
              error: describeError(new SyncomError('closing', { code: 'ALX_ERR_CLOSED', path: 'order' })),
            };
          }
          return channel.call(method, args);
        },
        close: () => channel.close?.(),
      };
    };
    const d = await open({ channel: flaky });
    await d.set('flaky', { $type: 'Task', title: 'landed' });
    assert.strictEqual(failures, 2);
    assert.deepStrictEqual(await b.get('flaky'), { $type: 'Task', title: 'landed' });
  });

  it('should reject the leadership waiters on closing and refuse what follows; the options are checked', async (t2) => {
    const { open } = profile(t2, { path: 'closing' });
    const a = await open();
    const b = await open();
    const waiting = b.waitForLeadership();
    await b.close();
    await assert.rejects(waiting, { code: 'ALX_ERR_CLOSED' });
    assert.throws(() => b.db, { code: 'ALX_ERR_CLOSED' });
    await assert.rejects(() => b.set('x', {}), { code: 'ALX_ERR_CLOSED' });
    await b.close();
    await a.close();
    assert.throws(() => new Shared(null), { name: 'ArgumentError' });
    assert.throws(() => new Shared({ path: 'x' }), { name: 'ArgumentError', message: /createDatabase/ });
    assert.throws(() => new Shared({ createDatabase: syncom.createDatabase }), {
      name: 'ArgumentError',
      message: /path/,
    });
    assert.throws(() => new Shared({ createDatabase: syncom.createDatabase, path: 'x', channel: 1 }), {
      name: 'ArgumentError',
      message: /channel/,
    });
    assert.throws(() => new Shared({ createDatabase: syncom.createDatabase, path: 'x', election: null }), {
      name: 'ArgumentError',
      message: /election/,
    });
    assert.throws(() => new Shared({ createDatabase: syncom.createDatabase, path: 'x', grace: -1 }), {
      name: 'ArgumentError',
      message: /grace/,
    });
    assert.throws(() => new Shared({ createDatabase: syncom.createDatabase, path: 'x', failover: 'no' }), {
      name: 'ArgumentError',
      message: /failover/,
    });
    // Alone — nothing to elect with — leads at once; a follower without a channel cannot write.
    const alone = await openShared({
      createDatabase: syncom.createDatabase,
      engine: syncom.memoryEngine(),
      path: 'alone',
      logger: false,
      defer: 0,
    });
    t2.after(() => alone.close().catch(() => {}));
    assert.strictEqual(alone.leader, true);
    assert.strictEqual(alone.mode, 'alone');
    await alone.waitForLeadership();
    assert.strictEqual(await alone.insert({ title: 'mine' }).then((id) => typeof id), 'string');
    assert.throws(() => alone.live(1), { name: 'ArgumentError' });
    const engine = syncom.memoryEngine();
    const locks = createFakeLocks();
    const leader = await openShared({
      createDatabase: syncom.createDatabase,
      engine,
      path: 'nochan',
      logger: false,
      election: { locks },
    });
    t2.after(() => leader.close().catch(() => {}));
    const mute = await openShared({
      createDatabase: syncom.createDatabase,
      engine,
      path: 'nochan',
      logger: false,
      election: { locks },
      grace: 10,
    });
    t2.after(() => mute.close().catch(() => {}));
    assert.strictEqual(mute.leader, false);
    await assert.rejects(() => mute.set('x', {}), { code: 'ALX_ERR_NOT_LEADER' });
    // A channel that answers nothing readable is ALX_ERR_LEADER_LOST once the failover window passes; one that is no
    // channel a TypeError.
    const odd = await openShared({
      createDatabase: syncom.createDatabase,
      engine,
      path: 'nochan',
      logger: false,
      election: { locks },
      grace: 10,
      failover: 60,
      channel: async () => ({ call: async () => 42 }),
    });
    t2.after(() => odd.close().catch(() => {}));
    await assert.rejects(() => odd.set('x', {}), { code: 'ALX_ERR_LEADER_LOST' });
    const wrong = await openShared({
      createDatabase: syncom.createDatabase,
      engine,
      path: 'nochan',
      logger: false,
      election: { locks },
      grace: 10,
      channel: async () => ({}),
    });
    t2.after(() => wrong.close().catch(() => {}));
    await assert.rejects(() => wrong.set('x', {}), { name: 'ArgumentError', message: /channel/ });
    // A follower by option never leads: `mode: 'follower'`, a write without a leader waits, then ALX_ERR_LEADER_LOST.
    const never = await openShared({
      createDatabase: syncom.createDatabase,
      engine,
      path: 'nochan',
      logger: false,
      election: { follower: true },
      failover: 60,
      channel: async () => ({ call: async () => 42 }),
    });
    t2.after(() => never.close().catch(() => {}));
    assert.strictEqual(never.mode, 'follower');
    assert.strictEqual(never.leader, false);
    await assert.rejects(() => never.set('x', {}), { code: 'ALX_ERR_LEADER_LOST' });
  });

  it('should take the SharedWorker shape: the worker leads and serves, every tab a follower by option; tabs never lead, a new worker’s serve answers them again', async (t2) => {
    const { open, closeTab, locks } = profile(t2, { path: 'worker' });
    const worker = await open();
    const tab = async () => open({ election: { follower: true }, failover: 400 });
    const [a, b] = await Promise.all([tab(), tab()]);
    assert.strictEqual(worker.leader, true);
    assert.deepStrictEqual([a.mode, b.mode, a.leader, b.leader], ['follower', 'follower', false, false]);
    const id = await a.insert({ $type: 'Task', title: 'from a tab' });
    await waitUntil(() => b.hasRecord(id));
    assert.deepStrictEqual(await b.collection('Task').get(id), { $type: 'Task', title: 'from a tab' });
    // The worker goes: no tab takes the lock; a write waits for a worker and is ALX_ERR_LEADER_LOST past failover.
    await closeTab(worker);
    await sleep(100);
    assert.strictEqual(a.leader || b.leader, false, 'a tab never leads');
    assert.strictEqual(locks.held('syncom:leader:worker'), false);
    await assert.rejects(() => a.set('late', { $type: 'Task' }), { code: 'ALX_ERR_LEADER_LOST' });
    // A new worker (the page's next version) leads and serves: the tabs' writes land again.
    const next = await open();
    assert.strictEqual(next.leader, true);
    await b.set('late', { $type: 'Task', title: 'through the next worker' });
    assert.deepStrictEqual(await next.get('late'), { $type: 'Task', title: 'through the next worker' });
  });

  it('should let a follower hear the leader through the BroadcastChannel over the IndexedDB engine', async (t2) => {
    // Two tabs are two engine instances over one IndexedDB and one channel name: each with a token of its own.
    const Channel = createBroadcastChannels();
    const factory = new IDBFactory();
    const tab = () => idbEngine({ indexedDB: factory, IDBKeyRange, channel: Channel, name: 'tabs' });
    const { open } = profile(t2, { engine: tab(), path: 'idb' });
    const a = await open();
    const b = await open({ engine: tab() });
    assert.strictEqual(b.leader, false);
    const id = await b.insert({ $type: 'Task', title: 'in IndexedDB' });
    assert.deepStrictEqual(await a.get(id), { $type: 'Task', title: 'in IndexedDB' });
    await waitUntil(async () => (await b.get(id)) !== null, { timeout: 10_000 });
    const own = await a.insert({ $type: 'Task', title: 'the leader’s' });
    await waitUntil(() => b.hasRecord(own), { timeout: 10_000 });
    assert.strictEqual(await b.db.Task.count({}), 2);
  });

  it('should keep the name, code and fields of an error described and revived on the channel; the wrpc channel names the unit', async () => {
    const error = new SyncomError('no such record', { code: 'ALX_ERR_NOT_FOUND', sid: 'x', path: 'p' });
    const described = describeError(error);
    assert.deepStrictEqual(described, {
      name: 'SyncomError',
      message: 'no such record',
      code: 'ALX_ERR_NOT_FOUND',
      fields: { sid: 'x', path: 'p' },
    });
    const back = revive(JSON.parse(JSON.stringify(described)));
    assert.ok(back instanceof SyncomError);
    assert.strictEqual(back.code, 'ALX_ERR_NOT_FOUND');
    assert.strictEqual(back.sid, 'x');
    const typed = revive(
      describeError(new DataError('bad', { code: 'ALX_ERR_INVALID_SID', details: { entity: 'Task', field: 'key' } })),
    );
    assert.ok(typed instanceof DataError);
    assert.strictEqual(typed.name, 'DataError');
    assert.strictEqual(typed.code, 'ALX_ERR_INVALID_SID');
    assert.deepStrictEqual(typed.details, { entity: 'Task', field: 'key' });
    const wrong = revive(describeError(new ArgumentError('wrong')));
    assert.ok(wrong instanceof ArgumentError);
    assert.strictEqual(wrong.code, 'ALX_ERR_INVALID_ARGUMENT');
    assert.strictEqual(revive(describeError('boom')).message, 'boom');
    assert.strictEqual(revive(undefined).message, 'The leader refused');
    assert.deepStrictEqual(await answerOf(() => 7), { ok: true, value: 7 });
    assert.strictEqual((await answerOf(() => Promise.reject(error))).ok, false);
    assert.strictEqual(unwrap({ ok: true, value: 'v' }, 'set'), 'v');
    assert.throws(() => unwrap(null, 'set'), { code: 'ALX_ERR_LEADER_LOST' });
    assert.throws(() => unwrap({ ok: false, error: described }, 'set'), { code: 'ALX_ERR_NOT_FOUND' });
    assert.strictEqual(isChannel({ call() {} }), true);
    assert.strictEqual(isChannel({}), false);
    const calls = [];
    const client = {
      call: async (method, args) => void calls.push([method, args]),
      close: () => calls.push('closed'),
    };
    const channel = createSharedChannel(client);
    await channel.call('set', ['x', {}]);
    channel.close();
    assert.deepStrictEqual(calls, [['syncom-db/set', ['x', {}]], 'closed']);
    assert.strictEqual(createSharedChannel(client, { unit: 'db' }).client, client);
    // A call the transport refused at once never left (`sent: false`): wrpc's 503 whose cause is its ClosedError.
    // One cut by a connection that closed under it — a 503 with no such cause — may have reached the leader.
    const failing = (failure) => createSharedChannel({ call: async () => Promise.reject(failure), close() {} });
    const closed = Object.assign(new Error('Not connected'), { name: 'ClosedError' });
    const refused = Object.assign(new Error('Not connected'), { code: 503, cause: closed });
    await assert.rejects(failing(refused).call('set', []), (thrown) => thrown === refused && thrown.sent === false);
    const cut = Object.assign(new Error('Connection closed'), { code: 503 });
    await assert.rejects(failing(cut).call('set', []), (thrown) => thrown === cut && thrown.sent === undefined);
    const other = Object.assign(new Error('no'), { code: 403, cause: closed });
    await assert.rejects(failing(other).call('set', []), (thrown) => thrown === other && !('sent' in thrown));
    // An error that takes no property is handed on as it is.
    const frozen = Object.freeze(Object.assign(new Error('Not connected'), { code: 503, cause: closed }));
    await assert.rejects(failing(frozen).call('set', []), (thrown) => thrown === frozen);
    assert.throws(() => createSharedChannel({}), { name: 'ArgumentError' });
    assert.throws(() => createSharedChannel(client, { unit: '' }), { name: 'ArgumentError' });
    assert.deepStrictEqual(TX_WRITERS.includes('insert'), false);
  });

  it('should send a data error’s fields alone in describe and never swap a prototype in revive; a SharedDocument whose bind failed throws that error', async () => {
    // A file system's error crosses as its name, message and code: never its path, syscall or errno.
    const fs = Object.assign(new Error('ENOENT: no such file'), {
      code: 'ENOENT',
      path: '/home/x/keys/private.pem',
      syscall: 'open',
      errno: -2,
    });
    assert.deepStrictEqual(describeError(fs), {
      name: 'Error',
      message: 'ENOENT: no such file',
      code: 'ENOENT',
      fields: {},
    });
    const data = new SyncomError('gone', { code: 'ALX_ERR_NOT_FOUND', sid: 'x' });
    assert.deepStrictEqual(describeError(data).fields, { sid: 'x' });
    // Described fields that would reach the prototype or the error's own are never laid on.
    const hostile = {
      name: 'SyncomError',
      code: 'ALX_ERR_NOT_FOUND',
      message: 'm',
      fields: JSON.parse(
        '{"__proto__":{"evil":true},"constructor":"x","prototype":1,"code":"OTHER","name":"Nope","sid":"ok"}',
      ),
    };
    const revived = revive(hostile);
    assert.strictEqual(Object.getPrototypeOf(revived), SyncomError.prototype);
    assert.strictEqual(revived.evil, undefined);
    assert.strictEqual(revived.constructor, SyncomError);
    assert.strictEqual(revived.code, 'ALX_ERR_NOT_FOUND');
    assert.strictEqual(revived.name, 'SyncomError');
    assert.strictEqual(revived.sid, 'ok');
    const plain = revive({ name: 'TypeError', message: 'm', fields: JSON.parse('{"__proto__":{"evil":true}}') });
    assert.strictEqual(Object.getPrototypeOf(plain), TypeError.prototype);
    assert.strictEqual(plain.evil, undefined);
    assert.strictEqual(Object.prototype.evil, undefined);
    // A SharedDocument whose bind failed: data() throws what the bind threw, never a read of null.
    const failing = {
      live(make) {
        make({
          document: async () => Promise.reject(new SyncomError('the instance is closed', { code: 'ALX_ERR_CLOSED' })),
        });
        return () => {};
      },
    };
    const doc = new SharedDocument(failing, 'x', () => ({ warn() {} }));
    await assert.rejects(() => doc.data(), { code: 'ALX_ERR_CLOSED' });
    assert.strictEqual(doc.document, null);
    doc.close();
  });
});
