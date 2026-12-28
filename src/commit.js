'use strict';

// The one local write path: `storage[COMMIT]` lands here, inside the
// mutation queue. The op is built, applied, validated, logged (a durable
// seq), persisted, then announced — in that order, for every kind of local
// write (`write`, `set`, `inc`, `add`, `remove`, `splice`, `assign`, `move`,
// `mark`, `tree`, `delete`, `purge`; a bootstrap's merges go through
// src/replication/join.js). `core` is what Storage lends its write paths:
// the log, the clock, the chain, the entries, the hook runner and the
// lensed readers — see Storage#open.

const { assignData } = require('./lazy.js');
const { applyOp, keepScope, isAlive, latestHeld, observedTags, kindOf, kindsOf } = require('./ops.js');
const { missing } = require('./plugin.js');
const { opKey } = require('./vector.js');
const { digest, headerText } = require('./header.js');
const { hashText } = require('./crypto/digest.js');
const { SyncomError, ArgumentError, DataError, ValidationError, describeIssues } = require('./errors.js');
const { project, unproject, foldSet } = require('./schema/entity.js');
const { fieldName } = require('./args.js');
const { traced, now } = require('./telemetry/writer.js');
const { GLOBAL_SCOPE } = require('./scope.js');
const { ENTRIES } = require('./symbols.js');
const { keepRev } = require('./local-id.js');
const { manyWriters } = require('./many-writers.js');
const { isPlainObject, asJson, VALIDATED, MAX_MESSAGE, isRecordSid, invalidSid } = require('./shape.js');
const { nestsWithin, MAX_JSON_DEPTH, MAX_WIRE_DEPTH } = require('./shape.js');
const { ancestorsOf, isUnderLocalId } = require('./paths.js');
const { compose } = require('./compose.js');

// What a commit came to: an op, `null` for a write that changed nothing,
// `undefined` for an encrypted record (saved locally, no op), and MISMATCH
// for a swap whose expectation no longer held.
const MISMATCH = Symbol('syncom.mismatch');
// `expect: ABSENT` — a named insert: a live record there already is ALX_ERR_EXISTS, decided inside the queue.
const ABSENT = Symbol('syncom.absent');
// An op of the migration a local write to a record of an older version runs first (`commitIn`): not validated
// alone — the half state is read by no one — the write after it is, over the record as they leave it.
const UNCHECKED = Symbol('syncom.unchecked');
// What the write after a migration came to when it makes nothing: the transaction thrown away whole.
const NOTHING = Symbol('syncom.nothing');
const commitResult = (op) => {
  if (op === undefined) return 'encrypted';
  return op === null || op === MISMATCH ? 'noop' : 'applied';
};

// `$type` names the collection a record belongs to and never changes: a
// whole-record write that does not name it keeps it, and neither a write nor
// a set may name another. A peer's op is applied as it is — it is already in
// the peer's log, and the collection membership it carries is theirs to keep.
const sameType = (type, sid, data, current) => {
  const before = current?.$type;
  if (before === undefined) return data;
  if (data.$type === undefined) return type === 'write' ? { ...data, $type: before } : data;
  if (data.$type !== before) {
    throw new DataError(`Record ${sid} is a ${before}; $type is immutable`, { code: 'ALX_ERR_TYPE_IMMUTABLE' });
  }
  return data;
};

// The field-kind rule, refused with a hint at the right call; a plugin's
// kind brings its own hint (src/plugin.js `hints`).
const HINTS = {
  register: 'a register; use update()',
  counter: 'a counter; use inc()',
  set: 'a set; use add() or remove()',
  bound:
    "past a bound: pending work, a run, the field as a whole, a tree's moves or a counter's range (see Costs and limits)",
};
// `malformed` is a payload the engine does not admit after the arguments
// were checked — a bug in the caller or here, never a peer's doing on this
// path — so it is a TypeError, not a coded failure.
const refuse = (core, sid, rejected) => {
  if (rejected.length === 0) return;
  const { field, reason, detail, count, max } = rejected[0];
  if (reason === 'malformed') {
    throw new ArgumentError(`Field ${field} of record ${sid}: the engine does not admit this payload`);
  }
  if (reason === 'member') {
    const { prefix, member } = rejected[0];
    const message = `Field ${field} of record ${sid}: ${prefix} has no element or node ${member}`;
    throw new SyncomError(message, { code: 'ALX_ERR_NOT_FOUND', sid, field: prefix, elem: member });
  }
  const fields = { field, kind: reason };
  if (detail !== undefined) Object.assign(fields, { detail, count, max });
  if (rejected[0].prefix !== undefined) fields.prefix = rejected[0].prefix;
  const hint = HINTS[reason] ?? core.plugins.hints[reason] ?? `held by another kind (${reason})`;
  const where = fields.prefix === undefined ? `Field ${field}` : `Field ${field} lies under ${fields.prefix}, which`;
  throw new SyncomError(`${where} of record ${sid} is ${hint}`, { code: 'ALX_ERR_FIELD_KIND', ...fields });
};

// `$type` and the fields a composite sid is derived from are the record's for
// good: an unset of them, or a set of a sid field to another value (as text —
// the sid was derived as text), is refused before anything is stamped;
// `sameType` holds `$type` on a write and a set.
const immutables = (core, type, sid, payload, data) => {
  const fields = core.sidFields(data);
  if (type === 'unset') {
    const named = fields === null ? null : new Set(fields);
    const names = payload.value;
    for (let i = 0; i < names.length; i++) {
      if (names[i] === '$type' && typeof data.$type === 'string') {
        throw new DataError(`Record ${sid} is a ${data.$type}; $type is immutable`, { code: 'ALX_ERR_TYPE_IMMUTABLE' });
      }
      if (named !== null && named.has(names[i])) {
        throw new DataError(`Record ${sid}: ${names[i]} is part of its sid and cannot be unset`, {
          code: 'ALX_ERR_SID_IMMUTABLE',
        });
      }
    }
    return;
  }
  if (fields === null || !isPlainObject(payload.data)) return;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!Object.hasOwn(payload.data, field)) continue;
    if (String(payload.data[field]) !== String(data[field])) {
      throw new DataError(`Record ${sid}: ${field} is part of its sid and cannot change`, {
        code: 'ALX_ERR_SID_IMMUTABLE',
      });
    }
  }
};

// A swap's expectation, checked inside the queue against the record as it
// reads: a live one, or an encrypted one's data.
const expectation = async (core, sid, current, expect) => {
  let seen = null;
  if (current?.encrypted) seen = current.data;
  else if (current && isAlive(current)) seen = await core.view(sid, current);
  if (!seen) throw new SyncomError(`Record ${sid} not found`, { code: 'ALX_ERR_NOT_FOUND', sid });
  for (const key of Object.keys(expect)) {
    if (seen[key] !== expect[key]) return false;
  }
  return true;
};

// beforeWrite may hand back the data a write or set should carry instead.
const replaced = async (core, type, payload, context) => {
  const replacement = await core.hook('beforeWrite', context);
  if (replacement === undefined) return payload;
  if (type !== 'write' && type !== 'set') {
    throw new ArgumentError('beforeWrite may only replace data for write and set');
  }
  if (!isPlainObject(replacement)) throw new ArgumentError('beforeWrite must return a plain object or undefined');
  context.data = replacement;
  return { ...payload, data: replacement };
};

// Encrypted at rest for THIS node's key: written directly, outside the op
// log, because no peer could read it.
const seal = async (core, sid, data) => {
  if (core.seal === null) throw missing('an encrypted record', 'encryption');
  const record = await core.seal.encrypt(data);
  if (core.chain) {
    const block = await core.chain.block({ sid, hash: await core.hash(record) });
    await core.entries.writeSealed(sid, record, data, block.hash, { put: block.puts });
    core.chain.committed(block.hash);
  } else await core.entries.writeSealed(sid, record, data, null);
  core.saveCatalog();
};

const unseal = async (core, sid) => {
  await core.entries.remove(sid);
  core.saveCatalog();
};

// A write to a sealed record: set and write map onto the encrypted save, a
// delete or purge removes it; a counter or a set needs ops.
const sealedData = (type, sid, payload, current) => {
  if (type === 'write') return payload.data;
  if (type === 'set') return { ...current?.data, ...payload.data };
  if (type === 'delete' || type === 'purge') return null;
  throw new SyncomError(`Record ${sid} is encrypted; ${type} needs a replicated record`, { code: 'ALX_ERR_ENCRYPTED' });
};

const commitSealed = async (core, type, sid, payload, current, context, source) => {
  const data = sealedData(type, sid, payload, current);
  if (data === null) await unseal(core, sid);
  else await seal(core, sid, data);
  try {
    if (core.hooks.afterWrite !== null) await core.hook('afterWrite', context, null);
  } finally {
    core.refresh(sid, data, data === null ? {} : { ...data }, source);
  }
  return undefined;
};

// The record as the op leaves it, as far as its scope goes: a write's own
// data (a merge's, from a peer), a set's on top of the record's, the record's
// for the rest (a delete or a purge empties it, but the op still belongs where
// the record was). A set's delta alone would name no scope a field-based
// `sync.scope` reads, and the op would go to every peer. One reading for the
// writer and for the host that holds a pushed op to it (src/replication/apply.js): `payload`
// is a peer's op there, of any shape.
const scopeData = (type, payload, current) => {
  const data = current?.data ?? {};
  const given = isPlainObject(payload.data) ? payload.data : null;
  if (type === 'write' || type === 'merge') return given ?? data;
  if (type === 'set') return { ...data, ...given };
  if (type === 'unset' || type === 'version') {
    const left = { ...data };
    const fields = Array.isArray(payload.value) ? payload.value : [];
    for (let i = 0; i < fields.length; i++) delete left[fields[i]];
    return type === 'unset' ? left : Object.assign(left, given);
  }
  return data;
};

// The op's stream: its scope, and the next seq there (seqs run per stream,
// see vector.js opKey). The record (`dataOf()`) is read for it only where a
// scope function was given (`core.scoped`); `scopeOf` composes it. A tombstone
// holds nothing to read one from: a purge of it goes where the record was
// (`current.scope`, src/ops.js keepScope), never to every peer.
const assignScope = (core, op, dataOf, current = null) => {
  let scope = GLOBAL_SCOPE;
  if (core.scoped) scope = (op.type === 'write' ? undefined : current?.scope) ?? core.scopeOf(op.sid, dataOf());
  if (scope === GLOBAL_SCOPE) delete op.scope;
  else op.scope = scope;
  op.seq = core.seqOf(opKey(op)) + 1;
};

// Of a remove's observed tags, those of one origin; an element with none is left out.
const ownTags = (removals, origin) => {
  const out = [];
  for (const entry of removals) {
    const element = entry[0];
    const tags = entry[1];
    if (Object.hasOwn(tags, origin)) out.push([element, { [origin]: tags[origin] }]);
  }
  return out;
};

// The op as this node mints it: stamped above everything the node already
// holds for the record, so a local write never sorts below state the node
// knows about and is silently dropped (the log seeds the clock at open; this
// covers what the log no longer has), numbered in its stream.
// The kinds each op may land on. Locally, a field of another kind is refused
// — with the hint for the right call — before a stamp is minted or an index
// read, for a call and for a patch alike; applyOp would let the higher rank
// win (src/ops.js yieldTo), which is a peer's right, not a local caller's.
const TAKES = {
  write: ['register'],
  set: ['register'],
  inc: ['counter'],
  add: ['set'],
  remove: ['set'],
};
// A plugin's op names the kinds it takes itself (a splice by its content —
// a string a text, an array a list — and one that only removes takes the
// field's).
const takesOf = (type, payload, plugins) => plugins.byType[type]?.takes(type, payload) ?? TAKES[type];
// Nothing refused — shared, never pushed to: the common answer allocates nothing.
const NONE = Object.freeze([]);
// One field's refusals pushed onto `rejected` (made when the first one is): a
// prefix a counter, a set or a text holds refuses every op under it; under a
// list or a tree the next segment must name a member that is there
// (ALX_ERR_NOT_FOUND otherwise, raised by the caller from `member`). A field with no
// `/` has no prefix to read.
const fieldClash = (field, takes, current, plugins, rejected) => {
  if (typeof field !== 'string') return rejected;
  if (field.includes('/')) {
    let member = null;
    for (const prefix of ancestorsOf(field)) {
      if (member !== null) {
        member = null;
        continue;
      }
      const above = kindOf(current, prefix, plugins);
      if (above === undefined || above === 'register') continue;
      const mod = plugins.byName[above];
      if (mod?.nests?.[above] === true) {
        member = field.slice(prefix.length + 1).split('/')[0];
        if (!mod.holds(current, prefix, member)) (rejected ??= []).push({ field, reason: 'member', prefix, member });
        continue;
      }
      (rejected ??= []).push({ field, reason: above, prefix });
      break;
    }
  }
  if (takes === undefined) return rejected;
  const kind = kindOf(current, field, plugins);
  if (kind !== undefined && !takes.includes(kind)) (rejected ??= []).push({ field, reason: kind });
  return rejected;
};
const kindClash = (type, payload, current, plugins) => {
  const takes = takesOf(type, payload, plugins);
  if (!current || current.encrypted) return NONE;
  if (type !== 'write' && type !== 'set') return fieldClash(payload.key, takes, current, plugins, null) ?? NONE;
  let rejected = null;
  for (const field of Object.keys(payload.data ?? {})) rejected = fieldClash(field, takes, current, plugins, rejected);
  return rejected ?? NONE;
};

// The ops that take a record as a whole; every other op is a field's, and a field op needs a record that reads.
const WHOLE = new Set(['write', 'delete', 'purge', 'merge']);

// Whether a local field op on `current` migrates it first: a live record an older schema version wrote, which
// this node reads through the lens. Left so, the op would leave it of that version, and the lens — run over the
// record and the op's fields at once — would read the op's fields over (`name: title` over the new `name`).
// (A `version` op is the migration itself: `commitIn` never migrates for one, nor twice.)
const isStale = (core, type, current) =>
  core.upgrade !== null &&
  !WHOLE.has(type) &&
  current !== null &&
  current !== undefined &&
  !current.encrypted &&
  isAlive(current) &&
  (current.meta.v ?? 1) < core.version;

const prepareOp = (core, type, sid, payload, current, who, from) => {
  // Delete wins: a field op on a deleted (or purged) record would lie in its meta unseen — refused here as
  // update() refuses it; a whole-record write is what brings a deleted record back. An absent one it makes.
  if (current && !current.encrypted && !WHOLE.has(type) && !isAlive(current)) {
    throw new SyncomError(`Record ${sid} not found`, { code: 'ALX_ERR_NOT_FOUND', sid });
  }
  refuse(core, sid, kindClash(type, payload, current, core.plugins));
  core.observe(latestHeld(current?.meta), sid);
  const op = { origin: core.nodeId, seq: 0, ts: core.clock.now(), type, sid };
  if (from) op.from = from;
  // The writer's schema version rides on the op: what a reader on another
  // version lenses the record through.
  if (core.version !== null) op.v = core.version;
  if (who !== null) op.actor = who;
  assignScope(core, op, () => scopeData(type, payload, current), current);
  if (payload.data !== undefined) op.data = payload.data;
  if (payload.key !== undefined) op.key = payload.key;
  if (payload.value !== undefined) op.value = payload.value;
  // An unset names the fields the record holds — or has something under
  // (a prefix of paths); the others are nothing to remove.
  if (type === 'unset') {
    const held = new Set();
    if (current && !current.encrypted) {
      for (const key of Object.keys(current.data)) {
        held.add(key);
        const above = ancestorsOf(key);
        for (let i = 0; i < above.length; i++) held.add(above[i]);
      }
    }
    const fields = [];
    for (let i = 0; i < payload.value.length; i++) {
      if (held.has(payload.value[i])) fields.push(payload.value[i]);
    }
    op.value = fields;
  }
  // A remove names the tags this node observed, read here, inside the
  // queue — read outside it, a concurrent apply could add between the two —
  // or exactly the tags a patch names (an undo revokes its own add alone).
  if (type === 'remove') {
    op.value = payload.removals ?? observedTags(current?.meta ?? null, payload.key, payload.value);
    // `own`: this node's adds alone — an undo revokes what this node added
    // and leaves what a peer added meanwhile.
    if (payload.own === true) op.value = ownTags(op.value, core.nodeId);
  }
  // A plugin's op: what travels is resolved inside the queue, against the
  // record as it is — an index into an anchor, a sibling into a place.
  const mod = core.plugins.byType[type];
  if (mod !== undefined) op.value = mod.resolve(core, sid, type, payload, current);
  else if (!Object.hasOwn(TAKES, type) && !CORE.has(type)) throw missing(`a ${type} op`);
  return op;
};

// The ops the core makes itself; every other type of the protocol is a plugin's.
const CORE = new Set(['write', 'set', 'unset', 'version', 'inc', 'add', 'remove', 'delete', 'purge', 'merge']);

// A unique key another record holds: refused here, where one writer can be
// told. Two concurrent writers on two nodes cannot be — see the `conflict`
// event on the apply path.
const assertUnique = async (core, sid, entry) => {
  const conflicts = await core.conflicts(sid, entry);
  if (conflicts.length === 0) return;
  const issues = [];
  for (let i = 0; i < conflicts.length; i++) {
    const { fields, other } = conflicts[i];
    issues.push({ path: fields, message: `is not unique (held by ${other})`, code: 'unique', conflict: other });
  }
  const entity = entry.data.$type;
  throw new ValidationError(describeIssues(entity, issues), { entity, issues });
};

// The op applied, and validated as the record will be after it. What the
// validator gives back (defaults, aliases, stripped keys) becomes the op:
// the peers receive the validated record, not the one that was typed. A
// throw leaves nothing durable. An `inc`, `add` or `remove` is checked but
// carries no data to fold. Returns `{ entry, delta }`, or null for an op that
// changes nothing.
const validateLocal = async (core, op, current, visible, context, unchecked = false) => {
  const { sid, type } = op;
  const applied = applyLocal(core, op, current);
  if (applied === null) return null;
  // A migration's op (`UNCHECKED`): the write after it is checked, over the record as both leave it.
  if (unchecked) return applied;
  let { entry, delta, changes } = applied;
  const def = core.definitionOf(entry.data);
  if (def?.validator && VALIDATED.has(type)) {
    // Through the lens: a record of an older version is validated as it
    // reads, and a set is folded against how it read before the write.
    const output = await def.validator(project(def, sid, await core.view(sid, entry)));
    // A `version` op's registers are folded as a set's: a set that made the record (`opOf`), migrate()'s.
    if (type === 'write' || type === 'set' || (type === 'version' && op.data !== undefined)) {
      const validated = unproject(def, output, entry.data.$type);
      if (type === 'write') op.data = validated;
      else op.data = foldSet(op.data, validated, visible ? project(def, sid, await core.view(sid, current)) : {});
      if (context !== null) context.data = op.data;
      const again = applyLocal(core, op, current);
      if (again === null) return null;
      ({ entry, delta, changes } = again);
    }
  }
  // Unique keys are the entity's: a record of none has none to check.
  if (VALIDATED.has(type) && def?.unique?.length > 0) await assertUnique(core, sid, entry);
  return { entry, delta, changes };
};

// One reading of a record: the same object, or the same data and meta — the
// cache holds an entry's data and meta in an object of its own (EntryStore.hold).
const isSameEntry = (a, b) =>
  a === b || (a !== null && b !== null && !a.encrypted && !b.encrypted && a.data === b.data && a.meta === b.meta);

// Whether a write of `type` to `entry` is checked beyond the op: a validator, unique keys.
const validates = (core, entry, type) => {
  if (!VALIDATED.has(type) || entry === null || entry.encrypted) return false;
  const def = core.definitionOf(entry.data);
  return Boolean(def?.validator) || def?.unique?.length > 0;
};

// The op applied to the record as it is: `{ entry, delta, changes }`, null
// for an op that changes nothing; a refusal throws.
const applyLocal = (core, op, current) => {
  const { entry, changed, delta, rejected, changes } = applyOp(current, op, core.limits);
  refuse(core, op.sid, rejected);
  return changed ? { entry: keepScope(core, keepRev(entry, current), current, op), delta, changes } : null;
};

/**
 * Ops of this node's own, final but for the chain, linked in order: each
 * names as `prev` the fingerprint of the op before it in its stream — one
 * before it in `ops`, else what `held(key, seq)` answers (the log's), nothing
 * when the stream starts there or this node does not hold that op — has its
 * payload digested when the node signs (`signs`: the digest is how the
 * header, and so the fingerprint, covers the payload — src/header.js), and
 * is fingerprinted. Before the op is signed and appended, at every place
 * that mints one: here, a transaction, a bootstrap's merges and advance
 * (src/replication/join.js). Returns the fingerprints beside `ops`, what the log keeps.
 */
const link = async (ops, held, signs) => {
  const fps = [];
  const headers = [];
  // The newest op of each stream in `ops` so far: kept only for several.
  let last = null;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const key = opKey(op);
    const before = last === null ? undefined : last.get(key);
    const prev = before !== undefined && before[0] === op.seq - 1 ? before[1] : held(key, op.seq - 1);
    if (prev !== undefined) op.prev = prev;
    if (signs) await digest(op);
    // The header text once: what the fingerprint hashes and the log line holds.
    const header = headerText(op);
    const fp = hashText(header);
    fps.push(fp);
    headers.push(header);
    if (ops.length > 1) (last ??= new Map()).set(key, [op.seq, fp]);
  }
  return { fps, headers };
};

// Inside the queue: chained, signed, then appended — the seq reserved, the
// ticket the durability — and the entry made the record's in-flight state,
// what the next write of the record builds on. The digest, the link to the
// op before it in its stream (`prev`) and the signature are made here and
// nowhere earlier: validateLocal rewrote `op.data`, and what the peers
// receive is what must verify. The queue is free from here: the disk is
// waited for outside it.
const issue = async (core, op, entry) => {
  const { fps, headers } = await link([op], core.fingerprintOf, core.sign !== null);
  // Alone, the op is signed here; with writes queued behind it, on the
  // thread pool while the queue moves on — the group's file waits for it.
  let ready = null;
  if (core.sign !== null) {
    if (core.pipelined()) ready = core.sign(op, true);
    else await core.sign(op, false);
  }
  const ticket = core.log.enqueue([op], { ready, fps, headers });
  const position = ticket.entries[0].seq;
  core.inflight(op.sid, entry, position);
  return { ticket, position };
};

// Outside the queue, in log order: once the op is on disk, the chain block
// and the record file (or the deferred slot, under `createDatabase({ defer })`), the
// log told the batch landed, the entry no longer in flight. A group that
// did not reach the disk rejects the ticket — the storage has dropped the
// in-flight entry already — and the write fails with it.
const land = async (core, op, entry, { ticket, position }) => {
  const { sid } = op;
  await ticket.done;
  // Several writers: the record landed with its group, one transaction (src/log.js `land`).
  if (core.many) {
    core.settled(sid, position);
    return position;
  }
  // Logged: the write is durable from here and replicates from the log.
  // Under `createDatabase({ defer })` the file and the block wait for the flush
  // (the DeferredWindow (src/defer.js)): held in memory, the batch unapplied until then.
  if (core.defer > 0) {
    await core.deferred(sid, entry, position);
    core.settled(sid, position);
    core.saveCatalog();
    return position;
  }
  // A block or a file that fails now holds the entry in memory, leaves the
  // batch unapplied (the next open replays it) and is reported — the write
  // itself stands.
  try {
    if (core.chain) {
      const hash = await core.hash(entry.data);
      // The block, its tail and the record in one write set (one transaction where the engine has them).
      const block = await core.chain.block({ sid, hash, from: core.log.formatId(position) });
      await core.entries.write(sid, entry, block.hash, { put: block.puts });
      core.chain.committed(block.hash);
    } else await core.entries.write(sid, entry, null);
    core.log.applied(position);
  } catch (error) {
    await core.unpersisted(new Map([[sid, entry]]), error);
  }
  core.settled(sid, position);
  core.saveCatalog();
  return position;
};

// afterWrite sees a durable op; whatever it does, the record views and the
// `change` listeners (the relay among them) hear about the op. `via` is null
// for a local write; a merge made from a peer's snapshot names that peer, so
// the relay does not hand its own state straight back to it.
// `refresh` false: a transaction's op that a later op of its record
// follows — the live Record is refreshed once, by the last (`transact`).
// `entry` null: an op that kept nothing of the record (no `commit` listener
// when it was made) — no commit event for it.
// Done at once without an afterWrite hook — a promise only with one.
const announce = (core, op, entry, delta, context, source, via, committed = null, changes = [], refresh = true) => {
  if (core.hooks.afterWrite === null) {
    announced(core, op, entry, delta, source, via, committed, changes, refresh);
    return undefined;
  }
  return afterWritten(core, op, entry, delta, context, source, via, committed, changes, refresh);
};

const afterWritten = async (core, op, entry, delta, context, source, via, committed, changes, refresh) => {
  try {
    await core.hook('afterWrite', context, op);
  } finally {
    announced(core, op, entry, delta, source, via, committed, changes, refresh);
  }
};

const announced = (core, op, entry, delta, source, via, committed, changes, refresh) => {
  if (refresh) core.refresh(op.sid, isAlive(entry) ? entry.data : null, delta, source, entry);
  // What an undo manager keeps of a local commit: the record before and
  // after, as copies, and every field's kind — built only for a listener.
  if (committed !== null && entry !== null && core.listening('commit')) {
    const event = commitEvent(core, op, entry, isAlive(entry), committed, source, changes);
    core.emit('commit', event);
  }
  // The log position rides on the event: what a relay covers the op by (src/hubs/shared.js).
  core.emit('change', op, via, { changes, seq: committed === null ? null : committed.seq });
};

// The `commit` event: `before` and `after` are copies of the record and
// `embeds` what its fields hold beside the reading (a text's markers), each
// side — all three taken at the first read and kept, never on the write
// path: an undo manager keeps a step's first `before` and last `after`, and
// copying a large record twice per keystroke cost the record (the data
// objects are never changed in place, so a late copy is the same copy).
const commitEvent = (core, op, entry, alive, committed, source, changes) => {
  const { seq, before, previous, txn } = committed;
  const data = alive ? entry.data : null;
  const held = kindsOf(previous, core.plugins);
  const kinds = { ...held, ...kindsOf(entry, core.plugins) };
  // The kind `before` held a field as, where the op left it of another — a delete whose data lies on the tombstone
  // under a counter's name, a migration (`version`) that made a counter a register; no other local op lands on a
  // field of another kind (`kindClash`). `kinds` names one kind a field, the one after. Undefined otherwise.
  let was = undefined;
  for (const field of Object.keys(held)) {
    if (held[field] !== kinds[field]) (was ??= {})[field] = held[field];
  }
  // `undefined` until the first read: null is a value a getter keeps.
  let beforeCopy = undefined;
  let afterCopy = undefined;
  let embeds = undefined;
  return {
    op,
    seq,
    txn,
    source,
    kinds,
    was,
    changes,
    get before() {
      if (beforeCopy === undefined) beforeCopy = asJson(before) ?? null;
      return beforeCopy;
    },
    get after() {
      if (afterCopy === undefined) afterCopy = data === null ? null : asJson(data);
      return afterCopy;
    },
    // What a field holds beside its reading, each side — null on both when
    // nothing does: an inverse that lays a cut marker again needs its value.
    get embeds() {
      if (embeds === undefined) {
        const valuesBefore = valuesOf(core.plugins, previous);
        const valuesAfter = alive ? valuesOf(core.plugins, entry) : null;
        embeds = valuesBefore === null && valuesAfter === null ? null : { before: valuesBefore, after: valuesAfter };
      }
      return embeds ?? undefined;
    },
  };
};

// One turn's worth of ops announced as a whole — a local write, a
// transaction, a peer's page, a joined snapshot — with every change tagged
// by its record: what a view updates itself by, once.
// `eventId` is the log position of the turn's last op: where a reader that follows the turns resumes from.
const transacted = (core, { local, via, source, message, ops, changes, entries, eventId }) => {
  if (ops.length === 0 || !core.listening('transaction')) return;
  const ts = ops[ops.length - 1].ts;
  const event = { local, via, source, message, ops, changes, ts, eventId };
  // The records as the turn left them, for a handle's base (off the public surface: a symbol).
  event[ENTRIES] = entries;
  core.emit('transaction', event);
};

// The changes of an op tagged with its record, for a transaction event:
// pushed onto `into`.
const tagged = (op, changes, into = []) => {
  for (let i = 0; i < changes.length; i++) into.push({ sid: op.sid, ...changes[i] });
  return into;
};

// Per field, what a plugin's kind holds beside the reading — a text's
// embed markers by index — or null when nothing does.
const valuesOf = (plugins, entry) => {
  if (entry === null || !isAlive(entry)) return null;
  let out = null;
  const kinds = kindsOf(entry, plugins);
  for (const field of Object.keys(kinds)) {
    const mod = Object.hasOwn(plugins.byName, kinds[field]) ? plugins.byName[kinds[field]] : undefined;
    const values = mod?.values?.(entry, field);
    if (values !== undefined && values !== null) (out ??= {})[field] = asJson(values);
  }
  return out;
};

// What a write takes nests at most MAX_JSON_DEPTH levels — the data, a
// value, a content, the markers, the tags a remove names, each as given —
// checked before the copy, which would recurse into it.
const PAYLOAD = ['data', 'value', 'content', 'vals', 'removals'];
const shallow = (payload) => {
  for (let i = 0; i < PAYLOAD.length; i++) {
    const name = PAYLOAD[i];
    if (nestsWithin(payload[name], MAX_JSON_DEPTH)) continue;
    throw new ArgumentError(`A write's ${name} nests deeper than ${MAX_JSON_DEPTH} levels`);
  }
};

// The payload taken as JSON — a copy, like the disk and the peers hold it —
// before anything keeps a reference to it: the data, a value, a content, the
// tags a remove names. A string is its own copy (a text's content, a
// primitive value): only an object is copied, into one new payload.
const isObject = (value) => value !== null && typeof value === 'object';

// `_id` is the record's storage id (src/engine.js), the medium's and read-only: a whole record written — and what a
// tombstone carries — leaves it out (a row read back and written whole carries it), and every other op that names
// it, or a path under it, is refused whatever its type: a set's fields, an unset's names, and the `key` of a
// counter's, a set's, a list's, a text's and a tree's op (`inc(sid, '_id', 5)` once made the field, which read as
// the storage's id of another record). src/paths.js says what is under it; src/ops.js holds a peer to the same.
// `isWalked`: the op is made by `opOf`, whose one walk of a write's and a set's keys drops and refuses `_id` as it
// checks each — walked here too, every write walked its keys twice.
const localIdRule = (type, payload, isWalked = false) => {
  const { data, value, key } = payload;
  if (isWalked && (type === 'write' || type === 'set')) return payload;
  if ((type === 'write' || type === 'delete') && isObject(data)) {
    let isCarrying = false;
    for (const field of Object.keys(data)) {
      if (isUnderLocalId(field)) isCarrying = true;
    }
    if (!isCarrying) return payload;
    const rest = {};
    for (const field of Object.keys(data)) {
      if (!isUnderLocalId(field)) rest[field] = data[field];
    }
    return { ...payload, data: rest };
  }
  let isNaming = typeof key === 'string' && isUnderLocalId(key);
  if (type === 'set' && isObject(data)) {
    for (const field of Object.keys(data)) {
      if (isUnderLocalId(field)) isNaming = true;
    }
  }
  if (type === 'unset' && Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (typeof value[i] === 'string' && isUnderLocalId(value[i])) isNaming = true;
    }
  }
  if (isNaming) throw new ArgumentError(`${type}(): _id is the storage's own id of the record, read-only`);
  return payload;
};

// A whole record's data less `_id` and what is under it: the medium's, never a field.
const withoutLocalIdFields = (data) => {
  const rest = {};
  for (const field of Object.keys(data)) {
    if (!isUnderLocalId(field)) rest[field] = data[field];
  }
  return rest;
};

const copyPayload = (payload) => {
  shallow(payload);
  const { data, value, content, removals, vals } = payload;
  if (data === undefined && !isObject(value) && !isObject(content) && removals === undefined && vals === undefined) {
    return payload;
  }
  const copy = { ...payload };
  if (data !== undefined) copy.data = asJson(data);
  if (isObject(value)) copy.value = asJson(value);
  if (isObject(content)) copy.content = asJson(content);
  if (removals !== undefined) copy.removals = asJson(removals);
  if (vals !== undefined) copy.vals = asJson(vals);
  return copy;
};

// Every op of a batch resolved and applied over a scratch record, in order,
// each against the result of the one before — what applyPatches() does
// before it appends anything, so an index out of range, a kind clash, a
// cycle or a type change refuses the batch whole. Hooks and validators are
// not run here; they run on the real commits, which may still refuse.
const rehearse = async (core, sid, ops) => {
  let current = await core.current(sid);
  if (current?.encrypted) return;
  const scratch = { ...core, editing: null };
  for (const pair of ops) {
    const type = pair[0];
    const given = pair[1];
    const payload = copyPayload(localIdRule(type, given));
    const visible = current && isAlive(current) ? compose(current, core.plugins) : null;
    if (type === 'write' || type === 'set') payload.data = sameType(type, sid, payload.data, visible);
    // A rehearsal reserves nothing a writer would (`editing`: src/text/kind.js extendsRun).
    const op = prepareOp(scratch, type, sid, payload, current, null, null);
    // A plugin's op that resolved to nothing (a tree move to where the node is): nothing to write.
    if (op.value === null) continue;
    if (type === 'unset' && op.value.length === 0) continue;
    const { entry, changed, rejected } = applyOp(current, op, core.limits);
    refuse(core, sid, rejected);
    if (changed) current = entry;
  }
};

// What a commit came to, for the facade: the op (or null, undefined,
// MISMATCH — see commitResult) and `done`, the landing the caller awaits —
// the disk, the file, the hooks and the listeners, in log order — or null
// when nothing was appended.
const outcome = (op, done = null) => ({ op, done });

// A message on the ops of a transaction or a patch batch: a string of at
// most MAX_MESSAGE characters, in the signed header, listed by history().
const messageArg = (message) => {
  if (message === undefined || message === null) return undefined;
  if (typeof message !== 'string' || message.length > MAX_MESSAGE) {
    throw new ArgumentError(`message takes a string of at most ${MAX_MESSAGE} characters`);
  }
  return message;
};

// The op of a local write, made and applied inside the queue — the hooks,
// the validator, the unique keys — up to the append: `{ op }` alone when
// nothing is to be appended (null, undefined or MISMATCH, see
// commitResult; `sealed` for an encrypted write, which is on disk already),
// else the op with the entry it leaves, the delta, the hook context and
// what the commit event needs.
// The record as the application reads it — its paths composed — where a write needs it (`when`: a hook,
// a whole-record write's `$type`, a set's validator); null otherwise, or where there is no record.
const visibleOf = (core, current, when) =>
  when && current && (current.encrypted || isAlive(current)) ? compose(current, core.plugins) : null;

const prepare = async (core, type, sid, payload, options) => {
  const { source = null, via = null, from = null, encrypted = false, actor, expect = null, message } = options;
  // A sealed record is one node's, under that node's key; every instance of several writers is a node of its own,
  // with keys of its own: what one sealed the others never open, nor one that came back as another slot.
  if (encrypted && core.many) throw manyWriters('An encrypted record', 'encrypted');
  const opMessage = messageArg(message);
  const current = await core.current(sid);
  if (current?.encrypted === true && core.many) throw manyWriters('A write of an encrypted record', 'encrypted');
  if (expect === ABSENT && current && (current.encrypted || isAlive(current))) {
    throw new SyncomError(`Record ${sid} exists already`, {
      code: 'ALX_ERR_EXISTS',
      sid,
      entity: current.data?.$type ?? null,
    });
  }
  if (encrypted && current && !current.encrypted) {
    throw new SyncomError(`Record ${sid} is replicated and cannot become encrypted`, { code: 'ALX_ERR_ENCRYPTED' });
  }
  if (expect !== null && expect !== ABSENT && !(await expectation(core, sid, current, expect))) return { op: MISMATCH };
  if ((type === 'set' || type === 'unset') && current && !current.encrypted && isAlive(current)) {
    immutables(core, type, sid, payload, current.data);
  }
  // Sealed: this write is encrypted, or the record already is. An
  // encrypted record has no op log — writes to it stay local.
  const sealed = encrypted || current?.encrypted === true;
  payload = copyPayload(localIdRule(type, payload, !sealed));
  // The hook context — what beforeWrite and afterWrite are handed — is made
  // only where one of them is set; null otherwise.
  const { beforeWrite, afterWrite } = core.hooks;
  const isHooked = beforeWrite !== null || afterWrite !== null;
  const isWhole = type === 'write' || type === 'set' || type === 'version';
  // The record as the application reads it — its paths composed — for the
  // hooks, a write's `$type` and a set's validator (a migration's registers
  // are folded as a set's); the op model keeps the paths apart.
  const visible = visibleOf(core, current, isHooked || isWhole);
  // An actor function is awaited; a given actor, or none, is read at once.
  let who = core.actorOf(actor);
  if (who !== null && typeof who === 'object') who = await who;
  // `attempt`: which try of the write this is — 1, and past it where several writers made it again after a conflict
  // (a `beforeWrite` hook and a validator run at every try; an `afterWrite` once, for the try that landed).
  const attempt = options.attempt ?? core.attempt ?? 1;
  const context = isHooked
    ? {
        type,
        sid,
        ...payload,
        current: visible,
        encrypted: sealed,
        source,
        via,
        from,
        v: core.version,
        actor: who,
        attempt,
      }
    : null;
  if (beforeWrite !== null) payload = await replaced(core, type, payload, context);
  if (sealed) return { op: await commitSealed(core, type, sid, payload, current, context, source), sealed: true };
  const op = opOf(core, type, sid, payload, current, visible, who, from, opMessage, context);
  if (op === null) return { op: null };
  const applied = await validateLocal(core, op, current, visible, context, options[UNCHECKED] === true);
  if (applied === null) return { op: null };
  return prepared(core, op, applied, current, context, source, via);
};

// The op a local write makes, before it is applied: a write's or a set's
// keys checked and its `$type` kept, the op stamped, scoped and resolved —
// null when it writes nothing.
const opOf = (core, type, sid, payload, current, visible, who, from, opMessage, context) => {
  if (type === 'write' || type === 'set') {
    // Every key a field name or a path of them: a key that is neither would
    // be left out of the op without a word. `_id` is the medium's: dropped from a whole record, refused from a set
    // (`fieldName`) — the one walk of the keys (`localIdRule` leaves them to it).
    const method = type === 'write' ? 'set' : 'update';
    let isCarrying = false;
    for (const key of Object.keys(payload.data ?? {})) {
      if (type === 'write' && isUnderLocalId(key)) isCarrying = true;
      else fieldName(method, key);
    }
    const data = sameType(type, sid, isCarrying ? withoutLocalIdFields(payload.data) : payload.data, visible);
    if (context !== null) context.data = data;
    payload = { ...payload, data };
    // A set that makes a record says what version the record is of, as the `version` op carrying its fields: a
    // field op moves no version, and one read off "the first op the record saw" would differ with the order the
    // ops arrived in (src/ops.js `moveVersion`). Version 1 is what a record of no version reads as.
    if (type === 'set' && core.version !== null && core.version > 1 && (current === null || current === undefined)) {
      type = 'version';
    }
  } else if (type === 'version') {
    // A migration's: the registers the lens wrote, the names it removed or laid again — a lens's key that is no
    // field name is the caller's, as a write's is.
    for (const key of Object.keys(payload.data ?? {})) fieldName('migrate', key);
    const names = payload.value ?? [];
    for (let i = 0; i < names.length; i++) fieldName('migrate', names[i]);
  } else if (type === 'delete' && payload.data !== undefined) {
    // A tombstone that carries data keeps the record's collection: the tombstone stays the
    // collection's (a collection's export, its events), as a reset does.
    for (const key of Object.keys(payload.data)) fieldName('delete', key);
    const data = sameType('write', sid, payload.data, visibleOf(core, current, true));
    if (context !== null) context.data = data;
    payload = { ...payload, data };
  }
  const op = prepareOp(core, type, sid, payload, current, who, from);
  if (opMessage !== undefined) op.msg = opMessage;
  // A plugin's op that resolved to nothing — a tree move to where the node
  // already is — writes nothing.
  if (op.value === null && core.plugins.byType[type] !== undefined) return null;
  // An unset of nothing the record holds writes nothing.
  if (type === 'unset' && op.value.length === 0) return null;
  return op;
};

// What `prepare` hands on once the op is applied (and validated).
const prepared = (core, op, applied, current, context, source, via) => {
  // The data a beforeWrite hook or a validator handed back, as the op
  // carries it: never deeper than a peer takes.
  if (op.data !== undefined && !nestsWithin(op.data, MAX_WIRE_DEPTH)) {
    throw new ArgumentError(`Record ${op.sid}: its data nests deeper than ${MAX_WIRE_DEPTH} levels`);
  }
  // The validator may have filled the field the scope reads (a default):
  // the stream is the one of the record as it is written.
  if (op.type === 'write' || op.type === 'set' || op.type === 'version') {
    assignScope(core, op, () => applied.entry.data);
  }
  const previous = current && !current.encrypted ? current : null;
  // The commit event's `before` is the record in the op model's terms — the
  // paths apart, as the entry holds them — what an undo takes a step back by.
  const before = previous !== null && isAlive(previous) ? previous.data : null;
  const { entry, delta, changes } = applied;
  return { op, entry, delta, changes, ctx: context, source, via, before, previous };
};

const NOOP = () => {};

// The ops of a transaction signed SIGN_AT_ONCE at a time on the thread pool: a bulk of 10 000 queued every one at
// once, and every other fs or crypto call of the process waited behind them.
const SIGN_AT_ONCE = 64;
const signAll = async (core, ops, count) => {
  for (let from = 0; from < count; from += SIGN_AT_ONCE) {
    const batch = [];
    for (let i = from; i < count && i < from + SIGN_AT_ONCE; i++) batch.push(core.sign(ops[i], true));
    await Promise.all(batch);
  }
};

/**
 * A local write made at once, outside the mutation queue — what the storage
 * runs on an idle queue for a live record it holds, with nothing
 * asynchronous configured: no hook, no signature, no validator or unique
 * key, no telemetry, no lens, the record files deferred (Storage#fastCommit
 * decides). The op is made and applied over `current`, chained, appended and
 * made the record's in-flight state before this returns; it lands and is
 * announced as its group is written (the log's `onDurable`), and the
 * landings behind it wait for that (`core.landed`). Resolves once announced
 * — to the op with `answer`, else to nothing; a throw is a rejection with
 * nothing appended.
 */
const commitAtOnce = (core, type, sid, payload, options, current, answer, tally) => {
  const { source = null, via = null, from = null, actor, message } = options;
  const opMessage = messageArg(message);
  payload = copyPayload(localIdRule(type, payload, true));
  const visible = visibleOf(core, current, type === 'write' || type === 'set');
  const op = opOf(core, type, sid, payload, current, visible, core.actorOf(actor), from, opMessage, null);
  if (op === null) return Promise.resolve(answer ? null : undefined);
  const applied = applyLocal(core, op, current);
  if (applied === null) return Promise.resolve(answer ? null : undefined);
  const made = prepared(core, op, applied, current, null, source, via);
  // Counted (`stats().commits`, `syncom.commits` with `syncom.path: 'fast'`): no span — a span costs the
  // promises this path exists to spare — a count and a duration, from here to its landing.
  tally.fast++;
  const { otel } = core;
  made.started = otel.enabled ? now() : 0;
  // A keystroke that continues the one before it in the group still
  // gathering is that op, grown (the plugin's `coalesce`): no op of its own.
  const into = coalesced(core, op, made, current);
  // A promise of the call's own (never the group's, whose rejection is handled already): a write nobody awaits
  // that fails is an unhandled rejection, as one through the queue is.
  if (into !== null) {
    tally.coalesced++;
    if (otel.enabled) otel.recordCommit(type, 'coalesced', 0, 'fast');
    return answer ? into.done.then(() => into.op) : into.done.then(NOOP);
  }
  // The chain at once: `hashText` is at once on both platforms.
  const key = opKey(op);
  const prev = core.fingerprintOf(key, op.seq - 1);
  if (prev !== undefined) op.prev = prev;
  const header = headerText(op);
  let position = 0;
  const onDurable = () => landNow(core, made, position);
  const ticket = core.log.enqueue([op], { fps: [hashText(header)], headers: [header], onDurable });
  position = ticket.entries[0].seq;
  core.inflight(sid, made.entry, position);
  core.landed(ticket.done);
  made.position = position;
  made.done = ticket.done;
  lastOf(core).made = made;
  // The group's promise settles once its writes have landed: what the call resolves after.
  return answer ? ticket.done.then(() => op) : ticket.done.then(NOOP);
};

// The write made at once last, per storage (by its log): what the next
// one may grow instead of making an op of its own.
const LAST = new WeakMap();
const lastOf = (core) => {
  let last = LAST.get(core.log);
  if (last === undefined) LAST.set(core.log, (last = { made: null }));
  return last;
};

// `op`, just made over `current`, folded into the write made at once before
// it — the last op of the group still gathering, the newest of its record and
// of its stream, unsigned, of the same field, actor, version and message —
// where the plugin's `coalesce` says the two are one: that op's value grows,
// its header (so its fingerprint and the next op's `prev`) stays, and its
// landing takes the newer entry, the deltas laid one over the other and the
// changes of both, in order. Answers the made write it grew, or null.
const coalesced = (core, op, made, current) => {
  const coalesce = core.plugins.byType[op.type]?.coalesce;
  if (coalesce === undefined) return null;
  const last = lastOf(core);
  const before = last.made;
  if (before === null || before.entry !== current) return null;
  const a = before.op;
  if (core.log.lastGathered() !== a || a.sig !== undefined || a.digest !== undefined) return null;
  if (!grown(before, op, made, coalesce)) return null;
  before.delta = assignData(before.delta ?? {}, made.delta);
  core.inflight(op.sid, made.entry, before.position);
  return before;
};

// `op` grown into `before` — the made write of the op before it — where the
// two continue each other and the plugin's `coalesce` says they are one: the
// earlier op's value grows, `before` takes the newer entry and the changes of
// both, in order. What a write made at once and a transaction fold alike
// (LOG-11, TXN-3); answers whether it did.
const grown = (before, op, made, coalesce) => {
  const a = before.op;
  if (!isContinuation(a, op)) return false;
  const value = coalesce(a, op);
  if (value === null) return false;
  a.value = value;
  before.entry = made.entry;
  for (let i = 0; i < made.changes.length; i++) before.changes.push(made.changes[i]);
  return true;
};

// `op` is the next op of `a`'s stream on `a`'s record and field, made by
// the same actor under the same version and message: what may be one op.
const isContinuation = (a, op) =>
  a.sid === op.sid &&
  a.key === op.key &&
  a.seq === op.seq - 1 &&
  opKey(a) === opKey(op) &&
  a.actor === op.actor &&
  a.v === op.v &&
  a.msg === op.msg &&
  a.from === op.from;

// A write made at once, landed as its group is written: the deferred slot
// (at once — no lens), the entry no longer in flight, the catalog saved, the
// announce (no afterWrite hook) — what `land` and `announce` do, in order.
const landNow = (core, made, position) => {
  const { op, entry, delta, changes, source, via, before, previous } = made;
  // Landed: nothing grows into it any more (its group is written), so what the next write at once
  // compared against is let go of — two versions of a record were pinned until the next write.
  const last = lastOf(core);
  if (last.made === made) last.made = null;
  try {
    core.deferred(op.sid, entry, position);
  } finally {
    // In flight no more whatever the slot did: the next write builds on the cache, never on a phantom.
    core.settled(op.sid, position);
  }
  core.saveCatalog();
  if (core.otel.enabled) core.otel.recordCommit(op.type, 'applied', now() - made.started, 'fast');
  try {
    announce(core, op, entry, delta, null, source, via, { seq: position, before, previous, txn: position }, changes);
  } finally {
    // Durable whatever a refresh did: the turn is announced (src/log.js says a throw here out loud).
    if (core.listening('transaction')) {
      const entries = new Map([[op.sid, entry]]);
      const message = op.msg ?? null;
      const eventId = core.log.formatId(position);
      transacted(core, {
        local: true,
        via,
        source,
        message,
        ops: [op],
        changes: tagged(op, changes),
        entries,
        eventId,
      });
    }
  }
};

// Several writers: a write and its records land with its group, ONE transaction, awaited inside the queue — where
// another instance moved a record first (ALX_ERR_WRITE_CONFLICT) the group failed whole (its seqs taken back), the
// records are read again and the write made again from its prepare: an `ifMatch`, a `swap`, an insert's absence, the
// validator and the unique keys decided again over what they are now. `core.retries` tries, then the conflict, with
// the sid and the attempts.
const isConflict = (error) => error?.code === 'ALX_ERR_WRITE_CONFLICT';
// Why a write that met a conflict was not made again, said in its error's `reason`.
const GAVE_UP = {
  retries: (attempts) => `another instance wrote it ${attempts} times in a row`,
  time: (attempts, elapsed) => `still in conflict after ${elapsed} ms (${attempts} tries)`,
  refused: (attempts) => `onConflict gave it up at try ${attempts}`,
};
// The conflict a write is given up with: `sid` the record (null for a transaction that names none), how many times
// it was tried, for how long, and what stopped it — its tries (`retries`), its time (`retryFor`) or the
// application's `onConflict` (`refused`).
const exhausted = (sid, attempts, cause, reason, elapsed) =>
  new SyncomError(`${sid === null ? 'A transaction' : `Record ${sid}`}: ${GAVE_UP[reason](attempts, elapsed)}`, {
    code: 'ALX_ERR_WRITE_CONFLICT',
    sid,
    attempts,
    elapsed,
    reason,
    sids: cause.sids ?? [],
    uniques: cause.uniques ?? [],
    cause,
  });
// A pause that grows with the tries, jittered — two instances writing one record over and over would otherwise
// meet at every try: `backoff.step` ms doubled at every try, `backoff.max` at most (`createDatabase({ writers })`,
// 4 and 250). What a landing tried again waits too (a local write's, a peer's page: src/database.js).
const conflictPause = (attempt, backoff) =>
  new Promise((resolve) => {
    setTimeout(resolve, Math.random() * Math.min(backoff.max, backoff.step * 2 ** attempt));
  });

// How long and how often one call is tried again: its own `retries` and `retryFor` where it names them, the
// database's (`createDatabase({ writers })`) otherwise — checked before the first try.
const triesOf = (core, options) => {
  const retries = options?.retries ?? core.retries;
  const retryFor = options?.retryFor ?? core.retryFor;
  if (!Number.isSafeInteger(retries) || retries < 1) throw new ArgumentError('retries must be a positive integer');
  if (typeof retryFor !== 'number' || !(retryFor > 0)) {
    throw new ArgumentError('retryFor must be a positive number of ms (Infinity: no bound)');
  }
  return { retries, retryFor, startedMs: Date.now() };
};

// A write met a conflict: worth another try while it has tries and time left and the application's `onConflict` (a
// hook: inside the queue, contained as one) does not answer `false`; thrown as given up otherwise, saying why.
const judgeConflict = async (core, tries, kind, sid, attempt, error) => {
  const elapsed = Date.now() - tries.startedMs;
  let reason = null;
  if (attempt >= tries.retries) reason = 'retries';
  else if (elapsed >= tries.retryFor) reason = 'time';
  else {
    const info = { kind, sid, sids: error.sids ?? [], uniques: error.uniques ?? [], attempt, elapsed };
    if ((await core.hook('onConflict', info)) === false) reason = 'refused';
  }
  // Said either way: a conflict that is made again, and one that is given up (why, and after how many tries).
  core.conflicted(reason === null ? 'retried' : 'exhausted', kind, attempt, reason);
  if (reason !== null) throw exhausted(sid, attempt, error, reason, elapsed);
};

// What comes between two tries of a write that met a conflict: the records it names read again, then the pause.
const againAfter = async (core, error, attempt) => {
  await core.reread(error.sids ?? [], error.uniques ?? []);
  await conflictPause(attempt, core.backoff);
};

const settleConflict = async (core, tries, kind, sid, attempt, error) => {
  await judgeConflict(core, tries, kind, sid, attempt, error);
  await againAfter(core, error, attempt);
};

// What a try answers where the DATABASE makes the write again (`turn`: `{ attempt, tries }`, src/database.js
// `#again`): the conflict, judged worth another try — the reread and the pause outside the queue, so a record two
// instances fight over holds up none of the writes of the others (decision 6 of review №12).
const tryAgain = (error) => ({ op: null, result: undefined, done: null, again: error });

const commitLocal = async (core, type, sid, payload, options, turn = null) => {
  const tries = core.many ? (turn?.tries ?? triesOf(core, options)) : null;
  for (let attempt = turn?.attempt ?? 1; ; attempt++) {
    const made = await prepare(core, type, sid, payload, attempt === 1 ? options : { ...options, attempt });
    const { op } = made;
    if (op === null || op === undefined || op === MISMATCH || made.sealed === true) return outcome(op);
    const issued = await issue(core, op, made.entry);
    if (core.many) {
      try {
        await issued.ticket.done;
      } catch (error) {
        if (!isConflict(error)) throw error;
        if (turn !== null) {
          await judgeConflict(core, tries, 'write', sid, attempt, error);
          return tryAgain(error);
        }
        await settleConflict(core, tries, 'write', sid, attempt, error);
        continue;
      }
      if (attempt > 1) core.conflicted('landed', 'write', attempt, null);
    }
    return outcome(op, landLocal(core, made, issued));
  }
};

// A local write's landing, in log order outside the queue: the record, the announce, the transaction event.
const landLocal = (core, made, issued) => {
  const { op, entry, delta, changes, ctx: context, source, via, before, previous } = made;
  return core.landing(async () => {
    const seq = await land(core, op, entry, issued);
    try {
      await announce(core, op, entry, delta, context, source, via, { seq, before, previous, txn: seq }, changes);
    } finally {
      // Committed whatever an afterWrite hook did: its turn is announced — built
      // only while something listens (`transacted` says nothing otherwise).
      if (core.listening('transaction')) {
        const message = op.msg ?? null;
        const entries = new Map([[op.sid, entry]]);
        const eventId = core.log.formatId(seq);
        transacted(core, {
          local: true,
          via,
          source,
          message,
          ops: [op],
          changes: tagged(op, changes),
          entries,
          eventId,
        });
      }
    }
  });
};

// The unique keys a transaction's own writes would share: the records it
// touched are not in the catalog nor in flight yet, so they are checked
// against the keys the transaction holds for them (`uniques`), after the
// storage's own check.
const conflictsIn = async (core, uniques, sid, entry) => {
  const found = await core.conflicts(sid, entry);
  const def = core.definitionOf(entry.data);
  if (!def || def.unique.length === 0 || uniques.size === 0) return found;
  const view = await core.view(sid, entry);
  // Each (holder, key) once: the storage's own finds first.
  const seen = new Set();
  for (let i = 0; i < found.length; i++) seen.add(`${found[i].other}\0${found[i].fields.join(',')}`);
  for (let k = 0; k < def.unique.length; k++) {
    const key = def.unique[k];
    const text = core.catalog.uniqueKey(view, key);
    if (text === null) continue;
    const other = uniques.get(`${def.name}\0${key.join(',')}\0${text}`);
    if (other === undefined || other === sid) continue;
    const pair = `${other}\0${key.join(',')}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    found.push({ fields: [...key], other });
  }
  return found;
};

/**
 * Several writes as one, inside the queue: `fn(tx)` runs over a core whose
 * `current` sees the writes made before it and whose `commit` makes an op
 * without appending it — the hooks, the validator and the unique keys run
 * as each op is made. When `fn` returns, the ops are signed, appended as
 * one group, landed as one batch (one chain block, each touched record's
 * file written once) and announced in order, the `message` on every op. A
 * throw from `fn`, or a refusal of any op, leaves nothing appended. Resolves
 * to `{ result, done }`: what `fn` returned and the landing (null when no op
 * was made).
 */
// An op made inside a transaction is a `syncom.commit` span of its own —
// the op built, applied, validated — and a commit metric; the append and
// the landing are the transaction's.
const tracedPrepare = async (core, type, sid, payload, options) => {
  const { otel } = core;
  if (!otel.enabled) return prepare(core, type, sid, payload, options);
  const startedMs = now();
  try {
    const attributes = { 'syncom.op.type': type, 'syncom.record.sid': sid };
    // A transaction made again after a conflict says which try a span is of.
    if (core.attempt > 1) attributes['syncom.attempts'] = core.attempt;
    const made = await traced(
      otel,
      'syncom.commit',
      attributes,
      () => prepare(core, type, sid, payload, options),
      ({ op }) => ({
        'syncom.result': commitResult(op),
        'syncom.scope': op && op !== MISMATCH ? (op.scope ?? GLOBAL_SCOPE) : undefined,
      }),
    );
    core.counted.push([type, commitResult(made.op), now() - startedMs]);
    return made;
  } catch (error) {
    core.counted.push([type, 'error', now() - startedMs]);
    throw error;
  }
};

// The commits a transaction's ops are counted as, once the transaction is settled: a try that is made again after
// a conflict counts nothing — its ops never landed, and two inserts met by two conflicts once read as six commits.
const countCommits = (otel, counted) => {
  for (let i = 0; i < counted.length; i++) otel.recordCommit(counted[i][0], counted[i][1], counted[i][2], 'queue');
};

// Several writers: a transaction whose group failed for a conflict is run again, its function with it (`fn` may run
// more than once there, as an optimistic transaction does), `core.retries` times.
const transact = async (core, fn, options = {}, turn = null) => {
  if (!core.many) return transactOnce(core, fn, options, 1);
  const tries = turn?.tries ?? triesOf(core, options);
  for (let attempt = turn?.attempt ?? 1; ; attempt++) {
    try {
      const out = await transactOnce(core, fn, options, attempt);
      if (attempt > 1) core.conflicted('landed', 'transact', attempt, null);
      return out;
    } catch (error) {
      if (!isConflict(error) || error.attempts !== undefined) throw error;
      const sid = error.sids?.[0] ?? null;
      if (turn !== null) {
        await judgeConflict(core, tries, 'transact', sid, attempt, error);
        return tryAgain(error);
      }
      await settleConflict(core, tries, 'transact', sid, attempt, error);
    }
  }
};

// One try of a transaction, its ops' commits counted once it is settled — and not at all where it is made again.
const transactOnce = async (core, fn, options, attempt) => {
  const counted = [];
  try {
    const out = await transactBody(core, fn, options, attempt, counted);
    if (counted.length > 0) countCommits(core.otel, counted);
    return out;
  } catch (error) {
    const isAgain = core.many && isConflict(error) && error.attempts === undefined;
    if (counted.length > 0 && !isAgain) countCommits(core.otel, counted);
    throw error;
  }
};

const transactBody = async (core, fn, { actor, source = null, message } = {}, attempt, counted) => {
  const opMessage = messageArg(message);
  const items = [];
  const touched = new Map();
  const reserved = new Map();
  // The unique keys the records touched here hold — `entity\0fields\0key` →
  // sid, and per record the pairs it holds — kept as each op joins, so an op
  // is checked against them at once (`conflictsIn`): a scan of every touched
  // record's view per op was N² views, 4 000 rows in 1.8 s.
  const uniques = new Map();
  const uniquesOf = new Map();
  // Per record: the index of its newest op here, and its ops' deltas laid
  // one over the other — what the live Record is refreshed by, once.
  const newestOf = new Map();
  // The records a `version` op was made for here: migrated, whatever that op came to — never twice in one
  // transaction (a record whose version a stamp past the skew horizon holds would be migrated by its own
  // migration's ops, without end).
  const versioned = new Set();
  const deltas = new Map();
  // An op a later op of its record follows keeps its op and its changes
  // until the landing; the record it left only for a `commit` listener, its
  // hook context only for an `afterWrite` hook. Kept whole, N ops of one
  // large record held N copies of it — 2 000 moves of a tree, 926 MB.
  const release = (made) => {
    made.delta = null;
    if (!core.hooks.afterWrite) made.ctx = null;
    if (!core.listening('commit')) {
      made.entry = null;
      made.before = null;
      made.previous = null;
    }
  };
  // A record as its newest op here left it: what `current` reads, its unique
  // keys standing for it in `uniques` (none once it is dead).
  const hold = async (sid, entry) => {
    touched.set(sid, entry);
    const held = uniquesOf.get(sid);
    if (held !== undefined) {
      for (let i = 0; i < held.length; i++) {
        if (uniques.get(held[i]) === sid) uniques.delete(held[i]);
      }
      uniquesOf.delete(sid);
    }
    if (!isAlive(entry)) return;
    const def = core.definitionOf(entry.data);
    if (!def || def.unique.length === 0) return;
    const view = await core.view(sid, entry);
    const pairs = [];
    for (let k = 0; k < def.unique.length; k++) {
      const key = def.unique[k];
      const text = core.catalog.uniqueKey(view, key);
      if (text === null) continue;
      const pair = `${def.name}\0${key.join(',')}\0${text}`;
      uniques.set(pair, sid);
      pairs.push(pair);
    }
    if (pairs.length > 0) uniquesOf.set(sid, pairs);
  };
  // A record read as absent here stays so until an op of the transaction makes it — the queue is the transaction's
  // — so its absence is read once: a named insert asked the engine twice, for its absence and for its prepare.
  const absent = new Set();
  const noted = (sid) => (found) => {
    if (found === null) absent.add(sid);
    return found;
  };
  const currentOf = (sid) => {
    if (touched.has(sid)) return touched.get(sid);
    if (absent.has(sid)) return null;
    const found = core.current(sid);
    if (found === null) absent.add(sid);
    return found !== null && typeof found.then === 'function' ? found.then(noted(sid)) : found;
  };
  const tx = {
    ...core,
    attempt,
    counted,
    current: currentOf,
    // What the ops made here changed in a record so far, by field (the values they left; unset: undefined), or null.
    changed: (sid) => deltas.get(sid) ?? null,
    // A page of records read ahead in ONE read of the engine (`core.warm`): what is nowhere is absent here from now
    // on, what is there is in the cache — the writes after it read the engine for none of them.
    warm: async (sids) => {
      const wanted = [];
      for (let i = 0; i < sids.length; i++) {
        if (!touched.has(sids[i]) && !absent.has(sids[i])) wanted.push(sids[i]);
      }
      if (wanted.length === 0) return;
      const gone = await core.warm(wanted);
      for (let i = 0; i < gone.length; i++) absent.add(gone[i]);
    },
    // A stream's seq counts the ops made here and not yet appended.
    seqOf: (key) => Math.max(core.seqOf(key), reserved.get(key) ?? 0),
    run: (task) => task(),
    conflicts: (sid, entry) => conflictsIn(core, uniques, sid, entry),
  };
  // An op made here that continues the one made just before it — of its
  // record, the record's newest, its stream, field, actor and message — is
  // that op, grown where the plugin's `coalesce` says the two are one
  // (TXN-3): keystrokes typed through a transaction. The ops are signed
  // after `fn`, so a signing node folds them too; an `afterWrite` hook sees
  // every op as it was made, so with one none is folded. The stream's seq
  // stays the grown op's.
  const grows = (made) => {
    const i = items.length - 1;
    const { op } = made;
    const coalesce = core.plugins.byType[op.type]?.coalesce;
    if (i < 0 || coalesce === undefined || core.hooks.afterWrite !== null || newestOf.get(op.sid) !== i) return null;
    const before = items[i];
    if (!grown(before, op, made, coalesce)) return null;
    deltas.set(op.sid, assignData(deltas.get(op.sid) ?? {}, made.delta));
    return before.op;
  };
  // An op made here joins the transaction: grown into the one before it, or an item of its own.
  const join = async (made) => {
    const folded = grows(made);
    const { op } = made;
    const { sid } = op;
    if (folded !== null) {
      await hold(sid, made.entry);
      return folded;
    }
    const was = newestOf.get(sid);
    if (was !== undefined) release(items[was]);
    newestOf.set(sid, items.length);
    deltas.set(sid, assignData(deltas.get(sid) ?? {}, made.delta));
    items.push(made);
    await hold(sid, made.entry);
    reserved.set(opKey(op), op.seq);
    return op;
  };
  const commitIn = async (type, sid, payload, options = {}) => {
    if (!isRecordSid(sid)) throw invalidSid(sid);
    const current = await tx.current(sid);
    if (options.encrypted === true || current?.encrypted === true) {
      throw new SyncomError(`Record ${sid} is encrypted: an encrypted write stays outside a transaction`, {
        code: 'ALX_ERR_ENCRYPTED',
      });
    }
    const given = { ...options, source, message: opMessage };
    if (given.actor === undefined) given.actor = actor;
    // A record an older schema version wrote is migrated first, here (migrate() for one record, the schema
    // plugin's): a `version` op at this version carrying what the lens changed, the fields of another kind it
    // rewrote laid after it — unchecked, the op after them is what the validator sees — then this op over it.
    // The ops after it in the transaction find it of this version.
    if (type === 'version') versioned.add(sid);
    else if (!versioned.has(sid) && isStale(core, type, current)) {
      await core.upgrade(tx, sid, current, { actor: given.actor, [UNCHECKED]: true });
    }
    const made = await tracedPrepare(tx, type, sid, payload, given);
    const { op } = made;
    if (op === null || op === undefined || op === MISMATCH) return op;
    return join(made);
  };
  // An op made outside the queue, over another reading of its record — an
  // editor's handle's (src/text/handle.js), resolved and stamped as it was
  // typed: it takes its stream and seq here, is validated over the record as
  // the transaction has it, and goes with the rest. Null for one that
  // changes nothing (a keystroke a peer's reset made moot). `made` is what
  // the op made where it was typed — `{ from, entry, delta, changes }`: where
  // the transaction reads the record as that very `from` and nothing
  // validates the record, it is what applying the op again would make.
  tx.commitResolved = async (op, made) => {
    const { sid, type } = op;
    const current = await tx.current(sid);
    if (current?.encrypted === true) {
      throw new SyncomError(`Record ${sid} is encrypted: an encrypted write stays outside a transaction`, {
        code: 'ALX_ERR_ENCRYPTED',
      });
    }
    if (opMessage !== undefined) op.msg = opMessage;
    assignScope(tx, op, () => scopeData(type, {}, current));
    // The hooks' context for an edit made elsewhere, already resolved: the
    // record as it reads now, the op's payload as it travels (`value`), a
    // splice's `content`; no `index`/`count` — the edit was made over the
    // handle's reading, which may have moved (`resolved: true` says so).
    let context = null;
    if (core.hooks.beforeWrite !== null || core.hooks.afterWrite !== null) {
      const visible = current !== null && isAlive(current) ? compose(current, core.plugins) : null;
      context = {
        type,
        sid,
        key: op.key,
        value: op.value,
        resolved: true,
        current: visible,
        encrypted: false,
        source,
        via: null,
        from: null,
        v: core.version,
        actor: op.actor ?? null,
      };
      if (type === 'splice' && typeof op.value?.content === 'string') context.content = op.value.content;
    }
    // beforeWrite may refuse a keystroke as it would a call; it replaces no data here.
    if (core.hooks.beforeWrite !== null) await core.hook('beforeWrite', context);
    const applied =
      made !== undefined && isSameEntry(made.from, current) && !validates(core, made.entry, type)
        ? made
        : await validateLocal(tx, op, current, null, context);
    if (applied === null) return null;
    return join(prepared(tx, op, applied, current, context, source, null));
  };
  tx.commit = commitIn;
  tx.write = (type, sid, payload, options) => commitIn(type, sid, payload, options).then(NOOP);
  tx.commitNow = async (type, sid, payload, options) => outcome(await commitIn(type, sid, payload, options));
  // A plugin method that transacts (`applyDelta`), called inside a
  // transaction, runs within it: one append, the outer's actor, source and
  // message. (The storage's `transact` would queue a second turn — behind
  // the one this transaction holds.)
  tx.transact = async (inner) => ({ result: await inner(tx), done: null, ops: 0 });
  const result = await fn(tx);
  if (items.length === 0) return { result, done: null, ops: 0 };
  const count = items.length;
  const ops = [];
  for (let i = 0; i < count; i++) ops.push(items[i].op);
  // Chained in order once every op is final — an op names the one made
  // before it in its stream, here or in the log — then signed: on the thread
  // pool when there are several, or writes queued behind; alone and
  // unhurried, here.
  const { fps, headers } = await link(ops, core.fingerprintOf, core.sign !== null);
  const isPipelined = core.sign !== null && (count > 1 || core.pipelined());
  let ready = null;
  if (isPipelined) ready = signAll(core, ops, count);
  else if (core.sign !== null) await core.sign(ops[0], false);
  const ticket = core.log.enqueue(ops, { ready, fps, headers });
  const positions = [];
  for (let i = 0; i < count; i++) positions.push(ticket.entries[i].seq);
  // A record in flight is its newest entry, at its newest position.
  for (const item of newestOf) {
    const sid = item[0];
    const last = item[1];
    core.inflight(sid, touched.get(sid), positions[last]);
  }
  // Several writers: the group and its records, one transaction — a conflict is thrown here, inside the queue.
  if (core.many) await ticket.done;
  const done = core.landing(async () => {
    await ticket.done;
    const from = positions[0];
    const to = positions[positions.length - 1];
    if (core.defer > 0) {
      const held = new Map();
      for (let i = 0; i < count; i++) {
        const list = held.get(ops[i].sid);
        if (list === undefined) held.set(ops[i].sid, [positions[i]]);
        else list.push(positions[i]);
      }
      for (const pair of held) {
        const sid = pair[0];
        const list = pair[1];
        await core.deferred(sid, touched.get(sid), list);
      }
    } else if (core.many) {
      // Landed with its group (src/log.js `land`), applied there.
    } else if (await core.land(touched, from, to)) {
      // One append: the positions run from `from` to `to` without a gap.
      core.log.applied(from, to);
    }
    for (const pair of newestOf) {
      const sid = pair[0];
      const last = pair[1];
      core.settled(sid, positions[last]);
    }
    core.saveCatalog();
    // The transaction event's changes, built only while something listens.
    const listening = core.listening('transaction');
    const changes = [];
    // Every op is announced whatever an afterWrite hook did to one of them —
    // all are committed — and the turn after them; the first failure is the
    // caller's, once.
    let failed = null;
    for (let i = 0; i < count; i++) {
      const { op, entry, ctx: context, before, previous } = items[i];
      const isLast = newestOf.get(op.sid) === i;
      const committed = { seq: positions[i], before, previous, txn: positions[0] };
      const delta = isLast ? deltas.get(op.sid) : null;
      try {
        await announce(core, op, entry, delta, context, source, null, committed, items[i].changes, isLast);
      } catch (error) {
        failed ??= error;
      }
      if (listening) tagged(op, items[i].changes, changes);
    }
    const eventId = core.log.formatId(to);
    transacted(core, {
      local: true,
      via: null,
      source,
      message: opMessage ?? null,
      ops,
      changes,
      entries: touched,
      eventId,
    });
    if (failed !== null) throw failed;
  });
  return { result, done, ops: items.length };
};

// The span starts when the write RUNS, not when it was queued: waiting on
// the mutation queue is the caller's contention, not the write's cost. It
// covers the queue's part — the op built, applied, validated, appended;
// the duration recorded covers the landing too, up to the `change`
// listeners, because that is what the caller awaits. (A bootstrap's merges
// are counted, never spanned.)
const tracedCommit = async (core, type, sid, payload, options, turn) => {
  const { otel } = core;
  const startedMs = now();
  let out = null;
  try {
    const task = () => commitLocal(core, type, sid, payload, options, turn);
    const attributes = { 'syncom.op.type': type, 'syncom.record.sid': sid };
    out = await traced(otel, 'syncom.commit', attributes, task, ({ op, again }) => ({
      'syncom.result': again === undefined ? commitResult(op) : 'conflict',
      'syncom.scope': op ? (op.scope ?? GLOBAL_SCOPE) : undefined,
    }));
  } catch (error) {
    otel.recordCommit(type, 'error', now() - startedMs, 'queue');
    throw error;
  }
  // A try to be made again is counted by the one that lands.
  if (out.again !== undefined) return out;
  const result = commitResult(out.op);
  if (out.done === null) {
    otel.recordCommit(type, result, now() - startedMs, 'queue');
    return out;
  }
  const done = out.done.then(
    () => otel.recordCommit(type, result, now() - startedMs, 'queue'),
    (error) => {
      otel.recordCommit(type, 'error', now() - startedMs, 'queue');
      throw error;
    },
  );
  return outcome(out.op, done);
};

/**
 * One local write, run inside the mutation queue (the storage makes one at
 * once instead where a turn of its own would change nothing: `commitAtOnce`): `{ op, done }` — the op
 * (null, undefined or MISMATCH when nothing was appended) and the landing
 * to await for it to be durable, written and announced (null when there
 * is none).
 */
// `turn`: where the database makes the write again from outside its queue, the try this is (`{ attempt, tries }`),
// one try a turn; null for every try in this one.
const commit = (core, type, sid, payload, options = {}, turn = null) => {
  if (core.upgrade !== null && !WHOLE.has(type) && options.encrypted !== true) {
    return upgrading(core, type, sid, payload, options, turn);
  }
  return commitOne(core, type, sid, payload, options, turn);
};

const commitOne = (core, type, sid, payload, options, turn = null) => {
  if (!core.otel.enabled) return commitLocal(core, type, sid, payload, options, turn);
  return tracedCommit(core, type, sid, payload, options, turn);
};

// A local field op on a record of an older schema version: one transaction of the migration and the op
// (`commitIn` migrates first), so nothing reads the half state; one that makes nothing — a swap whose
// expectation no longer holds, an unset of nothing — throws the transaction away, the migration with it. (Inside
// a transaction of the caller's, an op that makes nothing leaves the migration in it: a record of this version.)
const upgrading = async (core, type, sid, payload, options, turn) => {
  if (!isStale(core, type, await core.current(sid))) return commitOne(core, type, sid, payload, options, turn);
  const { actor, source = null, message } = options;
  let made = null;
  try {
    const { result, done } = await transact(
      core,
      async (tx) => {
        made = await tx.commit(type, sid, payload, options);
        if (made === null || made === undefined || made === MISMATCH) throw NOTHING;
        return made;
      },
      { actor, source, message },
    );
    return outcome(result, done);
  } catch (error) {
    if (error === NOTHING) return outcome(made);
    throw error;
  }
};

module.exports = {
  MISMATCH,
  ABSENT,
  scopeData,
  prepareOp,
  applyLocal,
  link,
  rehearse,
  commitAtOnce,
  conflictPause,
  triesOf,
  againAfter,
  transact,
  commit,
};
