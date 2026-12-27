'use strict';

// The present, and the patches that change it — the core's: what a record
// reads as (`reading`, the way `get()` hands it out), `applyPatches` (the
// vocabulary of src/patch.js realized as ops of this node's own, in one
// turn of the mutation queue, rehearsed first) and `compact` (a record
// rewritten as the ops its reading takes today). The undo subpath stands on
// `applyPatches` and the `commit` event alone; the versions plugin
// (src/versions/) reads the past and restores it through these.

const { transact, rehearse } = require('./commit.js');
const { isAlive, kindsOf } = require('./ops.js');
const { decompose } = require('./compose.js');
const { ancestorsOf, isUnder } = require('./paths.js');
const { diffViews, realize } = require('./patch.js');
const { traced } = require('./telemetry/writer.js');
const { asJson, isRecordSid, invalidSid } = require('./shape.js');
const { SyncomError, ArgumentError } = require('./errors.js');

const sealed = (sid, rest = '') =>
  new SyncomError(`Record ${sid} is encrypted here${rest}`, { code: 'ALX_ERR_ENCRYPTED' });

// What an entry reads as, the way `get()` hands a record out: an encrypted
// one as its data, a live one through the lens, a tombstone or none as null.
const reading = async (core, sid, entry) => {
  if (entry === null) return null;
  if (entry.encrypted) return asJson(entry.data);
  return isAlive(entry) ? asJson(await core.view(sid, entry)) : null;
};

/**
 * Realizes `patches` on record `sid` as ops of this node's own, in one turn
 * of the mutation queue — `put` a `set`, `write`, `inc`, `add`, `remove`
 * (`elements` as observed, or exactly the `removals` named), `splice`,
 * `treeMove`/`treeRemove`, `delete`, `purge`. `source` rides on the
 * `commit` events the ops raise, so a listener can tell its own. Resolves
 * to how many ops it took; a patch of the wrong shape is a TypeError and
 * nothing is written.
 */
// A batch of realized ops, inside the mutation queue, as one transaction
// (src/commit.js transact): every op resolved and applied over a scratch
// record first — an index out of range, a kind clash, a cycle, a type change
// — and then made for real, the hooks and the validator running on each,
// and appended together once all of them are made: a restore lands whole or
// not at all, a hook or a validator that throws on a later op leaves
// nothing written. The batch is done when it has landed.
const runOps = async (core, sid, ops, options) => {
  const { actor } = options;
  await rehearse(core, sid, ops);
  const { result: count, done } = await transact(
    core,
    async (tx) => {
      let made = 0;
      for (const entry of ops) {
        const type = entry[0];
        const payload = entry[1];
        if ((await tx.commit(type, sid, payload, { actor })) !== null) made++;
      }
      return made;
    },
    options,
  );
  if (done !== null) await done;
  let isPurged = false;
  let isGone = false;
  for (let i = 0; i < ops.length; i++) {
    const type = ops[i][0];
    if (type === 'purge') {
      isPurged = true;
      isGone = true;
      break;
    }
    if (type === 'delete') isGone = true;
  }
  if (isPurged) await core.scrub(sid);
  if (isGone) core.forget(sid);
  return count;
};

const applyPatches = async (core, sid, patches, options = {}) => {
  const { actor, source = null, message, retries, retryFor } = options;
  if (!isRecordSid(sid)) throw invalidSid(sid);
  if (!Array.isArray(patches)) throw new ArgumentError('applyPatches() takes an array of patches');
  const ops = [];
  for (let i = 0; i < patches.length; i++) {
    // A hole of the caller's list is no patch, as the `map` this loop replaced skipped it.
    if (i in patches) ops.push(realize(patches[i], core.plugins));
  }
  const apply = () => runOps(core, sid, ops, { actor, source, message, retries, retryFor });
  const { otel } = core;
  if (!otel.enabled) return core.run(apply);
  const attributes = { 'syncom.ops.count': ops.length };
  return core.run(() =>
    traced(otel, 'syncom.patches', attributes, apply, (count) => ({ 'syncom.ops.applied': count })),
  );
};

/**
 * Rewrites record `sid` as the ops its reading takes today — a `write` of
 * the registers, then one op per field of another kind: an `inc`, an
 * `add`, one `splice` (a text or a list becomes one run, a text's embed
 * markers riding on it), one `tree` move per node, and the marks of a text
 * laid again — so what lies under it
 * goes by the reset rule, here and on every peer alike: a text of ten
 * thousand runs is one (a run per MAX_RUN elements), a tree's move log is
 * one move per node, and the record reads the same — but a list, a text, a
 * set or a tree that reads empty, which no op makes again, and the names of
 * the elements: a cursor taken before reads null, a stacking mark has a new
 * id. A peer's op stamped
 * before the rewrite and arriving after it is dropped by the reset, as
 * with any whole-record write. Resolves to how many ops it took; `0` for
 * a record that is not there, `ALX_ERR_ENCRYPTED` for an encrypted one.
 */
const compact = async (core, sid, { actor, source = null, message, retries, retryFor } = {}) => {
  if (!isRecordSid(sid)) throw invalidSid(sid);
  const entry = await core.entries.load(sid);
  if (entry?.encrypted) throw sealed(sid);
  if (entry === null || !isAlive(entry)) return 0;
  const { plugins } = core;
  const kinds = kindsOf(entry, plugins);
  // The reading in the op model's terms: flat, every path a field; a field
  // under a member that is not shown is unreachable and goes with the rewrite.
  const view = decompose(await core.view(sid, entry), entry, plugins);
  for (const field of Object.keys(kinds)) {
    if (!Object.hasOwn(view, field)) delete kinds[field];
  }
  const patches = diffViews(null, {}, view, kinds, { plugins, context: { to: { entry } } });
  // What a plugin lays after the field is made again (a text's marks).
  for (const field of Object.keys(kinds)) {
    const mod = plugins.byName[kinds[field]];
    if (mod === undefined) continue;
    const laid = mod.compact(entry, field, kinds[field]);
    for (let i = 0; i < laid.length; i++) patches.push(laid[i]);
  }
  // A list made again names its elements anew, so what hangs under them is
  // written once the new names are known: the patches go in rounds, by the
  // members their field passes through, each round renaming the next.
  const nests = (field) => {
    const kind = kinds[field];
    return kind !== undefined && plugins.byName[kind]?.nests?.[kind] === true;
  };
  const depthOf = (field) => {
    if (field === undefined) return 0;
    let depth = 0;
    let isMember = false;
    for (const prefix of ancestorsOf(field)) {
      if (isMember) isMember = false;
      else if (nests(prefix)) {
        isMember = true;
        depth++;
      }
    }
    return depth;
  };
  const rounds = [];
  for (const patch of patches) (rounds[depthOf(patch.field)] ??= []).push(patch);
  const options = { actor, source, message, retries, retryFor };
  return core.run(async () => {
    // [from, to] in the order found; read newest first.
    const renames = [];
    const rename = (field) => {
      for (let i = renames.length - 1; i >= 0; i--) {
        const from = renames[i][0];
        const to = renames[i][1];
        if (field === from) return to;
        if (isUnder(field, from)) return `${to}${field.slice(from.length)}`;
      }
      return field;
    };
    let count = 0;
    for (const round of rounds) {
      if (round === undefined || round.length === 0) continue;
      const ops = [];
      for (let i = 0; i < round.length; i++) {
        const patch = round[i];
        ops.push(realize(patch.field === undefined ? patch : { ...patch, field: rename(patch.field) }, plugins));
      }
      count += await runOps(core, sid, ops, options);
      // The lists this round made again: their elements' new names, by position.
      const now = await core.current(sid);
      for (const patch of round) {
        if (patch.field === undefined || !nests(patch.field)) continue;
        const mod = plugins.byName[kinds[patch.field]];
        const at = rename(patch.field);
        const was = mod.members(entry, patch.field);
        const is = mod.members(now, at);
        for (let i = 0; i < was.length && i < is.length; i++) {
          if (was[i] !== is[i]) renames.push([`${at}/${was[i]}`, `${at}/${is[i]}`]);
        }
      }
    }
    return count;
  });
};

module.exports = { sealed, reading, applyPatches, compact };
