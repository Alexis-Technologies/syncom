'use strict';

// The mesh is @alexify/syncom/testing's (src/testing/mesh.js). The repository's tests build their databases with a
// test context — `createStorage(t, name, options)` registers the close — so `createMesh` here takes `t` and the
// factory and hands the subpath's `createMesh` a factory of the subpath's shape; the rest is re-exported as it is.

const testing = require('../../src/testing/testing.js');

const createMesh = (t, names, edges, createStorage, options = {}) =>
  testing.createMesh(names, edges, {
    ...options,
    createStorage: (name, nodeOptions) => createStorage(t, name, nodeOptions),
  });

/**
 * Once the record at `db` names the attachment. A record and what is attached to it are two ops: a node that listens as
 * both are made has the record for as long as the second is on its way, and `attachments.get` answers null until then.
 */
const untilAttached = (db, sid, name, options) =>
  testing.waitUntil(async () => (await db.attachments.list(sid)).some((entry) => entry.name === name), options);

module.exports = {
  createMesh,
  settle: testing.settle,
  waitUntil: testing.waitUntil,
  sameVectors: testing.sameVectors,
  prng: testing.prng,
  untilAttached,
};
