'use strict';

// Whose node is whose, on a host that knows its users (`unit({ nodes: 'bind' })`): the first user a node greets as has
// it, and nobody else may greet as it — its id is only what a caller says, and by it go the revocations, the echoes a
// feed leaves out and the rules an application writes. One row a node in the `nodes` namespace of the kv
// (`{ v, node, principal, at, released }` under the hash of the id: an id is any 128 characters, a key a file's name),
// read from the medium at every hello, so every instance over it sees one answer; made under a lock where several
// write. Hubs of one shared log tell each other whole rows (`sync.sharedLog`), and two rows of one node merge to one
// whatever order they come in, twice or late: a binding made before the last release is over, and of the others the
// earliest stands. Requires engine.js, shape.js, symbols.js and crypto/digest.js only.

const { kvNamespace } = require('../engine.js');
const { isPlainObject } = require('../shape.js');
const { DB, SOURCE } = require('../symbols.js');
const { hashText } = require('../crypto/digest.js');

const NAMESPACE = 'nodes';
const FORMAT = 1;
// How long a row's turn among the instances over one database is waited for: a hello is told to ask again rather than
// held for as long as a dead instance's lease lasts.
const TURN_TIMEOUT = 10_000;

// Nobody's: not bound since its last release, `released` (0 for none).
const nobodys = (released) => ({ principal: null, at: 0, released });

const rowOf = (text) => {
  if (text === null) return nobodys(0);
  try {
    const row = JSON.parse(text);
    if (isPlainObject(row) && Number.isFinite(row.at) && Number.isFinite(row.released)) {
      const { principal, at, released } = row;
      if (principal === null || typeof principal === 'string') return { principal, at, released };
    }
  } catch {
    // Torn, as below.
  }
  // Somebody's still, and nobody's to greet as (no principal has the id '') until it is released or another hub's row
  // says whose.
  return { principal: '', at: Infinity, released: 0 };
};

const isBound = ({ principal, at }, released) => principal !== null && at > released;

// Two rows of one node as one: the last release of both, and of the bindings made after it the earliest (of one moment
// the lesser name). In any order and any number of times the same.
const mergeRows = (a, b) => {
  const released = Math.max(a.released, b.released);
  let kept = isBound(a, released) ? a : null;
  if (isBound(b, released)) {
    if (kept === null || b.at < kept.at || (b.at === kept.at && b.principal < kept.principal)) kept = b;
  }
  return kept === null ? nobodys(released) : { principal: kept.principal, at: kept.at, released };
};

const isSameRow = (a, b) => a.principal === b.principal && a.at === b.at && a.released === b.released;

class NodeBindings {
  #storage;
  #kv;
  #tell;
  // The rows being written here, by key: one after another, so two hellos of one node at once are one binding.
  #writing = new Map();

  /** `tell(row)`: a row written here by `claim` or `release`, `{ node, principal, at, released }`. */
  constructor(storage, tell) {
    this.#storage = storage;
    this.#kv = kvNamespace(storage[DB].kv, NAMESPACE);
    this.#tell = tell;
  }

  /** Whose `node` is: the user's id, or null for nobody's yet. */
  async ownerOf(node) {
    return (await this.#read(hashText(node))).principal;
  }

  /** Whether `node` is `principal`'s from here on: bound to it now where it was nobody's. */
  claim(node, principal) {
    const key = hashText(node);
    return this.#exclusive(key, async () => {
      const held = await this.#read(key);
      if (held.principal !== null) return held.principal === principal;
      // Past the release it follows, whatever the clocks of the two hubs say.
      const row = { principal, at: Math.max(Date.now(), held.released + 1), released: held.released };
      await this.#write(key, node, row);
      this.#storage.logger.info({ event: 'sync.node.bound', node });
      this.#tell({ node, ...row });
      return true;
    });
  }

  /** `node` nobody's again: whoever greets as it next has it. True where it was somebody's. */
  release(node) {
    const key = hashText(node);
    return this.#exclusive(key, async () => {
      const held = await this.#read(key);
      if (held.principal === null) return false;
      const row = nobodys(Number.isFinite(held.at) ? held.at : Date.now());
      await this.#write(key, node, row);
      this.#storage.logger.info({ event: 'sync.node.released', node });
      this.#tell({ node, ...row });
      return true;
    });
  }

  /** Another hub's row, read from the shared log. Answers whose the node is after it. */
  async adopt({ node, ...told }) {
    const key = hashText(node);
    // Most say what is here: another instance over this medium wrote it, or the log is read again.
    const now = await this.#read(key);
    if (isSameRow(mergeRows(now, told), now)) return now.principal;
    return this.#exclusive(key, async () => {
      const held = await this.#read(key);
      const row = mergeRows(held, told);
      if (!isSameRow(row, held)) await this.#write(key, node, row);
      return row.principal;
    });
  }

  async #read(key) {
    return rowOf(await this.#kv.get(key));
  }

  #write(key, node, { principal, at, released }) {
    return this.#kv.put(key, JSON.stringify({ v: FORMAT, node, principal, at, released }), { atomic: true });
  }

  async #exclusive(key, fn) {
    const before = this.#writing.get(key) ?? Promise.resolve();
    const run = before.then(() => this.#storage[SOURCE].alone(`node.${key}`, fn, TURN_TIMEOUT));
    const settled = run.catch(() => {});
    this.#writing.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.#writing.get(key) === settled) this.#writing.delete(key);
    }
  }
}

module.exports = { NodeBindings };
