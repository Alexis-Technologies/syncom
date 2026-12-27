'use strict';

// What a host took back from a node for good (`sync.revoke`): never granted to it again, whoever holds it, after a
// restart too. A row a node (`revoked/<hash>`: `{ v, node, scopes }`), read at every hello: one file for them all was
// written anew at every revoke and, torn once, granted every node everything again. A row that does not read says that
// nobody can tell — the hello is refused for now, and nothing the node has is taken from it — until the scopes are said
// again. Requires rows.js and shape.js only.

const { NodeRows } = require('./rows.js');
const { isPlainObject } = require('../shape.js');

const scopesIn = (text) => {
  if (text === null) return new Set();
  const row = JSON.parse(text);
  if (!isPlainObject(row) || !Array.isArray(row.scopes)) throw new Error('A row of `revoked` that names no scopes');
  const scopes = new Set();
  for (let i = 0; i < row.scopes.length; i++) if (typeof row.scopes[i] === 'string') scopes.add(row.scopes[i]);
  return scopes;
};

class Revocations {
  #storage;
  #rows;
  // Taken back since the open, by node: what a hello that read the row before it was written goes by, and all there is
  // of a revocation the medium did not take.
  #here = new Map();

  constructor(storage) {
    this.#storage = storage;
    this.#rows = new NodeRows(storage, 'revoked');
  }

  /** The scopes taken back from `node`, as a Set. Rejects where nobody can tell. */
  async of(node) {
    const scopes = scopesIn(await this.#rows.read(node));
    // Looked at once the row is read: whatever was taken back meanwhile is here.
    for (const scope of this.#here.get(node) ?? []) scopes.add(scope);
    return scopes;
  }

  /** `scopes` held back from `node` from here on, at once; how many of them were not since the open. */
  hold(node, scopes) {
    let held = this.#here.get(node);
    if (held === undefined) this.#here.set(node, (held = new Set()));
    const before = held.size;
    for (let i = 0; i < scopes.length; i++) held.add(scopes[i]);
    return held.size - before;
  }

  /** Every row there is that reads: `{ node, scopes }`. */
  async *rows() {
    for await (const text of this.#rows.all()) {
      try {
        yield { node: JSON.parse(text).node, scopes: [...scopesIn(text)] };
      } catch (error) {
        this.#storage.logger.warn({ event: 'sync.revoked.unreadable', err: error });
      }
    }
  }

  /** What is held back from `node` here written to its row, beside what the row has. */
  save(node) {
    return this.#rows.alone(node, async () => {
      let scopes = new Set();
      let isTorn = false;
      const text = await this.#rows.read(node);
      try {
        scopes = scopesIn(text);
      } catch (error) {
        isTorn = true;
        this.#storage.logger.warn({ event: 'sync.revoked.unreadable', node, err: error });
      }
      const before = scopes.size;
      for (const scope of this.#here.get(node) ?? []) scopes.add(scope);
      if (scopes.size === before && !isTorn) return;
      const list = [...scopes];
      list.sort();
      await this.#rows.write(node, { scopes: list });
    });
  }
}

module.exports = { Revocations };
