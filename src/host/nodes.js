'use strict';

// Whose node is whose, on a host that knows its users (`unit({ nodes: 'bind' })`): the first user a node greets as has
// it, and nobody else may greet as it — its id is only what a caller says, and by it go the revocations, the echoes a
// feed leaves out and the rules an application writes. One row a node in the `nodes` namespace of the kv (`{ v, node,
// principal, at, released }`: rows.js), read from the medium at every hello. Hubs of one shared log tell each other
// whole rows (`sync.sharedLog`), and two rows of one node merge to one whatever order they come in, twice or late: a
// binding made before the last release is over, and of the others the earliest stands. Requires rows.js and shape.js
// only.

const { NodeRows } = require('./rows.js');
const { isPlainObject } = require('../shape.js');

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
  #rows;
  #tell;
  // The nodes a user has, by its id, a Set each: read off the rows at the first question of a limit, and kept from there.
  // By their names, not a count: a row read and written at once is one node still.
  #owned = null;

  /** `tell(row)`: a row written here by `claim` or `release`, `{ node, principal, at, released }`. */
  constructor(storage, tell) {
    this.#storage = storage;
    this.#rows = new NodeRows(storage, 'nodes');
    this.#tell = tell;
  }

  /** Whose `node` is: the user's id, or null for nobody's yet. */
  async ownerOf(node) {
    return (await this.#read(node)).principal;
  }

  /** The nodes of every user read, ahead of the first question of a limit; asked again by it where that failed. */
  async owned() {
    this.#owned ??= this.#readOwned();
    return this.#owned;
  }

  async #readOwned() {
    try {
      const owned = new Map();
      for await (const { node, principal } of this.rows()) this.#own(owned, principal, node);
      return owned;
    } catch (error) {
      // Asked anew by the next.
      this.#owned = null;
      throw error;
    }
  }

  #own(owned, principal, node) {
    if (principal === null) return;
    const nodes = owned.get(principal);
    if (nodes === undefined) owned.set(principal, new Set([node]));
    else nodes.add(node);
  }

  #disown(owned, principal, node) {
    const nodes = owned.get(principal);
    if (nodes?.delete(node) === true && nodes.size === 0) owned.delete(principal);
  }

  // A row written: a node one user's no more, and another's.
  async #written(node, before, after) {
    if (this.#owned === null || before === after) return;
    const owned = await this.#owned;
    this.#disown(owned, before, node);
    this.#own(owned, after, node);
  }

  /**
   * Whether `node` is `principal`'s from here on: bound to it now where it was nobody's — null, and not bound, where it
   * has `most` nodes already (Infinity: never). By what this instance knows: a node another one bound since its first
   * look, over one medium, is not counted. The place is taken before the row is written, with nothing awaited since it
   * was looked for: as many hellos as came at once all found the same one free.
   */
  claim(node, principal, most = Infinity) {
    return this.#rows.alone(node, async () => {
      const held = await this.#read(node);
      if (held.principal !== null) return held.principal === principal;
      const owned = most === Infinity ? null : await this.owned();
      if ((owned?.get(principal)?.size ?? 0) >= most) return null;
      if (owned !== null) this.#own(owned, principal, node);
      // Past the release it follows, whatever the clocks of the two hubs say.
      const row = { principal, at: Math.max(Date.now(), held.released + 1), released: held.released };
      try {
        await this.#rows.write(node, row);
      } catch (error) {
        if (owned !== null) this.#disown(owned, principal, node);
        throw error;
      }
      await this.#written(node, null, principal);
      this.#storage.logger.info({ event: 'sync.node.bound', node, principal });
      this.#tell({ node, ...row });
      return true;
    });
  }

  /** `node` nobody's again: whoever greets as it next has it. True where it was somebody's. */
  release(node) {
    return this.#rows.alone(node, async () => {
      const held = await this.#read(node);
      if (held.principal === null) {
        // Said again to the hubs that may not have heard.
        if (held.released > 0) this.#tell({ node, ...held });
        return false;
      }
      const row = nobodys(Number.isFinite(held.at) ? held.at : Date.now());
      await this.#rows.write(node, row);
      await this.#written(node, held.principal, null);
      this.#storage.logger.info({ event: 'sync.node.released', node, principal: held.principal });
      this.#tell({ node, ...row });
      return true;
    });
  }

  /** Another hub's row, read from the shared log. Answers whose the node is after it. */
  async adopt({ node, ...told }) {
    // Most say what is here: another instance over this medium wrote it, or the log is read again.
    const now = await this.#read(node);
    if (isSameRow(mergeRows(now, told), now)) return now.principal;
    return this.#rows.alone(node, async () => {
      const held = await this.#read(node);
      const row = mergeRows(held, told);
      if (!isSameRow(row, held)) {
        await this.#rows.write(node, row);
        await this.#written(node, held.principal, row.principal);
      }
      return row.principal;
    });
  }

  /** Every row there is that reads: `{ node, principal, at, released }`. */
  async *rows() {
    for await (const text of this.#rows.all()) {
      const row = rowOf(text);
      if (row.principal !== '') yield { node: JSON.parse(text).node, ...row };
    }
  }

  async #read(node) {
    const row = rowOf(await this.#rows.read(node));
    // Torn: whoever greets as it is refused as if it were another's, until it is released (`sync.release`).
    if (row.principal === '') this.#storage.logger.warn({ event: 'sync.node.unread', node, err: null });
    return row;
  }
}

module.exports = { NodeBindings };
