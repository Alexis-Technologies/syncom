'use strict';

// Whose a node is, and whose name its ops carry, on a host that knows its users: the first user a node greets as has
// it (`unit({ nodes })`), a user's node pushes its own ops alone, and an op names its author by the user behind it
// (`unit({ actor })`).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { DB } = require('../src/symbols.js');
const { HOST } = require('../src/sync/halves.js');
const { packOps } = require('../src/sync/wire.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { waitUntil } = require('./utils/mesh.js');
const { refusalOf } = require('./utils/refusal.js');

const ANN = { id: 'ann' };
const EVE = { id: 'eve' };

const open = async (t, options = {}) => {
  const db = await createDatabase({ engine: memoryEngine(), path: 'host', logger: false, defer: 0, ...options });
  t.after(() => db.close().catch(() => {}));
  return db;
};
const mount = (db, options = {}) => db.sync.unit({ access: 'public', scopes: '*', ...options });
const greet = async (unit, node, principal) => {
  const link = new MemoryLink(unit, { principal });
  await link.call('syncom/hello', { node, version: 1 });
  return link;
};
const CLAIMED = refusalOf(403, 'NODE_CLAIMED');
const op = (origin, seq, sid, extra = {}) => ({
  origin,
  seq,
  ts: Date.now() + seq,
  type: 'write',
  sid,
  data: { n: seq },
  ...extra,
});
const push = (link, ...ops) => link.call('syncom/push', { ops: packOps(ops) });

describe('Whose a node is', () => {
  it('should be its first user’s, across a restart too, until it is released', async (t) => {
    const engine = memoryEngine();
    const host = await open(t, { engine });
    const unit = mount(host);
    await greet(unit, 'phone', ANN);
    await greet(unit, 'phone', ANN);
    await assert.rejects(() => greet(unit, 'phone', EVE), CLAIMED);
    await greet(unit, 'tablet', EVE);
    // Nobody signs in here: nobody's name is taken, and none is asked.
    await greet(unit, 'phone', null);
    await host.close();
    const again = await open(t, { engine });
    const reopened = mount(again);
    await assert.rejects(() => greet(reopened, 'phone', EVE), CLAIMED);
    assert.strictEqual(await again.sync.release('phone'), true);
    assert.strictEqual(await again.sync.release('phone'), false);
    await greet(reopened, 'phone', EVE);
    await assert.rejects(() => greet(reopened, 'phone', ANN), CLAIMED);
    await assert.rejects(() => again.sync.release(''), { code: 'ALX_ERR_INVALID_ARGUMENT' });
  });

  it('should be one user’s of two that greet as it at once', async (t) => {
    const unit = mount(await open(t));
    const answers = await Promise.allSettled(['a', 'b', 'c', 'd'].map((id) => greet(unit, 'phone', { id })));
    assert.strictEqual(answers.filter((answer) => answer.status === 'fulfilled').length, 1);
  });

  it('should be one of as many as its user may have, where the unit says how many: the next is refused until one is released', async (t) => {
    const engine = memoryEngine();
    let host = await open(t, { engine });
    for (let i = 0; i < 3; i++) await greet(mount(host), `free-${i}`, ANN);
    await host.close();
    // Counted from what is bound already, by a host opened again.
    host = await open(t, { engine });
    const unit = mount(host, { limits: { nodesPerUser: 4 } });
    await greet(unit, 'phone', ANN);
    const full = refusalOf(429, 'NODES_PER_USER');
    await assert.rejects(() => greet(unit, 'desk', ANN), full);
    await greet(unit, 'phone', ANN);
    await greet(unit, 'desk', EVE);
    await host.sync.release('free-0');
    await greet(unit, 'laptop', ANN);
    await assert.rejects(() => greet(unit, 'desk-2', ANN), full);
    assert.throws(() => mount(host, { limits: { nodesPerUser: 1.5 } }), { name: 'ArgumentError' });
  });

  it('should be no more than its user may have, however many greet at once, and one the medium did not take is none', async (t) => {
    const host = await open(t);
    const unit = mount(host, { limits: { nodesPerUser: 2 } });
    const { kv } = host[DB];
    const { put } = kv;
    kv.put = (space, ...rest) =>
      space === 'nodes' ? Promise.reject(new Error('EIO')) : Reflect.apply(put, kv, [space, ...rest]);
    await assert.rejects(() => greet(unit, 'lost', ANN), refusalOf(503, 'UNDECIDED'));
    kv.put = put;
    const greeting = [];
    for (let i = 0; i < 50; i++) greeting.push(greet(unit, `n${i}`, i % 2 === 0 ? ANN : EVE));
    const answers = await Promise.allSettled(greeting);
    const taken = answers.filter(({ status }) => status === 'fulfilled').length;
    const checks = new Set(answers.flatMap(({ reason }) => reason?.details.check ?? []));
    assert.deepStrictEqual([taken, [...checks]], [4, ['NODES_PER_USER']]);
    assert.strictEqual((await kv.list('nodes')).length, 4);
  });

  it('should be counted ahead of the first hello, a few rows at a time', async (t) => {
    const host = await open(t);
    for (let i = 0; i < 100; i++) {
      await host.sync[HOST].adoptBinding({ node: `n${i}`, principal: 'ann', at: i + 1, released: 0 });
    }
    const { kv } = host[DB];
    const { get } = kv;
    let reading = 0;
    let most = 0;
    let reads = 0;
    kv.get = async (space, ...rest) => {
      if (space !== 'nodes') return Reflect.apply(get, kv, [space, ...rest]);
      reads++;
      most = Math.max(most, ++reading);
      await new Promise(setImmediate);
      reading--;
      return Reflect.apply(get, kv, [space, ...rest]);
    };
    const unit = mount(host, { limits: { nodesPerUser: 100 } });
    await waitUntil(() => reads === 100 && reading === 0);
    await assert.rejects(() => greet(unit, 'more', ANN), refusalOf(429, 'NODES_PER_USER'));
    assert.deepStrictEqual(
      [most, reads],
      [32, 102],
      'its own row alone, as it is asked whose it is and as it is bound',
    );
  });

  it('should be asked, never taken, by a read that carries its hello', async (t) => {
    const host = await open(t);
    const unit = mount(host, { query: true });
    const read = (node, principal) =>
      new MemoryLink(unit, { principal }).call('syncom/count', { entity: 'Task', hello: { node } });
    await read('report', ANN);
    await read('report', EVE);
    await greet(unit, 'report', ANN);
    await read('report', ANN);
    await assert.rejects(() => read('report', EVE), CLAIMED);
  });

  it('should be bound once its key is shown, under a proof: naming a node takes nobody’s', async (t) => {
    const host = await open(t);
    const unit = mount(host, { prove: true });
    // Eve names Ann's phone first, and cannot sign for it.
    const phone = await open(t, { path: 'phone' });
    const eve = await greet(unit, phone.nodeId, EVE);
    await assert.rejects(() => eve.call('syncom/prove', { sig: 'x'.repeat(86) }), refusalOf(403, 'BAD_PROOF'));
    const dialer = async (name, principal) => {
      const db = await open(t, {
        path: name,
        engine: name === 'phone' ? undefined : memoryEngine(),
        sync: { autoStart: false, connect: async () => new MemoryLink(unit, { principal }) },
      });
      await db.sync.addNode({ url: 'mem://host' });
      await db.sync.start();
      return db;
    };
    const mine = await dialer('laptop', ANN);
    await mine.sync.awaitInSync();
    await assert.rejects(() => greet(unit, mine.nodeId, EVE), CLAIMED);
  });

  it('should be the holder’s of its key alone, or nobody’s business, where the unit says so', async (t) => {
    const host = await open(t);
    const proving = host.sync.unit({ access: 'public', nodes: 'prove' });
    const hello = await new MemoryLink(proving, { principal: ANN }).call('syncom/hello', { node: 'x', version: 1 });
    assert.strictEqual(typeof hello.challenge, 'string');
    const loose = mount(host, { nodes: 'app' });
    await greet(loose, 'phone', ANN);
    await greet(loose, 'phone', EVE);
    for (const options of [{ nodes: 'mine' }, { nodes: 'prove', prove: false }, { actor: 'id' }]) {
      assert.throws(() => mount(host, options), { code: 'ALX_ERR_INVALID_ARGUMENT' });
    }
    const { createDatabase: lean } = require('../src/index.js');
    const { sync } = require('../src/sync/sync.js');
    const { host: hostPlugin } = require('../src/host/host.js');
    const plain = await lean({ engine: memoryEngine(), path: 'lean', logger: false, plugins: [sync, hostPlugin] });
    t.after(() => plain.close());
    assert.throws(() => plain.sync.unit({ nodes: 'prove' }), /signing plugin/);
  });

  it('should be refused as the host’s own fault where a principal has no id to bind it to', async (t) => {
    const errors = [];
    const logger = { debug() {}, info() {}, warn() {}, error: (entry) => errors.push(entry) };
    const unit = mount(await open(t, { logger }));
    for (const principal of [{ id: 7 }, { id: '' }, { peer: 'a' }]) {
      await assert.rejects(() => greet(unit, 'phone', principal), { code: 500, details: { check: 'PRINCIPAL_ID' } });
    }
    assert.deepStrictEqual(
      errors.map((entry) => entry.event),
      ['sync.principal.unnamed', 'sync.principal.unnamed', 'sync.principal.unnamed'],
    );
  });

  it('should be told now or asked again: a medium that does not answer binds nothing and refuses nobody for good', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    const { kv } = host[DB];
    const { get } = kv;
    kv.get = async (ns, key) => {
      if (ns === 'nodes') throw new Error('the disk is away');
      return get.call(kv, ns, key);
    };
    const undecided = { code: 503, details: { check: 'UNDECIDED' } };
    await assert.rejects(() => greet(unit, 'phone', ANN), undecided);
    kv.get = get;
    await greet(unit, 'phone', ANN);
  });

  it('should be one user’s on every hub of a shared log: told, released, and the earlier of two bound at once', async (t) => {
    const log = createMemorySharedLog();
    const hubs = [];
    for (const path of ['one', 'two']) hubs.push(await open(t, { path, sync: { sharedLog: log } }));
    const units = hubs.map((hub) => mount(hub));
    const ownersOf = async (node) => {
      const owners = [];
      for (const hub of hubs) {
        const rows = [];
        for (const key of await hub[DB].kv.list('nodes')) rows.push(JSON.parse(await hub[DB].kv.get('nodes', key)));
        owners.push(rows.find((row) => row.node === node)?.principal ?? null);
      }
      return owners;
    };
    await greet(units[0], 'phone', ANN);
    await waitUntil(async () => (await ownersOf('phone'))[1] === 'ann');
    await assert.rejects(() => greet(units[1], 'phone', EVE), CLAIMED);
    await hubs[1].sync.release('phone');
    await waitUntil(async () => (await ownersOf('phone'))[0] === null);
    // At both hubs at once, each before it hears of the other: the later one's session is over with its claim.
    await Promise.all([greet(units[0], 'tablet', ANN), greet(units[1], 'tablet', EVE)]);
    await waitUntil(async () => {
      const [first, second] = await ownersOf('tablet');
      return first !== null && first === second;
    });
    const [owner] = await ownersOf('tablet');
    await waitUntil(
      () => hubs.flatMap((hub) => hub.sync.sessions()).filter(({ node }) => node === 'tablet').length === 1,
    );
    const [session] = hubs.flatMap((hub) => hub.sync.sessions()).filter(({ node }) => node === 'tablet');
    assert.deepStrictEqual(session.principals, [owner]);
  });

  it('should be the same user’s whatever order the hubs hear of it in, twice or late', async (t) => {
    // Ann's, released, then Eve's; Bob bound it at another hub a moment after Eve.
    const rows = [
      { node: 'phone', principal: 'ann', at: 10, released: 0 },
      { node: 'phone', principal: null, at: 0, released: 10 },
      { node: 'phone', principal: 'eve', at: 20, released: 10 },
      { node: 'phone', principal: 'bob', at: 21, released: 0 },
    ];
    const orders = [
      [0, 1, 2, 3],
      [3, 2, 1, 0],
      [2, 0, 1, 0, 3],
      [1, 3, 0, 2, 0, 1],
    ];
    for (const [index, order] of orders.entries()) {
      const hub = await open(t, { path: `hub-${index}` });
      for (const at of order) await hub.sync[HOST].adoptBinding(rows[at]);
      const [key] = await hub[DB].kv.list('nodes');
      const { principal, at, released } = JSON.parse(await hub[DB].kv.get('nodes', key));
      assert.deepStrictEqual([principal, at, released], ['eve', 20, 10], `order ${order}`);
    }
  });

  it('should end what its former user has open once another has it', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    const ann = await greet(unit, 'phone', ANN);
    await host.sync.release('phone');
    // Nobody's yet: Ann's goes on.
    assert.strictEqual((await push(ann, op('phone', 1, 'before'))).applied, 1);
    await greet(unit, 'phone', EVE);
    assert.deepStrictEqual(
      host.sync.sessions().map(({ node, principals }) => [node, principals]),
      [['phone', ['eve']]],
    );
    await assert.rejects(() => push(ann, op('phone', 2, 'after')), refusalOf(428, 'HELLO_FIRST'));
  });

  it('should be nobody’s to greet as where its row is torn, until it is released', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    await greet(unit, 'phone', ANN);
    const [key] = await host[DB].kv.list('nodes');
    await host[DB].kv.put('nodes', key, '{"v":1,"no');
    for (const user of [ANN, EVE]) await assert.rejects(() => greet(unit, 'phone', user), CLAIMED);
    assert.strictEqual(await host.sync.release('phone'), true);
    await greet(unit, 'phone', ANN);
  });

  it('should be given away by no hub that cannot write', async (t) => {
    const engine = memoryEngine();
    const log = createMemorySharedLog();
    const writer = await open(t, { engine, sync: { sharedLog: log } });
    const follower = await open(t, { engine, readOnly: true, sync: { sharedLog: log } });
    const unit = mount(follower);
    await assert.rejects(() => greet(unit, 'phone', ANN), refusalOf(403, 'READ_ONLY'));
    await greet(mount(writer), 'phone', ANN);
    await greet(unit, 'phone', ANN);
    await assert.rejects(() => greet(unit, 'phone', EVE), CLAIMED);
    await assert.rejects(() => follower.sync.release('phone'), { code: 'ALX_ERR_READ_ONLY' });
  });
});

describe('What a user’s node may push', () => {
  it('should be its own ops alone: another node’s is refused and logged by nobody, one the host holds is a duplicate', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    const refused = [];
    host.sync.on('refused', ({ node, reason, count, principal }) => refused.push([node, reason, count, principal.id]));
    const ann = await greet(unit, 'phone', ANN);
    const eve = await greet(unit, 'tablet', EVE);
    const real = op('phone', 1, 'mine');
    const answer = await push(eve, op('phone', 1, 'forged'), op('tablet', 1, 'own'));
    assert.deepStrictEqual([answer.applied, answer.forged, answer.gaps], [1, 1, 0]);
    assert.deepStrictEqual(refused, [['tablet', 'forged', 1, 'eve']]);
    assert.strictEqual(host.vector.phone, undefined, 'its seq is free for the real one');
    assert.strictEqual((await push(ann, real)).applied, 1);
    const again = await push(eve, real);
    assert.deepStrictEqual([again.duplicates, again.forged], [1, 0]);
    assert.strictEqual(await host.get('forged'), null);
    // Where nobody signs in nothing is known of anybody, and a mesh relays as it does.
    const mesh = await greet(unit, 'relay', null);
    assert.strictEqual((await push(mesh, op('elsewhere', 1, 'relayed'))).applied, 1);
  });

  it('should be what others made too from a relay the unit names; any other keeps them, and is told so once', async (t) => {
    const host = await open(t);
    let unit = null;
    const link = async () => new MemoryLink(unit, { principal: { id: 'edge-service' } });
    const edge = await open(t, { path: 'edge', sync: { autoStart: false, connect: link } });
    unit = mount(host, { prove: true });
    const errors = [];
    edge.sync.on('error', (error) => errors.push(error));
    await edge.applyRemote([op('client', 1, 'before', { actor: 'ann' })]);
    await edge.sync.addNode({ url: 'mem://host' });
    await edge.sync.start();
    await edge.sync.awaitInSync();
    await edge.applyRemote([op('client', 2, 'after', { actor: 'ann' })]);
    const own = await edge.insert({ by: 'edge' });
    await waitUntil(() => host.hasRecord(own));
    assert.deepStrictEqual(
      errors.map(({ code, count, node }) => [code, count, node]),
      [['ALX_ERR_NOT_RELAYED', 1, host.nodeId]],
    );
    assert.deepStrictEqual(host.vector, { [edge.nodeId]: 1 });
    // Named, its key proved: its clients' ops cross with the names they carry, which this host cannot check.
    await edge.sync.enableNode('mem://host', false);
    unit = mount(host, { prove: true, relays: [edge.nodeId] });
    await edge.sync.enableNode('mem://host', true);
    await waitUntil(() => host.hasRecord('after'));
    assert.deepStrictEqual(host.vector, { [edge.nodeId]: 1, client: 2 });
    assert.strictEqual(errors.length, 1);
  });
});

describe('Whose name an op carries', () => {
  const pushed = async (t, options, actor, principal = ANN) => {
    const host = await open(t);
    const link = await greet(mount(host, options), 'phone', principal);
    const answer = await push(link, op('phone', 1, 'r', actor === undefined ? {} : { actor }));
    return { host, answer, isTaken: (await host.get('r')) !== null };
  };

  it('should be its user’s or nobody’s: another’s is refused, the stream goes on and the writer is told', async (t) => {
    assert.strictEqual((await pushed(t, {}, 'ann')).isTaken, true);
    assert.strictEqual((await pushed(t, {}, undefined)).isTaken, true, 'an op that names nobody says nothing wrong');
    const { host, answer, isTaken } = await pushed(t, {}, 'bob');
    assert.strictEqual(isTaken, false);
    assert.deepStrictEqual(
      answer.refused.map(({ reason, sid }) => [reason, sid]),
      [['actor', 'r']],
    );
    assert.deepStrictEqual(answer.records, [{ sid: 'r', data: null, meta: null, seen: { phone: 1 } }]);
    assert.deepStrictEqual([answer.gaps, answer.vector.phone], [0, 1]);
    assert.strictEqual(host.log.entriesOf('r')[0].op.withheld, true);
    // No name is free: what a dialer takes back it takes back with no op.
    assert.strictEqual((await pushed(t, {}, 'revert')).isTaken, false);
  });

  it('should be read off the principal as the unit says, or left alone', async (t) => {
    const mail = { id: 'u1', email: 'ann@example.com' };
    const byMail = { actor: (principal) => principal.email };
    assert.strictEqual((await pushed(t, byMail, 'ann@example.com', mail)).isTaken, true);
    assert.strictEqual((await pushed(t, byMail, 'u1', mail)).isTaken, false);
    assert.strictEqual((await pushed(t, { actor: false }, 'bob')).isTaken, true);
    // No name to hold it to: none is right.
    assert.strictEqual((await pushed(t, { actor: () => undefined }, 'ann')).isTaken, false);
  });

  it('should bring the writer back to what the host holds', async (t) => {
    const host = await open(t);
    const unit = mount(host);
    const link = new MemoryLink(unit, { principal: ANN });
    const db = await open(t, {
      path: 'phone',
      actor: () => 'bob',
      sync: { autoStart: false, connect: async () => link },
    });
    const errors = [];
    db.sync.on('error', (error) => errors.push(error));
    await host.set('r', { title: 'theirs' });
    await db.sync.addNode({ url: 'mem://host' });
    await db.sync.start();
    await waitUntil(() => db.hasRecord('r'));
    await db.update('r', { title: 'mine' });
    await waitUntil(() => errors.length > 0);
    assert.deepStrictEqual([errors[0].code, errors[0].reason], ['ALX_ERR_WRITE_REFUSED', 'actor']);
    await waitUntil(async () => (await db.get('r')).title === 'theirs');
    await db.sync.awaitInSync();
    assert.strictEqual(errors.length, 1);
    assert.strictEqual((await host.get('r')).title, 'theirs');
  });

  it('should be held by the writer behind a hub that cannot write, who hears whose push it is', async (t) => {
    const engine = memoryEngine();
    const log = createMemorySharedLog();
    const seen = [];
    const authorizeWrite = ({ peer }) => void seen.push(peer.principal?.id);
    const writer = await open(t, { engine, sync: { sharedLog: log, authorizeWrite } });
    const follower = await open(t, { engine, readOnly: true, sync: { sharedLog: log } });
    const refused = [];
    writer.sync.on('refused', ({ reason, principal, via }) => refused.push([reason, principal.id, via]));
    await greet(mount(writer), 'phone', ANN);
    const live = Object.assign(Object.create({ save() {} }), ANN, { roles: ['member'] });
    const link = await greet(mount(follower), 'phone', live);
    await push(link, op('phone', 1, 'mine', { actor: 'ann' }), op('phone', 2, 'bobs', { actor: 'bob' }));
    await waitUntil(() => writer.vector.phone === 2);
    assert.deepStrictEqual(await writer.get('mine'), { n: 1 });
    assert.strictEqual(await writer.get('bobs'), null);
    assert.deepStrictEqual(refused, [['actor', 'ann', 'inbox']]);
    assert.deepStrictEqual(seen, ['ann', 'ann']);
  });

  it('should be told by its id and what the unit picks to the hub that lands its push: nothing else of a session is in the log', async (t) => {
    const engine = memoryEngine();
    const log = createMemorySharedLog();
    const seen = [];
    const authorizeWrite = ({ peer }) => void seen.push(peer.principal);
    const writer = await open(t, { engine, sync: { sharedLog: log, authorizeWrite } });
    const lines = [];
    const logger = { debug() {}, info() {}, warn() {}, error: (line) => lines.push([line.event, line.option]) };
    const follower = await open(t, { engine, logger, readOnly: true, sync: { sharedLog: log } });
    const session = { id: 'ann', roles: ['member'], token: 'SECRET' };
    await greet(mount(writer), 'phone', session);
    const units = [
      mount(follower),
      mount(follower, { forward: ({ roles }) => ({ roles, id: 'eve' }) }),
      mount(follower, { forward: () => 'all of it' }),
    ];
    for (let i = 0; i < units.length; i++) {
      await push(await greet(units[i], 'phone', session), op('phone', i + 1, `r${i}`));
    }
    await waitUntil(() => seen.length === units.length);
    assert.deepStrictEqual(seen, [{ id: 'ann' }, { roles: ['member'], id: 'ann' }, { id: 'ann' }]);
    assert.strictEqual(JSON.stringify(log.entries('syncom.inbox')).includes('SECRET'), false);
    // One that throws is the host's own fault, said by its name; nothing is forwarded.
    const broken = await greet(mount(follower, { forward: ({ profile }) => profile.roles }), 'phone', session);
    await assert.rejects(() => push(broken, op('phone', 4, 'r4')), refusalOf(500, 'UNIT_FAILED'));
    const unnamed = await greet(mount(follower, { actor: ({ profile }) => profile.name }), 'phone', session);
    await assert.rejects(() => push(unnamed, op('phone', 4, 'r4')), refusalOf(500, 'UNIT_FAILED'));
    assert.deepStrictEqual(lines, [
      ['sync.unit.failed', 'forward'],
      ['sync.unit.failed', 'actor'],
    ]);
    assert.throws(() => mount(follower, { forward: 'roles' }), { name: 'ArgumentError' });
  });
});
