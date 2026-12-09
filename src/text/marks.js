'use strict';

// Marks over a text in the v2 engine (./sequence.js holds its design): the anchors of a range, a mark
// applied or switched off, and the index of the marks in force that a keystroke reads — the style at one
// character in O(log n). The rule (Peritext's anchors, first wins on a key) and the index below are the
// first engine's, kept over the v2 rope.

const { compareClock } = require('../vector.js');
const { PENDING_MAX } = require('../plugin.js');
const rope = require('./rope.js');
const cow = require('./cow.js');
const {
  END,
  HEAD,
  MAX_MARKS,
  isJson,
  isPlaceholder,
  minStamp,
  parseAnchor,
  parseRun,
  malformed,
  refused,
  runKey,
  unchanged,
  MANY,
  OFF,
  PLACEHOLDER,
} = require('./keys.js');
const {
  STATE,
  asBlock,
  isBelowBase,
  draft,
  finish,
  pendingCount,
  runOf,
  counters,
  elemAt,
  lengthOf,
  positionOfSlot,
  isSameBase,
} = require('./state.js');

const EXPANDS = { before: [true, false], after: [false, true], both: [true, true], none: [false, false] };
// Removing a style grows where the style would not and the other way round (Loro): both ↔ none.
const REVERSED = { before: 'before', after: 'after', both: 'none', none: 'both' };

const startAnchor = (block, start, length, before) => {
  if (before) return start === 0 ? HEAD : `>${elemAt(block, start - 1)}`;
  return start === length ? END : `<${elemAt(block, start)}`;
};
const endAnchor = (block, end, length, after) => {
  if (after) return end === length ? END : `<${elemAt(block, end)}`;
  return end === 0 ? HEAD : `>${elemAt(block, end - 1)}`;
};

// The anchors of a mark over visible [start, end) under an expand rule.
const markAnchors = (block, start, end, expand) => {
  const sides = EXPANDS[expand];
  const length = lengthOf(block);
  const from = startAnchor(block, start, length, sides[0]);
  const to = endAnchor(block, end, length, sides[1]);
  return [from, to];
};

// A `mark`: a new mark keyed by the op's stamp — first wins on a key — or `{ off }`, which flags an
// existing mark (or a placeholder for one not here yet) as removed by id.
const applyMark = (given, stamp, payload, base = null, pendingMax = PENDING_MAX) => {
  const ts = stamp[0];
  const origin = stamp[1];
  const seq = asBlock(given, base);
  if (seq.k !== 't' || !payload || typeof payload !== 'object') return malformed(seq);
  const state = STATE.get(seq);
  if (payload.off !== undefined) {
    const named = parseRun(payload.off);
    if (named === null) return malformed(seq);
    const held = cow.get(state.marks, payload.off);
    if (held !== undefined && (held[4] & OFF) !== 0) return unchanged(seq);
    if (held === undefined) {
      if (isBelowBase(named.ts, named.origin, base)) return unchanged(seq);
      const pending = pendingCount(seq);
      if (pending >= pendingMax) return refused(seq, 'pending', pending, pendingMax);
    }
    const drafted = draft(seq);
    const flagged = held === undefined ? PLACEHOLDER.slice() : [held[0], held[1], held[2], held[3], held[4] | OFF];
    drafted.marks = cow.set(drafted.marks, payload.off, flagged, drafted.owner);
    // A placeholder is pending work, counted as it comes; a mark here leaves the index.
    if (held === undefined) drafted.pendingMarks++;
    else drafted.marksIndex = withoutMark(drafted.marksIndex, payload.off);
    drafted.ts = Math.max(drafted.ts, named.ts);
    drafted.oldest = minStamp(drafted.oldest, [named.ts, named.origin]);
    return { seq: finish(drafted), changed: true, reason: null };
  }
  const { start, end, key, value, many } = payload;
  const a = parseAnchor(start);
  const b = parseAnchor(end);
  const okAnchor = (x) => x !== null && (x.elem === null || x.elem.ts < ts);
  if (!okAnchor(a) || !okAnchor(b) || typeof key !== 'string' || !isJson(value) || value === undefined) {
    return malformed(seq);
  }
  if (many !== undefined && many !== true) return malformed(seq);
  const id = runKey(ts, origin);
  const held = cow.get(state.marks, id);
  if (held !== undefined && !isPlaceholder(held)) return unchanged(seq);
  // A new mark is one more of the text's: bounded; one filling its placeholder adds none.
  if (held === undefined && state.marks.size >= MAX_MARKS) return refused(seq, 'marks', state.marks.size, MAX_MARKS);
  const drafted = draft(seq);
  const mark = [start, end, key, value, (many ? MANY : 0) | (held === undefined ? 0 : OFF)];
  drafted.marks = cow.set(drafted.marks, id, mark, drafted.owner);
  // A mark that fills its placeholder settles that pending work; a new one in force joins the index.
  if (held === undefined) drafted.marksIndex = withMark(drafted, drafted.marksIndex, id, mark, base);
  else drafted.pendingMarks--;
  drafted.ts = Math.max(drafted.ts, ts);
  drafted.oldest = minStamp(drafted.oldest, [ts, origin]);
  return { seq: finish(drafted), changed: true, reason: null };
};

/** The mark `id` of a text's block — `[from, to, key, value, flags]` — or undefined. */
const markOf = (block, id) => (typeof id === 'string' ? cow.get(STATE.get(block).marks, id) : undefined);

// The index of the marks.
//
// The anchors of the marks in force sorted in walk order (an anchor at ordinal o is 2o + 1 before a slot
// and 2o after one; the head 0, the end 2·total + 1), a max segment tree over the opening anchors, the
// marks of each key in stamp order: how it is kept and read is written here, at each piece.

const anchorEnd = (state, token, base, entry, open, waits) => {
  if (token === HEAD) return new End(entry, open, null, 0, true);
  if (token === END) return new End(entry, open, null, 0, false);
  const { side, elem } = parseAnchor(token);
  if (isBelowBase(elem.ts, elem.origin, base)) return new End(entry, open, null, 0, true);
  const run = runOf(state, elem.run);
  if (run === undefined || !run.placed || elem.offset >= run.len) {
    if (waits !== null) waits.add(elem.run);
    return null;
  }
  return new End(entry, open, elem.run, elem.offset, side === 'R');
};

const endKey = (state, end) => {
  counters.anchorReads++;
  if (end.run === null) return end.after ? 0 : 2 * state.root.s + 1;
  return 2 * positionOfSlot(state, runOf(state, end.run), end.offset).s + (end.after ? 2 : 1);
};

const markEntry = (id, mark, number) => {
  const { ts, origin } = parseRun(id);
  return new MarkEntry(id, number, ts, origin, mark);
};

const byStamp = (x, y) => compareClock([x.ts, x.origin], [y.ts, y.origin]);

const keyedWith = (byKey, entry) => {
  const out = new Map(byKey);
  const held = byKey.get(entry.key);
  const list = held === undefined ? [] : held.slice();
  let i = list.length;
  while (i > 0 && byStamp(list[i - 1], entry) > 0) i--;
  list.push(entry);
  for (let k = list.length - 1; k > i; k--) list[k] = list[k - 1];
  list[i] = entry;
  out.set(entry.key, list);
  return out;
};

const buildMarks = (state, base) => {
  counters.markIndexes++;
  const waits = new Set();
  const ends = [];
  const keys = [];
  const byKey = new Map();
  let next = 0;
  const pairs = cow.pairs(state.marks);
  for (let i = 0; i < pairs.length; i++) {
    const id = pairs[i].key;
    const mark = pairs[i].value;
    if ((mark[4] & OFF) !== 0) continue;
    const entry = markEntry(id, mark, next);
    const from = anchorEnd(state, entry.from, base, entry, true, waits);
    const to = anchorEnd(state, entry.to, base, entry, false, waits);
    if (from === null || to === null) continue;
    next++;
    ends.push(from, to);
    keys.push(endKey(state, from), endKey(state, to));
    const list = byKey.get(entry.key);
    if (list === undefined) byKey.set(entry.key, [entry]);
    else list.push(entry);
  }
  const order = [];
  for (let i = 0; i < ends.length; i++) order.push(i);
  order.sort((x, y) => keys[x] - keys[y]);
  const sorted = [];
  for (let i = 0; i < order.length; i++) sorted.push(ends[order[i]]);
  for (const list of byKey.values()) list.sort(byStamp);
  return new MarksIndex(base, sorted, byKey, waits, next);
};

const insertionOf = (state, ends, key) => {
  let lo = 0;
  let hi = ends.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (endKey(state, ends[mid]) <= key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const insertAt = (list, at, item) => {
  list.push(item);
  for (let i = list.length - 1; i > at; i--) list[i] = list[i - 1];
  list[at] = item;
};

const withMark = (drafted, index, id, mark, base) => {
  if (index === null || !isSameBase(index.base, base)) return null;
  const entry = markEntry(id, mark, index.next);
  const waits = new Set();
  const from = anchorEnd(drafted, entry.from, base, entry, true, waits);
  const to = anchorEnd(drafted, entry.to, base, entry, false, waits);
  if (from === null || to === null) {
    for (const run of index.waits) waits.add(run);
    return new MarksIndex(index.base, index.ends, index.byKey, waits, index.next);
  }
  const ends = index.ends.slice();
  const a = endKey(drafted, from);
  const b = endKey(drafted, to);
  insertAt(ends, insertionOf(drafted, ends, a), from);
  insertAt(ends, insertionOf(drafted, ends, b), to);
  const next = index.next + 1;
  return new MarksIndex(base, ends, keyedWith(index.byKey, entry), index.waits, next);
};

const withoutMark = (index, id) => {
  if (index === null) return null;
  const ends = [];
  let entry = null;
  for (let i = 0; i < index.ends.length; i++) {
    const end = index.ends[i];
    if (end.m.id === id) entry = end.m;
    else ends.push(end);
  }
  if (entry === null) return index;
  const byKey = new Map(index.byKey);
  const list = [];
  const held = byKey.get(entry.key);
  for (let i = 0; i < held.length; i++) {
    if (held[i] !== entry) list.push(held[i]);
  }
  if (list.length > 0) byKey.set(entry.key, list);
  else byKey.delete(entry.key);
  return new MarksIndex(index.base, ends, byKey, index.waits, index.next);
};

const marksIndexOf = (state, base) => {
  if (state.marksIndex === null || !isSameBase(state.marksIndex.base, base)) state.marksIndex = buildMarks(state, base);
  return state.marksIndex;
};

const marksOver = (state, index, ordinal) => {
  const { ends, opens, A: opensAt, tree, size } = index.built();
  const position = insertionOf(state, ends, 2 * ordinal + 1);
  let count = 0;
  let top = opens.length;
  while (count < top) {
    const mid = (count + top) >> 1;
    if (opensAt[mid] < position) count = mid + 1;
    else top = mid;
  }
  const out = [];
  const stack = [1, 0, size];
  while (stack.length > 0) {
    const width = stack.pop();
    const from = stack.pop();
    const node = stack.pop();
    if (from >= count || tree[node] < position) continue;
    if (width === 1) {
      out.push(opens[from]);
      continue;
    }
    const half = width >> 1;
    stack.push(2 * node + 1, from + half, half, 2 * node, from, half);
  }
  return out;
};

const byKeyThenStamp = (x, y) => {
  if (x.key < y.key) return -1;
  return x.key > y.key ? 1 : compareClock([x.ts, x.origin], [y.ts, y.origin]);
};

const styleOf = (active) => {
  let marks = null;
  const stacked = new Set();
  const sorted = [];
  for (const entry of active) sorted.push(entry);
  sorted.sort(byKeyThenStamp);
  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i];
    marks ??= {};
    if (entry.many) {
      if (!stacked.has(entry.key)) {
        stacked.add(entry.key);
        marks[entry.key] = [];
      }
      marks[entry.key].push({ id: entry.id, value: entry.value });
      continue;
    }
    stacked.delete(entry.key);
    if (entry.value === null) delete marks[entry.key];
    else marks[entry.key] = entry.value;
  }
  return marks && Object.keys(marks).length > 0 ? marks : null;
};

const styleAt = (block, index, base = null) => {
  const state = STATE.get(block);
  if (state.marks.size === 0) return null;
  if (!Number.isInteger(index) || index < 0 || index >= state.root.v) return null;
  const found = rope.spanAt(state.root, true, index);
  const { span } = found;
  const offset = span.off + (index - found.v);
  const ordinal = positionOfSlot(state, runOf(state, span.run.key), offset).s;
  const active = marksOver(state, marksIndexOf(state, base), ordinal);
  return active.length === 0 ? null : styleOf(active);
};

const visibleOfEnd = (state, end) => {
  if (end.run === null) return end.after ? 0 : state.root.v;
  const at = positionOfSlot(state, runOf(state, end.run), end.offset);
  return at.v + (end.after && at.vis ? 1 : 0);
};

const newerRanges = (block, key, stamp, stacked, base = null) => {
  const out = [];
  const state = STATE.get(block);
  if (state.marks.size === 0) return out;
  const index = marksIndexOf(state, base);
  const list = index.byKey.get(key);
  if (list === undefined) return out;
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i];
    if (compareClock([entry.ts, entry.origin], stamp) <= 0) break;
    if (stacked && entry.many) continue;
    const from = anchorEnd(state, entry.from, base, entry, true, null);
    const to = anchorEnd(state, entry.to, base, entry, false, null);
    if (from === null || to === null) continue;
    const start = visibleOfEnd(state, from);
    const end = visibleOfEnd(state, to);
    if (start < end) out.push([start, end]);
  }
  out.sort((x, y) => x[0] - y[0]);
  return out;
};

const walkMarks = (block, base) => {
  const state = STATE.get(block);
  const wanted = new Map();
  const marks = [];
  const pairs = cow.pairs(state.marks);
  for (let i = 0; i < pairs.length; i++) {
    const id = pairs[i].key;
    const held = pairs[i].value;
    const from = held[0];
    const to = held[1];
    const key = held[2];
    const value = held[3];
    const flags = held[4];
    if ((flags & OFF) !== 0) continue;
    const { ts, origin } = parseRun(id);
    marks.push({ id, ts, origin, from, to, key, value, many: (flags & MANY) !== 0 });
    for (const token of [from, to]) {
      if (token === HEAD || token === END) continue;
      const { elem } = parseAnchor(token);
      if (isBelowBase(elem.ts, elem.origin, base)) continue;
      wanted.set(`${elem.run}:${elem.offset}`, null);
    }
  }
  const ordinals = [];
  let ordinal = 0;
  const cursor = rope.first(state.root);
  for (let span = cursor === null ? null : cursor.span; span !== null; span = rope.next(cursor)) {
    if (span.fence !== 0) continue;
    if (wanted.size > 0) {
      for (let k = 0; k < span.len; k++) {
        const name = `${span.run.key}:${span.off + k}`;
        if (wanted.has(name)) wanted.set(name, ordinal + k);
      }
    }
    if (span.vis) {
      for (let k = 0; k < span.len; k++) ordinals.push(ordinal + k);
    }
    ordinal += span.len;
  }
  const ordinalOf = (token) => {
    if (token === HEAD) return 0;
    if (token === END) return ordinal;
    const { side, elem } = parseAnchor(token);
    if (isBelowBase(elem.ts, elem.origin, base)) return 0;
    const at = wanted.get(`${elem.run}:${elem.offset}`);
    if (at === null || at === undefined) return null;
    return at + (side === 'L' ? 0 : 1);
  };
  return { marks, ords: ordinals, ordinalOf, total: ordinal };
};

const expandOf = (before, after) => {
  if (before) return after ? 'both' : 'before';
  return after ? 'after' : 'none';
};

const marksIn = (block, seq = block, base = null) => {
  const length = lengthOf(block);
  if (length === 0 || STATE.get(block).marks.size === 0) return [];
  const { marks, ords: ordinals, ordinalOf } = walkMarks(block, base);
  const below = (ordinal) => {
    let lo = 0;
    let hi = length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ordinals[mid] < ordinal) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const out = [];
  for (let i = 0; i < marks.length; i++) {
    const entry = marks[i];
    const lo = ordinalOf(entry.from);
    const hi = ordinalOf(entry.to);
    if (lo === null || hi === null || lo >= hi) continue;
    const start = below(lo);
    const end = below(hi);
    if (start >= end) continue;
    const isBefore = entry.from === HEAD || entry.from[0] === '>';
    const isAfter = entry.to === END || entry.to[0] === '<';
    const expand = expandOf(isBefore, isAfter);
    out.push({
      ts: entry.ts,
      origin: entry.origin,
      start,
      end,
      key: entry.key,
      value: entry.value,
      expand,
      many: entry.many,
    });
  }
  out.sort((x, y) => compareClock([x.ts, x.origin], [y.ts, y.origin]));
  return out;
};

const spans = (block, seq = block, base = null) => {
  const state = STATE.get(block);
  const length = state.root.v;
  if (length === 0) return [];
  const { marks, ords: ordinals, ordinalOf } = walkMarks(block, base);
  const events = [];
  for (let i = 0; i < marks.length; i++) {
    const entry = marks[i];
    const lo = ordinalOf(entry.from);
    const hi = ordinalOf(entry.to);
    if (lo === null || hi === null || lo >= hi) continue;
    const mark = {
      id: entry.id,
      ts: entry.ts,
      origin: entry.origin,
      key: entry.key,
      value: entry.value,
      many: entry.many,
    };
    events.push([lo, 1, mark], [hi, -1, mark]);
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const active = new Set();
  const out = [];
  let nextEvent = 0;
  let style = null;
  let text = '';
  let i = 0;
  const cursor = rope.first(state.root);
  for (let span = cursor === null ? null : cursor.span; span !== null; span = rope.next(cursor)) {
    if (!span.vis) continue;
    for (let k = 0; k < span.len; k++, i++) {
      const ordinal = ordinals[i];
      let hasMoved = false;
      while (nextEvent < events.length && events[nextEvent][0] <= ordinal) {
        const event = events[nextEvent++];
        const kind = event[1];
        const mark = event[2];
        if (kind === 1) active.add(mark);
        else active.delete(mark);
        hasMoved = true;
      }
      if (hasMoved) {
        const nextStyle = styleOf(active);
        if (text.length > 0 && JSON.stringify(nextStyle) !== JSON.stringify(style)) {
          out.push({ text, marks: style ?? {} });
          text = '';
        }
        style = nextStyle;
      }
      text += span.body[k];
    }
  }
  out.push({ text, marks: style ?? {} });
  return out;
};

class End {
  constructor(entry, open, run, offset, after) {
    this.m = entry;
    this.open = open;
    this.run = run;
    this.offset = offset;
    this.after = after;
  }
}
// An anchor's place in the version, as a number.
class MarkEntry {
  constructor(id, number, ts, origin, mark) {
    this.id = id;
    this.n = number;
    this.ts = ts;
    this.origin = origin;
    this.from = mark[0];
    this.to = mark[1];
    this.key = mark[2];
    this.value = mark[3];
    this.many = (mark[4] & MANY) !== 0;
  }
}
class MarksIndex {
  constructor(base, ends, byKey, waits, next) {
    this.base = base;
    this.ends = ends;
    this.byKey = byKey;
    this.waits = waits;
    this.next = next;
    // The opening anchors in order (`opens`, with where each opens, `A`) and a max segment tree over
    // where each closes (`tree`, its leaves from `size` on, -1 past the last): built once, by the first
    // read — a mark op makes an index of its own (its sorted anchors) and reads none, so a run of mark
    // ops never builds a tree per op (O(m) each).
    this.opens = null;
    this.A = null;
    this.tree = null;
    this.size = 1;
  }

  built() {
    if (this.opens !== null) return this;
    const { ends, next } = this;
    const closeAt = new Int32Array(next);
    for (let i = 0; i < ends.length; i++) {
      if (!ends[i].open) closeAt[ends[i].m.n] = i;
    }
    const count = ends.length >> 1;
    let size = 1;
    while (size < count) size <<= 1;
    const tree = new Int32Array(2 * size).fill(-1);
    const opensAt = new Int32Array(count);
    const opens = [];
    for (let i = 0; i < ends.length; i++) {
      if (!ends[i].open) continue;
      opensAt[opens.length] = i;
      tree[size + opens.length] = closeAt[ends[i].m.n];
      opens.push(ends[i].m);
    }
    for (let i = size - 1; i >= 1; i--) tree[i] = Math.max(tree[2 * i], tree[2 * i + 1]);
    this.opens = opens;
    this.A = opensAt;
    this.tree = tree;
    this.size = size;
    return this;
  }
}

// The index of the marks in force of a version, made whole.
// Where an anchor of number `key` goes among the sorted anchors: after every one at or below it.
// The index with mark `id` in force added — over the draft of the op that makes it.
// The index with mark `id` switched off.
// The version's index for `base`, made when it has none.
// The marks in force at the slot of ordinal `ordinal`: opened at or below it, closed past it.
// The style of the marks in force at one point: per key the newest value, none when null; MANY marks
// list as `{ id, value }`, the ones newer than the key's newest plain mark.
/** The style of the visible element at `index` — per key the newest value, a stack listed — or null. */
// Where an anchor of the index stands in the reading: the visible slots before it.
// Where a mark of `key` stamped `stamp` does not decide the reading: the visible ranges of the newer
// marks of the key in force, sorted by start.
// The ordinal of every anchor the marks name, and the ordinal of every visible slot — read in one walk
// of the rope, no hints, so a block of any version reads its spans.
// The expand rule a mark's anchors stand for: growing before its start, after its end, both or neither.
// The marks in force over the reading, as the calls that would make them again, in stamp order.
// The text as runs of equal style: `[{ text, marks }]`, a sweep over the walk.
module.exports = {
  REVERSED,
  markAnchors,
  applyMark,
  markOf,
  styleAt,
  newerRanges,
  marksIn,
  spans,
};
