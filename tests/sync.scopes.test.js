'use strict';

// Scopes are a boundary on the hosting side: what hello granted bounds what a
// peer writes (push) and reads (snapshot, changes), not only what it is sent.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { packOps, unpackOps } = require('../src/sync/wire.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { settle, waitUntil } = require('./utils/mesh.js');
const { refusalOf } = require('./utils/refusal.js');

const openTemp = async (t, options = {}) => {
  const dir = await createTemp();
  t.after(() => cleanupTemp(dir));
  const storage = await syncom.createDatabase({ path: dir, logger: false, ...options });
  t.after(() => storage.close().catch(() => {}));
  return storage;
};

const remoteOp = (origin, seq, type, id, extra = {}) => ({
  origin,
  seq,
  ts: Date.now() + seq,
  type,
  sid: id,
  ...extra,
});
const scope = (id, data) => data.$type ?? '*';

describe('Hosting scopes', () => {
  it('should refuse, count and announce a push of an op outside the scopes hello granted', async (t2) => {
    const host = await openTemp(t2, { sync: { scope } });
    const refused = [];
    host.sync.on('refused', (event) => refused.push(event));
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'tenant-a', version: 1, scopes: ['A'], scoped: true });
    const answer = await link.call('syncom/push', {
      ops: packOps([
        remoteOp('tenant-a', 1, 'write', 'a1', { data: { $type: 'A' }, scope: 'A' }),
        remoteOp('tenant-a', 1, 'write', 'g1', { data: { n: 1 } }),
        remoteOp('tenant-a', 1, 'write', 'b1', { data: { $type: 'B' }, scope: 'B' }),
      ]),
    });
    assert.strictEqual(answer.applied, 2);
    assert.strictEqual(answer.outOfScope, 1);
    assert.strictEqual(await host.get('b1'), null);
    assert.deepStrictEqual(host.vector, { 'tenant-a@A': 1, 'tenant-a': 1 }, 'the refused stream is untouched');
    assert.deepStrictEqual(refused, [{ node: 'tenant-a', reason: 'scope', count: 1 }]);
    // A peer granted everything is bound by nothing.
    const admin = new MemoryLink(unit);
    await admin.call('syncom/hello', { node: 'admin', version: 1, scoped: true });
    const ops = packOps([remoteOp('admin', 1, 'write', 'b2', { data: { $type: 'B' }, scope: 'B' })]);
    const all = await admin.call('syncom/push', { ops });
    assert.strictEqual(all.outOfScope, 0);
    assert.deepStrictEqual(await host.get('b2'), { $type: 'B' });
  });

  it('should narrow what snapshot and changes ask to what was granted', async (t2) => {
    const host = await openTemp(t2, { sync: { scope } });
    await host.insert({ $type: 'A', n: 1 });
    await host.insert({ $type: 'B', n: 2 });
    await host.insert({ n: 3 });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'tenant-a', version: 1, scopes: ['A'], scoped: true });
    const types = (page) => page.records.map((r) => r.data.$type ?? '*').sort();
    assert.deepStrictEqual(types(await link.call('syncom/snapshot', {})), ['*', 'A'], 'nothing asked: its scopes');
    assert.deepStrictEqual(types(await link.call('syncom/snapshot', { scopes: ['*'] })), ['*', 'A'], "'*': its scopes");
    assert.deepStrictEqual(types(await link.call('syncom/snapshot', { scopes: ['A', 'B'] })), ['*', 'A'], 'narrowed');
    await assert.rejects(
      () => link.call('syncom/snapshot', { scopes: ['B'] }),
      refusalOf(403, 'SCOPES', { message: 'Scopes not granted' }),
    );
    // The live feed is bound the same way.
    let failed = null;
    link.subscribe('syncom/changes', { scopes: ['B'] }, { onData() {}, onError: (error) => (failed = error) });
    await waitUntil(() => failed !== null);
    assert.strictEqual(failed.code, 403);
    const seen = [];
    const handlers = {
      onData: (value) => seen.push(...(value.ops ?? []).map((row) => row[4])),
      onError: (error) => {
        throw error;
      },
    };
    link.subscribe('syncom/changes', { scopes: ['A', 'B'] }, handlers);
    const a2 = await host.insert({ $type: 'A', n: 4 });
    const b2 = await host.insert({ $type: 'B', n: 5 });
    const g2 = await host.insert({ n: 6 });
    await waitUntil(() => seen.includes(g2));
    assert.ok(seen.includes(a2), 'A reaches an A subscriber');
    assert.ok(!seen.includes(b2), 'B never does');
    // Unrestricted: as asked.
    const admin = new MemoryLink(unit);
    await admin.call('syncom/hello', { node: 'admin', version: 1, scoped: true });
    assert.deepStrictEqual(types(await admin.call('syncom/snapshot', {})), ['*', '*', 'A', 'A', 'B', 'B']);
    assert.deepStrictEqual(types(await admin.call('syncom/snapshot', { scopes: ['B'] })), ['*', '*', 'B', 'B']);
  });

  it("should move a feed past other scopes' ops without sending a page", async (t2) => {
    const host = await openTemp(t2, { sync: { autoStart: false, scope } });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'tenant-a', version: 1, scopes: ['A'], scoped: true });
    const pages = [];
    // The idle pages apart: one per lull, never one per op of another scope.
    const idles = [];
    link.subscribe(
      'syncom/changes',
      { scopes: ['A'] },
      {
        onData: (value, eventId) => {
          if (value.idle === true) idles.push(eventId);
          else pages.push({ ids: (value.ops ?? []).map((row) => row[4]), eventId });
        },
        onError: (error) => {
          throw error;
        },
      },
    );
    await waitUntil(() => idles.length === 1);
    assert.match(idles[0], /\.0$/, 'caught up on an empty log: the position before its first op');
    for (let i = 0; i < 20; i++) await host.insert({ $type: 'B', i });
    // Every B op woke the feed; its cursor followed them to the last real
    // entry, and nothing went out — not a page, not another idle one.
    await waitUntil(() => host.sync.hosted()[0]?.cursor === host.log.lastEventId);
    assert.deepStrictEqual(pages, [], 'no empty pages');
    assert.strictEqual(idles.length, 1, 'idle once per lull');
    const a = await host.insert({ $type: 'A', n: 1 });
    await waitUntil(() => pages.length === 1 && idles.length === 2);
    assert.deepStrictEqual(pages[0].ids, [a], 'the A op alone, labelled with its own position');
    assert.strictEqual(pages[0].eventId, host.log.lastEventId);
    assert.strictEqual(idles[1], pages[0].eventId, 'idle again, at the page’s position');
    assert.strictEqual(host.sync.hosted()[0].cursor, host.log.lastEventId);
    // A resume from the last page delivered is exact: the B ops before it are
    // behind the cursor the page carried. (The socket dies first, as it does
    // before a real reconnect — the old feed ends, the new one resumes.)
    link.disconnect();
    await link.reconnect({ freshClient: false });
    const b = await host.insert({ $type: 'B', i: 99 });
    const a2 = await host.insert({ $type: 'A', n: 2 });
    await waitUntil(() => pages.length === 2);
    assert.deepStrictEqual(pages[1].ids, [a2], `B ${b} never reached an A subscriber`);
  });
});

describe('Scopes bound the records an op writes', () => {
  it('should mint an update in the scope of its record, not of its delta', async (t2) => {
    const node = await openTemp(t2, { sync: { autoStart: false, scope } });
    const id = await node.insert({ $type: 'Doc', title: 'v1' });
    await node.update(id, { title: 'v2' });
    await node.inc(id, 'views', 1);
    await node.add(id, 'tags', ['a']);
    await node.delete(id);
    const scopes = node.log.entriesOf(id).map(({ op }) => [op.type, op.scope]);
    assert.deepStrictEqual(scopes, [
      ['write', 'Doc'],
      ['set', 'Doc'],
      ['inc', 'Doc'],
      ['add', 'Doc'],
      ['delete', 'Doc'],
    ]);
    // Each in its stream: the Doc stream counts all five.
    assert.strictEqual(node.vector[`${node.nodeId}@Doc`], 5);
  });

  it('should read the scope after validation: a default the validator fills counts', async (t2) => {
    const tenant = (id, data) => data.tenant ?? '*';
    const node = await openTemp(t2, {
      sync: { autoStart: false, scope: tenant },
      schema: { entities: { Task: { schema: (data) => ({ tenant: 't1', ...data }) } } },
    });
    const task = await node.Task.insert({ title: 'x' });
    const [{ op }] = node.log.entriesOf(task.sid);
    assert.strictEqual(op.scope, 't1');
    assert.strictEqual(node.vector[`${node.nodeId}@t1`], 1);
    assert.strictEqual(node.vector[node.nodeId], undefined, 'nothing went to the global stream');
  });

  it('should refuse a peer that writes a record outside its scopes, whatever the op declares: logged as a withheld scrub, its stream goes on', async (t2) => {
    const host = await openTemp(t2, { sync: { scope } });
    const refused = [];
    host.sync.on('refused', (event) => refused.push(event));
    const doc = await host.insert({ $type: 'Doc', title: 'secret' });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'tenant-o', version: 1, scopes: ['Other'], scoped: true });
    const push = (op) => link.call('syncom/push', { ops: packOps([op]) });
    // A set declared global, on a Doc record: what the scope bug let through.
    const set = await push(remoteOp('o1', 1, 'set', doc, { data: { title: 'stub', owner: 'mallory' } }));
    // A write declared in its own scope that would move the Doc record there.
    const move = await push(remoteOp('o2', 1, 'write', doc, { data: { $type: 'Other' }, scope: 'Other' }));
    // A delete declared global.
    const gone = await push(remoteOp('o3', 1, 'delete', doc));
    // A new record declared global whose data puts it in Doc.
    const planted = await push(remoteOp('o4', 1, 'write', 'planted', { data: { $type: 'Doc', n: 1 } }));
    const streams = ['o1', 'o2@Other', 'o3', 'o4'];
    const answers = [set, move, gone, planted];
    for (let i = 0; i < answers.length; i++) {
      const answer = answers[i];
      assert.strictEqual(answer.outOfScope, 1);
      assert.strictEqual(answer.skipped, 1, 'taken as a refusal leaves it, applied nowhere');
      assert.deepStrictEqual(answer.vector, { [streams[i]]: 1 }, 'the stream moved past it');
      // Named for the pusher without the record: what the host holds of it is outside the grant.
      assert.strictEqual(answer.refused.length, 1);
      assert.strictEqual(answer.refused[0].reason, 'scope');
      assert.strictEqual(Object.hasOwn(answer.refused[0], 'current'), false);
    }
    assert.deepStrictEqual(await host.get(doc), { $type: 'Doc', title: 'secret' });
    assert.strictEqual(await host.get('planted'), null);
    // Logged as a withheld scrub: skipped, no payload, a no-op wherever it is relayed.
    const [held] = host.log.entriesOf('planted');
    assert.strictEqual(held.skipped, true);
    assert.strictEqual(held.scrubbed, true);
    assert.strictEqual(held.op.withheld, true);
    assert.strictEqual(held.op.data, undefined);
    assert.deepStrictEqual(
      refused.map((event) => event.reason),
      ['scope', 'scope', 'scope', 'scope'],
    );
    // The same stream goes on: the peer's next op of it, in its own scope, lands.
    const own = await push(remoteOp('o2', 2, 'write', 'mine', { data: { $type: 'Other' }, scope: 'Other' }));
    assert.strictEqual(own.applied, 1);
    assert.strictEqual(own.gaps, 0);
    assert.deepStrictEqual(await host.get('mine'), { $type: 'Other' });
  });

  it('should bind an op held for a newer schema version too', async (t2) => {
    const host = await openTemp(t2, { sync: { scope }, schema: { version: 1, ahead: 'hold', entities: {} } });
    const doc = await host.insert({ $type: 'Doc', title: 'secret' });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'tenant-o', version: 1, scopes: ['Other'], scoped: true });
    const op = remoteOp('o1', 1, 'set', doc, { data: { title: 'later' }, v: 9 });
    const answer = await link.call('syncom/push', { ops: packOps([op]) });
    assert.strictEqual(answer.outOfScope, 1);
    assert.strictEqual(host.log.held().length, 0, 'not kept for later either');
  });

  it('should bind a peer granted everything, and the dialing side, by nothing', async (t2) => {
    const host = await openTemp(t2, { sync: { scope } });
    const doc = await host.insert({ $type: 'Doc', title: 'v1' });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const admin = new MemoryLink(unit);
    await admin.call('syncom/hello', { node: 'admin', version: 1, scoped: true });
    const ops = packOps([remoteOp('a1', 1, 'set', doc, { data: { title: 'v2' }, scope: 'Doc' })]);
    assert.strictEqual((await admin.call('syncom/push', { ops })).applied, 1);
    // applyRemote without `bound` (a feed the dialer reads) checks nothing.
    const plain = await host.applyRemote([remoteOp('a2', 1, 'set', doc, { data: { title: 'v3' } })]);
    assert.strictEqual(plain.outOfScope, 0);
    assert.strictEqual((await host.get(doc)).title, 'v3');
  });

  it('should refuse the op when a scope function throws on a peer record', async (t2) => {
    const picky = (id, data) => {
      if (data.boom) throw new Error('no scope for this');
      return data.$type ?? '*';
    };
    const host = await openTemp(t2, { sync: { scope: picky } });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'tenant-o', version: 1, scopes: ['Other'], scoped: true });
    const op = remoteOp('o1', 1, 'write', 'r1', { data: { boom: true } });
    const answer = await link.call('syncom/push', { ops: packOps([op]) });
    assert.strictEqual(answer.outOfScope, 1);
  });

  it('should leave a record out of a snapshot page, not the page, when a scope function throws on it', async (t2) => {
    const warned = [];
    const logger = { warn: (entry) => warned.push(entry), info() {}, debug() {}, error() {} };
    const picky = (id, data) => {
      if (data.boom) throw new Error('no scope for this');
      return data.$type ?? '*';
    };
    // Written under a scope function that read every record; opened again under one that does not.
    const dir = await createTemp();
    t2.after(() => cleanupTemp(dir));
    const before = await syncom.createDatabase({ path: dir, logger: false });
    const fine = await before.insert({ $type: 'Other', n: 1 });
    await before.insert({ $type: 'Other', boom: true });
    await before.close();
    const host = await syncom.createDatabase({ path: dir, logger, sync: { scope: picky } });
    t2.after(() => host.close().catch(() => {}));
    const page = await host.snapshot({ scopes: ['Other'] });
    assert.deepStrictEqual(
      page.records.map((record) => record.sid),
      [fine],
    );
    assert.ok(warned.some((entry) => entry.event === 'snapshot.skipped' && entry.reason === 'scope'));
    // A page for every scope asks no record its scope: both are in it.
    assert.strictEqual((await host.snapshot()).records.length, 2);
  });
});

// The scope an op declares is what every relay sends it by: a host holds it to the scope of the record.
describe('The scope an op declares', () => {
  const tenant = (id, data) => data.tenant ?? '*';
  const hello = (node, scopes) => ({ node, version: 1, scopes, scoped: true });
  const greeted = async (unit, node, scopes) => {
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', hello(node, scopes));
    return link;
  };
  const push = (link, ...ops) => link.call('syncom/push', { ops: packOps(ops) });
  // The sids a peer of `scopes` hears of: by its live feed, from the log's start, and by a snapshot taken late.
  const heardBy = async (unit, node, scopes) => {
    const link = await greeted(unit, node, scopes);
    const sids = new Set();
    let isIdle = false;
    const onData = (value) => {
      // A refused op goes on as its header, for its stream's sake: what it carried is what is not told.
      for (const op of unpackOps(value.ops)) if (op.scrubbed !== true) sids.add(op.sid);
      isIdle = value.idle === true;
    };
    const onError = (error) => {
      throw error;
    };
    link.subscribe('syncom/changes', {}, { onData, onError });
    await waitUntil(() => isIdle);
    for (const record of (await link.call('syncom/snapshot', {})).records) sids.add(record.sid);
    link.close();
    return sids;
  };
  // A database that dials `unit` at `mem://host`, its errors kept.
  const dialer = async (t, unit, { node = {}, sync = {} } = {}) => {
    const links = [];
    const connect = async () => {
      const link = new MemoryLink(unit);
      links.push(link);
      return link;
    };
    const db = await openTemp(t, { defer: 0, sync: { scope: tenant, autoStart: false, connect, ...sync } });
    const errors = [];
    db.sync.on('error', (error) => errors.push(error));
    await db.sync.addNode({ url: 'mem://host', ...node });
    return { db, links, errors };
  };

  it('should refuse an op that says another scope than its record is in, from a peer granted everything too', async (t2) => {
    const host = await openTemp(t2, { sync: { scope: tenant } });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const mine = await host.insert({ tenant: 'A', n: 1 });
    const a = await greeted(unit, 'client-a', ['A']);
    const every = await greeted(unit, 'client-all', ['*']);
    const answers = [
      // A record of A written as a global one: every peer would have been sent it.
      await push(a, remoteOp('client-a', 1, 'write', 'a1', { data: { tenant: 'A', secret: 1 } })),
      // An edit, a counter and a purge of a record of A said to be B's, by a peer nothing bounds.
      await push(every, remoteOp('client-all', 1, 'set', mine, { data: { secret: 2 }, scope: 'B' })),
      await push(every, remoteOp('client-all', 2, 'inc', mine, { key: 'hits', value: 1, scope: 'B' })),
      await push(every, remoteOp('client-all', 3, 'purge', mine, { scope: 'B' })),
      // A tombstone of A told to everyone.
      await push(every, remoteOp('client-all', 1, 'delete', mine)),
    ];
    for (const answer of answers) {
      assert.strictEqual(answer.outOfScope, 1);
      assert.strictEqual(answer.refused[0].reason, 'scope');
      assert.strictEqual(answer.gaps, 0);
    }
    assert.strictEqual(await host.get('a1'), null);
    assert.deepStrictEqual(await host.get(mine), { tenant: 'A', n: 1 });
    const heard = await heardBy(unit, 'client-b', ['B']);
    assert.strictEqual(heard.has('a1'), false);
    assert.strictEqual(heard.has(mine), false);
    // The host's own record beside the refusal where the peer may read it, so that it comes back to it; none where the
    // host holds none: the peer's record is told of, never forgotten for it.
    assert.deepStrictEqual(answers[1].records[0].data, { tenant: 'A', n: 1 });
    assert.strictEqual(Object.hasOwn(answers[0].refused[0], 'current'), false);
  });

  it('should take an op that moves a record between granted scopes, takes it out of one, or ends it', async (t2) => {
    const host = await openTemp(t2, { sync: { scope: tenant } });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const { db, errors } = await dialer(t2, unit, { node: { scopes: ['A', 'B'] } });
    const moved = await db.insert({ tenant: 'A', n: 1 });
    await db.update(moved, { tenant: 'B' });
    await db.update(moved, { n: 2 });
    const freed = await db.insert({ tenant: 'A', n: 1, tags: 0 });
    await db.unset(freed, ['tenant']);
    await db.inc(freed, 'hits', 1);
    const deleted = await db.insert({ tenant: 'A', n: 1 });
    await db.delete(deleted);
    const purged = await db.insert({ tenant: 'B', n: 1 });
    await db.delete(purged);
    await db.purge(purged);
    await db.sync.start();
    await settle([host, db]);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(await host.get(moved), { tenant: 'B', n: 2 });
    assert.deepStrictEqual(await host.get(freed), { n: 1, tags: 0, hits: 1 });
    assert.strictEqual(await host.get(deleted), null);
    const heard = await heardBy(unit, 'client-b', ['B']);
    assert.ok(heard.has(moved) && heard.has(freed) && heard.has(purged));
    assert.strictEqual(heard.has(deleted), false);
  });

  it('should take an edit made of a record the host deleted meanwhile, in the scope it was in, and no other', async (t2) => {
    const host = await openTemp(t2, { sync: { scope: tenant } });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const sid = await host.insert({ tenant: 'A', n: 1 });
    await host.delete(sid);
    const link = await greeted(unit, 'client', ['A', 'B']);
    const edit = await push(link, remoteOp('client', 1, 'set', sid, { data: { n: 2 }, scope: 'A' }));
    assert.strictEqual(edit.outOfScope, 0);
    const told = await push(link, remoteOp('client', 1, 'set', sid, { data: { n: 3 } }));
    assert.strictEqual(told.outOfScope, 1, 'said to be everyone’s');
    const other = await greeted(unit, 'other', ['B']);
    const outside = await push(other, remoteOp('other', 1, 'set', sid, { data: { n: 4 }, scope: 'B' }));
    assert.strictEqual(outside.outOfScope, 1);
  });

  // A record of A the client holds, moved to B on the host while the link is down, and edited by the client meanwhile.
  const movedMeanwhile = async (t, options = {}) => {
    const host = await openTemp(t, { defer: 0, ...options, sync: { scope: tenant, ...options.sync } });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const { db, links, errors } = await dialer(t, unit, { node: { scopes: ['A', 'B'] } });
    const sid = await db.insert({ tenant: 'A', title: 'first', n: 1 });
    await db.inc(sid, 'hits', 5);
    await db.sync.start();
    await settle([host, db]);
    links[0].disconnect();
    await host.update(sid, { tenant: 'B', n: 2 });
    for (let i = 0; i < 4; i++) await host.insert({ n: i });
    await db.update(sid, { title: 'mine' });
    await db.inc(sid, 'hits', 1);
    await links[0].reconnect();
    return { host, db, sid, errors };
  };

  it('should take an edit of a record the host moved meanwhile, said in the scope it was in', async (t2) => {
    const { host, db, sid, errors } = await movedMeanwhile(t2);
    await settle([host, db]);
    assert.deepStrictEqual(errors, []);
    const whole = { tenant: 'B', title: 'mine', n: 2, hits: 6 };
    assert.deepStrictEqual(await host.get(sid), whole);
    assert.deepStrictEqual(await db.get(sid), whole);
  });

  it('should bring a client back to what the host holds, where its log knows of the scope no more', async (t2) => {
    const { host, db, sid, errors } = await movedMeanwhile(t2, {
      sync: { log: { rollAfter: 1 }, retention: { ops: 1 } },
    });
    await waitUntil(() => errors.length > 0);
    await settle([host, db]);
    assert.strictEqual(errors[0].code, 'ALX_ERR_WRITE_REFUSED');
    assert.strictEqual(errors[0].reason, 'scope');
    assert.strictEqual((await host.get(sid)).title, 'first');
    assert.strictEqual((await db.get(sid)).title, 'first');
    assert.strictEqual((await db.get(sid)).tenant, 'B');
    // And goes on from there.
    await db.update(sid, { title: 'again' });
    await settle([host, db]);
    assert.strictEqual((await host.get(sid)).title, 'again');
  });

  it('should take what a client withheld as the header it is: nothing in it to hold to a scope', async (t2) => {
    const host = await openTemp(t2, { sync: { scope: tenant } });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const hooks = { beforeSend: ({ op }) => op.data?.draft !== true };
    const { db, errors } = await dialer(t2, unit, { node: { scopes: ['A'] }, sync: { hooks } });
    const draft = await db.insert({ tenant: 'A', draft: true });
    const sent = await db.insert({ tenant: 'A', n: 1 });
    await db.sync.start();
    await settle([host, db]);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(await host.get(draft), null);
    assert.deepStrictEqual(await host.get(sent), { tenant: 'A', n: 1 });
  });

  it('should refuse at hello a client that scopes nothing, where the host does: 400 UNSCOPED, for good', async (t2) => {
    const host = await openTemp(t2, { sync: { scope: tenant } });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const { db, links, errors } = await dialer(t2, unit, { sync: { scope: undefined } });
    const sid = await db.insert({ tenant: 'A', secret: 1 });
    await db.sync.start();
    await waitUntil(() => errors.length > 0);
    assert.strictEqual(errors[0].code, 400);
    await db.sync.awaitInSync();
    assert.strictEqual(db.sync.peers()[0].terminal, true);
    assert.strictEqual(links[0].calls.includes('syncom/push'), false);
    assert.strictEqual(await host.get(sid), null);
    // A host that scopes nothing asks nothing of its clients.
    const open = await openTemp(t2);
    const link = new MemoryLink(open.sync.unit({ access: 'public', scopes: '*' }));
    await link.call('syncom/hello', { node: 'plain', version: 1 });
  });

  it('should let a client that scopes nothing read, where it says it only pulls: its pushes are refused', async (t2) => {
    const host = await openTemp(t2, { sync: { scope: tenant } });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const mine = await host.insert({ tenant: 'A', n: 1 });
    const { db, errors } = await dialer(t2, unit, {
      node: { direction: 'pull', scopes: ['A'] },
      sync: { scope: undefined },
    });
    await db.sync.start();
    await waitUntil(async () => (await db.get(mine)) !== null);
    assert.deepStrictEqual(errors, []);
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'reader', version: 1, direction: 'pull' });
    await assert.rejects(
      () => push(link, remoteOp('reader', 1, 'write', 'x', { data: { n: 1 } })),
      refusalOf(403, 'READ_ONLY'),
    );
    await assert.rejects(
      () => link.call('syncom/blobPut', { digest: 'a'.repeat(64), sid: 'x', name: 'f' }),
      refusalOf(403, 'READ_ONLY'),
    );
  });
});
