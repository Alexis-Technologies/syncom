'use strict';

// Run-length content — the form a sequence run's content takes in a block
// (src/text/sequence.js): `["ab", 3, "c"]` alternates present items (a string of
// a text, an array of a list) with gaps, tombstones collapsed to a length
// (Yjs's deleted content; list-positions' form — THIRD_PARTY_NOTICES.md). A
// gap keeps the place, so an anchor, a mark or a cursor into a deleted
// element still resolves. Pure functions over plain JSON, no requires; the
// engine is the one caller, and sequence.js re-exports what its tests read.

// A run holds at most MAX_RUN slots, tombstones included: the index
// allocates per slot, so a gap is the one thing a peer could make expensive
// for nothing (a `[3e8]` in a snapshot block would be expanded element by
// element) — `normalizeRle` refuses a longer run, `applySplice` refuses the
// op that would make one, and a node typing past it starts a new run
// (`placeInsert`). The cap on a whole field is sequence.js's MAX_FIELD.
const MAX_RUN = 1 << 20;

const isText = (kind) => kind === 't';
const present = (kind, segment) => (isText(kind) ? typeof segment === 'string' : Array.isArray(segment));
const isGap = (segment) => Number.isInteger(segment) && segment > 0;
const segLength = (segment) => (typeof segment === 'number' ? segment : segment.length);
const ownSegment = (kind, segment) => (typeof segment === 'number' || isText(kind) ? segment : [...segment]);

// Builds a canonical RLE: adjacent gaps add up, adjacent present items join.
const builder = (kind) => {
  const out = [];
  return {
    push(segment) {
      if (segLength(segment) === 0) return;
      const last = out.length - 1;
      if (last < 0) out.push(ownSegment(kind, segment));
      else if (typeof segment === 'number') typeof out[last] === 'number' ? (out[last] += segment) : out.push(segment);
      else if (typeof out[last] === 'number') out.push(isText(kind) ? segment : [...segment]);
      else if (isText(kind)) out[last] += segment;
      else {
        const held = out[last];
        for (let i = 0; i < segment.length; i++) held.push(segment[i]);
      }
    },
    done: () => out,
  };
};

const rleLength = (rle) => {
  let total = 0;
  for (const segment of rle) total += segLength(segment);
  return total;
};

// Expands to one entry per element: the value, or GAP for a tombstone.
const GAP = Symbol('gap');
const rleExpand = (rle) => {
  const out = [];
  for (const segment of rle) {
    if (typeof segment === 'number') {
      for (let i = 0; i < segment; i++) out.push(GAP);
    } else {
      for (let i = 0; i < segment.length; i++) out.push(segment[i]);
    }
  }
  return out;
};

const rleAppend = (kind, rle, content) => {
  const out = builder(kind);
  for (const segment of rle) out.push(segment);
  out.push(content);
  return out.done();
};

// Marks [offset, offset + length) as gone; what lies past the end is not here.
const rleCut = (kind, rle, offset, length) => {
  const out = builder(kind);
  let at = 0;
  const end = offset + length;
  for (const segment of rle) {
    const slots = segLength(segment);
    if (typeof segment === 'number' || end <= at || offset >= at + slots) out.push(segment);
    else {
      const from = Math.max(offset, at) - at;
      const to = Math.min(end, at + slots) - at;
      if (from > 0) out.push(segment.slice(0, from));
      out.push(to - from);
      if (to < slots) out.push(segment.slice(to));
    }
    at += slots;
  }
  return out.done();
};

// Segment by segment: gaps by length, texts by value, list items by their JSON.
const sameSegment = (a, b) =>
  typeof a === 'number' || typeof a === 'string'
    ? a === b
    : Array.isArray(b) && JSON.stringify(a) === JSON.stringify(b);
const sameRle = (a, b) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameSegment(a[i], b[i])) return false;
  }
  return true;
};

// The part of a piece from slot `from` on.
const restOf = (segment, from) => (typeof segment === 'number' ? segment - from : segment.slice(from));

// Two pictures of one run: the longer one's length, an element alive only
// where both have it alive (a cut seen anywhere happened). Both are walked
// piece by piece, never slot by slot: a gap of a million slots is one step.
const rleMerge = (kind, a, b) => {
  const out = builder(kind);
  let i = 0;
  let j = 0;
  // The slots of a[i] and b[j] already taken.
  let x = 0;
  let y = 0;
  for (;;) {
    while (i < a.length && x >= segLength(a[i])) {
      i++;
      x = 0;
    }
    while (j < b.length && y >= segLength(b[j])) {
      j++;
      y = 0;
    }
    if (i >= a.length) {
      if (j >= b.length) break;
      out.push(restOf(b[j], y));
      y = segLength(b[j]);
      continue;
    }
    if (j >= b.length) {
      out.push(restOf(a[i], x));
      x = segLength(a[i]);
      continue;
    }
    const segmentA = a[i];
    const segmentB = b[j];
    const count = Math.min(segLength(segmentA) - x, segLength(segmentB) - y);
    out.push(typeof segmentA === 'number' || typeof segmentB === 'number' ? count : segmentA.slice(x, x + count));
    x += count;
    y += count;
  }
  return out.done();
};

// Whether a run's content is well-formed for its kind and within MAX_RUN;
// returns the canonical form, or null.
const normalizeRle = (kind, rle) => {
  if (!Array.isArray(rle)) return null;
  const out = builder(kind);
  let total = 0;
  for (const segment of rle) {
    if (isGap(segment)) out.push(segment);
    else if (present(kind, segment) && segment.length > 0) out.push(segment);
    else return null;
    total += segLength(segment);
    if (total > MAX_RUN) return null;
  }
  return out.done();
};

module.exports = {
  MAX_RUN,
  isText,
  present,
  isGap,
  segLength,
  rleLength,
  GAP,
  rleExpand,
  rleAppend,
  rleCut,
  sameRle,
  rleMerge,
  normalizeRle,
};
