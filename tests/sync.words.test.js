'use strict';

// What backs a node's word on a joined state (src/word.js): the newest op of each stream it covers, its header and its
// signature. A word travels: whoever takes one says it again, so a false one, taken once, silenced a writer at every
// node behind — even where that node read the writer's ops from an honest host.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { memoryEngine } = require('../src/memory/memory.js');
const { headerOf } = require('../src/header.js');
const { createMesh, settle, waitUntil } = require('./utils/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');

const createStorage = async (t2, name, options = {}) => {
  const storage = await syncom.createDatabase({
    engine: memoryEngine(),
    path: name,
    logger: false,
    defer: 0,
    ...options,
  });
  t2.after(() => storage.close().catch(() => {}));
  return storage;
};
const compacting = { log: { rollAfter: 1 }, retention: { ops: 2 } };
const meshOf = async (t2, names, sync = {}, nodes = {}) => {
  const own = {};
  for (const name of names) own[name] = { sync: { ...sync, ...nodes[name] } };
  const mesh = await createMesh(t2, names, [], createStorage, { nodes: own });
  const errors = [];
  const get = (name) => mesh.get(name);
  for (const name of names) {
    get(name).on('error', (error) => errors.push([name, error.code, error]));
    get(name).sync.on('error', (error) => errors.push([name, error.code, error]));
  }
  const dial = async (from, to) => {
    await get(from).sync.addNode({ url: `mem://${to}` });
    await get(from).sync.awaitInSync({ signal: AbortSignal.timeout(5000) });
  };
  return { errors, dial, get };
};
const filled = async (db, count) => {
  const ids = [];
  for (let i = 0; i < count; i++) ids.push(await db.insert({ n: i }));
  return ids;
};
const proofOf = (op) => [headerOf(op), op.sig];
const newestOf = (db) => db.log.since().at(-1).op;

describe('a word that is false', () => {
  // X says V made a billion ops. H reads X; C reads H, and K, where V writes.
  const lied = async (t2, signatures, proofs) => {
    const { errors, dial, get } = await meshOf(t2, ['X', 'H', 'K', 'C', 'V'], { signatures });
    await dial('C', 'H');
    await dial('C', 'K');
    await dial('V', 'K');
    const first = await get('V').insert({ n: 1 });
    await waitUntil(() => get('C').hasRecord(first) && get('H').hasRecord(first));
    const [x, v] = [get('X'), get('V')];
    const word = { vector: { [v.nodeId]: 1e9 } };
    const said = proofs === undefined ? null : await proofs(x, v);
    const op = { origin: x.nodeId, seq: 1, ts: Date.now(), type: 'advance', from: 'Z', ...word };
    if (said !== null) op.proofs = said;
    // As X itself would make it: signed by its key, whatever it says.
    const { SIGNER } = require('../src/symbols.js');
    const { digest, headerText } = require('../src/header.js');
    await digest(op);
    op.sig = await x[SIGNER].signMessage(headerText(op));
    await x.log.append([op]);
    await x.insert({ n: 'x' });
    await dial('H', 'X');
    const late = await v.insert({ n: 'late' });
    await waitUntil(() => get('K').hasRecord(late));
    await settle([get('K'), get('C')]).catch(() => {});
    return { errors, get, late, v };
  };
  const unproven = (errors) => errors.filter(([, code]) => code === 'ALX_ERR_WORD_UNPROVEN');

  it('should be taken by nobody where every op is to be signed, and told', async (t2) => {
    const { errors, get, late, v } = await lied(t2, 'require');
    await waitUntil(() => get('C').hasRecord(late));
    assert.ok(get('H').vector[v.nodeId] < 1e9);
    const [[name, , error]] = unproven(errors);
    assert.strictEqual(name, 'H');
    assert.deepStrictEqual([error.from, error.missing, error.forged], [get('X').nodeId, 1, 0]);
    assert.deepStrictEqual(error.streams, [v.nodeId]);
  });

  it('should be refused for a proof that is another stream’s, an older op’s or nobody’s', async (t2) => {
    const proofs = {
      'another stream’s': (x) => proofOf(newestOf(x) ?? { origin: x.nodeId }),
      'an older op’s': (x, v) => proofOf(newestOf(v)),
      'one laid over': (x, v) => {
        const [header, sig] = proofOf(newestOf(v));
        return [header.with(2, 1e9), sig];
      },
    };
    for (const [what, make] of Object.entries(proofs)) {
      const { get, late } = await lied(t2, 'require', async (x, v) => {
        if (what === 'another stream’s') await x.insert({ n: 0 });
        return [make(x, v)];
      });
      await waitUntil(() => get('C').hasRecord(late)).catch(() => assert.fail(what));
    }
  });

  it('should be refused for a proof that does not check though none is asked for', async (t2) => {
    const { errors, get, late } = await lied(t2, 'verify', (x, v) => {
      const [header, sig] = proofOf(newestOf(v));
      return [[header.with(2, 1e9), sig]];
    });
    await waitUntil(() => get('C').hasRecord(late));
    assert.deepStrictEqual([unproven(errors)[0][2].missing, unproven(errors)[0][2].forged], [0, 1]);
  });
});

describe('a word that is true', () => {
  it('should be proved along a chain whose every log let go of the ops it covers', async (t2) => {
    const names = ['A', 'B', 'C', 'D', 'E'];
    const { errors, dial, get } = await meshOf(t2, names, { signatures: 'require', ...compacting });
    const ids = await filled(get('A'), 8);
    for (let i = 1; i < names.length; i++) {
      await dial(names[i], names[i - 1]);
      // The log moves on past what was joined: what proves it is kept apart.
      ids.push(...(await filled(get(names[i]), 6)));
    }
    const late = await get('A').insert({ n: 'late' });
    for (const name of names.slice(1)) {
      await waitUntil(() => get(name).hasRecord(late));
      assert.ok(get(name).log.floor > 1, name);
    }
    assert.ok(ids.slice(0, 8).every((id) => get('E').hasRecord(id)));
    assert.deepStrictEqual(errors, []);
  });

  it('should be proved to every hub of a shared log, the one that cannot write among them, and to their clients', async (t2) => {
    const log = createMemorySharedLog();
    const signed = { signatures: 'require' };
    const engine = memoryEngine();
    const hub = { sync: { ...signed, sharedLog: log } };
    const writer = await createStorage(t2, 'HUB', { engine, ...hub });
    const follower = await createStorage(t2, 'HUB', { engine, readOnly: true, ...hub });
    const a = await createStorage(t2, 'A', { sync: { ...signed, ...compacting } });
    const ids = await filled(a, 6);
    const units = { 'mem://A': a, 'mem://W': writer, 'mem://F': follower };
    const connect = (node) => new MemoryLink(units[node.url].sync.unit({ access: 'public' }));
    const other = await createStorage(t2, 'OTHER', { sync: { ...hub.sync, connect } });
    const errors = [];
    const client = await createStorage(t2, 'C', { sync: { ...signed, connect } });
    for (const db of [writer, follower, other, client]) db.on('error', (error) => errors.push(error.code));
    await client.sync.addNode({ url: 'mem://W' });
    await client.sync.awaitInSync();
    await other.sync.addNode({ url: 'mem://A' });
    await waitUntil(() => [writer, client].every((db) => ids.every((id) => db.hasRecord(id))));
    const late = await a.insert({ n: 'late' });
    for (const db of [other, writer, client]) await waitUntil(() => db.hasRecord(late));
    // The hub that cannot write counts what its writer counts.
    const link = new MemoryLink(follower.sync.unit({ access: 'public', prove: false }));
    const hello = () => link.call('syncom/hello', { node: client.nodeId, version: 1 });
    await waitUntil(async () => (await hello()).vector[a.nodeId] === 7);
    assert.deepStrictEqual(errors, []);
  });

  it('should hold the next op of a stream to the one its proof names', async (t2) => {
    const { dial, get } = await meshOf(t2, ['A', 'B'], { signatures: 'require', ...compacting });
    await filled(get('A'), 6);
    const a = get('A').nodeId;
    await dial('B', 'A');
    assert.strictEqual(get('B').log.fingerprintOf(a, 6), get('A').log.fingerprintOf(a, 6));
  });

  it('should keep its proofs to whoever reads its node: a word handed on carries none', async (t2) => {
    const { dial, get } = await meshOf(t2, ['A', 'B', 'C'], { signatures: 'require' }, { A: compacting });
    await filled(get('A'), 6);
    await dial('B', 'A');
    await dial('C', 'B');
    const words = get('C')
      .log.since()
      .filter(({ op }) => op.type === 'advance');
    const proofs = new Map(words.map(({ op }) => [op.origin, op.proofs]));
    assert.strictEqual(proofs.get(get('B').nodeId), undefined);
    assert.strictEqual(proofs.get(get('C').nodeId).length, 1);
  });
});
