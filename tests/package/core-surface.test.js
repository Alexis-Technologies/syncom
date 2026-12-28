'use strict';

// What the storage lends its write paths and its plugins' methods (`core`,
// Storage#lend): every member named here, the object frozen. A member added
// or taken away changes this list on purpose — the core is a seam, and a
// seam that grows unnoticed is how it reached fifty-odd members.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase } = require('../../src/index.js');
const { memory } = require('../../src/memory/memory.js');
const { SOURCE } = require('../../src/symbols.js');

const MEMBERS = [
  'actorOf',
  'ahead',
  'aheadMax',
  'alive',
  'backoff',
  'catalog',
  'chain',
  'clock',
  'commit',
  'commitNow',
  'conflicted',
  'conflicts',
  'current',
  'cursor',
  'defer',
  'deferred',
  'definitionOf',
  'drain',
  'editing',
  'emit',
  'entities',
  'entries',
  'fingerprintOf',
  'flushDeferred',
  'forget',
  'hash',
  'hook',
  'hooks',
  'inflight',
  'invalid',
  'kindOf',
  'land',
  'landed',
  'landing',
  'lay',
  'learnOrigins',
  'limits',
  'listening',
  'log',
  'logger',
  'many',
  'maxSkew',
  'nodeId',
  'observe',
  'on',
  'otel',
  'persist',
  'pipelined',
  'plugins',
  'proofs',
  'refresh',
  'relaid',
  'reread',
  'retries',
  'retryFor',
  'run',
  'saveCatalog',
  'scopeOf',
  'scoped',
  'scrub',
  'seal',
  'seqOf',
  'settled',
  'siblings',
  'sidFields',
  'sign',
  'signatures',
  'tags',
  'transact',
  'unpersisted',
  'upgrade',
  'verify',
  'version',
  'view',
  'warm',
  'write',
];

// What the facade hands the blocks through `db[SOURCE]` (a cursor, a host, cleanup, the pipelines, the connectors…):
// a seam of its own, its members named here as the core's are — ~47 grew there with nothing to hold them.
const SOURCE_MEMBERS = [
  'adoptWord',
  'advise',
  'alive',
  'all',
  'alone',
  'blobStore',
  'candidates',
  'cardinality',
  'checkOps',
  'closing',
  'definition',
  'definitions',
  'digest',
  'entriesOf',
  'entry',
  'estimate',
  'foldMany',
  'folded',
  'forget',
  'forgetMany',
  'generation',
  'guard',
  'heldSids',
  'indexed',
  'indexes',
  'live',
  'load',
  'loadHeld',
  'loadMany',
  'logger',
  'nodes',
  'otel',
  'planned',
  'posting',
  'proofsOf',
  'purgeMany',
  'readableOf',
  'reading',
  'recordsOf',
  'refresh',
  'row',
  'scan',
  'scopesOf',
  'sealed',
  'searches',
  'sids',
  'slotBound',
  'subscribe',
  'topic',
  'transact',
  'undo',
  'wordOf',
];

describe('the core a storage lends', () => {
  it('should freeze the core a storage lends and give it the members this list names, no more', async (t) => {
    let lent = null;
    const spy = { name: 'spy', setup: () => ({}), methods: { peek: async (core) => void (lent = core) } };
    const storage = await createDatabase({ fsi: memory(), lock: false, logger: false, plugins: [spy] });
    t.after(() => storage.close());
    await storage.peek();
    assert.ok(Object.isFrozen(lent));
    assert.deepStrictEqual(Object.keys(lent).sort(), MEMBERS);
  });

  it('should freeze the seam the facade hands its blocks and give it the members this list names, no more', async (t) => {
    const storage = await createDatabase({ fsi: memory(), lock: false, logger: false });
    t.after(() => storage.close());
    const source = storage[SOURCE];
    assert.ok(Object.isFrozen(source));
    assert.strictEqual(storage[SOURCE], source, 'made once');
    assert.deepStrictEqual(Object.keys(source).sort(), SOURCE_MEMBERS);
  });
});
