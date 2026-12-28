'use strict';

// What a host refused of this node's log, taken back here (src/replication/remake.js makes the record without it): an op said to be
// refused in the answer to a push, on the feed of a host, or by another hub of a shared log. The manager hears it and
// says it to the application (`writeRefused`); here the ops are undone and what is news of them is told apart. Requires
// shape.js, symbols.js and errors.js only.

const { isPlainObject } = require('../shape.js');
const { SOURCE } = require('../symbols.js');
const { SyncomError } = require('../errors.js');

// How many refused ops that stand here a node remembers to have told of.
const STANDING_KEPT = 1024;

// The fields an op touches — what a revert of it brings back to the host's: a set's keys, an unset's names, the
// field of a kind's op (`key`); null for the whole record (a write, a delete, a merge).
const touchedBy = (op) => {
  if (op.type === 'set') return isPlainObject(op.data) ? Object.keys(op.data) : null;
  if (op.type === 'unset') return Array.isArray(op.value) ? op.value.slice() : null;
  // A migration's op: the names it removed, then the registers it wrote (either may be absent).
  if (op.type === 'version') {
    const fields = Array.isArray(op.value) ? op.value.slice() : [];
    return isPlainObject(op.data) ? fields.concat(Object.keys(op.data)) : fields;
  }
  if (op.type === 'write' || op.type === 'delete' || op.type === 'merge') return null;
  return typeof op.key === 'string' ? [op.key] : null;
};

// Why a host refuses an op: its rule, and what it says nothing of the record with.
const REFUSALS = new Set(['rule', 'scope', 'ahead', 'actor']);
// The ones whose record this node may read there.
const RULED = new Set(['rule', 'actor']);

// The records a refusal came with, by sid.
const recordsBySid = (records) => {
  const given = new Map();
  if (!Array.isArray(records)) return given;
  for (let i = 0; i < records.length; i++) if (isPlainObject(records[i])) given.set(records[i].sid, records[i]);
  return given;
};

// What reads at a host of a record it handed over: its data, or null for one it holds nothing alive of.
const readingAt = (record) => {
  const { data = null, meta } = record ?? {};
  return isPlainObject(data) && isPlainObject(meta) && !meta.deleted && !meta.purged ? data : null;
};

// What became here of an op a host refused, for its error: taken out of the record (the host holds none of it: gone
// here too), or standing still.
const refusalNote = (isUndone, record, reason) => {
  if (isUndone) return record?.data === null && record.meta === null ? '; forgotten here' : '; undone here';
  if (reason === 'ahead') return ': of a schema version too far ahead of the one it runs';
  return reason === 'scope' ? ': the record is outside this node’s scopes there' : '; it stands here';
};

// The report of one: `who` refused it, and what this node did about it.
const writeRefused = (who, { refusal, op, record, isOwn, isUndone }) => {
  const { origin, seq, sid } = refusal;
  const reason = REFUSALS.has(refusal.reason) ? refusal.reason : 'rule';
  const message = `${who} refused ${origin}:${seq} on ${sid}${refusalNote(isUndone, record, reason)}`;
  const fields = { origin, seq, sid, op, current: readingAt(record), own: isOwn, undone: isUndone };
  fields.touched = op === null ? null : touchedBy(op);
  fields.reason = reason;
  return new SyncomError(message, { code: 'ALX_ERR_WRITE_REFUSED', ...fields });
};

class Undoing {
  #storage;
  #passOn;
  // What the hosts dialed refused is undone on this chain.
  #undoing = Promise.resolve();
  // The refused ops that could not be undone and were told of (`#isNews`).
  #standing = new Set();

  /** `passOn(refused, sids, via)`: ops undone here, for whoever took them from this node, and the records they were in. */
  constructor(storage, passOn) {
    this.#storage = storage;
    this.#passOn = passOn;
  }

  /**
   * The refused ops this node has applied, taken out of its records: applied nowhere behind the host that refused them,
   * they go here too, withheld in this log as in that one's, and no op is made of it (src/replication/remake.js says why none would
   * do). What the host accepted since stands, and so does what this node wrote since. A record that did not come — it
   * is not this node's to read — leaves the op standing here, and so does a purge refused: what it took is gone. Who
   * had the op from this node hears of it by its feed. Answers each op that was news: `{ refusal, op, record, isOwn,
   * isUndone }`, and the failure of a medium that did not take one, null for none: what is to be told again of it is
   * no news yet.
   */
  // One at a time: the answer to a push and the feed say the same of one op at once, and the second is to find it undone.
  undo(refused, records, options) {
    const run = this.#undoing.then(() => this.#undoAll(refused, records, options));
    this.#undoing = run.catch(() => {});
    return run;
  }

  async #undoAll(refused, records, { isWhole, isTold, via, url }) {
    const { nodeId, log } = this.#storage;
    const given = recordsBySid(records);
    const told = [];
    const bySid = new Map();
    for (let i = 0; i < refused.length; i++) {
      const { stream, origin, seq, sid } = refused[i];
      if (typeof stream !== 'string' || !Number.isSafeInteger(seq)) continue;
      const held = log.entryOf(stream, seq);
      // One this node never had, or has as its header alone: no news to anybody here. Heard on a feed the record is made
      // again all the same: one handed over before, for another op, may have had this one in it.
      const isApplied = held === undefined ? log.seqOf(stream) >= seq : held.op.withheld !== true;
      if (!isApplied && !isTold) continue;
      const op = isApplied && held?.op.sid === sid ? { ...held.op } : null;
      if (isApplied) {
        told.push({ refusal: refused[i], op, record: given.get(sid), isOwn: origin === nodeId, isUndone: false });
      }
      // A host that hands over no records at all (`records` null) refused a rule's own none the less: this node's log
      // says what the record is without it, where it reaches.
      if (!given.has(sid) && !(records === null && RULED.has(refused[i].reason))) continue;
      const touched = op === null ? null : touchedBy(op);
      let undoing = bySid.get(sid);
      if (undoing === undefined) bySid.set(sid, (undoing = { refs: [], fields: [], hasPurge: false }));
      undoing.refs.push(refused[i]);
      // The fields they touched, together: every one once one of them touched the record whole.
      undoing.fields = touched === null || undoing.fields === null ? null : undoing.fields.concat(touched);
      if (op?.type === 'purge') undoing.hasPurge = true;
    }
    const undone = new Set();
    const failed = new Set();
    let failure = null;
    for (const pair of bySid) {
      const sid = pair[0];
      const { refs, fields, hasPurge } = pair[1];
      const record = isWhole ? given.get(sid) : undefined;
      if (hasPurge) continue;
      try {
        if (await this.#storage[SOURCE].undo(sid, refs, { record, fields, via })) undone.add(sid);
      } catch (error) {
        this.#storage.logger.warn({ event: 'sync.undo.failed', url, sid, err: error });
        failure = error;
        if (isTold) failed.add(sid);
      }
    }
    const passing = [];
    const news = [];
    for (let i = 0; i < told.length; i++) {
      const { refusal } = told[i];
      if (undone.has(refusal.sid)) {
        told[i].isUndone = true;
        passing.push(refusal);
        news.push(told[i]);
      } else if (!failed.has(refusal.sid) && this.#isNews(refusal)) news.push(told[i]);
    }
    if (undone.size === 0) return { news, failure };
    await this.#passOn(passing, undone, via);
    return { news, failure };
  }

  // An op refused that stands here is refused again by every word of it — the answer, the feed, the feed resumed: told
  // of the first alone, of the last STANDING_KEPT.
  #isNews({ stream, seq }) {
    const ref = `${stream}:${seq}`;
    if (this.#standing.has(ref)) return false;
    this.#standing.add(ref);
    if (this.#standing.size > STANDING_KEPT) this.#standing.delete(this.#standing.values().next().value);
    return true;
  }
}

module.exports = { writeRefused, Undoing };
