'use strict';

// What one log has that another node lacks: the ops to hand over, by that
// node's version vector — the selection a push makes (src/sync/manager.js) and a
// branch merge makes (src/branch/branch.js), in one place. Ops of the receiver's
// own origin, and the merges made from its snapshot, are left out: it has
// those by definition. So is a state the receiver's vector covers, whoever it
// was joined from (`coveredBy`): a client that joined one hub and is handed to
// another of the same shared log gave it the whole state back, and the hub
// passed it on to everybody — every client's copy to every client. `first` is the first seq this log retains of each of
// the sender's own streams: a receiver behind one of them cannot be caught up from here. A
// push vouches for the sender's own streams alone — a third node's reach
// the host another way; a branch merge has no other way, so it asks for
// every stream (`allStreams`) and joins as state when one is out of reach.

const { isOpInScope } = require('../scope.js');
const { isBootstrapOp, seqAt, covers } = require('../vector.js');

// Whether a receiver of `vector` has what a stream of a joined state carries: the stream ends in a word, every merge
// before it behind one, and the receiver holds each stream the words name as far as they name it.
const isKnown = (list, from, vector) => {
  if (list[list.length - 1].op.type !== 'advance') return false;
  for (let i = from; i < list.length; i++) {
    const { op } = list[i];
    if (op.type === 'advance' && !covers(vector, op.vector)) return false;
  }
  return true;
};

// The streams of the joined states a receiver of `vector` has whole, with the last seq of each, `{ key: seq }`. A state
// is one of its source, whatever scopes it spans — a record that moved between two carries what was written in both — so
// every stream of it in `scopes` is known or none is; and one the receiver was sent a part of is sent to its end.
const coveredBy = (log, { vector, scopes }) => {
  const states = new Map();
  for (const entry of log.streams()) {
    const key = entry[0];
    const list = entry[1];
    const lead = list[entry[2]].op;
    if (!isBootstrapOp(lead) || !isOpInScope(lead, scopes)) continue;
    const name = `${lead.origin}@${lead.from ?? ''}`;
    const isState = states.get(name) !== null && seqAt(vector, key) === 0 && isKnown(list, entry[2], vector);
    if (!isState) {
      states.set(name, null);
      continue;
    }
    const streams = states.get(name) ?? {};
    streams[key] = list[list.length - 1].op.seq;
    states.set(name, streams);
  }
  const covered = {};
  for (const streams of states.values()) {
    if (streams !== null) Object.assign(covered, streams);
  }
  return covered;
};

/**
 * `{ ops, first, covered, unrelayed }` from `log` for a receiver `exclude`
 * (its node id) that holds `vector`, in `scopes` (null: every scope); `own`
 * is the sender's node id; `allStreams` takes `first` of every origin, not
 * the sender's alone; `isOwnAlone` leaves out what other nodes made, for a
 * receiver that takes none of it, and `unrelayed` counts those ops.
 * `covered` is the streams left out because the receiver has the state they
 * carry, by the last seq of each: as good as held there.
 */
const outbound = (log, { exclude, vector, scopes = null, own, allStreams = false, isOwnAlone = false }) => {
  const first = {};
  const picked = [];
  let unrelayed = 0;
  const covered = coveredBy(log, { vector, scopes });
  // By stream, not over the whole log: a binary search for what the
  // receiver holds of each, the rest taken — what it lacks, not what the
  // log retains (a handshake with a log of a million ops read them all).
  for (const entry of log.streams()) {
    const key = entry[0];
    const list = entry[1];
    const from = entry[2];
    const lead = list[from].op;
    if (lead.origin === exclude) continue;
    // A stream is of one scope, and one of a joined state of one source (src/vector.js opKey): the first op says both.
    if (!isOpInScope(lead, scopes) || (isBootstrapOp(lead) && lead.from === exclude)) continue;
    if (Object.hasOwn(covered, key)) continue;
    if (allStreams || lead.origin === own) first[key] = lead.seq;
    const held = Object.hasOwn(vector, key) && Number.isSafeInteger(vector[key]) ? vector[key] : 0;
    let low = from;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (list[mid].op.seq <= held) low = mid + 1;
      else high = mid;
    }
    if (isOwnAlone && lead.origin !== own) {
      unrelayed += list.length - low;
      continue;
    }
    for (let i = low; i < list.length; i++) picked.push(list[i]);
  }
  // In log order, as the log holds them.
  picked.sort((a, b) => a.seq - b.seq);
  const ops = [];
  for (let i = 0; i < picked.length; i++) ops.push(picked[i].op);
  return { ops, first, covered, unrelayed };
};

/** The sender's own streams the receiver cannot be caught up on: what it holds stops short of the first op retained. */
const unreachable = (first, vector) => {
  const missing = {};
  for (const key of Object.keys(first)) {
    const held = vector[key] ?? 0;
    if (held + 1 < first[key]) missing[key] = { host: held, retained: first[key] };
  }
  return missing;
};

module.exports = { outbound, unreachable };
