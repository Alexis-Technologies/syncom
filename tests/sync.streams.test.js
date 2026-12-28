'use strict';

// What a node joined as state — a bootstrap's, a dump's — on its way to the
// nodes behind it (src/vector.js `opKey`, src/replication/apply.js `vouch`): its merges
// numbered by the source and the scope they are of, so what a peer is not
// sent is no hole in what it is; the word that a state covers a stream taken
// from the host a node reads alone, and said again as its own for whoever
// reads it. A gap that comes all the same is an `error`, never a log line.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { memoryEngine } = require('../src/memory/memory.js');
const { exportJSON, importJSON } = require('../src/dump/dump.js');
const { opKey, keyScope } = require('../src/vector.js');
const { packOps } = require('../src/sync/wire.js');
const { createMesh, settle, waitUntil } = require('./utils/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const scope = (id, data) => data.team ?? '*';
// A log that keeps next to nothing: who was never here bootstraps.
const compacting = { sync: { log: { rollAfter: 1 }, retention: { ops: 2 }, scope } };
const createStorage = async (t2, name, options = {}) => {
  const storage = await syncom.createDatabase({
    engine: memoryEngine(),
    path: name,
    logger: false,
    defer: 0,
    ...options,
    sync: { scope, ...options.sync },
  });
  t2.after(() => storage.close().catch(() => {}));
  return storage;
};
const meshOf = async (t2, names, nodes = {}, options = {}) => {
  const mesh = await createMesh(t2, names, [], createStorage, { nodes, ...options });
  const errors = [];
  for (const name of names) {
    mesh.get(name).sync.on('error', (error) => errors.push([name, error.code, error]));
  }
  const dial = async (from, to, extra = {}) => {
    await mesh.get(from).sync.addNode({ url: `mem://${to}`, ...extra });
    await mesh.get(from).sync.awaitInSync({ signal: AbortSignal.timeout(5000) });
  };
  return { mesh, errors, dial, get: (name) => mesh.get(name) };
};
const filled = async (db, count, teams = [undefined]) => {
  const ids = [];
  for (let i = 0; i < count; i++) {
    const team = teams[i % teams.length];
    ids.push(await db.insert(team === undefined ? { n: i } : { n: i, team }));
  }
  return ids;
};
const hasAll = (db, ids) => ids.every((id) => db.hasRecord(id));
const reaches = (db, id) => waitUntil(() => db.hasRecord(id));

describe('the stream of an op born of a snapshot', () => {
  it('should be its origin’s, by the source and the scope, and say its scope', () => {
    const key = (type, extra = {}) => opKey({ origin: 'B', seq: 1, type, ...extra });
    assert.strictEqual(key('merge', { from: 'A' }), 'B@~@A');
    assert.strictEqual(key('advance', { from: 'A' }), 'B@~@A');
    assert.strictEqual(key('merge', { from: 'A', scope: 'red' }), 'B@~@A@red');
    assert.strictEqual(key('merge'), 'B@~');
    assert.strictEqual(key('merge', { scope: 'red' }), 'B@~@@red');
    assert.strictEqual(key('set', { scope: 'red', from: 'A' }), 'B@red', 'any other op by its scope alone');
    for (const [name, expected] of [
      ['B', null],
      ['B@red', 'red'],
      ['B@~', null],
      ['B@~@A', null],
      ['B@~@A@red', 'red'],
      ['B@~@@red', 'red'],
    ]) {
      assert.strictEqual(keyScope(name), expected, name);
    }
  });

  it('should refuse a merge whose source is no node id: it would name another stream', async (t2) => {
    const db = await createStorage(t2, 'W');
    for (const from of ['A@red', '', 7]) {
      const op = { origin: 'B', seq: 1, ts: Date.now(), type: 'advance', from, vector: {} };
      assert.strictEqual((await db.applyRemote([op])).malformed, 1, JSON.stringify(from));
    }
  });
});

describe('a joined state on its way to the nodes behind', () => {
  it('should reach every node of a chain, and what its source writes after', async (t2) => {
    const { errors, dial, get } = await meshOf(t2, ['A', 'B', 'C', 'D', 'E'], { A: compacting });
    const ids = await filled(get('A'), 6);
    assert.ok(get('A').log.floor > 1);
    await dial('B', 'A');
    await dial('C', 'B');
    await dial('D', 'C');
    await dial('E', 'D');
    const late = await get('A').insert({ n: 'late' });
    for (const name of ['B', 'C', 'D', 'E']) {
      await reaches(get(name), late);
      assert.ok(hasAll(get(name), ids), name);
      assert.strictEqual(get(name).vector[get('A').nodeId], 7, `${name} counts every op of A`);
    }
    await settle(['A', 'B', 'C', 'D', 'E'].map(get));
    assert.deepStrictEqual(errors, []);
  });

  it('should take the word and the ops behind it in one page, in their order', async (t2) => {
    const { errors, dial, get } = await meshOf(t2, ['A', 'B', 'C', 'D'], { A: compacting });
    await filled(get('A'), 6);
    await dial('B', 'A');
    // Written before C ever reads B: B's advance and A's next ops come to C, and then to D, in one page.
    const late = await filled(get('A'), 3);
    await reaches(get('B'), late[2]);
    await dial('C', 'B');
    await dial('D', 'C');
    for (const name of ['C', 'D']) assert.ok(hasAll(get(name), late), name);
    assert.deepStrictEqual(errors, []);
  });

  it('should reach a client of one scope whole, and nothing of another', async (t2) => {
    const { errors, dial, get } = await meshOf(t2, ['A', 'B', 'C', 'D'], { A: compacting });
    const ids = await filled(get('A'), 12, ['blue', 'red', 'green']);
    const red = ids.filter((id, i) => i % 3 === 1);
    await dial('B', 'A');
    await dial('C', 'B', { scopes: ['red'] });
    await dial('D', 'C', { scopes: ['red'] });
    const late = await get('A').insert({ n: 'late', team: 'red' });
    for (const name of ['C', 'D']) {
      await reaches(get(name), late);
      assert.deepStrictEqual((await get(name).list()).sort(), [...red, late].sort(), name);
      const held = Object.keys(get(name).vector).filter((key) => keyScope(key) !== null);
      assert.ok(
        held.every((key) => keyScope(key) === 'red'),
        'no word on a scope it does not read',
      );
    }
    assert.deepStrictEqual(errors, []);
  });

  it('should reach the scoped clients of a hub a dump was merged into', async (t2) => {
    const { errors, dial, get } = await meshOf(t2, ['A', 'H', 'P']);
    const ids = await filled(get('A'), 9, ['blue', 'red', 'green']);
    await dial('P', 'H', { scopes: ['red'] });
    await importJSON(get('H'), JSON.parse(JSON.stringify(await exportJSON(get('A')))));
    const red = ids.filter((id, i) => i % 3 === 1);
    await waitUntil(() => hasAll(get('P'), red));
    assert.strictEqual((await get('P').list()).length, 3);
    assert.deepStrictEqual(errors, []);
  });

  it('should cross a node that reads two compacted hosts, each one’s state to the other', async (t2) => {
    const { dial, get } = await meshOf(t2, ['A', 'B', 'Y'], { A: compacting, Y: compacting });
    const a = await filled(get('A'), 6);
    const y = await filled(get('Y'), 6);
    await dial('B', 'A');
    await dial('B', 'Y');
    await waitUntil(() => hasAll(get('A'), y) && hasAll(get('Y'), a));
  });

  it('should reach every hub of a shared log and the clients of each', async (t2) => {
    const log = createMemorySharedLog();
    const hub = { sync: { sharedLog: log } };
    const { errors, dial, get } = await meshOf(t2, ['A', 'H', 'J', 'P', 'Q'], { A: compacting, H: hub, J: hub });
    const ids = await filled(get('A'), 6);
    await dial('P', 'J');
    await dial('H', 'A');
    await waitUntil(() => hasAll(get('J'), ids) && hasAll(get('P'), ids));
    await dial('Q', 'P');
    const late = await filled(get('A'), 2);
    for (const name of ['H', 'J', 'P', 'Q']) await waitUntil(() => hasAll(get(name), late));
    assert.deepStrictEqual(errors, []);
  });

  it('should come with its word behind it, in the one stream of its scope, at every node', async (t2) => {
    const { dial, get } = await meshOf(t2, ['A', 'B', 'C', 'D'], { A: compacting });
    await filled(get('A'), 18, ['red', 'blue', undefined]);
    await dial('B', 'A');
    await dial('C', 'B', { scopes: ['red'] });
    await dial('D', 'B');
    for (const name of ['B', 'C', 'D']) {
      const streams = new Map();
      for (const { op } of get(name).log.scan()) {
        if (op.type !== 'merge' && op.type !== 'advance') continue;
        const key = opKey(op);
        if (!streams.has(key)) streams.set(key, []);
        streams.get(key).push(op);
      }
      assert.ok(streams.size >= 2, name);
      for (const [key, ops] of streams) {
        const types = ops.map(({ type }) => type);
        assert.ok(types.lastIndexOf('merge') < types.indexOf('advance'), `${name} ${key}: ${types.join()}`);
        const scopes = new Set(ops.map((op) => op.scope ?? null));
        assert.strictEqual(scopes.size, 1);
        const [own] = scopes;
        const said = ops.filter(({ type }) => type === 'advance').flatMap(({ vector }) => Object.keys(vector));
        assert.ok(said.length > 0 && said.every((stream) => keyScope(stream) === own), `${name} ${key}`);
      }
    }
  });

  it('should say its own word only for what it took, and once', async (t2) => {
    const { dial, get } = await meshOf(t2, ['A', 'B', 'C'], { A: compacting });
    await filled(get('A'), 6, ['red', 'blue']);
    await dial('B', 'A');
    await dial('C', 'B', { scopes: ['red'] });
    const words = () =>
      get('C')
        .log.since()
        .filter((entry) => entry.op.type === 'advance' && entry.op.origin === get('C').nodeId);
    assert.deepStrictEqual(
      words().map(({ op }) => [op.from, op.vector]),
      [[get('B').nodeId, { [`${get('A').nodeId}@red`]: 3 }]],
      'nothing of blue, which it was not sent',
    );
    const applied = [];
    get('C').on('apply', (event) => applied.push([event.applied, event.ops.length]));
    const host = get('B').nodeId;
    const again = { origin: host, seq: words()[0].seq, ts: Date.now(), type: 'advance', from: 'Z', vector: { x: 4 } };
    await get('C').applyRemote([{ ...again, seq: 1 }], { adoptFrom: host });
    assert.strictEqual(words().length, 2);
    assert.deepStrictEqual(applied, [[1, 1]], 'its own op is none of the page’s');
    await get('C').applyRemote([{ ...again, seq: 2 }], { adoptFrom: host });
    assert.strictEqual(words().length, 2, 'nothing new in it: nothing to say');
  });
});

describe('a word that was in the log before anybody was to take it', () => {
  // B joined A's state and pushed it to X, which takes no word from a push: logged there, relayed, and granting nothing.
  const pushed = async (t2, names, options) => {
    const mesh = await meshOf(t2, names, { A: compacting }, options);
    const ids = await filled(mesh.get('A'), 6);
    await mesh.dial('B', 'A');
    await mesh.dial('B', 'X');
    await waitUntil(() => hasAll(mesh.get('X'), ids));
    return { ...mesh, ids };
  };

  it('should be taken once the node reads the one that said it', async (t2) => {
    const { errors, dial, get } = await pushed(t2, ['A', 'B', 'X']);
    const missed = await get('A').insert({ n: 'missed' });
    await waitUntil(() => errors.some(([, code]) => code === 'ALX_ERR_GAP'));
    errors.length = 0;
    await dial('X', 'B');
    const late = await get('A').insert({ n: 'late' });
    await waitUntil(() => hasAll(get('X'), [missed, late]));
    assert.deepStrictEqual(errors, []);
  });

  it('should be taken from its own node though another handed it on first', async (t2) => {
    const { errors, dial, get, ids } = await pushed(t2, ['A', 'B', 'X', 'C']);
    await dial('C', 'X');
    await waitUntil(() => hasAll(get('C'), ids));
    await dial('C', 'B');
    const late = await get('A').insert({ n: 'late' });
    await reaches(get('C'), late);
    assert.deepStrictEqual(
      errors.filter(([, , error]) => error.direction === 'pull'),
      [],
    );
  });

  it('should cover the scopes a node takes later', async (t2) => {
    const { errors, dial, get } = await meshOf(t2, ['A', 'B', 'C'], { A: compacting });
    const ids = await filled(get('A'), 12, ['blue', 'red']);
    await dial('B', 'A');
    await dial('C', 'B', { scopes: ['red'] });
    await get('C').sync.removeNode('mem://B');
    await dial('C', 'B', { scopes: ['red', 'blue'] });
    const late = await get('A').insert({ n: 'late', team: 'blue' });
    await waitUntil(() => hasAll(get('C'), [...ids, late]));
    assert.deepStrictEqual(errors, []);
  });

  it('should be said again to a host that names the pusher only now', async (t2) => {
    const engines = { B: memoryEngine(), X: memoryEngine() };
    const a = await createStorage(t2, 'A', compacting);
    let unit = null;
    const units = { 'mem://A': () => a.sync.unit({ access: 'public', scopes: '*' }), 'mem://X': () => unit };
    const connect = (node) => new MemoryLink(units[node.url]());
    const open = async (relays) => {
      const x = await createStorage(t2, 'X', { engine: engines.X });
      unit = x.sync.unit({ access: 'public', scopes: '*', prove: true, relays });
      const b = await createStorage(t2, 'B', { engine: engines.B, sync: { connect, autoStart: false } });
      const errors = [];
      b.sync.on('error', (error) => errors.push(error.code));
      await b.sync.start();
      return { x, b, errors };
    };
    const before = await open([]);
    const ids = await filled(a, 6);
    await before.b.sync.addNode({ url: 'mem://A' });
    await waitUntil(() => hasAll(before.b, ids));
    await before.b.sync.addNode({ url: 'mem://X' });
    await waitUntil(() => hasAll(before.x, ids));
    const missed = await a.insert({ n: 'missed' });
    await waitUntil(() => before.errors.includes('ALX_ERR_GAP'));
    const named = before.b.nodeId;
    await before.b.close();
    await before.x.close();
    const { x, b, errors } = await open([named]);
    const late = await a.insert({ n: 'late' });
    await waitUntil(() => hasAll(x, [missed, late]));
    assert.deepStrictEqual(errors, []);
    const said = b.log.since().filter(({ op }) => op.type === 'advance' && op.origin === b.nodeId);
    assert.strictEqual(said.length, 1, 'the same op again, not another');
  });
});

describe('the word of a node that pushes', () => {
  // B reads the compacted A and pushes to X; every unit is made of `unitOf(B's node id)`.
  const bridged = async (t2, unitOf) => {
    const engine = memoryEngine();
    const named = await createStorage(t2, 'B', { engine });
    const unit = unitOf(named.nodeId);
    await named.close();
    const { errors, dial, get } = await meshOf(t2, ['A', 'B', 'X'], { A: compacting, B: { engine } }, { unit });
    const ids = await filled(get('A'), 6);
    await dial('B', 'A');
    await dial('B', 'X');
    await waitUntil(() => hasAll(get('X'), ids));
    const late = await get('A').insert({ n: 'late' });
    await reaches(get('B'), late);
    return { errors, get, late };
  };

  it('should not be taken by a host that does not name it, and the pusher should hear which streams were not', async (t2) => {
    const { errors, get, late } = await bridged(t2, () => ({ access: 'public', scopes: '*' }));
    const gaps = () => errors.filter(([, code]) => code === 'ALX_ERR_GAP');
    await waitUntil(() => gaps().length > 0);
    assert.strictEqual(get('X').hasRecord(late), false);
    await get('A').insert({ n: 'later' });
    await settle([get('A'), get('B')]);
    assert.strictEqual(gaps().length, 1, 'once a stream, not once a page');
    const [name, , error] = gaps()[0];
    assert.strictEqual(name, 'B');
    assert.deepStrictEqual([error.direction, error.url], ['push', 'mem://X']);
    assert.deepStrictEqual(error.streams, { [get('A').nodeId]: { held: 0, offered: 7 } });
    // In sync by every other count: the gap is what says otherwise, until the stream goes on.
    await get('B').sync.awaitInSync();
    const view = () =>
      get('B')
        .sync.peers()
        .find(({ url }) => url === 'mem://X');
    assert.deepStrictEqual([view().pending, view().behind, Object.keys(view().gaps.pull)], [0, false, []]);
    assert.strictEqual(view().gaps.push[get('A').nodeId].held, 0);
    await get('X').sync.addNode({ url: 'mem://B' });
    await reaches(get('X'), late);
    await get('B').sync.sync();
    await waitUntil(() => Object.keys(view().gaps.push).length === 0);
  });

  it('should be taken by a host that names it as a relay, once its key is proved', async (t2) => {
    const unitOf = (node) => ({ access: 'public', scopes: '*', prove: true, relays: [node] });
    const { errors, get, late } = await bridged(t2, unitOf);
    await reaches(get('X'), late);
    assert.strictEqual(get('X').vector[get('A').nodeId], 7);
    assert.deepStrictEqual(errors, []);
  });

  it('should reach the writer through a hub that cannot write', async (t2) => {
    const log = createMemorySharedLog();
    const engine = memoryEngine();
    const writer = await createStorage(t2, 'HUB', { engine, sync: { sharedLog: log } });
    const follower = await createStorage(t2, 'HUB', { engine, readOnly: true, sync: { sharedLog: log } });
    const named = memoryEngine();
    const before = await createStorage(t2, 'B', { engine: named });
    const unit = follower.sync.unit({ access: 'public', scopes: '*', prove: true, relays: [before.nodeId] });
    await before.close();
    const a = await createStorage(t2, 'A', compacting);
    const ids = await filled(a, 6);
    const links = {
      'mem://A': () => new MemoryLink(a.sync.unit({ access: 'public', scopes: '*' })),
      'mem://F': () => new MemoryLink(unit),
    };
    const connect = (node) => links[node.url]();
    const b = await createStorage(t2, 'B', { engine: named, sync: { connect, autoStart: false } });
    const errors = [];
    for (const db of [b, writer, follower]) db.sync.on('error', (error) => errors.push(error.code));
    await b.sync.start();
    await b.sync.addNode({ url: 'mem://A' });
    await waitUntil(() => hasAll(b, ids));
    await b.sync.addNode({ url: 'mem://F', direction: 'push' }); // a follower serves no snapshot
    await waitUntil(() => hasAll(writer, ids));
    const late = await filled(a, 2);
    await waitUntil(() => hasAll(writer, late));
    assert.strictEqual(writer.vector[a.nodeId], 8);
    assert.deepStrictEqual(errors, []);
  });

  it('should hold back no stream of a scope the pusher does not write, at a hub that cannot write', async (t2) => {
    const log = createMemorySharedLog();
    const engine = memoryEngine();
    const writer = await createStorage(t2, 'HUB', { engine, sync: { sharedLog: log } });
    const follower = await createStorage(t2, 'HUB', { engine, readOnly: true, sync: { sharedLog: log } });
    const named = memoryEngine();
    const before = await createStorage(t2, 'B', { engine: named });
    const unit = follower.sync.unit({ access: 'public', scopes: '*', prove: true, relays: [before.nodeId] });
    await before.close();
    const a = await createStorage(t2, 'A', compacting);
    const ids = await filled(a, 6, ['blue', 'red']);
    const links = {
      'mem://A': () => new MemoryLink(a.sync.unit({ access: 'public', scopes: '*' })),
      'mem://F': () => new MemoryLink(unit),
    };
    const b = await createStorage(t2, 'B', { engine: named, sync: { connect: (node) => links[node.url]() } });
    await b.sync.addNode({ url: 'mem://A' });
    await waitUntil(() => hasAll(b, ids));
    await b.sync.addNode({ url: 'mem://F', direction: 'push', scopes: ['red'] });
    await waitUntil(() => writer.vector[`${a.nodeId}@red`] === 3);
    // B's state covers three ops of blue as well, which it does not write here: they are another client's to bring.
    const link = new MemoryLink(follower.sync.unit({ access: 'public', scopes: '*' }));
    await link.call('syncom/hello', { node: 'C', version: 1, scopes: ['blue'], scoped: true });
    const blue = (seq) => {
      const data = { team: 'blue', n: seq };
      return { origin: a.nodeId, seq, scope: 'blue', ts: Date.now() + seq, type: 'write', sid: `b${seq}`, data };
    };
    const answer = await link.call('syncom/push', { ops: packOps([blue(1), blue(2), blue(3)]) });
    assert.deepStrictEqual([answer.applied, answer.duplicates], [3, 0]);
    await waitUntil(() => hasAll(writer, ['b1', 'b2', 'b3']));
  });

  it('should ask for proof wherever it names one, and for a list of node ids', async (t2) => {
    const x = await createStorage(t2, 'X');
    for (const relays of [['b'], 'b', [7], ['b@c']]) {
      const prove = relays === 'b' || relays[0] !== 'b';
      assert.throws(() => x.sync.unit({ access: 'public', scopes: '*', prove, relays }), INVALID_ARGUMENT);
    }
    // Greeted under a name of the list, and never proved: nothing is taken of it at all.
    const link = new MemoryLink(x.sync.unit({ access: 'public', scopes: '*', prove: true, relays: ['b'] }));
    await link.call('syncom/hello', { node: 'b', version: 1, scoped: true });
    const ops = packOps([{ origin: 'b', seq: 1, ts: Date.now(), type: 'advance', from: 'A', vector: { victim: 9 } }]);
    await assert.rejects(link.call('syncom/push', { ops }), { code: 403 });
    assert.deepStrictEqual(x.vector, {});
  });
});

describe('a joined state and a host that has it', () => {
  const merges = (db) => db.log.since()?.filter(({ op }) => op.type === 'merge').length ?? 0;
  const words = (db) => db.log.since()?.filter(({ op }) => op.type === 'advance').length ?? 0;
  // Clients dial `mem://hub`, which the balancer hands to one hub or the other.
  const balanced = async (t2, count, sync = {}) => {
    const log = createMemorySharedLog();
    const hubs = [];
    for (const name of ['H', 'J']) hubs.push(await createStorage(t2, name, { sync: { sharedLog: log, ...sync } }));
    const units = hubs.map((db) => db.sync.unit({ access: 'public', scopes: '*' }));
    const at = { hub: 1 };
    const connect = () => new MemoryLink(units[at.hub]);
    const clients = [];
    const join = async () => {
      for (let i = 0; i < count; i++) {
        const client = await createStorage(t2, `P${i}`, { sync: { connect } });
        await client.sync.addNode({ url: 'mem://hub' });
        await client.sync.awaitInSync({ signal: AbortSignal.timeout(5000) });
        clients.push(client);
      }
    };
    const moveTo = async (hub) => {
      at.hub = hub;
      for (const client of clients) {
        await client.sync.enableNode('mem://hub', false);
        await client.sync.enableNode('mem://hub', true);
        await client.sync.awaitInSync({ signal: AbortSignal.timeout(5000) });
      }
    };
    return { log, hubs, clients, join, moveTo };
  };

  it('should not go back to the hubs of the log it was joined from, nor to their clients', async (t2) => {
    const { hubs, clients, join, moveTo } = await balanced(t2, 4);
    const ids = await filled(hubs[0], 20);
    await waitUntil(() => hasAll(hubs[1], ids));
    await join();
    const before = hubs.map((db) => db.log.length);
    await moveTo(0);
    const late = await hubs[1].insert({ n: 'late' });
    for (const client of clients) await reaches(client, late);
    assert.deepStrictEqual([hubs[0].log.length, hubs[1].log.length], [before[0] + 1, before[1] + 1]);
    for (const client of clients) assert.strictEqual(merges(client), 20, 'its own and nobody else’s');
    // Nothing waits for a hub to take what it was not sent: the client's own write still goes.
    const own = await clients[0].insert({ n: 'own' });
    await reaches(hubs[0], own);
    assert.strictEqual(clients[0].sync.pendingOps(), 0);
  });

  it('should cost a word a client, not a word a client of each, where one hub joined it', async (t2) => {
    const { hubs, clients, join, moveTo } = await balanced(t2, 5);
    await join();
    const a = await createStorage(t2, 'A', compacting);
    const ids = await filled(a, 6);
    const far = await createStorage(t2, 'FAR', {
      sync: { connect: () => new MemoryLink(a.sync.unit({ access: 'public', scopes: '*' })) },
    });
    await far.sync.addNode({ url: 'mem://A' });
    await waitUntil(() => hasAll(far, ids));
    const unit = far.sync.unit({ access: 'public', scopes: '*' });
    const before = clients.map(words);
    await hubs[0].applyRemote(
      far.log.since().map(({ op }) => JSON.parse(JSON.stringify(op))),
      { adoptFrom: far.nodeId },
    );
    for (const client of clients) await waitUntil(() => hasAll(client, ids));
    assert.ok(unit);
    const told = clients.map((client, i) => words(client) - before[i]);
    await moveTo(0);
    await moveTo(1);
    const late = await hubs[0].insert({ n: 'late' });
    for (const client of clients) await reaches(client, late);
    assert.deepStrictEqual(
      clients.map((client, i) => words(client) - before[i]),
      told,
      'no other client’s',
    );
  });

  it('should go to a host that lacks any of what it covers, whole', async (t2) => {
    const { errors, dial, get } = await meshOf(t2, ['A', 'B', 'X'], { A: compacting });
    const ids = await filled(get('A'), 6, ['red', 'blue']);
    await dial('B', 'A');
    // X has all of red and nothing of blue.
    const red = ids.filter((id, i) => i % 2 === 0);
    const asA = red.map((id, i) => {
      const data = { n: i * 2, team: 'red' };
      return { origin: get('A').nodeId, seq: i + 1, scope: 'red', ts: Date.now(), type: 'write', sid: id, data };
    });
    assert.strictEqual((await get('X').applyRemote(asA)).applied, 3);
    await dial('B', 'X');
    await waitUntil(() => hasAll(get('X'), ids));
    assert.strictEqual(merges(get('X')), 6);
    assert.deepStrictEqual(errors, []);
  });

  it('should go to a host it was not sent to before, once it says what the host lacks', async (t2) => {
    const { dial, get } = await meshOf(t2, ['A', 'B', 'X'], { A: compacting });
    const ids = await filled(get('A'), 6);
    await dial('X', 'A');
    await dial('B', 'A');
    await dial('B', 'X');
    assert.strictEqual(merges(get('X')), 6, 'X has what B joined: B hands it nothing');
    // B reads of A on, its cursor lost: a state anew, of which X has no op yet.
    await get('X').sync.enableNode('mem://A', false);
    await get('B').sync.removeNode('mem://A');
    const more = await filled(get('A'), 6);
    await dial('B', 'A');
    await waitUntil(() => hasAll(get('B'), more));
    await waitUntil(() => hasAll(get('X'), [...ids, ...more]));
  });
});

describe('the vector a peer is told', () => {
  const foreign = (vector, taken) =>
    Object.keys(vector).filter((key) => keyScope(key) !== null && !taken.includes(keyScope(key)));

  it('should name the scopes it was granted and no other, at hello and beside a snapshot, whatever the host holds', async (t2) => {
    const { dial, get } = await meshOf(t2, ['A', 'B'], { A: compacting });
    await filled(get('A'), 30, ['red', 'blue', 'green', 'grey', 'gold']);
    await dial('B', 'A');
    const link = new MemoryLink(get('B').sync.unit({ access: 'public', scopes: '*' }));
    const { vector } = await link.call('syncom/hello', { node: 'P', version: 1, scopes: ['red'], scoped: true });
    assert.ok(Object.keys(vector).some((key) => keyScope(key) === 'red'));
    assert.deepStrictEqual(foreign(vector, ['red']), []);
    const page = await link.call('syncom/snapshot', { cursor: null, scopes: ['red'] });
    assert.deepStrictEqual(foreign(page.vector, ['red']), []);
    // Nor a word it reads in the feed.
    await dial('A', 'B', { scopes: ['red'], direction: 'pull' });
    const words = get('B')
      .log.since()
      .filter(({ op }) => op.type === 'advance');
    for (const { op } of words) assert.deepStrictEqual(foreign(op.vector, [op.scope ?? '*']), []);
  });

  it('should say nothing to a host of the scopes its node does not ask that host for', async (t2) => {
    const heard = [];
    const { dial, get, mesh } = await meshOf(t2, ['A', 'P']);
    const { hello } = mesh.units.get('A');
    const { handler } = hello;
    hello.handler = (context, args) => {
      heard.push(args.vector);
      return handler(context, args);
    };
    await filled(get('P'), 6, ['red', 'blue']);
    await dial('P', 'A', { scopes: ['red'] });
    const own = get('P').nodeId;
    assert.deepStrictEqual(Object.keys(heard.at(-1)).sort(), [`${own}@blue`, `${own}@red`], 'its own streams, whole');
    await get('P').applyRemote([
      { origin: 'Z', seq: 1, ts: Date.now(), type: 'write', sid: 'z1', scope: 'blue', data: { team: 'blue' } },
    ]);
    await get('P').sync.enableNode('mem://A', false);
    await get('P').sync.enableNode('mem://A', true);
    await waitUntil(() => heard.length > 1);
    assert.deepStrictEqual(foreign(heard.at(-1), ['red']), [`${own}@blue`]);
  });

  it('should still tell a node what the host holds of its own streams in a scope it asks for no more', async (t2) => {
    const engine = memoryEngine();
    const { get, dial } = await meshOf(t2, ['A', 'P'], { P: { engine } });
    await filled(get('P'), 4, ['red', 'blue']);
    await dial('P', 'A', { scopes: ['red', 'blue'] });
    const { vector } = await new MemoryLink(get('A').sync.unit({ access: 'public', scopes: '*' })).call(
      'syncom/hello',
      {
        node: get('P').nodeId,
        version: 1,
        scopes: ['red'],
        scoped: true,
      },
    );
    assert.strictEqual(vector[`${get('P').nodeId}@blue`], 2);
  });
});

describe('a gap in a feed', () => {
  it('should stand in peers() until the stream goes on, through a restart too', async (t2) => {
    const engine = memoryEngine();
    const host = await createStorage(t2, 'H');
    const connect = () => new MemoryLink(host.sync.unit({ access: 'public', scopes: '*' }));
    const op = (seq) => ({ origin: 'Z', seq, ts: Date.now() + seq, type: 'write', sid: `z${seq}`, data: { seq } });
    const client = await createStorage(t2, 'C', { engine, sync: { connect } });
    client.sync.on('error', () => {});
    await client.sync.addNode({ url: 'mem://H' });
    await host.log.append([op(3)]);
    await host.insert({ n: 1 });
    const gaps = (db) => db.sync.peers()[0]?.gaps;
    await waitUntil(() => gaps(client).pull.Z !== undefined);
    assert.deepStrictEqual(gaps(client), { pull: { Z: { held: 0, offered: 3 } }, push: {} });
    await client.sync.awaitInSync();
    await client.close();
    const again = await createStorage(t2, 'C', { engine, sync: { connect } });
    await waitUntil(() => gaps(again) !== undefined);
    assert.deepStrictEqual(gaps(again).pull, { Z: { held: 0, offered: 3 } }, 'the cursor is past it');
    await again.applyRemote([op(1), op(2), op(3)]);
    assert.deepStrictEqual(gaps(again).pull, {});
  });

  it('should be told as an error, once a stream, with what is held and what came', async (t2) => {
    const { errors, dial, get } = await meshOf(t2, ['H', 'C']);
    await get('H').insert({ n: 1 });
    await dial('C', 'H');
    // A host that lost part of its log, and says so in nothing it sends: ops of Z from the fifth on.
    const op = (seq) => ({ origin: 'Z', seq, ts: Date.now() + seq, type: 'write', sid: `z${seq}`, data: { seq } });
    const feed = get('H').log;
    await feed.append([op(5)]);
    await get('H').insert({ n: 2 });
    await waitUntil(() => errors.length > 0);
    await feed.append([op(6)]);
    // Behind the second gap: C has read past it, and said nothing more.
    const after = await get('H').insert({ n: 3 });
    await reaches(get('C'), after);
    assert.deepStrictEqual(
      errors.map(([name, code]) => [name, code]),
      [['C', 'ALX_ERR_GAP']],
    );
    const [[, , error]] = errors;
    assert.deepStrictEqual([error.direction, error.url], ['pull', 'mem://H']);
    assert.deepStrictEqual(error.streams, { Z: { held: 0, offered: 5 } });
  });

  it('should be told by a hub that reads one in its topic, once a stream', async (t2) => {
    const log = createMemorySharedLog();
    const hub = await createStorage(t2, 'H', { sync: { sharedLog: log } });
    const errors = [];
    hub.sync.on('error', (error) => errors.push(error));
    const entry = (seq) => {
      const op = { origin: 'Z', seq, ts: Date.now() + seq, type: 'write', sid: `z${seq}`, data: { seq } };
      return JSON.stringify({ v: 1, node: 'other-hub', ops: packOps([op]) });
    };
    const topic = 'syncom';
    for (const seq of [5, 6]) await log.append(topic, entry(seq), { headers: { by: 'another' } });
    await log.append(topic, entry(1), { headers: { by: 'another' } });
    await reaches(hub, 'z1');
    assert.strictEqual(errors.length, 1);
    const [error] = errors;
    assert.deepStrictEqual([error.code, error.reason], ['ALX_ERR_SHARED_LOG_FAILED', 'gap']);
    assert.deepStrictEqual(error.streams, { Z: { held: 0, offered: 5 } });
    // A hub started again tells what it finds anew.
    await hub.sync.stop();
    await hub.sync.start();
    await log.append(topic, entry(7), { headers: { by: 'another' } });
    await waitUntil(() => errors.length > 1);
    assert.deepStrictEqual(errors[1].streams, { Z: { held: 1, offered: 7 } });
  });
});
