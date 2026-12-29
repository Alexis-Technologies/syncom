'use strict';

// The reservations of the unique keys the storage checks, over every engine that keeps them — memory, files,
// SQLite, IndexedDB, MongoDB (the fake) and an engine across a message port — through `/all` and through the lean
// core with the schema plugin given by hand.

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { MessageChannel } = require('node:worker_threads');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
require('./utils/quiet-sqlite.js');
const all = require('../src/all/all.js');
const core = require('../index.js');
const { schema } = require('../src/schema/schema.js');
const { filesEngine } = require('../src/fs/files.js');
const nodeFsi = require('../src/fsi.js');
const { sqliteEngine } = require('../src/sqlite/sqlite.js');
const { idbEngine } = require('../src/idb/idb.js');
const { mongoEngine } = require('../src/mongodb/mongodb.js');
const { serveEngine, remoteEngine } = require('../src/engines/engines.js');
const { createFakeMongo } = require('./utils/fake-mongo.js');
const { atRest } = require('../src/encryption/encryption.js');
const { memory } = require('../src/memory/memory.js');
const { runUniqueStorageTests } = require('./suites/unique-storage.js');

let n = 0;
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'syncom-uniques-'));
// Closed with the describe: an open port keeps the file's process, which would then end under --test-force-exit alone.
const ports = [];
const served = (inner) => {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1);
  serveEngine(inner, port1, { logger: false });
  return remoteEngine(port2, { name: inner.name, capabilities: inner.capabilities });
};
const withAll = { createDatabase: all.createDatabase };
// The lean core: the schema plugin by hand, nothing else.
const lean = { createDatabase: (options) => core.createDatabase({ ...options, plugins: [schema] }) };

describe('Unique reservations in the storage', () => {
  after(() => {
    for (const port of ports) port.close();
  });
  describe('over the memory engine', () => {
    runUniqueStorageTests(() => ({ engine: all.memoryEngine(), path: `m-${++n}` }), withAll);
  });
  describe('over the files engine', () => {
    runUniqueStorageTests(async () => ({ engine: filesEngine(nodeFsi), path: path.join(await tmp(), 'db') }), withAll);
  });
  describe('over SQLite', () => {
    runUniqueStorageTests(() => ({ engine: sqliteEngine(), path: `/s-${++n}` }), withAll);
  });
  describe('over IndexedDB', () => {
    runUniqueStorageTests(
      () => ({ engine: idbEngine({ indexedDB: new IDBFactory(), IDBKeyRange, channel: null }), path: `i-${++n}` }),
      withAll,
    );
  });
  describe('over MongoDB (the fake)', () => {
    runUniqueStorageTests(() => ({ engine: mongoEngine({ client: createFakeMongo() }), path: `g-${++n}` }), withAll);
  });
  describe('over an engine across a message port', () => {
    runUniqueStorageTests(() => ({ engine: served(all.memoryEngine()), path: `r-${++n}` }), withAll);
  });
  describe('through the lean core', () => {
    runUniqueStorageTests(() => ({ engine: all.memoryEngine(), path: `l-${++n}` }), lean);
  });
  it('should keep none over a sealed backend, where a file named by a digest would confirm a guessed value', async () => {
    const sealed = atRest(memory(), { key: new Uint8Array(32).fill(7) });
    assert.strictEqual(sealed.sealed, true);
    assert.strictEqual(filesEngine(sealed).capabilities.uniques, false);
    assert.strictEqual(filesEngine(memory()).capabilities.uniques, true);
    const handle = await filesEngine(sealed).open('sealed');
    assert.strictEqual(handle.uniques, undefined, 'no store to read them through');
    await assert.rejects(handle.write({ uniques: { put: [['U', 'e', '"x"', 'u1']] } }), { name: 'ArgumentError' });
    await handle.close();
    await assert.rejects(
      all.createDatabase({
        fsi: sealed,
        path: 'sealed',
        logger: false,
        unique: 'storage',
        schema: { entities: { U: { unique: ['e'] } } },
      }),
      { name: 'ArgumentError', message: /keeps no reservations/ },
    );
  });
});
