'use strict';

// What a host takes back from a node for good (`sync.revoke`): on the medium before it says so, read at every hello, one
// row a node — and of a grant of everything, everything but what was taken.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { DB, CURSOR } = require('../src/symbols.js');
const { HOST } = require('../src/sync/halves.js');
const { hashText } = require('../src/crypto/digest.js');
const { packOps, unpackOps } = require('../src/sync/wire.js');
const { isInScope } = require('../src/scope.js');
const { isEverything, lessOf } = require('../src/grants.js');
const { scopedVector } = require('../src/sync/protocol.js');
const { createServer } = require('../src/testing/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { greetedOn } = require('./utils/greeted.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { waitUntil } = require('./utils/mesh.js');
const { isRefusal, refusalOf } = require('./utils/refusal.js');

const scope = (id, data) => data.team ?? '*';

const open = async (t, options = {}) => {
  const db = await createDatabase({
    engine: memoryEngine(),
    path: 'host',
    logger: false,
    defer: 0,
    ...options,
    sync: { scope, ...options.sync },
  });
  t.after(() => db.close().catch(() => {}));
  return db;
};
const mount = (host, options) => host.sync.unit({ access: 'public', scopes: '*', ...options });
const greet = (unit, scopes = ['a', 'b'], node = 'phone') => {
  const link = new MemoryLink(unit, { server: createServer() });
  const hello = link.call('syncom/hello', { node, version: 1, scopes, scoped: true });
  return hello.then((answer) => ({ link, ...answer }));
};
const quiet = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const undecided = (error) => isRefusal(error, 503, 'UNDECIDED');

// A node that dials the host for `scopes`, its errors kept.
const dialer = async (t, unit, scopes, options = {}) => {
  const links = [];
  const connect = () => {
    links.push(new MemoryLink(unit, { server: createServer() }));
    return links.at(-1);
  };
  const db = await open(t, { path: 'phone', ...options, sync: { autoStart: false, connect } });
  const errors = [];
  db.sync.on('error', (error) => errors.push(error));
  if (db.sync.listNodes().length === 0) await db.sync.addNode({ url: 'mem://host', scopes });
  await db.sync.start();
  await db.sync.awaitInitialReplication();
  return { db, errors, links };
};

describe('A grant of everything but some', () => {
  it('should be every scope but the ones left out, whatever else is said of it', () => {
    const but = ['*', '@a'];
    assert.deepStrictEqual(
      ['*', 'a', 'b'].map((name) => isInScope(name, but)),
      [true, false, true],
    );
    assert.deepStrictEqual([null, ['*'], ['*', 'b'], but, ['b'], []].map(isEverything), [
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
    const cases = [
      [['*'], ['a'], ['*', '@a'], ['a']],
      [['*', '@a'], ['a'], ['*', '@a'], []],
      [['*', '@a'], ['a', 'b'], ['*', '@a', '@b'], ['b']],
      [['*', 'a'], ['a'], ['*', '@a'], ['a']],
      [['*', '@a'], ['*'], [], ['*']],
      [['a', 'b'], ['a', 'c'], ['b'], ['a']],
      [['a', 'b'], ['*'], [], ['a', 'b']],
      [[], ['a'], [], []],
    ];
    for (const [scopes, taken, kept, gone] of cases) {
      assert.deepStrictEqual(lessOf(scopes, new Set(taken)), { kept, gone }, JSON.stringify([scopes, taken]));
    }
    const vector = { me: 1, 'me@a': 2, 'you@a': 3, 'you@b': 4, 'you@~@h@a': 5 };
    assert.deepStrictEqual(scopedVector(vector, but, 'me'), { me: 1, 'me@a': 2, 'you@b': 4 });
  });

  it('should be what is left of everything after a revoke: at every door of the host, at the hello after it, across a restart', async (t) => {
    const engine = memoryEngine();
    let host = await open(t, { engine });
    let unit = mount(host, { query: true });
    await host.set('a1', { team: 'a', $type: 'Task' });
    await host.set('b1', { team: 'b', $type: 'Task' });
    const { link, eventId } = await greet(unit, ['*']);
    const told = [];
    link.on('syncom/revoke', (event) => told.push(event));
    await host.sync.revoke('phone', ['a']);
    assert.deepStrictEqual(told, [{ scopes: ['a'] }]);
    await host.sync.revoke('phone', ['a']);
    assert.strictEqual(told.length, 1, 'nothing more was taken');
    const held = async (peer) => {
      const { records, vector } = await peer.call('syncom/snapshot', {});
      const { rows } = await peer.call('syncom/query', { entity: 'Task' });
      const sent = [];
      const feed = peer.subscribe(
        'syncom/changes',
        { scopes: ['*'] },
        { lastEventId: eventId, onData: (page) => sent.push(page) },
      );
      await waitUntil(() => sent.some((page) => page.idle));
      feed.unsubscribe();
      const fed = sent.flatMap((page) => unpackOps(page.ops)).map((op) => op.sid);
      assert.strictEqual(JSON.stringify([vector, sent]).includes('@a"'), false, 'the scope’s name is told nowhere');
      return [records.map((record) => record.sid), rows.map((row) => row.sid), fed];
    };
    assert.deepStrictEqual(await held(link), [['b1'], ['b1'], ['b1']]);
    const write = {
      origin: 'phone',
      seq: 1,
      ts: Date.now(),
      type: 'write',
      sid: 'a2',
      data: { team: 'a' },
      scope: 'a',
    };
    const { outOfScope } = await link.call('syncom/push', { ops: packOps([write]) });
    assert.deepStrictEqual([outOfScope, host.hasRecord('a2')], [1, false]);
    await host.close();
    host = await open(t, { engine });
    unit = mount(host, { query: true });
    const again = await greet(unit, ['*']);
    assert.deepStrictEqual([again.granted, again.revoked], [['*', '@a'], ['a']]);
    assert.deepStrictEqual(await held(again.link), [['b1'], ['b1'], ['b1']]);
  });

  it('should be lived by at the node: what was taken back is forgotten once, comes no more, and is neither sent nor waited for', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    await host.set('a1', { team: 'a' });
    await host.set('b1', { team: 'b' });
    const engine = memoryEngine();
    const { db: phone, errors } = await dialer(t, unit, undefined, { engine });
    assert.deepStrictEqual(await phone.list(), ['a1', 'b1']);
    await host.sync.revoke(phone.nodeId, ['a']);
    await waitUntil(() => !phone.hasRecord('a1'));
    await host.set('a2', { team: 'a' });
    await host.set('b2', { team: 'b' });
    await phone.set('mine', { team: 'a' });
    await waitUntil(() => phone.hasRecord('b2'));
    await phone.sync.awaitInSync();
    await phone.sync.awaitDocumentPushed('mine');
    assert.deepStrictEqual([phone.hasRecord('a2'), host.hasRecord('mine')], [false, false]);
    const [node] = phone.sync.listNodes();
    assert.deepStrictEqual([node.scopes, phone.sync.peers()[0].granted], [['*'], ['*', '@a']]);
    await phone.close();
    // Opened again, it is told again what was taken back, and forgets nothing it wrote since.
    const { db: again, errors: later } = await dialer(t, unit, undefined, { engine });
    await quiet();
    assert.deepStrictEqual(await again.list(), ['b1', 'b2', 'mine']);
    const revoked = [...errors, ...later].filter((error) => error.code === 'ALX_ERR_REVOKED');
    assert.deepStrictEqual(
      revoked.map((error) => [error.scopes, error.durable]),
      [[['a'], true]],
    );
  });

  it('should be nothing but the global records once everything was taken, however it was granted, across a restart too', async (t) => {
    for (const asks of [['a', 'b'], ['*']]) {
      const engine = memoryEngine();
      let host = await open(t, { engine });
      const mounted = { unit: mount(host) };
      await host.set('a1', { team: 'a' });
      await host.set('g1', { n: 1 });
      const link = () => new MemoryLink(mounted.unit, { server: createServer() });
      const phone = await open(t, { path: `phone-${asks[0]}`, sync: { autoStart: false, connect: link } });
      await phone.sync.addNode({ url: 'mem://host', scopes: asks });
      await phone.sync.start();
      await waitUntil(() => phone.hasRecord('a1') && phone.hasRecord('g1'));
      await host.sync.revoke(phone.nodeId, ['*']);
      await waitUntil(() => !phone.hasRecord('a1'));
      await host.close();
      host = await open(t, { engine });
      mounted.unit = mount(host);
      await phone.sync.enableNode('mem://host', false);
      await phone.sync.enableNode('mem://host', true);
      await host.set('a2', { team: 'a' });
      await host.set('g2', { n: 2 });
      await waitUntil(() => phone.hasRecord('g2'));
      assert.deepStrictEqual((await phone.list()).toSorted(), ['g1', 'g2']);
      const { granted, revoked } = await greet(mounted.unit, asks, phone.nodeId);
      assert.deepStrictEqual([granted, revoked], [[], asks]);
    }
  });

  it('should be asked again as it is: a user who may have everything still has what was taken from the node no more', async (t) => {
    const host = await open(t);
    let answer = ['*'];
    const unit = mount(host, { scopes: () => answer });
    const { link } = await greet(unit, ['*']);
    await host.sync.revoke('phone', ['a']);
    const { scopes } = greetedOn(link);
    assert.strictEqual(host.sync.reauthorize(), 1);
    await quiet(5);
    assert.deepStrictEqual(greetedOn(link).scopes, scopes);
    answer = ['a', 'b'];
    host.sync.reauthorize();
    await waitUntil(() => greetedOn(link).scopes.length === 1);
    assert.deepStrictEqual(greetedOn(link).scopes, ['b']);
  });
});

describe('What a node forgets of a scope it lost', () => {
  it('should be every record of it as it is held, whatever a read hook shows of it, a page of them in a turn', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    const afterRead = ({ data }) => {
      const { team, ...rest } = data;
      return rest;
    };
    const { db: phone } = await dialer(t, unit, ['a', 'b'], { hooks: { afterRead } });
    await host.transact(async (tx) => {
      for (let i = 0; i < 1200; i++) await tx.set(`a${i}`, { team: 'a', secret: i });
    });
    await host.set('b1', { team: 'b' });
    await waitUntil(() => phone.hasRecord('b1') && phone.hasRecord('a1199'));
    let scrubs = 0;
    const scrub = phone.log.scrub.bind(phone.log);
    phone.log.scrub = (...args) => {
      scrubs++;
      return scrub(...args);
    };
    await host.sync.revoke(phone.nodeId, ['a']);
    await waitUntil(() => !phone.hasRecord('a1199'));
    await phone.sync.awaitInSync();
    assert.deepStrictEqual(await phone.list(), ['b1']);
    assert.strictEqual(phone.getCachedData('a1'), null);
    assert.strictEqual(scrubs, 3);
  });

  it('should be what a page on its way brought too: the feed is cut, and what had begun to land is waited for', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    let land = null;
    const beforeApply = ({ op }) => (op.sid === 'a1' ? new Promise((resolve) => (land = resolve)) : undefined);
    const { db: phone, errors } = await dialer(t, unit, ['a', 'b'], { hooks: { beforeApply } });
    await host.set('a1', { team: 'a' });
    await host.set('a2', { team: 'a' });
    await waitUntil(() => land !== null);
    await host.sync.revoke(phone.nodeId, ['a']);
    await waitUntil(() => errors.some((error) => error.code === 'ALX_ERR_REVOKED'));
    await quiet();
    land();
    await host.set('b1', { team: 'b' });
    await waitUntil(() => phone.hasRecord('b1'));
    assert.deepStrictEqual(await phone.list(), ['b1']);
  });

  it('should be what a page was bringing as everything was lost, by the connection there is or the one before it', async (t) => {
    for (const isDialedAgain of [false, true]) {
      const host = await open(t);
      let rights = ['*'];
      const unit = mount(host, { scopes: () => rights });
      let land = null;
      const beforeApply = ({ op }) => (op.sid === 'a1' ? new Promise((resolve) => (land = resolve)) : undefined);
      const { db: phone } = await dialer(t, unit, ['*'], { hooks: { beforeApply }, path: `phone-${isDialedAgain}` });
      await host.set('a1', { team: 'a' });
      await waitUntil(() => land !== null);
      rights = ['b'];
      if (isDialedAgain) {
        await phone.sync.enableNode('mem://host', false);
        await phone.sync.enableNode('mem://host', true);
      } else host.sync.reauthorize();
      await quiet();
      land();
      await host.set('b1', { team: 'b' });
      await waitUntil(() => phone.hasRecord('b1'));
      assert.deepStrictEqual(await phone.list(), ['b1']);
    }
  });

  it('should be forgotten before a node dialed again fetches it anew: the connection before takes nothing of what this one was given', async (t) => {
    const host = await open(t);
    let rights = ['a', 'b'];
    const unit = mount(host, { scopes: () => rights });
    let land = null;
    const beforeApply = ({ op }) => (op.sid === 'b1' ? new Promise((resolve) => (land = resolve)) : undefined);
    const { db: phone, errors } = await dialer(t, unit, ['a', 'b'], { hooks: { beforeApply } });
    await host.set('a1', { team: 'a' });
    await waitUntil(() => phone.hasRecord('a1'));
    await host.set('b1', { team: 'b' });
    await waitUntil(() => land !== null);
    rights = ['b'];
    host.sync.reauthorize();
    await waitUntil(() => errors.some((error) => error.code === 'ALX_ERR_REVOKED'));
    rights = ['a', 'b'];
    await phone.sync.enableNode('mem://host', false);
    await phone.sync.enableNode('mem://host', true);
    await quiet();
    land();
    await host.set('b2', { team: 'b' });
    await waitUntil(() => phone.hasRecord('b2'));
    await phone.sync.awaitInSync();
    assert.deepStrictEqual(await phone.list(), ['a1', 'b1', 'b2']);
  });

  it('should be asked for by a new hello, never left out of an answer in silence, where it was lost and is had again meanwhile', async (t) => {
    const host = await open(t);
    let rights = ['a', 'b'];
    const unit = mount(host, { scopes: () => rights });
    await host.set('a1', { team: 'a' });
    const { link, eventId = null } = await greet(unit);
    rights = ['b'];
    host.sync.reauthorize();
    const hello = refusalOf(428, 'HELLO_FIRST');
    await assert.rejects(() => link.call('syncom/snapshot', { scopes: ['a', 'b'] }), hello);
    const ended = new Promise((resolve) => {
      const handlers = { lastEventId: eventId, onData: () => {}, onError: resolve };
      link.subscribe('syncom/changes', { scopes: ['a', 'b'] }, handlers);
    });
    assert.ok(isRefusal(await ended, 428, 'HELLO_FIRST'));
    // What it names of the rest, or without naming any, it is served.
    assert.deepStrictEqual((await link.call('syncom/snapshot', { scopes: ['b'] })).records, []);
    assert.deepStrictEqual((await link.call('syncom/snapshot', {})).records, []);
    // A node whose user lost it as its bootstrap was asked for, and has it again by the next hello.
    rights = ['b'];
    let flickers = 1;
    const snapshot = {
      ...unit.snapshot,
      handler: async (...args) => {
        if (flickers-- <= 0) return unit.snapshot.handler(...args);
        rights = ['b'];
        host.sync.reauthorize();
        await quiet(5);
        rights = ['a', 'b'];
        return unit.snapshot.handler(...args);
      },
    };
    const { db: phone } = await dialer(t, { ...unit, snapshot }, ['a', 'b']);
    rights = ['a', 'b'];
    await phone.sync.enableNode('mem://host', false);
    await phone.sync.enableNode('mem://host', true);
    await waitUntil(() => phone.hasRecord('a1'));
    assert.strictEqual(flickers < 0, true);
  });

  it('should come back whole when it is granted again, though the link drops before it did', async (t) => {
    const engine = memoryEngine();
    const host = await open(t);
    let answer = ['b'];
    const unit = mount(host, { scopes: () => answer });
    await host.set('a1', { team: 'a' });
    await host.set('b1', { team: 'b' });
    let isBroken = false;
    const snapshot = {
      ...unit.snapshot,
      handler: (...args) => {
        if (isBroken) throw Object.assign(new Error('gone'), { code: 503 });
        return unit.snapshot.handler(...args);
      },
    };
    const { db: phone } = await dialer(t, { ...unit, snapshot }, ['a', 'b'], { engine });
    await waitUntil(() => phone.hasRecord('b1'));
    answer = ['a', 'b'];
    isBroken = true;
    await phone.sync.enableNode('mem://host', false);
    await phone.sync.enableNode('mem://host', true);
    await quiet();
    assert.deepStrictEqual([phone.sync.peers()[0].granted, phone.hasRecord('a1')], [null, false]);
    await phone.close();
    // Another process since: what is still to be fetched is in the registry.
    isBroken = false;
    const { db: again } = await dialer(t, { ...unit, snapshot }, ['a', 'b'], { engine });
    await waitUntil(() => again.hasRecord('a1'));
    await waitUntil(() => again.sync.listNodes()[0].unjoined === undefined);
  });
});

describe('What a host took back', () => {
  it('should be on the medium once revoke() says so, and be said to be not where the medium refused it', async (t) => {
    const engine = memoryEngine();
    const host = await open(t, { engine });
    const { kv } = host[DB];
    const put = kv.put;
    kv.put = (space, ...rest) =>
      space === 'revoked' ? Promise.reject(new Error('EIO')) : put.call(kv, space, ...rest);
    const revoking = host.sync.revoke('phone', ['a']);
    // At once, whatever the medium says.
    const hello = greet(mount(host));
    await assert.rejects(revoking, (error) => {
      const { code, node, scopes, cause } = error;
      assert.deepStrictEqual([code, node, scopes, cause.message], ['ALX_ERR_UNPERSISTED', 'phone', ['a'], 'EIO']);
      return true;
    });
    assert.deepStrictEqual((await hello).revoked, ['a']);
    kv.put = put;
    await host.sync.revoke('phone', ['a']);
    await host.close();
    const again = await open(t, { engine });
    assert.deepStrictEqual((await greet(mount(again))).revoked, ['a']);
  });

  it('should be nobody’s to tell where its row does not read: the hello waits, no other node’s does, and nothing is lost', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    await host.sync.revoke('phone', ['a']);
    await host.sync.revoke('desk', ['b']);
    await host[DB].kv.put('revoked', hashText('phone'), '{"v":1,"node":"ph');
    await assert.rejects(() => greet(unit), undecided);
    assert.deepStrictEqual((await greet(unit, ['a', 'b'], 'desk')).revoked, ['b']);
    // Said again, it reads.
    await host.sync.revoke('phone', ['a']);
    assert.deepStrictEqual((await greet(unit)).revoked, ['a']);
  });

  it('should be said on a hub that writes: one that cannot refuses, as it refuses to release a node', async (t) => {
    const log = createMemorySharedLog();
    const engine = memoryEngine();
    const sync = { sharedLog: { log } };
    const writer = await open(t, { engine, sync });
    const follower = await open(t, { engine, readOnly: true, sync });
    let told = 0;
    follower.sync.on('revoke', () => told++);
    await assert.rejects(() => follower.sync.revoke('phone', ['a']), { code: 'ALX_ERR_READ_ONLY' });
    assert.strictEqual(told, 0);
    // What the writer took back holds at a hub over its medium by the medium alone.
    await writer.sync.revoke('phone', ['a']);
    assert.deepStrictEqual((await greet(mount(follower))).revoked, ['a']);
  });

  it('should hold for a hello that was being answered as it was taken', async (t) => {
    const host = await open(t);
    let answer = null;
    const unit = mount(host, { scopes: () => new Promise((resolve) => (answer = resolve)) });
    const hello = greet(unit);
    await waitUntil(() => answer !== null);
    const revoking = host.sync.revoke('phone', ['a']);
    answer(['a', 'b']);
    const { link, revoked } = await hello;
    await revoking;
    assert.deepStrictEqual([revoked, greetedOn(link).scopes], [['a'], ['b']]);
  });

  it('should hold for a hello at whatever step of it the word came: taken back, another right, another’s node', async (t) => {
    // `word(host)` said `step` microtasks after a hello read what was taken back, the last thing it reads.
    const saidAt = async (step, word, rights = { may: ['a', 'b'] }) => {
      const host = await open(t, { path: `host-${step}` });
      const { kv } = host[DB];
      const { get } = kv;
      let said = null;
      kv.get = (space, ...rest) => {
        const reading = get.call(kv, space, ...rest);
        if (space !== 'revoked' || said !== null) return reading;
        said = (async () => {
          await reading;
          for (let i = 0; i < step; i++) await null;
          await word(host, rights);
        })();
        return reading;
      };
      const unit = mount(host, { scopes: () => rights.may });
      const link = new MemoryLink(unit, { server: createServer(), principal: { id: 'ann' } });
      const hello = { node: 'phone', version: 1, scopes: ['a', 'b'], scoped: true };
      const refused = await link.call('syncom/hello', hello).then(
        () => null,
        (error) => error.details.check,
      );
      await said;
      await quiet(1);
      return { refused, scopes: greetedOn(link)?.scopes ?? null };
    };
    const revoke = (host) => host.sync.revoke('phone', ['a']);
    const narrow = (host, rights) => {
      rights.may = ['b'];
      host.sync.reauthorize();
    };
    const claim = (host) => host.sync[HOST].adoptBinding({ node: 'phone', principal: 'eve', at: 1, released: 0 });
    for (let step = 0; step < 12; step++) {
      assert.deepStrictEqual((await saidAt(step, revoke)).scopes, ['b'], `taken back ${step} steps on`);
      assert.deepStrictEqual((await saidAt(step, narrow)).scopes, ['b'], `less to have ${step} steps on`);
      assert.deepStrictEqual((await saidAt(step, claim)).scopes, null, `another’s ${step} steps on`);
    }
  });

  it('should be answered to by a read that carries its hello, whatever it had read before the word', async (t) => {
    const host = await open(t);
    await host.set('a1', { $type: 'Task', team: 'a' });
    await host.set('b1', { $type: 'Task', team: 'b' });
    let asked = 0;
    const scopes = () => {
      asked++;
      return ['a', 'b'];
    };
    const unit = mount(host, { query: true, scopes });
    let revoking = null;
    // The scope function is what a scoped read asks of every row: taken back in the middle of it.
    const { query } = unit;
    const inner = host[CURSOR];
    const value = (...args) => {
      revoking ??= Promise.resolve().then(() => host.sync.revoke('phone', ['a']));
      return inner.apply(host, args);
    };
    Object.defineProperty(host, CURSOR, { value });
    const hello = { node: 'phone', version: 1, scopes: ['a', 'b'], scoped: true };
    const { rows } = await new MemoryLink({ query }).call('syncom/query', { entity: 'Task', hello });
    await revoking;
    assert.deepStrictEqual([rows.map(({ sid }) => sid), asked], [['b1'], 1], 'its user asked about once');
  });
});
