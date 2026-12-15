'use strict';

// Clocks, version vectors and event ids — the three ordering primitives the
// sync engine is built on. Pure functions over plain values, shared by both
// halves.
//
// A CLOCK is `[ts, origin]`: a millisecond timestamp with the node id as the
// tie-break, so two stamps are never equal unless they are the same stamp.
// A VECTOR is `{ [origin]: seq }` — the highest per-origin sequence number a
// node has applied. An EVENT ID is `'<epoch>.<seq>'` — one node's position in
// its own log, the cursor a subscriber hands back to resume (the shape wrpc's
// createEventLog uses, on purpose: it is what rides in `lastEventId`).

const { isInScope } = require('./scope.js');

const compareClock = (a, b) => {
  if (!a) return b ? -1 : 0;
  if (!b) return 1;
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] === b[1]) return 0;
  return a[1] < b[1] ? -1 : 1;
};

const maxClock = (a, b) => (compareClock(a, b) >= 0 ? a : b);

// The clock a map of the meta holds at a key, by its own keys alone; null for none.
const held = (map, key) => (map && Object.hasOwn(map, key) ? map[key] : null);

// The floor under a field of a record: the record's reset watermark
// (`meta.base`), the field's own (`meta.gone[field]`, an `unset`), and —
// for a path — the floor of every prefix above it: its unset, or the write
// of a register there (a whole-object write of the prefix resets what was
// under it). The newest of them is what an op on the field must be stamped
// above to count, and what the field's state is pruned under.
const floorOf = (meta, field) => {
  const { gone, clock } = meta;
  let floor = maxClock(meta.base ?? null, held(gone, field));
  for (let at = field.indexOf('/'); at !== -1; at = field.indexOf('/', at + 1)) {
    const prefix = field.slice(0, at);
    floor = maxClock(maxClock(floor, held(gone, prefix)), held(clock, prefix));
  }
  return floor;
};

/**
 * How two version vectors stand to each other: -1 when `a` is behind `b`
 * (every key of `a` at or below `b`'s, one below), 1 when ahead, 0 when
 * equal, undefined when concurrent (each ahead somewhere). A key one side
 * lacks reads as 0.
 */
const compareVectors = (a = {}, b = {}) => {
  let isAhead = false;
  let isBehind = false;
  // Every key of `a`, then the keys of `b` that `a` lacks.
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  for (let i = 0; i < keysA.length + keysB.length; i++) {
    const key = i < keysA.length ? keysA[i] : keysB[i - keysA.length];
    if (i >= keysA.length && Object.hasOwn(a, key)) continue;
    const x = a[key] ?? 0;
    const y = b[key] ?? 0;
    if (x > y) isAhead = true;
    else if (x < y) isBehind = true;
  }
  if (isAhead && isBehind) return undefined;
  if (isAhead) return 1;
  return isBehind ? -1 : 0;
};

// A peer's vector is the peer's word: its own keys alone, a seq a safe
// integer, never `__proto__` (it would re-prototype the result).
const vectorMax = (a = {}, b = {}) => {
  const result = { ...a };
  const keys = Object.keys(b);
  for (let i = 0; i < keys.length; i++) {
    const origin = keys[i];
    const seq = b[origin];
    if (origin === '__proto__' || !Number.isSafeInteger(seq)) continue;
    if (!(Object.hasOwn(result, origin) && result[origin] >= seq)) result[origin] = seq;
  }
  return result;
};

// `b` laid into `a` in place, the higher seq per key kept: what a push
// answer's few keys do to a peer's vector, which on a hub has thousands.
const vectorMerge = (a, b) => {
  const keys = Object.keys(b);
  for (let i = 0; i < keys.length; i++) {
    const origin = keys[i];
    const seq = b[origin];
    if (origin === '__proto__' || !Number.isSafeInteger(seq)) continue;
    if (!(Object.hasOwn(a, origin) && a[origin] >= seq)) a[origin] = seq;
  }
  return a;
};

// Sequence numbers run per ORIGIN AND SCOPE, so a peer that syncs one scope
// still sees every seq of that scope in order — a global counter would show
// it holes wherever an op of another scope sat. The vector key spells that
// out: `origin` for the global scope, `origin@scope` otherwise.
const vectorKey = (origin, scope) => (scope && scope !== '*' ? `${origin}@${scope}` : origin);

// Ops born from joining a state (`merge`, `advance`) run in streams of their
// own, one per SOURCE and scope: `origin@~@from`, `origin@~@from@scope` (no
// name where nobody says the source: `origin@~`, `origin@~@@scope`). They
// never travel back to the node the state came from, and a peer is sent the
// scopes it takes alone: in one stream for them all, what a peer was not sent
// was a hole in what it was, and everything behind it was refused as a gap —
// a client of one scope behind a hub that had bootstrapped, or had a dump
// merged into it, was left with next to nothing. A name holds no `@`
// (src/shape.js isStreamName, a boot op's `from` too), so no two streams
// spell one key.
const BOOT = '~';
const isBootstrapOp = (op) => op.type === 'merge' || op.type === 'advance';
const opKey = (op) => {
  if (!isBootstrapOp(op)) return vectorKey(op.origin, op.scope);
  const { origin, from, scope } = op;
  const isScoped = scope !== undefined && scope !== null && scope !== '*';
  if (!isScoped) return from ? `${origin}@${BOOT}@${from}` : `${origin}@${BOOT}`;
  return `${origin}@${BOOT}@${from ?? ''}@${scope}`;
};

// The scope a vector key belongs to: null for the global scope — and for a
// joined state's ops of it, its `advance` among them, which every subscriber takes.
const keyScope = (key) => {
  const at = key.indexOf('@');
  if (at === -1) return null;
  const rest = key.slice(at + 1);
  if (rest === BOOT) return null;
  if (!rest.startsWith(`${BOOT}@`)) return rest;
  const last = rest.indexOf('@', BOOT.length + 1);
  return last === -1 ? null : rest.slice(last + 1);
};

// What a WORD tells a node — an `advance`'s vector, a snapshot's: the streams whose state it covers past what is held of
// each (`heldOf(key)`), as `{ key: seq }`, or null where it says nothing new. One rule for whoever takes one — a page
// (src/apply.js), a snapshot (src/bootstrap.js), a hub that forwards a push or shadows its topic (src/sync/shared.js):
// each had its own, and the one that forgot the scopes held another client's ops back as duplicates. Never a stream of
// `own`, the node that takes it: a seq moved there on another's word is a gap at every other peer. Of `scopes` alone
// (null: every one), the global ones always.
const newsOf = (vector, heldOf, { own, scopes = null }) => {
  let news = null;
  const keys = Object.keys(vector);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const seq = vector[key];
    if (key === '__proto__' || key === own || key.startsWith(`${own}@`)) continue;
    if (!Number.isSafeInteger(seq) || seq <= 0) continue;
    const scope = keyScope(key);
    if (scope !== null && !isInScope(scope, scopes)) continue;
    if (heldOf(key) >= seq) continue;
    (news ??= {})[key] = seq;
  }
  return news;
};

// The same news a scope at a time, as `[{ scope, vector }]` (`scope` undefined for the global one): a word is an op a
// scope, in the stream of the merges of that scope (`opKey`), so it comes behind the state it speaks of wherever it
// goes, and a peer is told of the scopes it takes alone — in one op for them all it named every other scope there is.
const wordsOf = (news) => {
  const words = [];
  const byScope = new Map();
  const keys = Object.keys(news);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const scope = keyScope(key) ?? undefined;
    let word = byScope.get(scope);
    if (word === undefined) {
      word = { scope, vector: {} };
      byScope.set(scope, word);
      words.push(word);
    }
    word.vector[key] = news[key];
  }
  return words;
};

// The seq a vector holds for a stream, by its own keys alone: a peer's origin `constructor` or `toString` once read
// the prototype's function there, and that stream never applied.
const seqAt = (vector, key) => (Object.hasOwn(vector, key) ? vector[key] : 0);

// Whether an op is news to a node holding `vector`.
const hasInVector = (vector, op) => seqAt(vector, opKey(op)) >= op.seq;

// The op is the next one expected from its origin in its scope.
const isNextInVector = (vector, op) => seqAt(vector, opKey(op)) + 1 === op.seq;

// Mutates: records that `op` has been applied.
const vectorAdvance = (vector, op) => {
  const key = opKey(op);
  if (seqAt(vector, key) < op.seq) vector[key] = op.seq;
  return vector;
};

const formatEventId = (epoch, seq) => `${epoch}.${seq}`;

const parseEventId = (value) => {
  if (typeof value !== 'string') return null;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;
  const seq = Number(value.slice(dot + 1));
  if (!Number.isInteger(seq) || seq < 0) return null;
  return { epoch: value.slice(0, dot), seq };
};

// A Lamport-style wall clock: never repeats, never runs backwards, and never
// falls behind a stamp it has seen from a peer — so a local write always wins
// last-writer-wins against everything this node already knows about, even
// when a peer's wall clock is ahead of ours.
class Clock {
  #last = 0;

  now() {
    const ts = Math.max(Date.now(), this.#last + 1);
    this.#last = ts;
    return ts;
  }

  observe(ts) {
    if (typeof ts === 'number' && ts > this.#last) this.#last = ts;
  }
}

module.exports = {
  compareClock,
  maxClock,
  floorOf,
  compareVectors,
  vectorMax,
  vectorMerge,
  vectorKey,
  isBootstrapOp,
  opKey,
  keyScope,
  newsOf,
  wordsOf,
  seqAt,
  hasInVector,
  isNextInVector,
  vectorAdvance,
  formatEventId,
  parseEventId,
  Clock,
};
