'use strict';

// What a host took back from a node (`sync.revoke`), whoever holds the node and after a restart too, until somebody
// gives it back (`sync.unrevoke`). A row a node (`revoked/<hash>`: `{ v, node, marks }`), read at every hello: one file
// for them all was written anew at every revoke and, torn once, granted every node everything again. A row that does not
// read says that nobody can tell — the hello is refused for now, and nothing the node has is taken from it — until the
// scopes are said again.
//
// A mark is of a scope and a hub, `[scope, hub, taken, given]`: the number of that hub's last revocation of the scope,
// and of the last one of them given back. A scope is held back while the `taken` of any hub is past its `given`, so what
// is given back is what the giver had heard of, and a revocation another hub made meanwhile stands: the other way round
// one was lost without a word. Two rows of a node merge to the greater of every number, in any order, twice or late; a
// hub's numbers are compared with its own alone, so no clock stands between two of them. Requires rows.js, scope.js and
// shape.js only.

const { NodeRows } = require('./rows.js');
const { GLOBAL_SCOPE } = require('../scope.js');
const { isPlainObject, isStreamName } = require('../shape.js');

const isNumber = (value) => Number.isSafeInteger(value) && value >= 0;

/** Whether `mark` is one: `[scope, hub, taken, given]`. */
const isMark = (mark) => {
  if (!Array.isArray(mark) || !isNumber(mark[2]) || !isNumber(mark[3])) return false;
  return (mark[0] === GLOBAL_SCOPE || isStreamName(mark[0])) && isStreamName(mark[1]);
};

// The marks of a node in memory: scope → hub → `{ taken, given }`.
const layMark = (marks, scope, hub, taken, given) => {
  let hubs = marks.get(scope);
  if (hubs === undefined) marks.set(scope, (hubs = new Map()));
  const held = hubs.get(hub);
  if (held === undefined) {
    hubs.set(hub, { taken, given });
    return true;
  }
  if (held.taken >= taken && held.given >= given) return false;
  held.taken = Math.max(held.taken, taken);
  held.given = Math.max(held.given, given);
  return true;
};

const listOf = (marks) => {
  const list = [];
  for (const pair of marks) {
    for (const mark of pair[1]) list.push([pair[0], mark[0], mark[1].taken, mark[1].given]);
  }
  return list;
};

// Whether any of `list` said something `marks` had not.
const layList = (marks, list) => {
  let hasMoved = false;
  for (let i = 0; i < list.length; i++) {
    const mark = list[i];
    if (layMark(marks, mark[0], mark[1], mark[2], mark[3])) hasMoved = true;
  }
  return hasMoved;
};

const marksIn = (text) => {
  const marks = new Map();
  if (text === null) return marks;
  const row = JSON.parse(text);
  if (!isPlainObject(row) || !Array.isArray(row.marks)) throw new Error('A row of `revoked` without its marks');
  for (let i = 0; i < row.marks.length; i++) {
    if (!isMark(row.marks[i])) throw new Error('A row of `revoked` with a mark that is none');
  }
  layList(marks, row.marks);
  return marks;
};

// The scopes some hub's revocation of stands.
const heldIn = (marks) => {
  const held = new Set();
  for (const pair of marks) {
    for (const mark of pair[1].values()) if (mark.taken > mark.given) held.add(pair[0]);
  }
  return held;
};

class Revocations {
  #storage;
  #rows;
  // The marks made here and heard of since the open, by node: what a hello that read the row before it was written goes
  // by, and all there is of a revocation the medium did not take.
  #here = new Map();
  // Of them, the revocations made here that are not on the medium yet, by node: scope → its number.
  #unsaved = new Map();

  constructor(storage) {
    this.#storage = storage;
    this.#rows = new NodeRows(storage, 'revoked');
  }

  /** The scopes held back from `node`, as a Set, `'*'` for every one. Rejects where nobody can tell. */
  async of(node) {
    return this.#heldOver(node, marksIn(await this.#rows.read(node)));
  }

  /** The marks of `node` made here and heard of since the open. */
  marksOf(node) {
    const marks = this.#here.get(node);
    return marks === undefined ? [] : listOf(marks);
  }

  #marksHere(node) {
    let marks = this.#here.get(node);
    if (marks === undefined) this.#here.set(node, (marks = new Map()));
    return marks;
  }

  // What is held back by the row's `marks` and what is here, laid over them. Looked at once the row was read: whatever
  // was taken back meanwhile is here.
  #heldOver(node, marks) {
    layList(marks, this.marksOf(node));
    const held = heldIn(marks);
    // Whatever its number: the row may have one past it, of before a clock was set back (`#renumber`).
    const unsaved = this.#unsaved.get(node);
    if (unsaved !== undefined) for (const scope of unsaved.keys()) held.add(scope);
    return held;
  }

  /** `scopes` held back from `node` from here on, at once. */
  hold(node, scopes) {
    const marks = this.#marksHere(node);
    let unsaved = this.#unsaved.get(node);
    if (unsaved === undefined) this.#unsaved.set(node, (unsaved = new Map()));
    for (let i = 0; i < scopes.length; i++) {
      const mark = marks.get(scopes[i])?.get(this.#storage.nodeId) ?? { taken: 0, given: 0 };
      this.#number(marks, unsaved, scopes[i], Math.max(Date.now(), mark.taken + 1, mark.given + 1));
    }
  }

  #number(marks, unsaved, scope, number) {
    layMark(marks, scope, this.#storage.nodeId, number, 0);
    unsaved.set(scope, number);
  }

  // The revocations made here that the row has a later number of this hub's for — the clock was set back since — are
  // numbered past it: below it they were given back already. Whether any was.
  #renumber(node, marks) {
    const unsaved = this.#unsaved.get(node);
    if (unsaved === undefined) return false;
    let hasMoved = false;
    for (const pair of unsaved) {
      const mark = marks.get(pair[0])?.get(this.#storage.nodeId);
      if (mark === undefined || (pair[1] >= mark.taken && pair[1] > mark.given)) continue;
      this.#number(this.#marksHere(node), unsaved, pair[0], Math.max(mark.taken, mark.given) + 1);
      hasMoved = true;
    }
    return hasMoved;
  }

  // The revocations made here of `numbers` — of the scopes `named` alone where given — are on the medium, or given back;
  // one made since has another number.
  #settle(node, numbers, named = null) {
    const unsaved = this.#unsaved.get(node);
    if (unsaved === undefined) return;
    for (let i = 0; i < numbers.length; i++) {
      const scope = numbers[i][0];
      if ((named === null || named.has(scope)) && unsaved.get(scope) === numbers[i][1]) unsaved.delete(scope);
    }
    if (unsaved.size === 0) this.#unsaved.delete(node);
  }

  // The medium did not take a revocation made here, another hub heard of it and gave back that very one: over here too.
  // One of another number says nothing of it — it may be of before a clock was set back.
  #settleGiven(node, marks) {
    const given = [];
    for (const pair of this.#unsaved.get(node) ?? []) {
      if (marks.get(pair[0])?.get(this.#storage.nodeId)?.given === pair[1]) given.push(pair);
    }
    this.#settle(node, given);
  }

  /** Every row there is that reads: `{ node, marks }`. */
  async *rows() {
    for await (const text of this.#rows.all()) {
      try {
        yield { node: JSON.parse(text).node, marks: listOf(marksIn(text)) };
      } catch (error) {
        this.#storage.logger.warn({ event: 'sync.revoked.unreadable', err: error });
      }
    }
  }

  // The marks of the row, none for one that does not read, and whether it did not.
  #read(node, text) {
    try {
      return { marks: marksIn(text), isTorn: false };
    } catch (error) {
      this.#storage.logger.warn({ event: 'sync.revoked.unreadable', node, err: error });
      return { marks: new Map(), isTorn: true };
    }
  }

  /**
   * What is here of `node` written to its row, beside what the row has. Whether a revocation has another number since:
   * whoever was told the one before is to be told again.
   */
  save(node) {
    return this.#rows.alone(node, async () => {
      const { marks, isTorn } = this.#read(node, await this.#rows.read(node));
      const isRenumbered = this.#renumber(node, marks);
      const numbers = [...(this.#unsaved.get(node) ?? [])];
      const hasMoved = layList(marks, this.marksOf(node));
      if (hasMoved || isTorn) await this.#rows.write(node, { marks: listOf(marks) });
      this.#settle(node, numbers);
      return isRenumbered;
    });
  }

  /**
   * `scopes` given back to `node`, every one it lacks where `'*'` is among them: on the medium first, and gone by from
   * then on. `{ back, held, marks }`: the scopes it lacked by this and lacks no more, what is held back still, and what
   * the others are to be told. While everything is held back a scope by its name is not given back. A row that does not
   * read rejects, but for `'*'`: whatever it said is over.
   */
  giveBack(node, scopes) {
    // As of the call: a revocation made here or heard of from now on stands, though the row may have it by its turn.
    const known = new Map();
    layList(known, this.marksOf(node));
    const unsaved = [...(this.#unsaved.get(node) ?? [])];
    return this.#rows.alone(node, async () => {
      const isAll = scopes.includes(GLOBAL_SCOPE);
      const text = await this.#rows.read(node);
      const { marks, isTorn } = isAll ? this.#read(node, text) : { marks: marksIn(text), isTorn: false };
      layList(marks, listOf(known));
      const before = heldIn(marks);
      for (let i = 0; i < unsaved.length; i++) {
        if (this.#unsaved.get(node)?.get(unsaved[i][0]) === unsaved[i][1]) before.add(unsaved[i][0]);
      }
      const named = isAll || !before.has(GLOBAL_SCOPE) ? new Set(isAll ? marks.keys() : scopes) : new Set();
      const here = this.#here.get(node);
      for (const scope of named) {
        for (const pair of marks.get(scope) ?? []) {
          const mark = pair[1];
          const knew = known.get(scope)?.get(pair[0])?.taken ?? 0;
          const isLater = here?.get(scope)?.get(pair[0])?.taken > knew;
          mark.given = Math.max(mark.given, isLater ? knew : mark.taken);
        }
      }
      const list = listOf(marks);
      if (isTorn || heldIn(marks).size < before.size) await this.#rows.write(node, { marks: list });
      if (list.length > 0) layList(this.#marksHere(node), list);
      this.#settle(node, unsaved, named);
      const held = this.#heldOver(node, marks);
      const back = [];
      for (const scope of before) if (!held.has(scope)) back.push(scope);
      return { back, held, marks: list };
    });
  }

  /**
   * What another hub keeps of `node`, held to from here on: `{ held, taken, given }`, what is held back of it now, and
   * of the scopes named what is news here. Goes by what is here alone where the row does not read.
   */
  async adopt(node, list) {
    let marks = new Map();
    try {
      marks = marksIn(await this.#rows.read(node));
    } catch (error) {
      this.#storage.logger.warn({ event: 'sync.revoked.unreadable', node, err: error });
    }
    const here = this.#marksHere(node);
    const known = heldIn(here);
    const written = heldIn(marks);
    layList(here, list);
    this.#settleGiven(node, here);
    const held = this.#heldOver(node, marks);
    const taken = new Set();
    const given = new Set();
    for (let i = 0; i < list.length; i++) {
      const scope = list[i][0];
      if (held.has(scope)) {
        if (!known.has(scope)) taken.add(scope);
      } else if (known.has(scope) || written.has(scope)) given.add(scope);
    }
    return { held, taken: [...taken], given: [...given] };
  }
}

module.exports = { isMark, Revocations };
