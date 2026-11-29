'use strict';

// What an op does to a block in the v2 engine (./sequence.js holds its design): a run placed with what
// hangs under it, cuts and extensions, a splice; the registers — assign and move. Every op first reads
// what it will do and every bound it meets — nothing is written before it is known to land — then
// freezes the block it starts from and writes a draft (./state.js), each node copied once.

const { compareClock } = require('../vector.js');
const { PENDING_MAX } = require('../plugin.js');
const rope = require('./rope.js');
const idIndex = require('./ids.js');
const cow = require('./cow.js');
const { MAX_RUN, isText, present, isGap, rleAppend, rleCut, sameRle } = require('./rle.js');
const {
  END,
  MAX_FIELD,
  MAX_CUTS,
  byOrigin,
  elemKey,
  isElemKey,
  isJson,
  minStamp,
  own,
  parseAnchor,
  parseElem,
  parseRun,
  malformed,
  refused,
  runKey,
  unchanged,
} = require('./keys.js');
const {
  Span,
  Child,
  STATE,
  SEG_MAX,
  NONE,
  Walk,
  arrived,
  arrivedSlots,
  asBlock,
  isBelowBase,
  childrenAt,
  draft,
  finish,
  holdsElem,
  keyOf,
  lastSegOf,
  pendingCount,
  recordOf,
  rootsOf,
  runById,
  runOf,
  seal,
  segOf,
  segmentsOf,
  setRun,
  setSpans,
  stampOfKey,
  walkSubtree,
  writableRun,
} = require('./state.js');

// A run's name as a key gives it: the lineage's when it interned the key (it interns well-formed keys
// only, so the key parses), else parsed — null when the key names no run.
const nameOf = (doc, key) => doc.byKey.get(key) ?? parseRun(key);

// Two bodies of one run joined, a text's or a list's.
const joinedBody = (kind, a, b) => (isText(kind) ? a + b : a.concat(b));

const insertAt = (list, at, item) => {
  list.push(item);
  for (let i = list.length - 1; i > at; i--) list[i] = list[i - 1];
  list[at] = item;
};

// The rank of `id` among `siblings` (run names sorted by origin then stamp).
const rankAmong = (siblings, id) => {
  let lo = 0;
  let hi = siblings.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (byOrigin(siblings[mid], id) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

// One side's children with `id` added under `off`, in order.
const withChild = (list, off, id) => {
  const held = list ?? cow.EMPTY_LIST;
  const found = cow.floorEntry(held, off);
  if (found !== null && found.entry.off === off) {
    const { c: chunkIndex, i } = found;
    const ids = found.entry.ids.slice();
    insertAt(ids, rankAmong(ids, id), id);
    return cow.splice(held, chunkIndex, i, 1, [new Child(off, ids)]);
  }
  const entry = new Child(off, [id]);
  return found === null ? cow.splice(held, 0, 0, 0, [entry]) : cow.splice(held, found.c, found.i + 1, 0, [entry]);
};

// `items` after slot k of `span` (k < len - 1): the span split around them; the two halves.
const withinSegment = (drafted, span, k, items) => {
  const { owner } = drafted;
  const a = new Span(
    span.run,
    span.off,
    k + 1,
    span.vis,
    span.body === null ? null : span.body.slice(0, k + 1),
    0,
    owner,
  );
  const b = new Span(
    span.run,
    span.off + k + 1,
    span.len - k - 1,
    span.vis,
    span.body === null ? null : span.body.slice(k + 1),
    0,
    owner,
  );
  const all = [a];
  for (let i = 0; i < items.length; i++) all.push(items[i]);
  all.push(b);
  rope.replace(drafted, span, all);
  setSpans(drafted, span.run, [span], [a, b], true);
};

// The spans a walk laid for a placed copy, indexed; the copy's content kept in them alone.
const indexCopy = (drafted, copy) => {
  const { segs: segments } = copy;
  copy.segs = null;
  copy.rle = null;
  setRun(drafted, copy);
  const { n: runNumber } = copy.id;
  for (let i = 0; i < segments.length; i++) {
    drafted.ids = idIndex.set(drafted.ids, keyOf(runNumber, segments[i].off), segments[i], drafted.owner);
  }
};

// Places a run whose anchor is here (or at the head) — with whatever runs hang under it already — its
// spans into the rope where the tree rule puts them, every record of the subtree placed, its parent's
// child list told; then what waited for each of them.
const placeRun = (drafted, run) => {
  const walk = new Walk(drafted, run, drafted.kind, drafted.pos, new Map(), false, drafted.owner);
  walkSubtree(walk, run.id);
  const { items, copies } = walk;
  if (run.aId === null || isBelowBase(run.aId.ts, run.aId.origin, drafted.base)) {
    // A root: among the roots, by origin.
    const roots = rootsOf(drafted);
    const j = rankAmong(roots, run.id);
    if (roots.length === 0) drafted.root = rope.fromSpans(items, drafted.owner);
    else if (j === 0) rope.insertBefore(drafted, runById(drafted, roots[0]).open, items);
    else rope.insertAfter(drafted, runById(drafted, roots[j - 1]).close, items);
    insertAt(roots, j, run.id);
  } else {
    const parent = writableRun(drafted, run.aId, true);
    const off = run.aOff;
    if (run.side === 'L') {
      const siblings = childrenAt(parent.L, off) ?? NONE;
      const j = rankAmong(siblings, run.id);
      if (j < siblings.length) rope.insertBefore(drafted, runById(drafted, siblings[j]).open, items);
      else {
        const span = segOf(drafted, parent, off);
        const k = off - span.off;
        if (k === 0) rope.insertBefore(drafted, span, items);
        else withinSegment(drafted, span, k - 1, items);
      }
      if (siblings[j] !== run.id) parent.L = withChild(parent.L, off, run.id);
    } else {
      const held = childrenAt(parent.R, off) ?? NONE;
      const hasRest = off + 1 < parent.len;
      // The virtual siblings: the explicit ones (the run itself left out) with the continuation among
      // them by origin — before the first that sorts after the parent.
      let predecessor = null;
      let successor = null;
      let isRestPlaced = false;
      const isAfterRest = hasRest && byOrigin(parent.id, run.id) < 0;
      for (let i = 0; i < held.length; i++) {
        const sibling = held[i];
        if (sibling === run.id) continue;
        const isRestHere = hasRest && !isRestPlaced && byOrigin(parent.id, sibling) < 0;
        if (isRestHere && !isAfterRest) {
          isRestPlaced = true;
          successor = CONT;
          break;
        }
        if (isRestHere) {
          isRestPlaced = true;
          predecessor = CONT;
        }
        if (byOrigin(sibling, run.id) < 0) predecessor = sibling;
        else {
          successor = sibling;
          break;
        }
      }
      if (hasRest && !isRestPlaced && successor === null) {
        if (isAfterRest) predecessor = CONT;
        else successor = CONT;
      }
      if (predecessor === null) {
        const span = segOf(drafted, parent, off);
        const k = off - span.off;
        if (k === span.len - 1) rope.insertAfter(drafted, span, items);
        else withinSegment(drafted, span, k, items);
      } else if (predecessor !== CONT) rope.insertAfter(drafted, runById(drafted, predecessor).close, items);
      else if (successor !== null && successor !== CONT) {
        rope.insertBefore(drafted, runById(drafted, successor).open, items);
      } else {
        // After the whole continuation: before the first child of a lower offset that sorts after its
        // continuation, else before the close.
        const tail = parent.tails > 0 ? firstTailChild(drafted, parent, off) : null;
        rope.insertBefore(drafted, tail === null ? parent.close : tail.open, items);
      }
      if (held.indexOf(run.id) === -1) {
        if (isAfterRest) parent.tails++;
        parent.R = withChild(parent.R, off, run.id);
      }
    }
  }
  for (const copy of copies.values()) {
    indexCopy(drafted, copy);
    arrived(drafted, copy.id);
  }
  for (const id of copies.keys()) {
    settleChildren(drafted, id, 0);
    settleRun(drafted, id);
  }
};
// The continuation among a run's right children, as `placeRun` reads them.
const CONT = Object.freeze({ cont: true });

// The first right child of a lower offset of `parent` that sorts after the continuation — what follows
// the whole continuation of `offset` in the walk — or null when the parent's close fence does.
const firstTailChild = (drafted, parent, offset) => {
  const found = parent.R === null ? null : cow.floorEntry(parent.R, offset - 1);
  if (found === null) return null;
  const { chunks } = parent.R;
  let i = found.i;
  for (let chunkIndex = found.c; chunkIndex >= 0; chunkIndex--) {
    const chunk = chunks[chunkIndex];
    if (chunkIndex !== found.c) i = chunk.length - 1;
    for (; i >= 0; i--) {
      const { ids } = chunk[i];
      for (let k = 0; k < ids.length; k++) {
        if (byOrigin(parent.id, ids[k]) < 0) return runById(drafted, ids[k]);
      }
    }
  }
  return null;
};

// A run whose anchor is a run that is here but not placed yet: hung under it, walked when it is placed.
const attachChild = (drafted, run) => {
  const parent = writableRun(drafted, run.aId, true);
  if (run.side === 'L') parent.L = withChild(parent.L, run.aOff, run.id);
  else parent.R = withChild(parent.R, run.aOff, run.id);
};

// The runs waiting for `id` whose anchor is now here (offsets from `from` on): placed, each with its own
// — or, while `id` itself waits out of the walk, hung under it as a hydration would, to be walked with it.
const settleChildren = (drafted, id, from) => {
  const list = cow.get(drafted.pending, id.n);
  if (list === undefined) return;
  const run = runById(drafted, id);
  const rest = [];
  const place = [];
  for (let i = 0; i < list.length; i++) {
    const child = runById(drafted, list[i]);
    if (child.aOff < run.len && child.aOff >= from) place.push(child);
    else rest.push(list[i]);
  }
  if (place.length === 0) return;
  drafted.pending =
    rest.length > 0
      ? cow.set(drafted.pending, id.n, rest, drafted.owner)
      : cow.remove(drafted.pending, id.n, drafted.owner);
  drafted.pendingRuns -= place.length;
  for (let i = 0; i < place.length; i++) {
    if (run.placed) placeRun(drafted, place[i]);
    else attachChild(drafted, place[i]);
  }
};

// A run's own content grown at its end by `content` (a keystroke's extension): its last span grown when
// the new slots follow it, else new spans after what sits between.
const extendRun = (drafted, id, content) => {
  const run = writableRun(drafted, id);
  const from = run.len;
  const explicit = childrenAt(run.R, from - 1) ?? NONE;
  let predecessor = null;
  let tails = 0;
  for (let i = 0; i < explicit.length; i++) {
    if (byOrigin(explicit[i], id) < 0) predecessor = explicit[i];
    else tails++;
  }
  const items = segmentsOf(drafted.kind, drafted.pos, run, from, [content], drafted.owner);
  if (predecessor === null) {
    const last = lastSegOf(drafted, run);
    const first = items[0];
    const isFollowing =
      last.vis === first.vis && (last.body === null) === (first.body === null) && last.off + last.len === from;
    if (isFollowing && last.body !== null && last.len + first.len > SEG_MAX) {
      // The last span is full: the keystroke starts the next — a text's full one sealed, and joined to
      // the sealed one before it.
      if (isText(drafted.kind)) sealText(drafted, run, last, items);
      else {
        rope.insertAfter(drafted, last, items);
        setSpans(drafted, id, NONE, items);
      }
    } else if (isFollowing) {
      // The common keystroke: the last span grows.
      const body = last.body === null ? null : joinedBody(drafted.kind, last.body, first.body);
      const grown = new Span(id, last.off, last.len + first.len, last.vis, body, 0, drafted.owner);
      const all = [grown];
      for (let i = 1; i < items.length; i++) all.push(items[i]);
      rope.replace(drafted, last, all);
      setSpans(drafted, id, [last], all);
    } else {
      rope.insertAfter(drafted, last, items);
      setSpans(drafted, id, NONE, items);
    }
  } else {
    rope.insertAfter(drafted, runById(drafted, predecessor).close, items);
    setSpans(drafted, id, NONE, items);
  }
  run.len = from + content.length;
  run.tails += tails;
  arrived(drafted, id);
  arrivedSlots(drafted, id.key, from, run.len);
  drafted.slots += content.length;
  settleChildren(drafted, id, from);
  settleRun(drafted, id);
};

// A text's full span `last` of `run`, the next slots `items` after it: joined to the span before it when
// the two are one stretch of the rope into one flat body, else sealed flat alone.
const sealText = (drafted, run, last, items) => {
  const { id } = run;
  const before = last.off > 0 ? idIndex.floor(drafted.ids, keyOf(id.n, last.off - 1)) : undefined;
  const prev = before instanceof Span && before.run === id ? before : null;
  const isJoining =
    prev !== null &&
    prev.body !== null &&
    prev.vis === last.vis &&
    prev.off + prev.len === last.off &&
    rope.before(drafted, last) === prev;
  if (!isJoining) {
    seal(last.body);
    rope.insertAfter(drafted, last, items);
    return void setSpans(drafted, id, NONE, items);
  }
  const joined = new Span(id, prev.off, prev.len + last.len, prev.vis, prev.body + last.body, 0, drafted.owner);
  seal(joined.body);
  rope.replace(drafted, last, items);
  rope.replace(drafted, prev, [joined]);
  const all = [joined];
  for (let i = 0; i < items.length; i++) all.push(items[i]);
  setSpans(drafted, id, [prev, last], all);
};

// A cut of [offset, offset + length) of a placed run: the spans it crosses split, the pieces made gaps,
// neighbouring gaps joined.
const cutRun = (drafted, id, offset, length) => {
  const run = runById(drafted, id);
  const end = Math.min(offset + length, run.len);
  const { owner } = drafted;
  let at = offset;
  while (at < end) {
    const span = segOf(drafted, run, at);
    const k = at - span.off;
    const count = Math.min(end - at, span.len - k);
    if (span.body === null) {
      at += count;
      continue;
    }
    const pieces = [];
    if (k > 0) pieces.push(new Span(id, span.off, k, span.vis, span.body.slice(0, k), 0, owner));
    const gap = new Span(id, at, count, false, null, 0, owner);
    pieces.push(gap);
    if (k + count < span.len) {
      pieces.push(new Span(id, at + count, span.len - k - count, span.vis, span.body.slice(k + count), 0, owner));
    }
    rope.replace(drafted, span, pieces);
    setSpans(drafted, id, [span], pieces);
    // The gap made, joined to its neighbours of the same run: one gap.
    let last = gap;
    const prev = rope.before(drafted, gap);
    if (prev !== null && prev.run === id && prev.body === null && prev.fence === 0 && prev.off + prev.len === gap.off) {
      const joined = new Span(id, prev.off, prev.len + gap.len, prev.vis, null, 0, owner);
      rope.replace(drafted, prev, [joined]);
      rope.replace(drafted, gap, NONE);
      setSpans(drafted, id, [prev, gap], [joined]);
      last = joined;
    }
    const following = rope.after(drafted, last);
    if (
      following !== null &&
      following.run === id &&
      following.body === null &&
      following.fence === 0 &&
      last.off + last.len === following.off
    ) {
      const joined = new Span(id, last.off, last.len + following.len, last.vis, null, 0, owner);
      rope.replace(drafted, last, [joined]);
      rope.replace(drafted, following, NONE);
      setSpans(drafted, id, [last, following], [joined]);
    }
    at += count;
  }
};

// A slot of a placed list run hidden or shown — the position register moved: one span split around it.
const setShown = (drafted, id, off, isVisible) => {
  const run = runById(drafted, id);
  const span = segOf(drafted, run, off);
  if (span.body === null || span.vis === isVisible) return;
  const k = off - span.off;
  const { owner } = drafted;
  const pieces = [];
  if (k > 0) pieces.push(new Span(id, span.off, k, span.vis, span.body.slice(0, k), 0, owner));
  pieces.push(new Span(id, off, 1, isVisible, span.body.slice(k, k + 1), 0, owner));
  if (k + 1 < span.len) {
    pieces.push(new Span(id, off + 1, span.len - k - 1, span.vis, span.body.slice(k + 1), 0, owner));
  }
  rope.replace(drafted, span, pieces);
  setSpans(drafted, id, [span], pieces);
};

// Pending cuts and extensions of a run, applied as far as its length allows.
const settleRun = (drafted, id) => {
  const { key } = id;
  for (;;) {
    const list = drafted.ext && own(drafted.ext, key);
    if (!list) break;
    const run = runById(drafted, id);
    const runLength = run.len;
    // The extension that continues the run, and what lies past it still; the rest — behind the run, a
    // second one at one offset, any of a position run's — is dropped, its slots counted no more.
    let hit = null;
    const rest = [];
    for (let i = 0; i < list.length; i++) {
      const from = list[i][0];
      if (run.elem === null && from === runLength && hit === null) hit = list[i];
      else if (run.elem === null && from > runLength) rest.push(list[i]);
      else drafted.extSlots -= list[i][1].length;
    }
    drafted.ext = { ...drafted.ext };
    if (rest.length > 0) drafted.ext[key] = rest;
    else {
      delete drafted.ext[key];
      if (Object.keys(drafted.ext).length === 0) drafted.ext = null;
    }
    if (hit === null) break;
    const content = hit[1];
    drafted.extSlots -= content.length;
    // A run never grows past MAX_RUN: an extension that would take it there is dropped, never landed.
    if (runLength + content.length > MAX_RUN) continue;
    if (run.placed) extendRun(drafted, id, content);
    else {
      const writable = writableRun(drafted, id);
      writable.rle = rleAppend(drafted.kind, writable.rle, content);
      writable.len = runLength + content.length;
      drafted.slots += content.length;
      arrivedSlots(drafted, key, runLength, writable.len);
      settleChildren(drafted, id, runLength);
    }
  }
  const cuts = drafted.cuts && own(drafted.cuts, key);
  if (cuts) {
    const run = runById(drafted, id);
    const runLength = run.len;
    const rest = [];
    for (let i = 0; i < cuts.length; i++) {
      const offset = cuts[i][0];
      const length = cuts[i][1];
      if (offset < runLength) {
        if (run.placed) cutRun(drafted, id, offset, Math.min(length, runLength - offset));
        else {
          const writable = writableRun(drafted, id);
          writable.rle = rleCut(drafted.kind, writable.rle, offset, Math.min(length, runLength - offset));
        }
        if (offset + length > runLength) rest.push([runLength, offset + length - runLength]);
      } else rest.push([offset, length]);
    }
    drafted.cuts = { ...drafted.cuts };
    if (rest.length > 0) drafted.cuts[key] = rest;
    else {
      delete drafted.cuts[key];
      if (Object.keys(drafted.cuts).length === 0) drafted.cuts = null;
    }
  }
};

// Whether `cuts` waits to cut exactly this range of `key`.
const hasRange = (cuts, key, offset, length) => {
  const held = cuts ? own(cuts, key) : undefined;
  if (held === undefined) return false;
  for (let i = 0; i < held.length; i++) {
    if (held[i][0] === offset && held[i][1] === length) return true;
  }
  return false;
};
// The same over ranges an op plans to add (`[key, offset, length]` each).
const planned = (ranges, key, offset, length) => {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges[i][0] === key && ranges[i][1] === offset && ranges[i][2] === length) return true;
  }
  return false;
};

const addRange = (drafted, key, offset, length) => {
  const held = drafted.cuts && own(drafted.cuts, key);
  const list = held ? held.slice() : [];
  list.push([offset, length]);
  drafted.cuts = { ...drafted.cuts, [key]: list };
  drafted.oldest = minStamp(drafted.oldest, stampOfKey(key));
};

// Whether a placed run's slots in [offset, offset + inside) hold anything alive.
const aliveIn = (state, run, offset, inside) => {
  for (let slot = offset; slot < offset + inside;) {
    const span = segOf(state, run, slot);
    if (span.body !== null) return true;
    slot = span.off + span.len;
  }
  return false;
};

// The cuts of a splice laid on a draft, in order: a range of a run not here (or past its end) waits in
// `cuts`, the rest is cut. Read first by `planCuts`, which says what they do and what they cost.
const layCuts = (drafted, kind, cut, base) => {
  for (let i = 0; i < cut.length; i++) {
    const range = cut[i];
    const key = range[0];
    const offset = range[1];
    const length = range[2];
    const made = nameOf(drafted.doc, key);
    if (isBelowBase(made.ts, made.origin, base)) continue;
    const target = runOf(drafted, key);
    if (target === undefined || offset >= target.len) {
      if (!hasRange(drafted.cuts, key, offset, length)) addRange(drafted, key, offset, length);
      continue;
    }
    const inside = Math.min(length, target.len - offset);
    if (target.placed) {
      if (aliveIn(drafted, target, offset, inside)) cutRun(drafted, target.id, offset, inside);
    } else {
      const after = rleCut(kind, target.rle, offset, inside);
      if (!sameRle(after, target.rle)) writableRun(drafted, target.id).rle = after;
    }
    if (offset + length > target.len && !hasRange(drafted.cuts, key, target.len, offset + length - target.len)) {
      addRange(drafted, key, target.len, offset + length - target.len);
    }
  }
};

// What a splice's cuts will do, read and not written: whether anything changes, the ranges that will
// wait, and the first that would pass `pendingMax` — the refusal as the first engine made it, its count the pending work with the
// ranges before it counted (`count`: the block's, made once when asked).
const planCuts = (seq, state, cut, base, pendingMax, count) => {
  const plan = new CutPlan();
  // A run not here yet whose content a range before cut (still unplaced, cut again): read from the draft.
  const after = new Map();
  for (let i = 0; i < cut.length; i++) {
    const range = cut[i];
    const key = range[0];
    const offset = range[1];
    const length = range[2];
    const made = nameOf(state.doc, key);
    if (isBelowBase(made.ts, made.origin, base)) continue;
    const target = runOf(state, key);
    if (target === undefined || offset >= target.len) {
      if (hasRange(seq.cuts, key, offset, length) || planned(plan.ranges, key, offset, length)) continue;
      const pending = count() + plan.ranges.length;
      if (pending >= pendingMax) {
        plan.stop = refused(seq, 'pending', pending, pendingMax);
        return plan;
      }
      plan.ranges.push([key, offset, length]);
      plan.changed = true;
      continue;
    }
    const inside = Math.min(length, target.len - offset);
    if (target.placed) {
      if (aliveIn(state, target, offset, inside)) plan.changed = true;
    } else {
      const rle = after.get(key) ?? target.rle;
      const cutRle = rleCut(seq.k, rle, offset, inside);
      if (!sameRle(cutRle, rle)) {
        after.set(key, cutRle);
        plan.changed = true;
      }
    }
    const rest = offset + length - target.len;
    if (rest > 0 && !hasRange(seq.cuts, key, target.len, rest) && !planned(plan.ranges, key, target.len, rest)) {
      const pending = count() + plan.ranges.length;
      if (pending >= pendingMax) {
        plan.stop = refused(seq, 'pending', pending, pendingMax);
        return plan;
      }
      plan.ranges.push([key, target.len, rest]);
      plan.changed = true;
    }
  }
  return plan;
};

const newer = (map, key, stamp) => {
  const held = cow.get(map, key);
  return held === undefined || compareClock([held[0], held[1]], stamp) < 0;
};

const setVal = (drafted, elem, ts, origin, value) => {
  if (cow.get(drafted.vals, elem) === undefined && !holdsElem(drafted, elem)) drafted.pendingRegs++;
  drafted.vals = cow.set(drafted.vals, elem, [ts, origin, value], drafted.owner);
};

const assignVals = (drafted, vals, stamp, runKeyOf, start) => {
  if (vals === undefined || vals.length === 0) return;
  const ts = stamp[0];
  const origin = stamp[1];
  for (let i = 0; i < vals.length; i++) {
    const elem = elemKey(runKeyOf, start + vals[i][0]);
    if (newer(drafted.vals, elem, stamp)) setVal(drafted, elem, ts, origin, vals[i][1]);
  }
};

const counter = (seq) => {
  let count = -1;
  return () => (count === -1 ? (count = pendingCount(seq)) : count);
};

const freshVals = (state, vals, key, start) => {
  if (vals === undefined) return 0;
  let fresh = 0;
  const seen = new Set();
  for (let i = 0; i < vals.length; i++) {
    const elem = elemKey(key, start + vals[i][0]);
    if (seen.has(elem)) continue;
    seen.add(elem);
    if (cow.get(state.vals, elem) === undefined) fresh++;
  }
  return fresh;
};

const placeOf = (state, aId, aOff, base) => {
  if (aId === null || isBelowBase(aId.ts, aId.origin, base)) return ROOTED;
  const parent = runById(state, aId);
  if (parent === undefined || aOff >= parent.len) return WAITING;
  return parent.placed ? PLACED : ATTACHED;
};

const layRun = (drafted, record, where) => {
  if (where === ROOTED || where === PLACED) return void placeRun(drafted, record);
  setRun(drafted, record);
  if (where === ATTACHED) attachChild(drafted, record);
  else {
    const list = cow.get(drafted.pending, record.aId.n);
    const next = list === undefined ? [] : list.slice();
    let at = next.length;
    while (at > 0 && next[at - 1].key > record.id.key) at--;
    insertAt(next, at, record.id);
    drafted.pending = cow.set(drafted.pending, record.aId.n, next, drafted.owner);
    drafted.pendingRuns++;
  }
  // What waited for the run hangs under it now, out of the walk with it.
  settleChildren(drafted, record.id, 0);
  settleRun(drafted, record.id);
};

const waitingRunRefused = (seq, state, anchor, base, count, waits, vals, key, pendingMax) => {
  const anchorElement = anchor.elem;
  if (anchorElement === null || isBelowBase(anchorElement.ts, anchorElement.origin, base)) return null;
  const parent = runOf(state, anchorElement.run);
  if (parent !== undefined && anchorElement.offset < parent.len) return null;
  const pending = count() + waits + freshVals(state, vals, key, 0);
  return pending >= pendingMax ? refused(seq, 'pending', pending, pendingMax) : null;
};

const parkedAt = (ext, run, from) => {
  const held = (ext && own(ext, run)) || NONE;
  for (let i = 0; i < held.length; i++) {
    if (held[i][0] === from) return true;
  }
  return false;
};

const applySplice = (given, stamp, payload, base = null, pendingMax = PENDING_MAX) => {
  const ts = stamp[0];
  const origin = stamp[1];
  const seq = asBlock(given, base);
  if (!payload || typeof payload !== 'object') return malformed(seq);
  const { cut, at, run, from, content, vals } = payload;
  if (vals !== undefined) {
    if (!Array.isArray(vals) || content === undefined) return malformed(seq);
    for (let i = 0; i < vals.length; i++) {
      const pair = vals[i];
      if (!Array.isArray(pair) || pair.length !== 2 || !Number.isInteger(pair[0]) || pair[0] < 0) return malformed(seq);
      if (pair[0] >= content.length || !isJson(pair[1]) || pair[1] === undefined) return malformed(seq);
    }
  }
  if (content === undefined || !present(seq.k, content)) return malformed(seq);
  const isInserting = content.length > 0;
  if (cut !== undefined && !Array.isArray(cut)) return malformed(seq);
  // The ranges bounded before one of them is read: a peer's cut costs what its length says.
  if (cut !== undefined && cut.length > MAX_CUTS) return refused(seq, 'cuts', cut.length, MAX_CUTS);
  if (!isInserting && (cut === undefined || cut.length === 0)) return malformed(seq);
  if (!isInserting && (at !== undefined || run !== undefined)) return malformed(seq);
  if (isInserting && (at === undefined) === (run === undefined)) return malformed(seq);
  const anchor = at === undefined ? null : parseAnchor(at);
  if (at !== undefined && (anchor === null || at === END || (anchor.elem !== null && anchor.elem.ts >= ts))) {
    return malformed(seq);
  }
  const state = STATE.get(seq);
  const { doc } = state;
  if (run !== undefined) {
    // A run is extended by the origin that made it, nobody else.
    const named = nameOf(doc, run);
    if (named === null || !Number.isInteger(from) || from < 0 || named.origin !== origin) return malformed(seq);
  }
  if (cut !== undefined) {
    for (let i = 0; i < cut.length; i++) {
      const range = cut[i];
      // An honest cutter saw the run it cuts, so the run is older than the op.
      const named = Array.isArray(range) && range.length === 3 ? nameOf(doc, range[0]) : null;
      if (named === null || !(named.ts < ts)) return malformed(seq);
      if (!Number.isInteger(range[1]) || range[1] < 0 || !isGap(range[2])) return malformed(seq);
    }
  }
  const count = counter(seq);
  // What the cuts do, read first.
  const cuts = cut === undefined ? null : planCuts(seq, state, cut, base, pendingMax, count);
  if (cuts !== null && cuts.stop !== null) return cuts.stop;
  let changed = cuts !== null && cuts.changed;
  // What the insertion does: 0 nothing, 1 a new run, 2 an extension laid, 3 an extension that waits.
  let insert = 0;
  let key = null;
  let target = null;
  let where = ROOTED;
  if (isInserting) {
    if (content.length > MAX_RUN) return refused(seq, 'run', content.length, MAX_RUN);
    // The field's slots, what waits in `ext` among them: a parked extension costs what a landed one does.
    const slots = state.slots + state.extSlots + content.length;
    if (slots > MAX_FIELD) return refused(seq, 'field', slots, MAX_FIELD);
    const waits = cuts === null ? 0 : cuts.ranges.length;
    if (at !== undefined) {
      key = runKey(ts, origin);
      if (runOf(state, key) === undefined) {
        const stop = waitingRunRefused(seq, state, anchor, base, count, waits, vals, key, pendingMax);
        if (stop !== null) return stop;
        insert = 1;
        changed = true;
      }
    } else {
      // Where the extension ends, waiting or not: never past MAX_RUN, whatever the run holds today.
      if (from + content.length > MAX_RUN) return refused(seq, 'run', from + content.length, MAX_RUN);
      target = runOf(state, run);
      // Neither a position run nor a run of no slots (none enters a block; hydrated by hand, it has no
      // last span to grow) is extended.
      if (target !== undefined && (target.elem !== null || target.len === 0)) return malformed(seq);
      // A run not here reads as of no slots: the bound below then refuses nothing the content's own did not.
      const targetLength = target === undefined ? 0 : target.len;
      if (targetLength + content.length > MAX_RUN) return refused(seq, 'run', targetLength + content.length, MAX_RUN);
      if (target !== undefined && from === targetLength) {
        insert = 2;
        changed = true;
      } else if (target !== undefined && from > targetLength) {
        if (isBelowBase(target.id.ts, target.id.origin, base)) return unchanged(seq);
        // The extension waits, and its markers with it: registers of slots not here.
        const pending = count() + waits + freshVals(state, vals, run, from);
        if (pending >= pendingMax) return refused(seq, 'pending', pending, pendingMax);
        if (!parkedAt(seq.ext, run, from)) {
          insert = 3;
          changed = true;
        }
      }
    }
  }
  if (!changed) return unchanged(seq);
  // Written: the block frozen, a draft of it.
  const drafted = draft(seq);
  if (cut !== undefined) layCuts(drafted, seq.k, cut, base);
  if (insert === 1) {
    const record = recordOf(
      drafted.doc,
      key,
      [at, isText(seq.k) ? [content] : [content.slice()]],
      drafted.owner,
      anchor,
    );
    where = placeOf(drafted, record.aId, record.aOff, base);
    drafted.slots += record.len;
    drafted.ts = Math.max(drafted.ts, ts);
    drafted.oldest = minStamp(drafted.oldest, [ts, origin]);
    // An anchor below the base is a root's: it falls no further, so it is no anchor the next base takes.
    if (anchor.elem !== null && !isBelowBase(anchor.elem.ts, anchor.elem.origin, base)) {
      drafted.oldestAnchor = minStamp(drafted.oldestAnchor, [anchor.elem.ts, anchor.elem.origin]);
    }
    layRun(drafted, record, where);
    arrivedSlots(drafted, key, 0, record.len);
    // The markers after the slots: registers of slots that are here.
    assignVals(drafted, vals, stamp, key, 0);
  } else if (insert === 2) {
    const { id } = target;
    if (target.placed) extendRun(drafted, id, content);
    else {
      const writable = writableRun(drafted, id);
      writable.rle = rleAppend(drafted.kind, writable.rle, content);
      writable.len = target.len + content.length;
      drafted.slots += content.length;
      arrivedSlots(drafted, run, target.len, writable.len);
      settleChildren(drafted, id, target.len);
      settleRun(drafted, id);
    }
    assignVals(drafted, vals, stamp, run, from);
  } else if (insert === 3) {
    const held = (drafted.ext && own(drafted.ext, run)) || NONE;
    const list = held.slice();
    list.push([from, isText(drafted.kind) ? content : content.slice()]);
    drafted.ext = { ...drafted.ext, [run]: list };
    drafted.extSlots += content.length;
    drafted.oldest = minStamp(drafted.oldest, stampOfKey(run));
    // The markers are registers of the slots the extension will lay (their names are known: the run,
    // `from` and each offset), so they wait in `vals` — in the JSON, in a snapshot — and land with the
    // slots, whichever order the extension and its gap's filler arrive in.
    assignVals(drafted, vals, stamp, run, from);
  }
  return { seq: finish(drafted), changed: true, reason: null };
};

const applyAssign = (given, stamp, payload, base = null, pendingMax = PENDING_MAX) => {
  const seq = asBlock(given, base);
  if (!payload || typeof payload !== 'object') return malformed(seq);
  const { elem, value } = payload;
  if (!isElemKey(elem) || !isJson(value) || value === undefined) return malformed(seq);
  const state = STATE.get(seq);
  if (!newer(state.vals, elem, stamp)) return unchanged(seq);
  if (cow.get(state.vals, elem) === undefined && !holdsElem(state, elem)) {
    const pending = pendingCount(seq);
    if (pending >= pendingMax) return refused(seq, 'pending', pending, pendingMax);
  }
  const drafted = draft(seq);
  setVal(drafted, elem, stamp[0], stamp[1], value);
  drafted.ts = Math.max(drafted.ts, stamp[0]);
  drafted.oldest = minStamp(drafted.oldest, stamp);
  return { seq: finish(drafted), changed: true, reason: null };
};

const slotShowing = (drafted, elem) => {
  const winner = cow.get(drafted.pos, elem);
  if (winner === undefined) {
    const parsed = parseElem(elem);
    const run = runOf(drafted, parsed.run);
    return run === undefined || parsed.offset >= run.len ? null : run;
  }
  return runOf(drafted, winner[2]) ?? null;
};

const offsetShowing = (drafted, elem) => (cow.get(drafted.pos, elem) === undefined ? parseElem(elem).offset : 0);

const applyMove = (given, stamp, payload, base = null, pendingMax = PENDING_MAX) => {
  const ts = stamp[0];
  const origin = stamp[1];
  const seq = asBlock(given, base);
  if (seq.k !== 'l' || !payload || typeof payload !== 'object') return malformed(seq);
  const { elem, cut, at, value } = payload;
  const anchor = parseAnchor(at);
  const named = Array.isArray(cut) && cut.length === 3 ? nameOf(STATE.get(seq).doc, cut[0]) : null;
  const isCutOk = named !== null && named.ts < ts;
  const isAnchorOk = anchor !== null && at !== END && (anchor.elem === null || anchor.elem.ts < ts);
  if (!isElemKey(elem) || !isCutOk || !Number.isInteger(cut[1]) || cut[1] < 0 || cut[2] !== 1 || !isAnchorOk) {
    return malformed(seq);
  }
  if (!isJson(value) || value === undefined) return malformed(seq);
  const key = runKey(ts, origin);
  const state = STATE.get(seq);
  const moving = newer(state.pos, elem, stamp);
  const count = counter(seq);
  if (moving && cow.get(state.pos, elem) === undefined && !holdsElem(state, elem)) {
    const pending = count();
    if (pending >= pendingMax) return refused(seq, 'pending', pending, pendingMax);
  }
  // The cut of the slot the element showed at, as a splice of its own would lay it.
  const ranges = [cut];
  const cuts = planCuts(seq, state, ranges, base, pendingMax, count);
  if (cuts.stop !== null) return cuts.stop;
  let changed = cuts.changed;
  const isFresh = runOf(state, key) === undefined;
  if (isFresh) {
    // The position run is one slot more of the field.
    const slots = state.slots + state.extSlots + 1;
    if (slots > MAX_FIELD) return refused(seq, 'field', slots, MAX_FIELD);
    const anchorElement = anchor.elem;
    const parent = anchorElement === null ? undefined : runOf(state, anchorElement.run);
    const isRooted = anchorElement === null || isBelowBase(anchorElement.ts, anchorElement.origin, base);
    if (!isRooted && !(parent !== undefined && anchorElement.offset < parent.len)) {
      const pending = count() + cuts.ranges.length;
      if (pending >= pendingMax) return refused(seq, 'pending', pending, pendingMax);
    }
    changed = true;
  } else if (moving) changed = true;
  if (!changed) return unchanged(seq);
  const drafted = draft(seq);
  layCuts(drafted, seq.k, ranges, base);
  if (isFresh) {
    const record = recordOf(drafted.doc, key, [at, [[value]], elem], drafted.owner, anchor);
    const where = placeOf(drafted, record.aId, record.aOff, base);
    drafted.slots += 1;
    drafted.ts = Math.max(drafted.ts, ts);
    drafted.oldest = minStamp(drafted.oldest, [ts, origin]);
    // An anchor below the base is a root's: it falls no further, so it is no anchor the next base takes.
    if (anchor.elem !== null && !isBelowBase(anchor.elem.ts, anchor.elem.origin, base)) {
      drafted.oldestAnchor = minStamp(drafted.oldestAnchor, [anchor.elem.ts, anchor.elem.origin]);
    }
    // The register first, so the new run's slot shows or hides as it should.
    if (moving) moveRegister(drafted, elem, ts, origin, key);
    if (where === ROOTED || where === PLACED) {
      setRun(drafted, record);
      placeRun(drafted, record);
    } else layRun(drafted, record, where);
    arrivedSlots(drafted, key, 0, 1);
  } else if (moving) {
    moveRegister(drafted, elem, ts, origin, key);
    const run = runOf(drafted, key);
    if (run.placed) setShown(drafted, run.id, 0, true);
    drafted.ts = Math.max(drafted.ts, ts);
  }
  return { seq: finish(drafted), changed: true, reason: null };
};

const moveRegister = (drafted, elem, ts, origin, key) => {
  const was = slotShowing(drafted, elem);
  const off = was === null ? 0 : offsetShowing(drafted, elem);
  // A new register of an element not here is pending work, counted as it comes.
  if (cow.get(drafted.pos, elem) === undefined && !holdsElem(drafted, elem)) drafted.pendingRegs++;
  drafted.pos = cow.set(drafted.pos, elem, [ts, origin, key], drafted.owner);
  if (was !== null && was.placed) setShown(drafted, was.id, off, false);
};

class CutPlan {
  constructor() {
    this.changed = false;
    this.ranges = [];
    this.stop = null;
  }
}
// A register write, LWW by stamp: false when the one the map holds is as new.
// A value register written: a new one of an element not here is pending work, counted as it comes.
// The markers of a splice's embed slots laid as value registers of the slots `start` on of `runKeyOf` —
// a register like any other, last writer wins: an assign to one of these slots that came first keeps its
// value when it is the newer, whichever arrived first. A function of the module, not a closure per splice.
// The pending work of a block, counted once, when a bound first asks.
// How many of a splice's markers would be registers of slots not here (the run, or the extension, waits):
// pending work, counted before anything is written.
// A new run's place: a root, under a placed parent, under one here but not placed, or waiting.
const ROOTED = 0;
const PLACED = 1;
const ATTACHED = 2;
const WAITING = 3;
// A new run laid in a draft where `placeOf` says.
// A new run whose anchor is not here waits for it, and the values riding on it with it (registers of
// slots not here): the refusal past `pendingMax`, else null — a root's, or one anchored below the base,
// waits for nothing.
// Whether an extension of `run` waits at `from` already.
// One `splice`: cuts first, then the insertion — a new run anchored at `at`, or `{ run, from }` extending
// a run of this origin. Returns the block it leaves and whether anything moved; `reason` names a refusal
// ('bound') or a payload the rule does not admit ('malformed'), either leaving the block as it was — and
// every one of them, with its count, is known before anything is written. `stamp` is `[ts, origin]`.
// Registers: assign and move.

// An `assign`: the element's value register (a list's element, a text's embed slot).
// The slot an element shows at under `pos`: its position run's one slot when a move named one, else its
// own; null when that run is not here.
// A `move`: cuts the slot the element showed at, adds a position run that names it (whatever the
// register says — another node may anchor on it) and points the position register at that run when the
// stamp is newer.
// The position register of `elem` pointed at run `key`; the slot it showed at hidden.
module.exports = {
  settleRun,
  applySplice,
  applyAssign,
  applyMove,
};
