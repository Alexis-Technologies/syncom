'use strict';

// What the storage lends its write paths and its plugins' methods (`core`,
// Storage#lend): every member named here, the object frozen. A member added
// or taken away changes this list on purpose — the core is a seam, and a
// seam that grows unnoticed is how it reached fifty-odd members.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase } = require('../../src/index.js');
const { memory } = require('../../src/memory/memory.js');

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
});
