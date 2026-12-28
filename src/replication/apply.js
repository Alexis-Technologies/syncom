'use strict';

// A peer's batch, applied: `storage.applyRemote(ops)` lands here, inside the
// mutation queue. Every op's signature is checked and its fingerprint taken
// first (a pre-pass over the page), then every op is admitted (well-formed,
// inside the skew horizon, the next of its stream, following the op this
// node holds before it), applied one by one, and the batch is then made
// durable — log first, then the records — and announced. This is the trust
// boundary: nothing below `admit` reads a field it did not check. `core` is
// what Storage lends its write paths — see Storage#open.

const { assignData } = require('../lazy.js');
const { applyOp, isAlive, keepScope, latestClock, settleMeta } = require('../ops.js');
const { keepRev } = require('../local-id.js');
const { versionOf, isNewer, isHeld, isTooNew, heldOver } = require('../hold.js');
const { opKey } = require('../vector.js');
const { sayingOf, takenOf, tellWords } = require('./word.js');
const { headerText, scrubOp, withholdOp } = require('../header.js');
const { hashText } = require('../crypto/digest.js');
const { link, scopeData } = require('../commit.js');
const { recordsOf } = require('./handed.js');
const { ENTRIES } = require('../symbols.js');
const { GLOBAL_SCOPE, isInScope } = require('../scope.js');
const { traced, now } = require('../telemetry/writer.js');
const { isPlainObject, VALIDATED, isWellFormed, VERDICT } = require('../shape.js');
const { SyncomError } = require('../errors.js');

const { OK, FORGED } = VERDICT;

const NOTHING = {
  applied: 0,
  skipped: 0,
  duplicates: 0,
  gaps: 0,
  malformed: 0,
  unsigned: 0,
  forged: 0,
  outOfScope: 0,
  equivocations: 0,
};
// Signatures are verified this many at a time under Promise.all: the
// verdicts are independent, and both halves verify off the main thread —
// node:crypto on libuv's thread pool, Web Crypto on its own — so a chunk is
// checked several at once rather than one after another.
const VERIFY_CHUNK = 64;

// What one batch accumulates: the ops it accepts (logged, whether or not
// they changed anything), the entries it touched and their deltas, and the
// counts the result reports. `vector` is this node's, advanced as ops are
// accepted so the next op of a stream is seen as the next; `fps` the
// fingerprints of the ops admitted, `prints` of the ones accepted, by stream
// and seq, what this log holds once they are appended. `bound` is the scopes
// of the peer that pushed the page, on a host: the records it may write.
// `authorize`, on a host: `({ op, peer, current, after }) => boolean`, asked
// of every op before it is applied — false refuses it (logged skipped and
// withheld, relayed as a no-op, named in `refused` for the pusher). `author`,
// on a host that knows its users: `{ origin, actor }`, the pusher's node and
// the only name its ops may carry. `recordBytes`: how many bytes of the
// records of refused ops the answer has (`recordsOf`, ./handed.js).
const openBatch = (core, options = {}) => {
  const via = options.via ?? null;
  const scopes = options.scopes ?? null;
  const peer = options.peer ?? null;
  const adoptFrom = options.adoptFrom ?? null;
  const bound = options.bound ?? null;
  const authorize = options.authorize ?? null;
  const author = options.author ?? null;
  const recordBytes = options.recordBytes ?? Infinity;
  const at = Date.now();
  return {
    core,
    via,
    peer,
    scopes,
    adoptFrom,
    bound,
    authorize,
    author,
    recordBytes,
    refused: null,
    shown: null,
    undone: null,
    // The scopes its records were in, by sid: the batch's own ops, and the log's (`wasIn`).
    filed: null,
    logged: new Map(),
    // The seqs this batch moved, by stream; every other is the log's, read
    // one key at a time (`seqIn`) — a hub's vector, thousands of streams,
    // was copied whole for every page.
    vector: {},
    fps: new Map(),
    headers: new Map(),
    prints: null,
    now: at,
    horizon: at + core.maxSkew,
    accepted: [],
    touched: new Map(),
    deltas: new Map(),
    changes: new Map(),
    adopted: null,
    heard: null,
    told: null,
    heads: null,
    proofs: null,
    news: null,
    words: null,
    taken: null,
    gapped: null,
    skipped: null,
    held: null,
    states: null,
    purged: null,
    duplicates: 0,
    gaps: 0,
    malformed: 0,
    signatures: core.signatures,
    unsigned: 0,
    forged: 0,
    outOfScope: 0,
    equivocations: 0,
    firstUnsigned: null,
    firstForged: null,
    firstEquivocation: null,
  };
};

// One op's verdict, contained: a check that throws — synchronously or not —
// is a signature that does not check, FORGED for that op alone. A throw out
// of the page would fail it whole (ALX_ERR_PAGE_FAILED, then ALX_ERR_STUCK): one hostile op
// would stop the stream it rides on.
const verdictOf = async (core, op, signatures) => {
  try {
    return await core.verify(op, signatures);
  } catch {
    return FORGED;
  }
};

// An op's header text (src/header.js) — what its fingerprint hashes and what
// its log line holds, made once here and handed to the log with the op — or
// null when it cannot be made: a value JSON cannot read, as malformed as a
// shape that does not check.
const headerOf = (op) => {
  try {
    return headerText(op);
  } catch {
    return null;
  }
};

// The verdict on every op of the page and its fingerprint, before any is
// admitted — `admit` must stay sequential (each accept moves the vector),
// verification and hashing need not. A malformed op has no fingerprint
// (null), which `admit` counts. Only a well-formed op that carries a
// signature is verified, and under 'require' every well-formed one; the
// rest is OK by rule, which is what keeps an unsigned page — a node's
// without the signing plugin — at a property check and a hash per op. Never throws.
const checkPage = async (batch, ops) => {
  const { signatures, core } = batch;
  // No signing plugin: nothing to check against — a peer's signature rides
  // along unread, the 'verify' semantics for an unsigned op.
  const isVerifying = signatures !== false && core.verify !== null;
  const verdicts = [];
  const fps = [];
  const headers = [];
  const pending = [];
  for (let start = 0; start < ops.length; start += VERIFY_CHUNK) {
    pending.length = 0;
    for (let i = start; i < ops.length && i < start + VERIFY_CHUNK; i++) {
      const op = ops[i];
      verdicts.push(OK);
      fps.push(null);
      headers.push(null);
      if (!isWellFormed(op)) continue;
      const header = headerOf(op);
      if (header === null) continue;
      // The fingerprint at once on both platforms (LOG-12); the header kept for the log line.
      headers[i] = header;
      fps[i] = hashText(header);
      if (!isVerifying || (op.sig === undefined && signatures !== 'require')) continue;
      pending.push(verdictOf(core, op, signatures).then((verdict) => void (verdicts[i] = verdict)));
    }
    if (pending.length > 0) await Promise.all(pending);
  }
  return { verdicts, fps, headers };
};

// Refused before admission: counted per op (the metric), remembered once
// per page (the event — a page of forgeries is one listener call, not 500).
// Neither logged nor relayed, the vector unmoved: like a malformed op, a
// refused one is a gap for its stream until it comes again, intact.
const refuseSignature = (batch, op, verdict) => {
  if (verdict === FORGED) {
    batch.forged++;
    batch.firstForged ??= op;
  } else {
    batch.unsigned++;
    batch.firstUnsigned ??= op;
  }
  batch.core.otel.recordRejected(verdict);
};

const reportSignatures = (batch) => {
  const { core } = batch;
  if (batch.forged > 0) {
    const op = batch.firstForged;
    const count = batch.forged;
    core.logger.warn({ event: 'sync.op.forged', origin: op.origin, seq: op.seq, count });
    const message = `Op ${op.origin}:${op.seq} does not verify against its origin (${count} in this page)`;
    core.emit('error', new SyncomError(message, { code: 'ALX_ERR_BAD_SIGNATURE', op, count }));
  }
  if (batch.unsigned > 0) {
    const op = batch.firstUnsigned;
    const count = batch.unsigned;
    core.logger.warn({ event: 'sync.op.unsigned', origin: op.origin, seq: op.seq, count });
    const message = `Op ${op.origin}:${op.seq} carries no signature; sync.signatures is 'require' (${count} in this page)`;
    core.emit('error', new SyncomError(message, { code: 'ALX_ERR_UNSIGNED', op, count }));
  }
};

// A field of a kind this node runs no plugin for: every op of it is refused
// the same way — a hub without the text plugin refuses every keystroke it
// relays — so the metric counts each, and the warn and the `error` event
// come once per page, with the count and the kinds.
const onlyKinds = (rejected) => {
  for (let i = 0; i < rejected.length; i++) {
    if (rejected[i].reason !== 'kind') return false;
  }
  return true;
};
const refuseKind = (batch, op, rejected) => {
  batch.core.otel.recordRejected('kind');
  if (batch.kinds === undefined) batch.kinds = { op, rejected, count: 0, names: new Set() };
  batch.kinds.count++;
  for (let i = 0; i < rejected.length; i++) batch.kinds.names.add(rejected[i].kind);
};
const reportKinds = (batch) => {
  if (batch.kinds === undefined) return;
  const { core } = batch;
  const { op, rejected, count, names } = batch.kinds;
  const kinds = [...names];
  core.logger.warn({ event: 'sync.op.rejected', sid: op.sid, rejected, count, kinds });
  const message = `Refused ${count} op${count > 1 ? 's' : ''} of a kind this node runs no plugin for (${kinds.join(', ')})`;
  core.emit('error', new SyncomError(message, { code: 'ALX_ERR_OP_REFUSED', op, rejected, count, kinds }));
};

// The fingerprint this node holds for the op at `seq` of the stream `key`:
// one accepted earlier in this batch, else the log's — or undefined.
const heldAt = (batch, key, seq) => batch.prints?.get(key)?.get(seq) ?? batch.core.log.fingerprintOf(key, seq);

// The seq this node holds of stream `key`, as the batch has moved it.
const seqIn = (batch, key) => (Object.hasOwn(batch.vector, key) ? batch.vector[key] : batch.core.log.seqOf(key));
const advanceIn = (batch, op) => {
  const key = opKey(op);
  if (seqIn(batch, key) < op.seq) batch.vector[key] = op.seq;
};

// Accepted: logged and relayed, the vector moves, and its fingerprint is
// what the stream's next op is held to.
const accept = (batch, op) => {
  advanceIn(batch, op);
  batch.accepted.push(op);
  const key = opKey(op);
  let seqs = (batch.prints ??= new Map()).get(key);
  if (seqs === undefined) batch.prints.set(key, (seqs = new Map()));
  seqs.set(op.seq, batch.fps.get(op));
};

// Accepted but not applied HERE: still logged (flagged `skipped`, so a
// replay leaves it alone) and relayed — the vector must move, or the peer
// would offer the op forever, and a hole in this log would be a gap for
// everyone resuming from it.
const skip = (batch, op) => {
  accept(batch, op);
  (batch.skipped ??= new Set()).add(op);
};

// Refused and reported: a `warn`, the `rejected` metric and an `error`
// event carrying the op and a code.
const report = (batch, event, reason, error) => {
  const { core } = batch;
  core.logger.warn(event);
  core.otel.recordRejected(reason);
  core.emit('error', error);
};

// A peer's word on a state it joined (src/replication/word.js), on its way in: what of it is taken decided here — a proof is checked
// off the loop — and given its effect by `adopt`, once the op is admitted. Only the one this node reads is listened to,
// `adoptFrom`: the word of a node the host does not name, or one handed on, is logged and passed on and grants nothing —
// the vector is the one thing a peer must not be able to move on another node's behalf. Its proofs go no further than
// this node: whoever reads its speaker asks that one, whoever reads this node has this one's own word, with them in it.
const hear = async (batch, op) => {
  const { core, scopes } = batch;
  batch.heard = null;
  if (batch.adoptFrom !== null && op.origin === batch.adoptFrom) {
    batch.heard = await takenOf(core, op, (key) => seqIn(batch, key), scopes);
  }
  if (op.proofs === undefined) return op;
  const said = { ...op };
  delete said.proofs;
  return said;
};

// What was taken of it, in force: the vector, the heads its proofs name, what backs it for whoever asks this node.
const adopt = (batch) => {
  const { heard } = batch;
  if (heard === null) return;
  batch.heard = null;
  const told = (batch.told ??= { streams: 0, refused: null });
  if (heard.refused !== null) {
    if (told.refused === null) told.refused = heard.refused;
    else {
      told.refused.missing += heard.refused.missing;
      told.refused.forged += heard.refused.forged;
    }
  }
  const { news, heads, proofs } = heard;
  if (news === null) return;
  told.streams += Object.keys(news).length;
  Object.assign(batch.vector, news);
  batch.adopted = Object.assign(batch.adopted ?? {}, news);
  batch.heads = Object.assign(batch.heads ?? {}, heads);
  for (const key of Object.keys(heads)) {
    const prints = (batch.prints ??= new Map()).get(key) ?? new Map();
    prints.set(heads[key][0], heads[key][1]);
    batch.prints.set(key, prints);
  }
  batch.proofs ??= new Map();
  for (const pair of proofs) batch.proofs.set(pair[0], pair[1]);
  batch.news = heard;
};

// This node's own word for what it has just taken from its host, right behind the host's in the log: an `advance` of
// its own, of what it took and no more. Whoever reads this node takes its word alone (`hear`), and the host's op,
// relayed, says nothing to them — two nodes from a bootstrap every later op of the source was a gap, for good. Behind
// the host's and nowhere later: the source's next op may be the next of this very page.
const vouch = async (batch) => {
  const { core } = batch;
  const { news, proofs } = batch.news;
  batch.news = null;
  const ops = sayingOf(core, news, proofs, { from: batch.adoptFrom, seqOf: (key) => seqIn(batch, key) });
  const { fps, headers } = await link(ops, (key, seq) => heldAt(batch, key, seq), core.sign !== null);
  batch.words ??= new Set();
  for (let i = 0; i < ops.length; i++) {
    if (core.sign !== null) await core.sign(ops[i]);
    batch.fps.set(ops[i], fps[i]);
    batch.headers.set(ops[i], headers[i]);
    accept(batch, ops[i]);
    batch.words.add(ops[i]);
  }
};

// Equivocation: the op's writer made two ops at one seq of one stream — this
// node holds the other (`reason: 'seq'`) — or this op follows another op at
// the seq before it than the one held here (`'chain'`: its `prev` names
// another fingerprint, or none where it is signed). A directory restored
// from a backup, a second instance under one identity, or a key holder that
// lies. Refused like a forged op — neither logged nor relayed, the vector
// unmoved — counted per op, reported once per page with both fingerprints.
const equivocates = (batch, op, reason, held, received) => {
  batch.equivocations++;
  batch.firstEquivocation ??= { op, reason, held, received };
  batch.core.otel.recordRejected(reason === 'chain' ? 'chain' : 'equivocation');
  return false;
};

const reportEquivocations = (batch) => {
  if (batch.equivocations === 0) return;
  const { core } = batch;
  const { op, reason, held, received } = batch.firstEquivocation;
  const count = batch.equivocations;
  const fields = { origin: op.origin, scope: op.scope ?? null, seq: op.seq, reason, held, received, count };
  core.logger.warn({ event: 'sync.op.equivocation', ...fields });
  const message =
    reason === 'chain'
      ? `Op ${op.origin}:${op.seq} does not follow the op this node holds at seq ${op.seq - 1} (${count} in this page)`
      : `Op ${op.origin}:${op.seq} is not the op this node holds at that seq (${count} in this page)`;
  core.emit('error', new SyncomError(message, { code: 'ALX_ERR_EQUIVOCATION', op, ...fields }));
};

// The newest stamp a merge's meta holds — a peer's whole meta, every stamp
// of it observed once the record is written here — or null.
const newestHeld = (core, op) => {
  // A peer's op is its page's, never changed after it arrived: its meta is
  // normalized once for this check and the join that follows.
  const latest = latestClock(settleMeta(op.meta), false, core.limits);
  return latest === null ? null : latest[0];
};

// A stamp beyond the horizon: a broken clock or a poisoned one, never a
// concurrent write. Counted with the malformed, reported, never observed.
const skewed = (batch, op, ts) => {
  const { core } = batch;
  const ahead = ts - batch.now;
  core.logger.warn({ event: 'sync.op.skew', origin: op.origin, seq: op.seq, ts, ahead });
  core.otel.recordMalformed();
  batch.malformed++;
  const message = `Op ${op.origin}:${op.seq} carries a stamp ${ahead} ms ahead of this node (maxSkew ${core.maxSkew})`;
  core.emit('error', new SyncomError(message, { code: 'ALX_ERR_SKEW', op }));
  return false;
};

// Whether `op` goes on to be applied. Malformed ops and skewed stamps — the
// op's own, or one its merge meta holds (read once the op is the next of its
// stream: a duplicate costs no fold of its meta) — are counted and dropped
// (not observed: this node's clock stays where it is); what the vector
// already covers is a duplicate, what skips ahead a gap — the peer will be
// asked again from the last position. Held to the fingerprints this node
// keeps (`fp`, from checkPage — null for a malformed op): a duplicate that
// is another op than the one held at its seq, and a next op whose `prev` is
// not the one held at the seq before it, are equivocation. A next op this
// node holds no predecessor for — the stream starts with it, or came by a
// snapshot — is taken, and the chain held from it; so is an unsigned op that
// names none (a hand-made one: `applyRemote` takes what a caller built). An advance is accepted
// here, with nothing to apply.
const admit = (batch, op, fp) => {
  const { core } = batch;
  if (fp === null) {
    const shape = isPlainObject(op) ? { origin: op.origin, seq: op.seq, type: op.type, sid: op.sid } : typeof op;
    core.logger.warn({ event: 'sync.op.malformed', op: shape });
    core.otel.recordMalformed();
    batch.malformed++;
    return false;
  }
  if (op.ts > batch.horizon) return skewed(batch, op, op.ts);
  const key = opKey(op);
  // This node's own — or, with several writers, any slot's of its database: whatever brought it back, a duplicate.
  const isOwn = core.siblings === null ? op.origin === core.nodeId : core.siblings.has(op.origin);
  if (isOwn || seqIn(batch, key) >= op.seq) {
    const held = heldAt(batch, key, op.seq);
    if (held !== undefined && held !== fp) return equivocates(batch, op, 'seq', held, fp);
    batch.duplicates++;
    // The word of the one this node reads, heard before from somebody else, or for fewer scopes: logged then and
    // granting nothing, it was a duplicate ever after, and every later op of what it covers a gap, for good.
    if (op.type === 'advance') adopt(batch);
    return false;
  }
  const upTo = seqIn(batch, key);
  if (upTo + 1 !== op.seq) {
    batch.gaps++;
    // The first of each stream, for whoever tells it (src/sync/manager.js): an own key, whatever the origin's name.
    if (batch.gapped === null) batch.gapped = {};
    if (!Object.hasOwn(batch.gapped, key)) batch.gapped[key] = { held: upTo, offered: op.seq };
    return false;
  }
  const before = op.seq > 1 ? heldAt(batch, key, op.seq - 1) : undefined;
  if (before !== undefined && op.prev !== before && (op.prev !== undefined || op.sig !== undefined)) {
    return equivocates(batch, op, 'chain', before, op.prev ?? null);
  }
  batch.fps.set(op, fp);
  if (op.type === 'merge') {
    const held = newestHeld(core, op);
    if (held !== null && held > batch.horizon) return skewed(batch, op, held);
  }
  if (op.type !== 'advance') return true;
  adopt(batch);
  accept(batch, op);
  return false;
};

// The record as it is here, or `undefined` when its file is torn or fails
// its integrity check: then this op cannot land, and must not stop the page
// or the stream — it is skipped like a beforeApply `false` and reported; the
// record stays as it is for a read to report.
const currentOf = async (batch, op) => {
  const { core } = batch;
  try {
    return batch.touched.get(op.sid) ?? (await core.current(op.sid));
  } catch (error) {
    const message = `Record ${op.sid} is unreadable here; op ${op.origin}:${op.seq} skipped`;
    const reported = new SyncomError(message, { code: 'ALX_ERR_OP_UNREADABLE', cause: error, op });
    report(batch, { event: 'sync.op.unreadable', sid: op.sid, err: error }, 'unreadable', reported);
    skip(batch, op);
    return undefined;
  }
};

// An op scrubbed before it came — withheld by its sender's `beforeSend`, refused by a host (its rule, a record
// outside the pusher's scopes), landed on a purged record — is a header alone. A purge carries nothing a scrub could
// take: its own scrub applies as it is; a withheld one (refused, or said no to) purges nothing either.
const isHeaderAlone = (op) => op.scrubbed === true && (op.type !== 'purge' || op.withheld === true);

// Whether an op leaves nothing of a record to read a scope from: a delete, a purge, the merge of a tombstone.
const isBurial = (op) =>
  op.type === 'delete' || op.type === 'purge' || (op.type === 'merge' && !isAlive({ meta: op.meta ?? {} }));

// The scopes the record `sid` was in here, by the ops of it this node applied: the log's, read once a batch, and the
// batch's own, which the log does not hold yet — indexed at the first op that asks, and kept from there (`file`).
const file = (batch, op) => {
  let scopes = batch.filed.get(op.sid);
  if (scopes === undefined) batch.filed.set(op.sid, (scopes = new Set()));
  scopes.add(op.scope ?? GLOBAL_SCOPE);
};
const wasIn = (batch, sid, scope) => {
  if (batch.filed === null) {
    batch.filed = new Map();
    for (const op of batch.accepted) if (batch.skipped?.has(op) !== true) file(batch, op);
  }
  let logged = batch.logged.get(sid);
  if (logged === undefined) {
    batch.logged.set(sid, (logged = new Set()));
    for (const { op, skipped } of batch.core.log.entriesOf(sid)) if (!skipped) logged.add(op.scope ?? GLOBAL_SCOPE);
  }
  return logged.has(scope) || batch.filed.get(sid)?.has(scope) === true;
};

// Whether the op says a scope its record is in: the one what it leaves of the record reads as (`left`: `scopeData`, as
// its writer read it), or what this node makes of it (a path pruned under the field written). Or, for an op that moves
// the record nowhere, one the record WAS in here: somebody moved it, or deleted it, while the op was on its way — its
// writer saw it where it was, and so did every peer of that scope. Refused, such an op would part the nodes that heard
// of the move first from the ones that had not: a counter is a sum of every op of it. `held` is the scope before the
// op, null where this node holds no such record. What an op over a tombstone leaves is only its own data: enough to
// name a scope, not to say the record is everyone's.
const saysItsScope = (batch, op, current, { held, left }) => {
  const { core } = batch;
  const said = op.scope ?? GLOBAL_SCOPE;
  if (isBurial(op)) return held === null || said === held || wasIn(batch, op.sid, said);
  const isWhole = op.type === 'write' || op.type === 'merge';
  const isOverTombstone = current?.scope !== undefined && !isWhole;
  if (left === said && !(isOverTombstone && said === GLOBAL_SCOPE)) return true;
  if (!current?.encrypted) {
    const after = applyOp(current, op, core.limits).entry;
    if (isAlive(after) && core.scopeOf(op.sid, after.data) === said) return true;
  }
  const isMoving = isWhole || (!isOverTombstone && left !== held);
  return !isMoving && (said === held || wasIn(batch, op.sid, said));
};

// A peer pushing to a host writes only records it may read, and says the scope
// they are in. The scope the op declares is the peer's claim — held to the
// grant in src/host/unit.js — and what every relay sends it by: the record's
// own, before the op and after it, is what this node's `sync.scope` makes of
// the data. OUTSIDE the grant, or MISPLACED — an op on a record of one scope
// said to be of another, or of none, from whomever: a client without a scope
// function told every peer of everything — or a scope function that throws on
// it: the op is refused as a rule refuses one, logged and relayed withheld
// (`refuse`), never with its payload — and no gap in its stream. Null for an op
// in its place, and on a node without a scope function: every record is global
// there. A header alone says nothing of its record to hold it to.
const OUTSIDE = 'outside';
const MISPLACED = 'misplaced';
const strayOf = (batch, op, current) => {
  const { core, bound } = batch;
  if (!core.scoped) return null;
  try {
    const held = current === null ? null : (current.scope ?? core.scopeOf(op.sid, current.data));
    if (held !== null && !isInScope(held, bound)) return OUTSIDE;
    const left = core.scopeOf(op.sid, scopeData(op.type, op, current));
    if (!isInScope(left, bound)) return OUTSIDE;
    return isHeaderAlone(op) || saysItsScope(batch, op, current, { held, left }) ? null : MISPLACED;
  } catch (error) {
    core.logger.warn({ event: 'sync.op.scope', sid: op.sid, err: error });
    return OUTSIDE;
  }
};

// A unique key the op leaves shared with another record: applied — the op is
// in the peer's log already — and reported; the application decides which
// record yields.
const reportConflicts = async (batch, op, entry) => {
  const { core } = batch;
  let conflicts = [];
  try {
    conflicts = await core.conflicts(op.sid, entry);
  } catch (error) {
    // A lens that throws for this record: the op is applied as it is (the
    // record is the peer's); only the unique check is lost.
    core.logger.warn({ event: 'sync.op.lens', sid: op.sid, err: error });
  }
  for (const { fields, other } of conflicts) {
    core.otel.recordConflict('unique');
    const entity = entry.data.$type;
    core.emit('conflict', { kind: 'unique', entity, fields, sid: op.sid, other, op });
  }
};

// A peer's register write stamped below the one this node holds for the
// field: both writes were made without seeing the other (`prepareOp` stamps
// above everything a node holds, so a lower stamp proves concurrency), and
// last writer wins — the loser is told, with both sides, to whoever listens.
const reportLost = (batch, op, entry, lost) => {
  const { core } = batch;
  for (let i = 0; i < lost.length; i++) {
    const { field, held, value } = lost[i];
    core.otel.recordConflict('register');
    core.emit('conflict', {
      kind: 'register',
      sid: op.sid,
      field,
      op,
      winner: { ts: held[0], origin: held[1], value: entry.data[field] },
      loser: { ts: op.ts, origin: op.origin, value },
    });
  }
};

// What a record reads as for a hook: its data while alive, else null.
const visibleOf = (entry) => (entry && isAlive(entry) ? entry.data : null);

// Refused on a host — by its rule (`reason: 'rule'`), as by another author than its user (`'actor'`), as outside the
// pusher's scopes or misplaced (`'scope'`), or of a schema version too far ahead of the host's (`'ahead'`): the op
// logged as a withheld scrub — skipped, its payload gone, applied nowhere it is relayed, a purge included — so its
// stream goes on, and named in the answer for the pusher, who takes it out of what it holds. `isReadable`: its
// record goes with the answer, as it is once the whole page has landed — a rule's refusal, and an op misplaced; a
// record outside the grant is one the pusher may not read.
const refuse = (batch, op, reason, isReadable = false) => {
  withholdOp(op);
  (batch.stripped ??= new Set()).add(op);
  skip(batch, op);
  const { origin, seq, sid } = op;
  (batch.refused ??= []).push({ stream: opKey(op), origin, seq, scope: op.scope ?? null, sid, reason });
  // Said in the log too, with whose push it was: its answer may be lost with the link, and the feed tells it then.
  if (batch.peer !== null) (batch.undone ??= new Map()).set(op, [reason, batch.peer.node]);
  if (isReadable) (batch.shown ??= new Set()).add(sid);
};

// Whether an op of the pusher's own (`author.origin`) names another author than the user behind it. One that names
// nobody says nothing wrong; the ops of others a relay hands on carry claims this host cannot check.
const isMisattributed = ({ author }, op) =>
  author !== null && op.origin === author.origin && op.actor !== undefined && op.actor !== author.actor;

// `authorizeWrite` said no: refused, reported with the record as it is here.
const refused = async (batch, op, current) => {
  const { core } = batch;
  const after = applyOp(current, op, core.limits).entry;
  const verdict = await batch.authorize({ op, peer: batch.peer, current: visibleOf(current), after: visibleOf(after) });
  if (verdict !== false) return false;
  core.otel.recordRejected('rule');
  refuse(batch, op, 'rule', true);
  return true;
};

// The record a pushed op is judged against, by the scopes of its pusher and by the host's rule: as it is here — or,
// for an op that is to be held and for a record nothing of which is applied here, as it will be once what is held of
// it lands. An op of a newer version was held before anybody was asked: a peer that said one wrote what it liked,
// and it landed with the host's own upgrade. Kept for the batch, and moved by every op of it (`moved`): a fold of
// what is held for each op of a page would be the square of it.
const judgedOf = (batch, op, current) => {
  const { core } = batch;
  if (core.ahead !== 'hold' || current?.encrypted) return current;
  if (current !== null && !isHeld(core, op)) return current;
  const states = (batch.states ??= new Map());
  let state = states.get(op.sid);
  if (state === undefined) states.set(op.sid, (state = heldOver(core, op.sid, current)));
  return state;
};

// The state an op of the batch leaves what it is judged by in, where anything was judged.
const moved = (batch, op) => {
  const { core, states } = batch;
  const state = states?.get(op.sid);
  if (state !== undefined) states.set(op.sid, keepScope(core, applyOp(state, op, core.limits).entry, state, op));
};

// Logged and relayed, flagged with the version it waits for, applied nowhere until then.
const hold = (batch, op) => {
  skip(batch, op);
  (batch.held ??= new Map()).set(op, versionOf(op));
  moved(batch, op);
  batch.core.emit('schema', { kind: 'ahead', op, held: true });
};

// One admitted op, applied to the record it names.
const applyOne = async (batch, op) => {
  const { core } = batch;
  // Of a newer schema version than this node runs: applied as it is
  // (registers are forward-tolerant; the validator does not know the
  // shape), or held in the log until this node runs that version — past
  // every check an op passes here, and no further (src/hold.js).
  const isAhead = isNewer(core, op);
  // A peer's push, of a version this node will not wait for: refused as a rule refuses one, the stream whole.
  if (batch.bound !== null && isTooNew(core, op)) {
    core.otel.recordRejected('ahead');
    return void refuse(batch, op, 'ahead');
  }
  // Checked before anything else may log the op.
  if (batch.bound !== null) {
    const current = await currentOf(batch, op);
    if (current === undefined) return;
    const judged = judgedOf(batch, op, current);
    const stray = strayOf(batch, op, judged);
    if (stray !== null) {
      batch.outOfScope++;
      // One the pusher may read is named with the record as it is here, for it to come back to; nothing is told of one
      // outside its grant, and a record this host does not hold is no reason for the pusher to forget its own.
      const isShown = stray === MISPLACED && isAlive(judged) && !judged.encrypted;
      return void refuse(batch, op, 'scope', isShown);
    }
  }
  // A header alone is logged and relayed as one (skipped, scrubbed), applied nowhere, a gap for no one.
  if (isHeaderAlone(op)) {
    // The flag is the peer's word; the payload goes all the same — never logged or relayed with one.
    scrubOp(op);
    (batch.stripped ??= new Set()).add(op);
    return void skip(batch, op);
  }
  const current = await currentOf(batch, op);
  if (current === undefined) return;
  // What lands on a record purged before it is logged and relayed as a scrub
  // leaves it — the header and the signature, never the payload: scrubbing
  // it after the append rewrote log files on any peer's say, and the
  // payload went on to every peer this node relays to. A merge is the purge
  // stamp's way across, and a purge has no payload.
  if (
    current?.meta?.purged !== undefined &&
    current.meta.purged !== null &&
    op.type !== 'purge' &&
    op.type !== 'merge'
  ) {
    scrubOp(op);
    (batch.stripped ??= new Set()).add(op);
    return void skip(batch, op);
  }
  if (current?.encrypted) {
    // Sealed here for this node alone: the op is logged and relayed, never
    // applied — flagged skipped, so neither a replay nor a fold of the log
    // applies what this node did not — and no rule is asked of it (a sealed
    // entry has no meta an op could be tried over).
    core.logger.warn({ event: 'sync.op.encrypted', sid: op.sid });
    return void skip(batch, op);
  }
  // The host's rule on what a peer may write, asked before anything else may apply the op: refused, the op is
  // logged as a scrub leaves it — skipped and scrubbed, a no-op for every node behind this one, no gap in its
  // stream — and named in the answer, with the record as it stands here, for the pusher to set itself straight.
  if (batch.authorize !== null && (await refused(batch, op, judgedOf(batch, op, current)))) return;
  // Last, that it is by whom it says: a name another user's work would pass under.
  if (isMisattributed(batch, op)) {
    core.otel.recordRejected('actor');
    return void refuse(batch, op, 'actor', true);
  }
  if (isAhead && core.ahead === 'hold') return hold(batch, op);
  // A `false` from beforeApply skips the op HERE only. A throw aborts the
  // batch — nothing is durable yet, so the peer sees a failed push and
  // offers the page again.
  const visible = current && isAlive(current) ? current.data : null;
  const verdict = await core.hook('beforeApply', { op, via: batch.via, peer: batch.peer, current: visible });
  if (verdict === false) return void skip(batch, op);
  core.clock.observe(op.ts);
  // The register writes of the op that lost to a newer stamp held here: reported as conflicts while
  // something listens (the local path never loses — a write is stamped above what the node holds).
  const lost = core.listening('conflict') ? [] : null;
  const { entry, changed, delta, rejected, changes } = applyOp(current, op, core.limits, lost);
  keepScope(core, keepRev(entry, current), current, op);
  if (lost !== null && lost.length > 0) reportLost(batch, op, entry, lost);
  if (rejected.length > 0) {
    if (onlyKinds(rejected)) refuseKind(batch, op, rejected);
    else {
      const error = new SyncomError(`Refused op on ${op.sid}`, { code: 'ALX_ERR_OP_REFUSED', op, rejected });
      report(batch, { event: 'sync.op.rejected', sid: op.sid, rejected }, rejected[0].reason, error);
    }
  }
  // Invalid under this node's schema: skipped like a beforeApply `false` —
  // logged, relayed, replay-safe — and reported.
  const invalid = changed && !isAhead ? await core.invalid(op, entry) : null;
  if (invalid) {
    const error = new SyncomError(`Invalid op on ${op.sid}`, { code: 'ALX_ERR_OP_INVALID', op, ...invalid });
    report(batch, { event: 'sync.op.invalid', sid: op.sid, ...invalid }, 'validation', error);
    return void skip(batch, op);
  }
  if (isAhead) core.emit('schema', { kind: 'ahead', op, held: false });
  accept(batch, op);
  if (batch.filed !== null) file(batch, op);
  moved(batch, op);
  core.otel.recordLag(op.ts);
  // A purge, and anything that lands on a purged record, is scrubbed from
  // this log too, once the batch is durable.
  if (entry.meta.purged && !batch.stripped?.has(op)) (batch.purged ??= new Set()).add(op.sid);
  if (!changed) return;
  if (VALIDATED.has(op.type)) await reportConflicts(batch, op, entry);
  batch.touched.set(op.sid, entry);
  // The batch's own object, joined in place (a path is never `__proto__`).
  let joined = batch.deltas.get(op.sid);
  if (joined === undefined) batch.deltas.set(op.sid, (joined = {}));
  assignData(joined, delta);
  batch.changes.set(op, changes);
};

// Log first, then the records, then the log is told the batch landed; a
// purged sid is scrubbed once everything is durable.
const persist = async (batch) => {
  const { core, accepted, touched } = batch;
  if (accepted.length === 0) return;
  // The header texts made in checkPage, one per accepted op: the log line takes them as they are.
  const headers = [];
  for (let i = 0; i < accepted.length; i++) headers.push(batch.headers.get(accepted[i]));
  const ticket = core.log.enqueue(accepted, {
    skipped: batch.skipped,
    held: batch.held,
    undone: batch.undone,
    fps: batch.fps,
    headers,
    scrubbed: batch.stripped ?? null,
  });
  await ticket.done;
  const { entries } = ticket;
  // One entry per accepted op, in order: the positions the announce names.
  batch.entries = entries;
  const first = entries[0].seq;
  const last = entries[entries.length - 1].seq;
  if (batch.adopted) {
    core.log.adoptHeads(batch.heads);
    await core.proofs.keep(batch.proofs);
    await core.log.advance(batch.adopted);
  }
  let hasLanded = true;
  if (touched.size > 0) {
    hasLanded = await core.persist(touched, first, last);
    core.saveCatalog();
  }
  // Unapplied, a batch whose records did not land is replayed at the next open.
  if (hasLanded) core.log.applied(first, last);
  if (batch.purged) {
    // The purged sids together: every log file holding one of them rewritten once.
    const purged = [];
    for (const sid of batch.purged) purged.push(sid);
    await core.scrub(purged);
  }
};

// afterApply sees a durable batch; whatever it does, the record views and
// the listeners (the relay among them) hear about every op.
const announce = async (batch, result) => {
  const { core, via, peer, accepted, touched } = batch;
  const ops = batch.taken ?? accepted;
  try {
    await core.hook('afterApply', { via, peer, ops, ...result });
  } finally {
    for (const pair of touched) {
      const sid = pair[0];
      const entry = pair[1];
      core.refresh(sid, isAlive(entry) ? entry.data : null, batch.deltas.get(sid), null, entry);
    }
    core.emit('apply', { via, peer, ops, ...result });
    const changes = [];
    const { entries } = batch;
    for (let i = 0; i < accepted.length; i++) {
      const op = accepted[i];
      const own = batch.changes.get(op) ?? [];
      core.emit('change', op, via, { changes: own, seq: entries === undefined ? null : entries[i].seq });
      for (const change of own) changes.push({ sid: op.sid, ...change });
    }
    if (ops.length > 0 && core.listening('transaction')) {
      const ts = ops[ops.length - 1].ts;
      // Announced inside the queue: the log's last position is the batch's.
      const event = {
        local: false,
        via,
        source: null,
        message: null,
        ops,
        changes,
        ts,
        eventId: core.log.lastEventId,
      };
      event[ENTRIES] = batch.touched;
      core.emit('transaction', event);
    }
  }
};

const applyRemote = async (core, ops, options) => {
  const batch = openBatch(core, options);
  const { verdicts, fps, headers } = await checkPage(batch, ops);
  // Several writers: a slot taken since this instance opened is learnt of before the page is admitted — from the ops
  // its check passed alone: a page whose ops no key signed made the root be read for every origin it named.
  if (core.learnOrigins !== null) {
    const checked = [];
    for (let i = 0; i < ops.length; i++) if (verdicts[i] === OK) checked.push(ops[i]);
    await core.learnOrigins(checked);
  }
  for (let i = 0; i < ops.length; i++) {
    let op = ops[i];
    if (verdicts[i] !== OK) {
      refuseSignature(batch, op, verdicts[i]);
      continue;
    }
    if (op?.type === 'advance' && fps[i] !== null) op = await hear(batch, op);
    batch.headers.set(op, headers[i]);
    const isApplied = admit(batch, op, fps[i]);
    if (batch.news !== null) await vouch(batch);
    if (!isApplied) continue;
    await applyOne(batch, op);
  }
  reportSignatures(batch);
  reportEquivocations(batch);
  reportKinds(batch);
  if (batch.told !== null) tellWords(core, batch.adoptFrom, batch.told);
  // What the page brought: this node's own words in it are none of it.
  const { words } = batch;
  if (words !== null) {
    batch.taken = [];
    for (let i = 0; i < batch.accepted.length; i++) {
      if (!words.has(batch.accepted[i])) batch.taken.push(batch.accepted[i]);
    }
  }
  const result = {
    applied: (batch.taken ?? batch.accepted).length,
    skipped: batch.skipped?.size ?? 0,
    duplicates: batch.duplicates,
    gaps: batch.gaps,
    malformed: batch.malformed,
    unsigned: batch.unsigned,
    forged: batch.forged,
    outOfScope: batch.outOfScope,
    equivocations: batch.equivocations,
  };
  // What a host's rule refused, for the pusher: there only when something was.
  if (batch.refused !== null) result.refused = batch.refused;
  if (batch.gapped !== null) result.gapped = batch.gapped;
  // The streams moved by the word of the one this node reads: there only where any was.
  if (batch.adopted !== null) result.adopted = batch.adopted;
  await persist(batch);
  // And the records as the page left them, for the pusher to stand on without what was refused (src/replication/remake.js).
  if (batch.shown !== null) {
    const { records, left } = await recordsOf(core, batch.shown, batch.bound, batch.recordBytes);
    result.records = records;
    if (left.size > 0) result.left = [...left];
  }
  await announce(batch, result);
  return result;
};

const tracedApply = async (core, ops, options) => {
  const { otel } = core;
  const startedMs = now();
  let result = null;
  try {
    const attributes = { 'syncom.ops.count': ops.length };
    result = await traced(
      otel,
      'syncom.apply',
      attributes,
      () => applyRemote(core, ops, options),
      (counts) => ({
        'syncom.ops.applied': counts.applied,
        'syncom.ops.skipped': counts.skipped,
        'syncom.ops.duplicates': counts.duplicates,
        'syncom.ops.gaps': counts.gaps,
        'syncom.ops.malformed': counts.malformed,
        'syncom.ops.unsigned': counts.unsigned,
        'syncom.ops.forged': counts.forged,
        'syncom.ops.out_of_scope': counts.outOfScope,
        'syncom.ops.equivocations': counts.equivocations,
      }),
    );
    return result;
  } finally {
    otel.recordApply(result ?? NOTHING, now() - startedMs);
  }
};

/** A peer's batch, run inside the mutation queue. Returns the counts. */
const applyBatch = (core, ops, options = {}) => {
  if (!core.otel.enabled) return applyRemote(core, ops, options);
  return tracedApply(core, ops, options);
};

module.exports = { checkPage, applyBatch };
