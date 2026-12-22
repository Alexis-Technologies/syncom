'use strict';

// Module-private entry points between a Database and the objects it hands out.
// A Record commits through the same path every other write takes (`COMMIT`)
// and is refreshed when the record changes underneath it (`REFRESH`); a
// Cursor reads through the storage's catalog seam (`SOURCE`); a subpath that
// folds patches (undo) or opens a fork (branch) reads the registry of
// plugins the storage runs with (`PLUGINS`); presence signs and verifies
// its updates through the node's identity (`SIGNER`: `{ id, signMessage,
// verifyMessage }` of the signing plugin, or null), and so does the sync
// manager a host's proof of this node's own op; the manager moves this
// node's own streams past a host's (`REWIND`, ALX_ERR_REWOUND) — the one way they
// move but by this node's writes. Symbols keep them off the public surface.
// No requires: shared by both halves.

const COMMIT = Symbol('syncom.commit');
const REFRESH = Symbol('syncom.refresh');
const SOURCE = Symbol('syncom.source');
// The cursor factory of the query plugin: `storage[CURSOR](entity, query, { source?, sealed? })` — the collection's
// sealed records left out unless `sealed` (the facade's collections ask; a host, an agent, a connector do not).
const CURSOR = Symbol('syncom.cursor');
const PLUGINS = Symbol('syncom.plugins');
const SIGNER = Symbol('syncom.signer');
const REWIND = Symbol('syncom.rewind');
// On a `transaction` event, the entries the turn left its records as (a Map by sid), for a text handle
// (src/text/handle.js) to take the storage's reading instead of applying every op again.
const ENTRIES = Symbol('syncom.entries');
// The engine's database (src/engine.js EngineDb) behind a Database: what the sync registry and a branch keep their files in.
const DB = Symbol('syncom.db');
// An option of a transaction's `update(sid, delta, { [CREATE]: true })` (src/state/state.js): a record absent here is
// made by the `set` — two nodes that make it keep each other's fields — and a deleted one is brought back by a
// whole-record write, the one op that revives; never ALX_ERR_NOT_FOUND. The registry's symbol, so /shared — which
// requires nothing of the core — carries it across a follower's recorded transaction by name.
const CREATE = Symbol.for('syncom.create');
// A listener of syncom's own on an emitter it hands out (src/emitter.js): a bare `off(name)` or `clear()` of the
// application's leaves it, and it counts against no cap. The registry's symbol, so a module that requires nothing
// of the core (src/observe.js, /shared, /store, the editor adapters) names it too.
const LISTEN = Symbol.for('syncom.listen');
// The methods the api plugins put on every collection (`collection: { methods, writers }` from `setup()`, src/writes.js
// `withCollectionMethods`): `database[COLLECTION_METHODS]` is the table, `{ methods, writers }`. The registry's symbol,
// so /shared — which requires nothing of the core — lays the same table on its SharedCollection.
const COLLECTION_METHODS = Symbol.for('syncom.collectionMethods');
// The hubs' shared log as the sync manager holds it (`manager[TOPIC]()`: its SharedHub, or null without
// `sync.sharedLog`) — what the storage's seam hands a pipeline of several writers, whose turns are the topic's.
const TOPIC = Symbol('syncom.topic');
// A transaction's `tx[WARM](sids)`: the records of a page of rows read ahead in ONE read of the engine
// (`records.getMany`), so the writes after it ask it for none — a bulk of the collection's, /mql's inserts and its
// writes by filter. A follower's recorded transaction (/shared) has none: its leader's has.
const WARM = Symbol('syncom.warm');
// A transaction's `tx[MINT](count)`: `count` sids minted ahead for the inserts of a page that name none, read ahead
// as `tx[WARM]` reads — ONE read of the engine, where each minted at its insert was a point read of its own (500 of
// 2 012 statements of an insertMany). An insert that names no sid takes the next of them; a sid left is never used.
const MINT = Symbol('syncom.mint');
// An option of a transaction's `update(sid, delta, { [VIEW]: reading })`: the record as its caller just read it in
// this transaction, taken as the reading the operators are decided over — no second read of it. And
// `tx[CHANGED](sid)`: the fields the transaction's ops changed in the record so far with the values they left (a
// field unset `undefined`), or null where they changed none. /mql's writes by filter count what an update changed
// of a reading by them; a follower's recorded transaction (/shared) has neither.
const VIEW = Symbol('syncom.view');
const CHANGED = Symbol('syncom.changed');

module.exports = {
  COMMIT,
  REFRESH,
  SOURCE,
  CURSOR,
  PLUGINS,
  SIGNER,
  REWIND,
  ENTRIES,
  DB,
  CREATE,
  LISTEN,
  COLLECTION_METHODS,
  TOPIC,
  WARM,
  MINT,
  VIEW,
  CHANGED,
};
