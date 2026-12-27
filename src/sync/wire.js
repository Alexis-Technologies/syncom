'use strict';

// Ops as they cross between peers (a push, a `changes` page): packed — see
// below. The log itself keeps the keyed `{ seq, op }` JSON. No requires.

const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);

// The wire shape of a batch: one positional array per op, type as a
// single character, absent fields as null — no key names repeated per op. A
// slot may be appended (the writer's schema version was the 13th, the actor
// the 14th, the signature, its payload digest and the digest's nonce the
// 15th to 17th, a transaction's message the 18th, the fingerprint of the op
// before it in its stream the 19th, whether the op was scrubbed — its payload
// taken, a no-op wherever it lands — the 20th, an `advance`'s proofs the
// 21st): a reader of an older shape ignores slots it does not know,
// a reader of a newer one takes an absent slot as null. The codes are the
// protocol's, not a plugin's: a node without the plugin for a type still
// reads, logs and relays the op.
// The 20th slot: SCRUBBED (1) a scrub — a purge's own still purges where it lands — and WITHHELD (2) a scrub a
// rule made (`beforeSend`, `authorizeWrite`, a record outside the pusher's scopes): applied nowhere, a purge included.
const SCRUBBED = 1;
const WITHHELD = 2;
const TYPE_CODES = {
  write: 'w',
  set: 's',
  unset: 'u',
  version: 'v',
  inc: 'i',
  delete: 'd',
  merge: 'm',
  advance: 'a',
  purge: 'p',
  add: '+',
  remove: '-',
  splice: '/',
  assign: '=',
  move: '^',
  mark: '*',
  tree: '~',
};
const CODE_TYPES = {
  w: 'write',
  s: 'set',
  u: 'unset',
  v: 'version',
  i: 'inc',
  d: 'delete',
  m: 'merge',
  a: 'advance',
  p: 'purge',
  '+': 'add',
  '-': 'remove',
  '/': 'splice',
  '=': 'assign',
  '^': 'move',
  '*': 'mark',
  '~': 'tree',
};

const scrubbedSlot = (op) => {
  if (op.scrubbed !== true) return null;
  return op.withheld === true ? WITHHELD : SCRUBBED;
};

const packOps = (ops) => {
  const packed = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    packed.push([
      op.origin,
      op.seq,
      op.ts,
      own(TYPE_CODES, op.type) ?? op.type,
      op.sid,
      op.scope ?? null,
      op.data === undefined ? null : op.data,
      op.meta === undefined ? null : op.meta,
      op.key === undefined ? null : op.key,
      op.value === undefined ? null : op.value,
      op.vector === undefined ? null : op.vector,
      op.from === undefined ? null : op.from,
      op.v === undefined ? null : op.v,
      op.actor === undefined ? null : op.actor,
      op.sig === undefined ? null : op.sig,
      op.digest === undefined ? null : op.digest,
      op.nonce === undefined ? null : op.nonce,
      op.msg === undefined ? null : op.msg,
      op.prev === undefined ? null : op.prev,
      scrubbedSlot(op),
      op.proofs === undefined ? null : op.proofs,
    ]);
  }
  return packed;
};

const unpackOps = (packed) => {
  if (!Array.isArray(packed)) return [];
  const ops = [];
  for (const row of packed) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const origin = row[0];
    const seq = row[1];
    const ts = row[2];
    const code = row[3];
    const sid = row[4];
    const scope = row[5];
    const data = row[6];
    const meta = row[7];
    const key = row[8];
    const value = row[9];
    const vector = row[10];
    const from = row[11];
    const version = row[12];
    const actor = row[13];
    const sig = row[14];
    const digest = row[15];
    const nonce = row[16];
    const message = row[17];
    const prev = row[18];
    const scrubbed = row[19];
    const proofs = row[20];
    const op = { origin, seq, ts, type: own(CODE_TYPES, code) ?? code };
    if (scrubbed === SCRUBBED || scrubbed === WITHHELD) op.scrubbed = true;
    if (scrubbed === WITHHELD) op.withheld = true;
    if (sid !== null && sid !== undefined) op.sid = sid;
    if (version !== null && version !== undefined) op.v = version;
    if (actor !== null && actor !== undefined) op.actor = actor;
    if (sig !== null && sig !== undefined) op.sig = sig;
    if (digest !== null && digest !== undefined) op.digest = digest;
    if (nonce !== null && nonce !== undefined) op.nonce = nonce;
    if (message !== null && message !== undefined) op.msg = message;
    if (prev !== null && prev !== undefined) op.prev = prev;
    if (vector !== null && vector !== undefined) op.vector = vector;
    if (from !== null && from !== undefined) op.from = from;
    if (scope !== null && scope !== undefined) op.scope = scope;
    if (data !== null && data !== undefined) op.data = data;
    if (meta !== null && meta !== undefined) op.meta = meta;
    if (key !== null && key !== undefined) op.key = key;
    if (value !== null && value !== undefined) op.value = value;
    if (proofs !== null && proofs !== undefined) op.proofs = proofs;
    ops.push(op);
  }
  return ops;
};

module.exports = { TYPE_CODES, CODE_TYPES, packOps, unpackOps };
