'use strict';

// What a host keeps of a node, a row each in a namespace of the kv: under the hash of the node's id — an id is any 128
// characters, a key a file's name — read from the MEDIUM every time, so that every instance over it sees one answer,
// and changed by one at a time, under a lock where several instances write. Whose a node is (nodes.js) and what was
// taken back from it (revocations.js) stand on it. Requires engine.js, symbols.js and crypto/digest.js only.

const { kvNamespace } = require('../engine.js');
const { DB, SOURCE } = require('../symbols.js');
const { hashText } = require('../crypto/digest.js');

const FORMAT = 1;
// How long a row's turn among the instances over one database is waited for: a hello is told to ask again rather than
// held for as long as a dead instance's lease lasts.
const TURN_TIMEOUT = 10_000;
// How many rows are read at once where every one is asked for.
const READS_AT_ONCE = 32;

class NodeRows {
  #storage;
  #kv;
  #namespace;
  // The rows being changed here, by key, one after another: two hellos of one node at once are one binding.
  #turns = new Map();

  constructor(storage, namespace) {
    this.#storage = storage;
    this.#kv = kvNamespace(storage[DB].kv, namespace);
    this.#namespace = namespace;
  }

  /** The row of `node` as it is written, or null for none. */
  read(node) {
    return this.#kv.get(hashText(node));
  }

  /** Every row there is, as it is written, in no order. */
  async *all() {
    const keys = await this.#kv.list();
    for (let i = 0; i < keys.length; i += READS_AT_ONCE) {
      const reads = [];
      for (let k = i; k < i + READS_AT_ONCE && k < keys.length; k++) reads.push(this.#kv.get(keys[k]));
      const texts = await Promise.all(reads);
      for (let k = 0; k < texts.length; k++) if (texts[k] !== null) yield texts[k];
    }
  }

  write(node, row) {
    return this.#kv.put(hashText(node), JSON.stringify({ v: FORMAT, node, ...row }), { atomic: true });
  }

  /** `fn()` with nobody else changing the row of `node`: what it reads is what it writes over. */
  async alone(node, fn) {
    const key = hashText(node);
    const before = this.#turns.get(key) ?? Promise.resolve();
    const run = before.then(() => this.#storage[SOURCE].alone(`${this.#namespace}.${key}`, fn, TURN_TIMEOUT));
    const settled = run.catch(() => {});
    this.#turns.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.#turns.get(key) === settled) this.#turns.delete(key);
    }
  }
}

module.exports = { NodeRows };
