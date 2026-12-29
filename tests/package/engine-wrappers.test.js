'use strict';

// Every wrapper of an engine's database hands on every member of the contract it is given, or names it here with
// the reason it does not (decision 12 of review №12): a member added to the contract and passed by one wrapper
// alone was lost under the others in silence — `sweep` under the blobs wrapper and the port, `held` over the port,
// a row's `fresh` under the at-rest wrapper. A model database with every member, optional ones included, goes
// through each; what comes out is held to it.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { MessageChannel } = require('node:worker_threads');
const { readOnlyDb, leasedDb } = require('../../src/readonly.js');
const { slotView } = require('../../src/slot.js');
const { atRest } = require('../../src/encryption/encryption.js');
const { blobsEngine, memoryBlobs } = require('../../src/blobs/blobs.js');
const { serveEngine, connectEngine } = require('../../src/engines/engines.js');
const { capabilitiesOf } = require('../../src/engine.js');

const NOOP = async () => null;
const store = (names) => Object.fromEntries(names.map((name) => [name, NOOP]));

// The capabilities of a medium that has every member the contract names.
const CAPABILITIES = capabilitiesOf({
  lock: 'native',
  shared: true,
  exclusiveCreate: true,
  changeStream: true,
  indexes: true,
  catalogRows: true,
  uniques: true,
  blobs: true,
  concurrent: true,
});

// A database with every member: the stores, and each optional one.
const modelDb = (path = 'model') => ({
  path,
  capabilities: CAPABILITIES,
  fsi: store(['read', 'write', 'list']),
  kv: store(['get', 'has', 'list', 'put', 'remove', 'create']),
  records: store(['get', 'getMany', 'raw', 'has', 'sids']),
  pieces: store(['get', 'getMany', 'remove']),
  copies: store(['get', 'has', 'sids', 'put', 'remove', 'drop']),
  log: {
    journaled: false,
    sealedTo: 0,
    open: [],
    segments: [],
    corrupt: 0,
    health: { journaled: false, open: 0, torn: 0, lost: false },
    ...store(['load', 'append', 'seal', 'sealed', 'drop', 'saveIndex', 'scrub']),
  },
  catalog: store(['load', 'save', 'rows']),
  uniques: store(['get', 'list', 'count']),
  blobs: store(['get', 'has', 'list', 'put', 'remove']),
  changes: { subscribe: () => () => {} },
  write: async () => ({ assigned: new Map() }),
  estimate: async () => ({ usage: 0, quota: 0 }),
  lock: NOOP,
  mutex: NOOP,
  held: async () => ({ lock: false, names: [] }),
  sweep: async () => 0,
  close: NOOP,
});

const modelEngine = () => ({
  name: 'model',
  capabilities: CAPABILITIES,
  open: async (path) => modelDb(path),
  remove: NOOP,
  close: NOOP,
});

// The members a database has, a store's as `store.method` (a backend, `fsi`, as one: its methods are its own).
const membersOf = (db) => {
  const out = [];
  for (const name of Object.keys(db)) {
    const member = db[name];
    if (typeof member === 'function') out.push(name);
    else if (member !== null && typeof member === 'object' && name !== 'capabilities' && name !== 'log') {
      out.push(name);
      if (name === 'fsi') continue;
      for (const method of Object.keys(member)) if (typeof member[method] === 'function') out.push(`${name}.${method}`);
    }
  }
  return out.sort();
};

// What each wrapper does not hand on, and why: nothing else may be missing, and nothing listed may be handed on.
const WRAPPERS = [
  {
    name: 'readOnlyDb',
    wrap: async () => readOnlyDb(modelDb(), () => new Error('read-only')),
    leaves: {
      lock: 'a follower holds no lease: the writer does, over the raw handle',
      sweep: 'the temporary files a crash left are the writer’s to take out, never a reader’s',
    },
  },
  {
    name: 'leasedDb',
    wrap: async () => leasedDb(modelDb(), () => true),
    leaves: { lock: 'the lease is taken over the raw handle before this wrapper is laid over it' },
  },
  { name: 'slotView', wrap: async () => slotView(modelDb(), 'a'), leaves: {} },
  {
    name: 'blobsEngine',
    wrap: async () => blobsEngine(modelEngine(), memoryBlobs()).open('model', { logger: null }),
    leaves: {},
  },
  {
    name: 'atRest',
    wrap: async () => atRest(modelEngine(), { key: new Uint8Array(32) }).open('model', { logger: null }),
    leaves: {
      fsi: 'a backend of its own would be read in the clear: the wrapper seals at its stores',
      catalog: 'indexes off: a sealed value indexes nothing the medium could read',
      'catalog.load': 'indexes off',
      'catalog.rows': 'indexes off',
      'catalog.save': 'indexes off',
      uniques: 'reservations off: a sealed value is no filter (a set that carries one is refused)',
      'uniques.count': 'reservations off',
      'uniques.get': 'reservations off',
      'uniques.list': 'reservations off',
    },
  },
  {
    name: 'the port',
    wrap: async (t) => {
      const { port1, port2 } = new MessageChannel();
      const served = serveEngine(modelEngine(), port1, { logger: false });
      const engine = await connectEngine(port2);
      t.after(() => {
        served.stop?.();
        port1.close();
        port2.close();
      });
      return engine.open('model', { logger: null });
    },
    leaves: {
      fsi: 'only bytes cross a port: a backend is the served side’s',
      estimate: 'the served side’s volume, not this side’s: not asked over the port',
      catalog: 'the catalog’s store does not cross (indexes and catalogRows false on this side)',
      'catalog.load': 'the catalog’s store does not cross',
      'catalog.rows': 'the catalog’s store does not cross',
      'catalog.save': 'the catalog’s store does not cross',
    },
  },
];

describe('the wrappers of an engine’s database', () => {
  it('should hand on every member of the contract through every wrapper, or say why not', async (t) => {
    const given = membersOf(modelDb());
    for (const wrapper of WRAPPERS) {
      const wrapped = await wrapper.wrap(t);
      const out = new Set(membersOf(wrapped));
      const missing = given.filter((member) => !out.has(member) && wrapper.leaves[member] === undefined);
      assert.deepStrictEqual(missing, [], `${wrapper.name} loses ${missing.join(', ')}`);
      const passed = Object.keys(wrapper.leaves).filter((member) => out.has(member));
      assert.deepStrictEqual(passed, [], `${wrapper.name} hands on what the list says it leaves`);
      await wrapped.close?.();
    }
  });

  it('should hand on what a row says of its record through the at-rest wrapper: fresh, its _id', async () => {
    const written = [];
    const engine = modelEngine();
    const recording = {
      ...engine,
      open: async (path) => ({
        ...modelDb(path),
        write: async (batch) => {
          written.push(batch);
          return { assigned: new Map() };
        },
      }),
    };
    const db = await atRest(recording, { key: new Uint8Array(32) }).open('model', { logger: null });
    const stored = { data: {}, meta: {}, timestamp: 1 };
    await db.write({
      records: [
        { sid: 'a', stored, fresh: true },
        { sid: 'b', stored, _id: 7 },
      ],
    });
    const rows = written[0].records;
    assert.deepStrictEqual([rows[0].fresh, rows[1]._id, rows[1].fresh], [true, 7, undefined]);
  });
});
