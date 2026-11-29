'use strict';

// The v2 engine's state of a block (./sequence.js holds its design): the names a lineage interns, the
// run records and the spans, the plain object and the private field it is stamped with, a plain block's JSON made whole
// and hydrated into the rope, and every reading of it — elements, values, positions, cursors, what waits.

const { compareClock, floorOf } = require('../vector.js');
const rope = require('./rope.js');
const idIndex = require('./ids.js');
const cow = require('./cow.js');
const { MAX_RUN, isText, rleLength, segLength } = require('./rle.js');
const {
  END,
  HEAD,
  byOrigin,
  elemKey,
  isPlaceholder,
  keysOf,
  minStamp,
  olderOf,
  own,
  parseAnchor,
  parseElem,
  parseRun,
} = require('./keys.js');
// The names a lineage interns, the run records, the children at an offset, the owners and SPAN: ./names.js.
const { RunId, Doc, intern, SPAN, keyOf, nextOwner, Run, copyRun, Child } = require('./names.js');
// A peer's plain block checked into the canonical shape, and the newest stamp a plain block holds: ./normalize.js.
const { normalizeJson, stampsMax } = require('./normalize.js');
const { hasAny } = require('../shape.js');

const { Span } = rope;

// The block.

// What the engine did that costs more than the path an op copies — counted so a test can say it did
// not happen: a version rebuilt from its JSON under another base (`prune` taking something, a block
// asked for under a base it was not built under — ./join.js, `asBlock`), hydrations (every build
// from JSON, the rebuilds among them), indexes of the marks made whole and the anchors they read,
// lists read whole and their names listed, full segments sealed. A version is never forked here: a
// frozen one reads from a walk of its own (./rope.js `walks`).
const counters = {
  rebuilds: 0,
  hydrations: 0,
  markIndexes: 0,
  anchorReads: 0,
  listRenders: 0,
  elemLists: 0,
  seals: 0,
};

// The engine's state of a block: the tables of its lineage, its owner (an op's, or a hydration's) and
// whether a later op froze it, the rope and the id index, the roots, what waits, the counts the bounds
// read, the registers and the marks, and what is cached for this version.
const stamp = (block, state) => new STATE(block, state);

const viewOf = (block, name) => {
  const state = STATE.get(block);
  const views = (state.views ??= { pos: null, vals: null, marks: null });
  if (views[name] !== null) return views[name];
  const out = {};
  const pairs = cow.pairs(state[name]);
  for (let i = 0; i < pairs.length; i++) out[pairs[i].key] = pairs[i].value;
  views[name] = out;
  return out;
};

const createBlock = (state) => {
  const block = { k: state.kind, ts: state.ts };
  Object.defineProperty(block, 'runs', RUNS);
  if (hasAny(state.cuts)) block.cuts = state.cuts;
  if (hasAny(state.ext)) block.ext = state.ext;
  for (const name of REGISTERS) {
    if (state[name].size > 0) Object.defineProperty(block, name, VIEW[name]);
  }
  return stamp(block, state);
};

const mapOf = (plain, owner) => {
  let map = cow.EMPTY;
  if (plain === undefined || plain === null) return map;
  const keys = Object.keys(plain);
  for (let i = 0; i < keys.length; i++) map = cow.set(map, keys[i], plain[keys[i]], owner);
  return map;
};

const plainOf = (block) => {
  const out = { k: block.k, ts: block.ts, runs: runsJson(block, false) };
  for (const name of MAPS) {
    if (block[name] !== undefined) out[name] = block[name];
  }
  return out;
};

const runById = (state, id) => idIndex.get(state.ids, id.n * SPAN);

const runOf = (state, key) => {
  const id = state.doc.byKey.get(key);
  return id === undefined ? undefined : idIndex.get(state.ids, id.n * SPAN);
};

const rleOf = (state, run) => {
  if (!run.placed) return run.rle;
  const isTextKind = isText(state.kind);
  const out = [];
  const { id } = run;
  const cursor = idIndex.seek(state.ids, keyOf(id.n, 0));
  for (
    let segment = cursor.value;
    segment instanceof Span && segment.run === id;
    idIndex.next(cursor), segment = cursor.value
  ) {
    const last = out.length - 1;
    if (segment.body === null) {
      if (last >= 0 && typeof out[last] === 'number') out[last] += segment.len;
      else out.push(segment.len);
    } else if (last >= 0 && typeof out[last] !== 'number') {
      out[last] = isTextKind ? out[last] + segment.body : out[last].concat(segment.body);
    } else out.push(isTextKind ? segment.body : segment.body.slice());
  }
  return out;
};

const tupleOf = (state, run, keep) => {
  if (run.tuple !== null) return run.tuple;
  const tuple = run.elem !== null ? [run.at, rleOf(state, run), run.elem] : [run.at, rleOf(state, run)];
  if (keep) run.tuple = tuple;
  return tuple;
};

const recordsOf = (state) => {
  const out = [];
  const cursor = idIndex.seek(state.ids, -1);
  for (let value = cursor.value; value !== undefined; idIndex.next(cursor), value = cursor.value) {
    if (value instanceof Run) out.push(value);
  }
  return out;
};

const runsJson = (block, keep = true) => {
  const state = STATE.get(block);
  if (state.json !== null) return state.json;
  const out = {};
  const cursor = rope.first(state.root);
  if (cursor !== null) {
    for (let span = cursor.span; span !== null; span = rope.next(cursor)) {
      if (span.fence === 1) out[span.run.key] = tupleOf(state, runById(state, span.run), keep);
    }
  }
  const waiting = [];
  const records = recordsOf(state);
  for (let i = 0; i < records.length; i++) {
    if (!records[i].placed) waiting.push(records[i]);
  }
  waiting.sort(byKey);
  for (let i = 0; i < waiting.length; i++) out[waiting[i].id.key] = tupleOf(state, waiting[i], keep);
  state.json = out;
  return out;
};

const compareKeys = (a, b) => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};

const byKey = (a, b) => compareKeys(a.id.key, b.id.key);

const byIdKey = (a, b) => compareKeys(a.key, b.key);

const pieceOf = (id) => Math.floor(id.n / PIECE_RUNS);

const isNew = (state, id) => pieceOf(id) === Math.floor((state.doc.count - 1) / PIECE_RUNS);

const touchToken = (drafted, id) => {
  if (drafted.tokens === null) return;
  const at = pieceOf(id);
  const held = cow.get(drafted.tokens, at);
  if (held === undefined || held.owner !== drafted.owner) {
    drafted.tokens = cow.set(drafted.tokens, at, new Token(drafted.owner), drafted.owner);
  }
};

const tokensOf = (state) => {
  const owner = nextOwner();
  let tokens = cow.EMPTY;
  let last = -1;
  const cursor = idIndex.seek(state.ids, -1);
  for (let value = cursor.value; value !== undefined; idIndex.next(cursor), value = cursor.value) {
    if (!(value instanceof Run)) continue;
    const at = pieceOf(value.id);
    if (at === last) continue;
    tokens = cow.set(tokens, at, new Token(owner), owner);
    last = at;
  }
  return tokens;
};

const piecesOf = (block) => {
  const state = STATE.get(block);
  const head = {};
  const names = Object.keys(block);
  for (let i = 0; i < names.length; i++) {
    if (names[i] !== 'runs') head[names[i]] = block[names[i]];
  }
  const slots = [];
  if (state === undefined) {
    const keys = keysOf(block.runs);
    if (keys.length < PIECES_MIN) return null;
    for (let from = 0; from < keys.length; from += PIECE_RUNS) {
      const group = {};
      const to = Math.min(keys.length, from + PIECE_RUNS);
      for (let i = from; i < to; i++) group[keys[i]] = block.runs[keys[i]];
      slots.push({ key: group, text: () => JSON.stringify(group) });
    }
    return { head, slots };
  }
  if (state.runCount < PIECES_MIN) return null;
  if (state.tokens === null) state.tokens = tokensOf(state);
  const count = Math.ceil(state.doc.count / PIECE_RUNS);
  let filled = 0;
  for (let at = 0; at < count; at++) {
    const token = cow.get(state.tokens, at);
    if (token === undefined) slots.push(null);
    else {
      slots.push({ key: token, text: () => pieceText(state, at) });
      filled = slots.length;
    }
  }
  slots.length = filled;
  return { head, slots };
};

const pieceText = (state, at) => {
  const out = {};
  const end = (at + 1) * PIECE_RUNS;
  const cursor = idIndex.seek(state.ids, at * PIECE_RUNS * SPAN);
  for (let value = cursor.value; value !== undefined; idIndex.next(cursor), value = cursor.value) {
    if (!(value instanceof Run)) continue;
    if (value.id.n >= end) break;
    out[value.id.key] = tupleOf(state, value, true);
  }
  return JSON.stringify(out);
};

const createSeq = (kind, base = null) => hydrate({ k: kind, ts: 0, runs: {} }, base);

const isBelowBase = (ts, origin, base) => base !== null && compareClock([ts, origin], base) < 0;

const showsAt = (kind, pos, id, elem, off) => {
  if (isText(kind)) return true;
  const name = elem ?? elemKey(id.key, off);
  const winner = cow.get(pos, name);
  if (winner === undefined) return elem === null;
  return elem === name && id.key === winner[2];
};

const startsOf = (pieces, base) => {
  const out = [];
  let at = base;
  for (let i = 0; i < pieces.length; i++) {
    out.push(at);
    at += segLength(pieces[i]);
  }
  return out;
};

const pieceAt = (starts, off) => {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= off) lo = mid;
    else hi = mid - 1;
  }
  return lo;
};

const seal = (body) => {
  counters.seals++;
  if (typeof body === 'string' && body.length > 0) sealed ^= body.charCodeAt(body.length >> 1);
};

const pushSeg = (id, off, length, isVisible, body, out, segments, owner) => {
  const last = out.length > 0 ? out[out.length - 1] : null;
  if (
    last !== null &&
    last.fence === 0 &&
    last.run === id &&
    last.off + last.len === off &&
    last.vis === isVisible &&
    (last.body === null) === (body === null) &&
    (body === null || last.len + length <= SEG_MAX)
  ) {
    last.len += length;
    if (body !== null) {
      if (typeof body === 'string') last.body += body;
      else {
        for (let i = 0; i < body.length; i++) last.body.push(body[i]);
      }
    }
    return;
  }
  if (body === null || length <= SEG_MAX || typeof body === 'string') {
    const segment = new Span(id, off, length, isVisible, body, 0, owner);
    out.push(segment);
    return void segments.push(segment);
  }
  for (let at = 0; at < length; at += SEG_MAX) {
    const count = Math.min(SEG_MAX, length - at);
    const segment = new Span(id, off + at, count, isVisible, body.slice(at, at + count), 0, owner);
    out.push(segment);
    segments.push(segment);
  }
};

const emitPieces = (kind, pos, id, elem, pieces, starts, from, to, out, segments, owner) => {
  const isTextKind = isText(kind);
  const isPerSlot = !isTextKind && pos.size > 0;
  for (let pieceIndex = pieceAt(starts, from); pieceIndex < pieces.length; pieceIndex++) {
    const start = starts[pieceIndex];
    if (start >= to) break;
    const piece = pieces[pieceIndex];
    const end = start + segLength(piece);
    const a = Math.max(from, start);
    const b = Math.min(to, end);
    if (a >= b) continue;
    if (typeof piece === 'number') pushSeg(id, a, b - a, false, null, out, segments, owner);
    else if (!isPerSlot) {
      const isWhole = a === start && b === end && isTextKind;
      const body = isWhole ? piece : piece.slice(a - start, b - start);
      pushSeg(id, a, b - a, isTextKind || elem === null, body, out, segments, owner);
    } else {
      for (let off = a; off < b; off++) {
        pushSeg(id, off, 1, showsAt(kind, pos, id, elem, off), [piece[off - start]], out, segments, owner);
      }
    }
  }
};

const segmentsOf = (kind, pos, run, from, content, owner) => {
  const out = [];
  const segments = [];
  emitPieces(
    kind,
    pos,
    run.id,
    run.elem,
    content,
    startsOf(content, from),
    from,
    from + rleLength(content),
    out,
    segments,
    owner,
  );
  return out;
};

const childrenAt = (list, off) => {
  if (list === null) return undefined;
  const entry = cow.at(list, off);
  return entry === undefined ? undefined : entry.ids;
};

const offsetsOf = (list, out) => {
  const { chunks } = list;
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex];
    for (let i = 0; i < chunk.length; i++) out.push(chunk[i].off);
  }
  return out;
};

const eventsOf = (run) => {
  if (run.L === null) return run.R === null ? NONE : offsetsOf(run.R, []);
  if (run.R === null) return offsetsOf(run.L, []);
  const a = offsetsOf(run.L, []);
  const b = offsetsOf(run.R, []);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (j >= b.length || (i < a.length && a[i] < b[j])) out.push(a[i++]);
    else if (i >= a.length || b[j] < a[i]) out.push(b[j++]);
    else {
      out.push(a[i++]);
      j++;
    }
  }
  return out;
};

const runAt = (walk, id) => {
  const copy = walk.copies.get(id);
  if (copy !== undefined) return copy;
  if (walk.extra !== null && walk.extra.id === id) return walk.extra;
  return runById(walk.st, id);
};

const rightsOf = (run, off) => {
  const explicit = childrenAt(run.R, off);
  const hasRest = off + 1 < run.len;
  if (explicit === undefined) return hasRest ? ONLY_CONT : NONE;
  if (!hasRest) return explicit;
  const rights = [];
  let isPlaced = false;
  for (let i = 0; i < explicit.length; i++) {
    if (!isPlaced && byOrigin(run.id, explicit[i]) < 0) {
      rights.push(CONT);
      isPlaced = true;
    }
    rights.push(explicit[i]);
  }
  if (!isPlaced) rights.push(CONT);
  return rights;
};

const enter = (walk, id) => {
  const record = runAt(walk, id);
  const open = new Span(id, 0, 0, false, null, 1, walk.owner);
  walk.items.push(open);
  if (walk.own) {
    record.placed = true;
    record.segs = [];
    record.open = open;
    return record;
  }
  const copy = copyRun(record, walk.owner);
  copy.placed = true;
  copy.segs = [];
  copy.open = open;
  copy.close = null;
  walk.copies.set(id, copy);
  return copy;
};

const leave = (walk, run) => {
  run.close = new Span(run.id, 0, 0, false, null, 2, walk.owner);
  walk.items.push(run.close);
};

const openFrame = (walk, id) => {
  const run = enter(walk, id);
  return new Frame(run, 0, true, eventsOf(run), startsOf(run.rle, 0));
};

const popFrame = (walk, stack) => {
  const frame = stack.pop();
  if (frame.first) leave(walk, frame.r);
};

const walkSubtree = (walk, top) => {
  const stack = [openFrame(walk, top)];
  const { kind, pos, items, owner } = walk;
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const { r: run } = frame;
    if (frame.phase === 0) {
      const { ev: events } = frame;
      while (frame.ei < events.length && events[frame.ei] < frame.off) frame.ei++;
      const to = frame.ei < events.length ? events[frame.ei] : run.len;
      if (to > frame.off) {
        emitPieces(kind, pos, run.id, run.elem, run.rle, frame.starts, frame.off, to, items, run.segs, owner);
        frame.off = to;
        if (to >= run.len) {
          popFrame(walk, stack);
          continue;
        }
      }
      const left = childrenAt(run.L, frame.off);
      if (left !== undefined && frame.i < left.length) {
        stack.push(openFrame(walk, left[frame.i++]));
        continue;
      }
      emitPieces(kind, pos, run.id, run.elem, run.rle, frame.starts, frame.off, frame.off + 1, items, run.segs, owner);
      frame.rights = rightsOf(run, frame.off);
      frame.phase = 1;
      frame.i = 0;
    }
    if (frame.i < frame.rights.length) {
      const nextRight = frame.rights[frame.i++];
      if (nextRight === CONT) {
        if (frame.rights.length === 1) {
          frame.off++;
          frame.phase = 0;
          frame.i = 0;
          frame.rights = null;
        } else stack.push(new Frame(run, frame.off + 1, false, frame.ev, frame.starts));
      } else stack.push(openFrame(walk, nextRight));
      continue;
    }
    popFrame(walk, stack);
  }
};

const hydrate = (seq, base) => {
  counters.hydrations++;
  const kind = seq.k;
  const doc = new Doc();
  const owner = nextOwner();
  const state = new State(doc, kind, owner);
  const pos = mapOf(seq.pos, owner);
  const records = new Map();
  const runKeys = Object.keys(seq.runs);
  for (let i = 0; i < runKeys.length; i++) {
    const run = recordOf(doc, runKeys[i], seq.runs[runKeys[i]], owner);
    records.set(run.id, run);
  }
  const roots = [];
  const waiting = new Map();
  // Each side's children gathered as entries, in order of arrival; sorted once below.
  const lefts = new Map();
  const rights = new Map();
  let pendingRuns = 0;
  let slots = 0;
  let oldest = null;
  let oldestAnchor = null;
  for (const run of records.values()) {
    const { id } = run;
    slots += run.len;
    oldest = olderOf(oldest, id.ts, id.origin);
    if (run.aId === null) {
      roots.push(run);
      continue;
    }
    const anchorId = run.aId;
    if (isBelowBase(anchorId.ts, anchorId.origin, base)) {
      // A root under this base: its anchor fell already, and falls no further — not an anchor a later
      // base could take, so `prune` stays O(1) under this one.
      roots.push(run);
      continue;
    }
    oldestAnchor = olderOf(oldestAnchor, anchorId.ts, anchorId.origin);
    const parent = records.get(anchorId);
    if (parent === undefined || run.aOff >= parent.len) {
      const list = waiting.get(anchorId);
      if (list) list.push(id);
      else waiting.set(anchorId, [id]);
      pendingRuns++;
      continue;
    }
    const sides = run.side === 'L' ? lefts : rights;
    let gathered = sides.get(parent);
    if (gathered === undefined) {
      gathered = { entries: [], byOff: new Map() };
      sides.set(parent, gathered);
    }
    const entry = gathered.byOff.get(run.aOff);
    if (entry !== undefined) entry.ids.push(id);
    else {
      const made = new Child(run.aOff, [id]);
      gathered.entries.push(made);
      gathered.byOff.set(run.aOff, made);
    }
  }
  roots.sort(byRecordOrigin);
  for (const pair of lefts) {
    const parent = pair[0];
    const gathered = pair[1];
    parent.L = childrenList(gathered.entries);
  }
  for (const pair of rights) {
    const parent = pair[0];
    const gathered = pair[1];
    const { entries } = gathered;
    for (let k = 0; k < entries.length; k++) {
      const { off, ids } = entries[k];
      if (off + 1 >= parent.len) continue;
      for (let i = 0; i < ids.length; i++) {
        if (byOrigin(parent.id, ids[i]) < 0) parent.tails++;
      }
    }
    parent.R = childrenList(entries);
  }
  let pending = cow.EMPTY;
  for (const pair of waiting) {
    const anchorId = pair[0];
    const list = pair[1];
    if (list.length > 1) list.sort(byIdKey);
    pending = cow.set(pending, anchorId.n, list, owner);
  }
  for (const map of ['cuts', 'ext', 'marks']) {
    const keys = keysOf(seq[map]);
    for (let i = 0; i < keys.length; i++) oldest = minStamp(oldest, stampOfKey(keys[i]));
  }
  for (const map of ['pos', 'vals']) {
    const keys = keysOf(seq[map]);
    for (let i = 0; i < keys.length; i++) oldest = minStamp(oldest, [seq[map][keys[i]][0], seq[map][keys[i]][1]]);
  }
  let extSlots = 0;
  const extKeys = keysOf(seq.ext);
  for (let i = 0; i < extKeys.length; i++) {
    const items = seq.ext[extKeys[i]];
    for (let k = 0; k < items.length; k++) extSlots += items[k][1].length;
  }
  // The walk of every root and what hangs under it, the records placed in place.
  const walk = new Walk(null, null, kind, pos, records, true, owner);
  const rootIds = [];
  for (let i = 0; i < roots.length; i++) {
    rootIds.push(roots[i].id);
    walkSubtree(walk, roots[i].id);
  }
  // The id index: each record, then its spans, in the order of the records' numbers.
  const sorted = [];
  for (const run of records.values()) sorted.push(run);
  sorted.sort(byNumber);
  const keys = [];
  const values = [];
  for (let i = 0; i < sorted.length; i++) {
    const run = sorted[i];
    const { n: runNumber } = run.id;
    keys.push(runNumber * SPAN);
    values.push(run);
    if (run.segs === null) continue;
    for (let k = 0; k < run.segs.length; k++) {
      keys.push(keyOf(runNumber, run.segs[k].off));
      values.push(run.segs[k]);
    }
    run.segs = null;
    run.rle = null;
  }
  state.base = base;
  state.root = rope.fromSpans(walk.items, owner);
  state.ids = idIndex.fromSorted(keys, values, owner);
  state.runCount = sorted.length;
  state.roots = rootIds;
  state.pending = pending;
  state.pendingRuns = pendingRuns;
  state.slots = slots;
  state.extSlots = extSlots;
  state.oldest = oldest;
  state.oldestAnchor = oldestAnchor;
  state.ts = seq.ts;
  state.cuts = hasAny(seq.cuts) ? seq.cuts : null;
  state.ext = hasAny(seq.ext) ? seq.ext : null;
  state.pos = pos;
  state.vals = mapOf(seq.vals, owner);
  state.marks = mapOf(seq.marks, owner);
  let pendingRegs = 0;
  for (const map of ['pos', 'vals']) {
    const regKeys = keysOf(seq[map]);
    for (let i = 0; i < regKeys.length; i++) {
      if (!holdsElem(state, regKeys[i])) pendingRegs++;
    }
  }
  let pendingMarks = 0;
  const markKeys = keysOf(seq.marks);
  for (let i = 0; i < markKeys.length; i++) {
    if (isPlaceholder(seq.marks[markKeys[i]])) pendingMarks++;
  }
  state.pendingRegs = pendingRegs;
  state.pendingMarks = pendingMarks;
  return createBlock(state);
};

const byRecordOrigin = (a, b) => byOrigin(a.id, b.id);

const byNumber = (a, b) => a.id.n - b.id.n;

const byOff = (a, b) => a.off - b.off;

const childrenList = (entries) => {
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].ids.length > 1) entries[i].ids.sort(byOrigin);
  }
  if (entries.length > 1) entries.sort(byOff);
  return cow.listOf(entries);
};

const stampOfKey = (key) => {
  const { ts, origin } = parseRun(key);
  return [ts, origin];
};

const hydrateJson = (seq, base) => {
  const plain = normalizeJson(seq);
  if (plain === null) return hydrate({ k: seq.k === 'l' ? 'l' : 't', ts: 0, runs: {} }, base);
  plain.ts = Number.isSafeInteger(seq.ts) ? seq.ts : stampsMax(plain);
  return hydrate(plain, base);
};

const asBlock = (seq, base = null) => {
  const state = STATE.get(seq);
  if (state === undefined) {
    const hit = HYDRATED.get(seq);
    if (hit !== undefined && isSameBase(hit.base, base)) return hit.block;
    const block = hydrateJson(seq, base);
    if (seq !== null && typeof seq === 'object') HYDRATED.set(seq, { base, block });
    return block;
  }
  if (state.base !== base && (base !== null || state.base !== null) && !isSameBase(state.base, base)) {
    counters.rebuilds++;
    return hydrate(plainOf(seq), base);
  }
  return seq;
};

const isSameBase = (a, b) => a === b || (a !== null && b !== null && a[0] === b[0] && a[1] === b[1]);

const buildIndex = (seq, base = null) => asBlock(seq, base);

const draft = (block) => {
  const state = STATE.get(block);
  state.frozen = true;
  const drafted = new State(state.doc, state.kind, nextOwner());
  drafted.base = state.base;
  drafted.root = state.root;
  drafted.ids = state.ids;
  drafted.runCount = state.runCount;
  drafted.roots = state.roots;
  drafted.pending = state.pending;
  drafted.pendingRuns = state.pendingRuns;
  drafted.pendingRegs = state.pendingRegs;
  drafted.pendingMarks = state.pendingMarks;
  drafted.slots = state.slots;
  drafted.extSlots = state.extSlots;
  drafted.oldest = state.oldest;
  drafted.oldestAnchor = state.oldestAnchor;
  drafted.ts = block.ts;
  drafted.cuts = block.cuts ?? null;
  drafted.ext = block.ext ?? null;
  drafted.pos = state.pos;
  drafted.vals = state.vals;
  drafted.marks = state.marks;
  // The index of the marks holds across an op that leaves them: the order of the slots their anchors
  // name never changes.
  drafted.marksIndex = state.marksIndex;
  // A block in pieces has its tokens from the first op of its lineage on, never from its first write:
  // an op made before that write would start the line again, and every write after it whole.
  if (state.tokens === null && state.runCount >= PIECES_MIN) state.tokens = tokensOf(state);
  drafted.tokens = state.tokens;
  return drafted;
};

const finish = (drafted) => createBlock(drafted);

const rootsOf = (drafted) => {
  if (!drafted.ownRoots) {
    drafted.roots = drafted.roots.slice();
    drafted.ownRoots = true;
  }
  return drafted.roots;
};

const setRun = (drafted, run) => {
  drafted.ids = idIndex.set(drafted.ids, run.id.n * SPAN, run, drafted.owner);
  if (idIndex.wasAdded()) drafted.runCount++;
  touchToken(drafted, run.id);
  return run;
};

const writableRun = (drafted, id, quiet = false) => {
  const run = runById(drafted, id);
  if (run.owner === drafted.owner) {
    if (!quiet) {
      run.tuple = null;
      touchToken(drafted, id);
    }
    return run;
  }
  const copy = copyRun(run, drafted.owner);
  if (!quiet) return setRun(drafted, copy);
  copy.tuple = run.tuple;
  drafted.ids = idIndex.set(drafted.ids, id.n * SPAN, copy, drafted.owner);
  return copy;
};

const setSpans = (drafted, id, removed, added, quiet = false) => {
  const { owner } = drafted;
  for (let i = 0; i < added.length; i++) {
    drafted.ids = idIndex.set(drafted.ids, keyOf(id.n, added[i].off), added[i], owner);
  }
  for (let i = 0; i < removed.length; i++) {
    const { off } = removed[i];
    let isKept = false;
    for (let k = 0; k < added.length && !isKept; k++) isKept = added[k].off === off;
    if (!isKept) drafted.ids = idIndex.remove(drafted.ids, keyOf(id.n, off), owner);
  }
  writableRun(drafted, id, quiet);
};

const segOf = (state, run, off) => {
  const segment = idIndex.floor(state.ids, keyOf(run.id.n, off));
  return segment instanceof Span && segment.run === run.id && off < segment.off + segment.len ? segment : undefined;
};

const lastSegOf = (state, run) => idIndex.floor(state.ids, keyOf(run.id.n, SPAN - 2));

const holdsElem = (state, key) => {
  const elem = parseElem(key);
  const run = runOf(state, elem.run);
  return run !== undefined && elem.offset < run.len;
};

const lengthOf = (block) => STATE.get(block).root.v;

const totalOf = (block) => STATE.get(block).root.s;

const heldAt = (block, i) => {
  const state = STATE.get(block);
  const found = rope.spanAt(state.root, true, i);
  return found === null ? undefined : found.span.body[i - found.v];
};

const valueOf = (state, span, k) => {
  const held = span.body[k];
  if (state.vals.size === 0 || (isText(state.kind) && held !== EMBED)) return held;
  const run = runById(state, span.run);
  const assigned = cow.get(state.vals, run.elem ?? elemKey(span.run.key, span.off + k));
  return assigned === undefined ? held : assigned[2];
};

const valueAt = (block, i) => {
  const state = STATE.get(block);
  const found = rope.spanAt(state.root, true, i);
  if (found === null) return undefined;
  const { span, v: start } = found;
  return valueOf(state, span, i - start);
};

const valuesAt = (block, i, count) => {
  const state = STATE.get(block);
  const isTextKind = isText(state.kind);
  let out = isTextKind ? '' : [];
  const cursor = count > 0 ? rope.locate(state.root, true, i) : null;
  if (cursor === null) return out;
  let k = i - cursor.v;
  for (let span = cursor.span; span !== null && out.length < count; span = rope.next(cursor), k = 0) {
    if (!span.vis) continue;
    const taken = Math.min(span.len - k, count - out.length);
    if (isTextKind) out += span.body.slice(k, k + taken);
    else {
      for (let j = k; j < k + taken; j++) out.push(valueOf(state, span, j));
    }
  }
  return out;
};

const assignedRuns = (state) => {
  const out = new Set();
  const pairs = cow.pairs(state.vals);
  for (let i = 0; i < pairs.length; i++) {
    const elem = parseElem(pairs[i].key);
    if (elem !== null) out.add(elem.run);
  }
  return out;
};

const renderList = (state) => {
  counters.listRenders++;
  const out = [];
  const flagged = state.vals.size > 0 ? assignedRuns(state) : null;
  const cursor = rope.first(state.root);
  for (let span = cursor === null ? null : cursor.span; span !== null; span = rope.next(cursor)) {
    if (!span.vis) continue;
    const run = flagged === null ? null : runById(state, span.run);
    if (run === null || (run.elem === null && !flagged.has(span.run.key))) {
      for (let k = 0; k < span.len; k++) out.push(span.body[k]);
    } else {
      for (let k = 0; k < span.len; k++) out.push(valueOf(state, span, k));
    }
  }
  return out;
};

const render = (block) => {
  const state = STATE.get(block);
  if (state.rendered !== null) return state.rendered;
  if (state.derivedFrom !== null) {
    const { before, changes } = state.derivedFrom;
    state.derivedFrom = null;
    derive(before, block, changes);
    if (state.rendered !== null) return state.rendered;
  }
  const out = isText(state.kind) ? rope.text(state.root) : renderList(state);
  state.rendered = out;
  return out;
};

const derive = (before, block, changes) => {
  const state = STATE.get(block);
  const prev = STATE.get(before).rendered;
  if (isText(state.kind) || state.rendered !== null || prev === null || !Array.isArray(changes)) return;
  let out = prev;
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i];
    const { action, index } = change;
    if (action === 'splice') {
      const added = change.content === undefined ? 0 : change.content.length;
      const values = added === 0 ? [] : valuesAt(block, index, added);
      const rest = index + change.count;
      if (index === out.length) out = out.concat(values);
      else if (rest >= out.length) out = out.slice(0, index).concat(values);
      else out = out.slice(0, index).concat(values, out.slice(rest));
    } else if (action === 'setAt') {
      if (out === prev) out = prev.slice();
      out[index] = valueAt(block, index);
    } else if (action === 'move') {
      const { from, to } = change;
      const value = [valueAt(block, to)];
      out =
        from < to
          ? out.slice(0, from).concat(out.slice(from + 1, to + 1), value, out.slice(to + 1))
          : out.slice(0, to).concat(value, out.slice(to, from), out.slice(from + 1));
    } else return;
  }
  if (out.length === state.root.v) state.rendered = out;
};

const deriveLater = (before, block, changes) => {
  const state = STATE.get(block);
  if (isText(state.kind) || state.rendered !== null || !Array.isArray(changes)) return;
  if (STATE.get(before).rendered === null) return;
  state.derivedFrom = { before, changes };
};

const elems = (block) => {
  const state = STATE.get(block);
  if (state.elems !== null) return state.elems;
  counters.elemLists++;
  const out = [];
  const cursor = rope.first(state.root);
  for (let span = cursor === null ? null : cursor.span; span !== null; span = rope.next(cursor)) {
    if (!span.vis) continue;
    const run = runById(state, span.run);
    for (let k = 0; k < span.len; k++) out.push(run.elem ?? elemKey(span.run.key, span.off + k));
  }
  state.elems = out;
  return out;
};

const indexOfElem = (block, key) => {
  const state = STATE.get(block);
  const elem = parseElem(key);
  if (elem === null) return -1;
  const winner = cow.get(state.pos, key);
  const run = runOf(state, winner === undefined ? elem.run : winner[2]);
  const off = winner === undefined ? elem.offset : 0;
  if (run === undefined || run.elem !== (winner === undefined ? null : key) || !run.placed || off >= run.len) {
    return -1;
  }
  const at = positionOfSlot(state, run, off);
  return at.vis ? at.v : -1;
};

const hasElem = (block, key) => indexOfElem(block, key) !== -1;

const elemAt = (block, i) => {
  const state = STATE.get(block);
  const found = rope.spanAt(state.root, true, i);
  if (found === null) return null;
  const { span, v: start } = found;
  const run = runById(state, span.run);
  return run.elem ?? elemKey(span.run.key, span.off + (i - start));
};

const slotAt = (block, i) => {
  const state = STATE.get(block);
  const found = rope.spanAt(state.root, true, i);
  return found === null ? null : [found.span.run.key, found.span.off + (i - found.v), 1];
};

const elemAtSlot = (state, slot) => {
  const found = rope.spanAt(state.root, false, slot);
  return elemKey(found.span.run.key, found.span.off + (slot - found.s));
};

const placeInsert = (block, i, origin, count = 1) => {
  const state = STATE.get(block);
  const length = state.root.v;
  if (!Number.isInteger(i) || i < 0 || i > length) return null;
  if (i === 0) return state.root.s === 0 ? { at: HEAD } : { at: `<${elemAtSlot(state, 0)}` };
  const found = rope.spanAt(state.root, true, i - 1);
  const { span } = found;
  const k = i - 1 - found.v;
  const slot = found.s;
  const run = runById(state, span.run);
  const off = span.off + k;
  if (childrenAt(run.R, off) === undefined && off + 1 >= run.len) {
    if (run.id.origin === origin && run.elem === null && run.len + count <= MAX_RUN && isNew(state, run.id)) {
      return { run: run.id.key, from: run.len };
    }
    return { at: `>${elemKey(run.id.key, off)}` };
  }
  return { at: `<${elemAtSlot(state, slot + k + 1)}` };
};

const rangesOf = (block, i, count) => {
  const state = STATE.get(block);
  const length = state.root.v;
  if (!Number.isInteger(i) || !Number.isInteger(count) || i < 0 || count < 0 || i + count > length) return null;
  const out = [];
  if (count === 0) return out;
  const cursor = rope.locate(state.root, true, i);
  let span = cursor.span;
  let k = i - cursor.v;
  let left = count;
  while (left > 0) {
    if (span.vis) {
      const taken = Math.min(left, span.len - k);
      const off = span.off + k;
      const last = out.length > 0 ? out[out.length - 1] : null;
      if (last !== null && last[0] === span.run.key && last[1] + last[2] === off) last[2] += taken;
      else out.push([span.run.key, off, taken]);
      left -= taken;
    }
    span = rope.next(cursor);
    k = 0;
  }
  return out;
};

const cursorAt = (block, i, side) => {
  const state = STATE.get(block);
  const length = state.root.v;
  if (!Number.isInteger(i) || i < 0 || i > length) return null;
  const slot = (k) => {
    const found = rope.spanAt(state.root, true, k);
    return elemKey(found.span.run.key, found.span.off + (k - found.v));
  };
  if (side === 'after') return i === 0 ? HEAD : `>${slot(i - 1)}`;
  return i === length ? END : `<${slot(i)}`;
};

const positionOfSlot = (state, run, off) => {
  const segment = segOf(state, run, off);
  const at = rope.positionOf(state, segment);
  const k = off - segment.off;
  return new Position(at.s + k, at.v + (segment.vis ? k : 0), segment.vis);
};

const spanOf = (block, run, off, length) => {
  const state = STATE.get(block);
  const record = runOf(state, run);
  if (
    record === undefined ||
    !record.placed ||
    !Number.isInteger(off) ||
    off < 0 ||
    off >= record.len ||
    !(length > 0)
  ) {
    return null;
  }
  const last = Math.min(off + length, record.len) - 1;
  const a = positionOfSlot(state, record, off);
  const b = last === off ? a : positionOfSlot(state, record, last);
  return { index: a.v, count: b.v + (b.vis ? 1 : 0) - a.v };
};

const spansOf = (block, run, off, length) => {
  const state = STATE.get(block);
  const record = runOf(state, run);
  if (
    record === undefined ||
    !record.placed ||
    !Number.isInteger(off) ||
    off < 0 ||
    off >= record.len ||
    !(length > 0)
  ) {
    return null;
  }
  const end = Math.min(off + length, record.len);
  const out = [];
  const { id } = record;
  const first = segOf(state, record, off);
  const cursor = idIndex.seek(state.ids, keyOf(id.n, first.off));
  for (
    let segment = cursor.value;
    segment instanceof Span && segment.run === id;
    idIndex.next(cursor), segment = cursor.value
  ) {
    if (segment.off >= end) return out;
    const lo = Math.max(off, segment.off);
    const hi = Math.min(end, segment.off + segment.len);
    if (!segment.vis || hi <= lo) continue;
    const index = rope.positionOf(state, segment).v + (lo - segment.off);
    const prev = out.length > 0 ? out[out.length - 1] : null;
    if (prev !== null && prev.index + prev.count === index) prev.count += hi - lo;
    else out.push({ index, count: hi - lo });
  }
  return out;
};

const indexOfCursor = (block, token) => {
  if (token === HEAD) return 0;
  if (token === END) return lengthOf(block);
  const anchor = parseAnchor(token);
  if (anchor === null) return null;
  const state = STATE.get(block);
  const run = runOf(state, anchor.elem.run);
  if (run === undefined || !run.placed || anchor.elem.offset >= run.len) return null;
  const at = positionOfSlot(state, run, anchor.elem.offset);
  return at.v + (anchor.side === 'R' && at.vis ? 1 : 0);
};

const anchorOrdinal = (block, token, base = null) => {
  if (token === HEAD) return 0;
  if (token === END) return STATE.get(block).root.s;
  const { side, elem } = parseAnchor(token);
  if (isBelowBase(elem.ts, elem.origin, base)) return 0;
  const state = STATE.get(block);
  const run = runOf(state, elem.run);
  if (run === undefined || !run.placed || elem.offset >= run.len) return null;
  return positionOfSlot(state, run, elem.offset).s + (side === 'L' ? 0 : 1);
};

const pendingCount = (block) => {
  const state = STATE.get(block);
  return waiting(state, block.cuts, block.ext);
};

const waiting = (state, cuts, ext) => {
  let count = state.pendingRuns + state.pendingRegs + state.pendingMarks;
  const cutKeys = keysOf(cuts);
  for (let i = 0; i < cutKeys.length; i++) count += cuts[cutKeys[i]].length;
  const extKeys = keysOf(ext);
  for (let i = 0; i < extKeys.length; i++) count += ext[extKeys[i]].length;
  return count;
};

const arrivedSlots = (drafted, key, from, to) => {
  if (drafted.pendingRegs === 0) return;
  for (let off = from; off < to; off++) {
    const elem = elemKey(key, off);
    if (cow.get(drafted.pos, elem) !== undefined) drafted.pendingRegs--;
    if (cow.get(drafted.vals, elem) !== undefined) drafted.pendingRegs--;
  }
};

const arrived = (drafted, id) => {
  if (drafted.marksIndex !== null && drafted.marksIndex.waits.has(id.key)) drafted.marksIndex = null;
};

const indexOf = (entry, field) => {
  const seq = own(entry.meta.blocks ?? {}, field);
  if (seq === undefined) return null;
  if (STATE.has(seq)) return seq;
  return asBlock(seq, floorOf(entry.meta, field));
};

const stats = () => {
  const ropeStats = rope.stats();
  return { ...counters, rehints: ropeStats.rehints, walks: ropeStats.walks };
};

const segmentsIn = (block, run) => {
  const state = STATE.get(block);
  const record = runOf(state, run);
  if (record === undefined || !record.placed) return null;
  const out = [];
  const { id } = record;
  const cursor = idIndex.seek(state.ids, keyOf(id.n, 0));
  for (
    let segment = cursor.value;
    segment instanceof Span && segment.run === id;
    idIndex.next(cursor), segment = cursor.value
  ) {
    out.push([segment.off, segment.len, segment.body !== null]);
  }
  return out;
};

class State {
  constructor(doc, kind, owner) {
    this.doc = doc;
    this.kind = kind;
    this.owner = owner;
    this.frozen = false;
    this.base = null;
    this.root = null;
    this.ids = idIndex.EMPTY;
    this.runCount = 0;
    this.roots = null;
    this.ownRoots = false;
    this.pending = cow.EMPTY;
    this.pendingRuns = 0;
    // Registers (`pos`, `vals`) of elements not here, and marks switched off before they arrived: counted
    // as they come and go, so the pending work a bound reads is never walked.
    this.pendingRegs = 0;
    this.pendingMarks = 0;
    this.slots = 0;
    // The slots of the extensions that wait in `ext`: counted toward MAX_FIELD with the runs'.
    this.extSlots = 0;
    this.oldest = null;
    this.oldestAnchor = null;
    this.ts = 0;
    this.cuts = null;
    this.ext = null;
    this.pos = cow.EMPTY;
    this.vals = cow.EMPTY;
    this.marks = cow.EMPTY;
    this.marksIndex = null;
    this.tokens = null;
    this.views = null;
    this.rendered = null;
    this.derivedFrom = null;
    this.elems = null;
    this.elemIndex = null;
    this.json = null;
    this.walked = null;
  }
}

// The state of a block is a private field the plain object is stamped with — a constructor that returns
// the object it is given lends it its fields — so the object reads, serializes, spreads and compares as
// the JSON it shows, and finding its state is a field read: a WeakMap entry per version cost an op more
// than the rest of its face, most of it in the collector.
class Face {
  constructor(object) {
    return object;
  }
}
class STATE extends Face {
  #state;
  constructor(object, state) {
    super(object);
    this.#state = state;
  }
  /** The engine's state of a block, or undefined for anything else. */
  static get(object) {
    return typeof object === 'object' && object !== null && #state in object ? object.#state : undefined;
  }
  static has(object) {
    return typeof object === 'object' && object !== null && #state in object;
  }
}
const MAPS = ['cuts', 'ext', 'pos', 'vals', 'marks'];
const REGISTERS = ['pos', 'vals', 'marks'];
// A register map or the marks as the record holds them: a plain object, in the order the trie walks.
const VIEW = {};
for (const name of REGISTERS) {
  VIEW[name] = {
    get() {
      return viewOf(this, name);
    },
    enumerable: true,
    configurable: true,
  };
}
// `runs`, one getter every block shares.
const RUNS = {
  get() {
    return runsJson(this);
  },
  enumerable: true,
  configurable: true,
};
// A plain register map or marks as the engine's map: the tuples as they are.
// A block as plain JSON, to hydrate again (a base it has not seen, a prune, a join).
// A run's content as one canonical RLE: its spans in offset order, the pieces that read alike joined.
// A run's JSON tuple, kept on its record: a record is replaced whenever it or its spans change, so a
// version's `runs` reuses the tuple of every run the op left alone. Kept only where a version is
// serialized (`keep`).
// Every run record of a version, in the order of their numbers.
// The `runs` map of a block, in walk order then the waiting ones by key; made once per version.
// A block in pieces.

// A block of PIECES_MIN runs or more is written in pieces (src/entries.js): its runs by their numbers in
// the lineage, PIECE_RUNS a piece, the rest of the block whole beside them (`head`). A run is numbered
// as it is first named, so what an op makes lands in the newest piece, wherever it is typed. A piece's
// `key` is its TOKEN: an op that changes the JSON of a run of the piece — makes it, grows it, cuts it —
// gives the piece a new one, so the file of every other piece stays. What the JSON leaves out (a run's
// children, its spans split where they read alike) is written quietly and keeps the token.
const PIECES_MIN = 1024;
const PIECE_RUNS = 512;
class Token {
  constructor(owner) {
    this.owner = owner;
  }
}
// Whether run `id` is of the newest piece of its lineage: the runs a local insert grows.
// The piece of run `id` written by the draft `drafted`: a new token, once per op.
// A token for every piece a version holds a run of: what its first write in pieces names.
// The runs of piece `at`, in the order of their numbers.
/** An empty block of a kind, under `base` — the field's floor, so the first op on it rebuilds nothing. */
// The rope: hydration.

// Whether an element's stamp fell below the base: its run was dropped, and a run anchored at it reads
// from the head.
// A run's record from its tuple, unplaced: its name and its anchor's interned.
const recordOf = (doc, key, tuple, owner, anchor = parseAnchor(tuple[0])) => {
  const made = parseRun(key);
  const id = intern(doc, key, made.ts, made.origin);
  const elem = anchor.elem;
  const aId = elem === null ? null : intern(doc, elem.run, elem.ts, elem.origin);
  const run = new Run(id, tuple[0], anchor.side, aId, elem === null ? 0 : elem.offset, tuple[2] ?? null, 0, owner);
  run.rle = tuple[1];
  run.len = rleLength(tuple[1]);
  return run;
};

// Whether slot `off` of run `id` shows, beside being alive: a list slot shows when it is the position
// its element's register names — its own slot when no move named one, else the position run the newest
// move made.
// Where each piece of a run's content starts, the first at `base`.
// A body grows by SEG_MAX slots at most (the rule since the first engine: a text typed long is what was typed, sealed
// flat, and the end being typed; a list's spans of SEG_MAX).
const SEG_MAX = 2048;

let sealed = 0;
// A span of `length` slots of run `id` at `off` after the items `out` holds, joined to the last when it
// continues it (same run, next slot, shown alike, both alive or both gaps) and the two hold SEG_MAX
// slots at most; a new one goes into `segs` too — a list's content past the cap in spans of SEG_MAX, a
// text's piece whole.
// The spans of slots [from, to) of run `id` from its content `pieces` (starting at `starts`): a piece is
// one span — a text's piece its own string, a gap a gap — unless the run is a list under moves, where
// each slot shows or not by its register.
/** The spans of `content` as the slots of `run` from `from` on, made `owner`'s. */
// The runs hung at offset `off` on one side of a run (a list of Child), or undefined.
const NONE = Object.freeze([]);

// The offsets of a run where a child hangs, in order — where the walk of its content stops.
// The walk of a subtree.

// A walk: the version it reads runs from (none for a hydration's own records), the run it places (not
// in the version yet), what it emits, the placed copies it makes — or, when the records are the walk's
// own (`own`: a hydration's, shared with nothing yet), the records themselves placed in place.
class Walk {
  constructor(state, extra, kind, pos, copies, owned, owner) {
    this.st = state;
    this.extra = extra;
    this.kind = kind;
    this.pos = pos;
    this.items = [];
    this.copies = copies;
    this.own = owned;
    this.owner = owner;
  }
}
// The right children of slot `off` of `run` in walk order, its continuation among them by origin (CONT).
const CONT = null;
const ONLY_CONT = Object.freeze([CONT]);
class Frame {
  constructor(run, off, first, events, starts) {
    this.r = run;
    this.off = off;
    this.phase = 0;
    this.i = 0;
    this.rights = null;
    this.first = first;
    this.ev = events;
    this.ei = 0;
    this.starts = starts;
  }
}
// The frame on top done: its run left when the frame entered it.
// The walk of run `top` and the runs hung under it, as spans in order (the first engine's walk, frame by frame: a
// run's continuation steps the frame in place when it is the only right child, else it is a frame of
// its own; a run's close falls when the frame it was entered by pops).
// The block of a plain (canonical) block JSON, built under `base`: the run records, where each stands
// — a root, a child, or waiting — the walk as the rope and the records with their spans as the id index,
// in one pass.
// One side's children from its entries as they were gathered: each list by origin, the entries by offset.
// The engine's block of each plain block it was asked for, with the base it was built under.
const HYDRATED = new WeakMap();

// A plain block checked into the canonical shape and hydrated, its stamp as given or the newest it holds;
// one that reads as nothing an empty block of its kind.
// A block as the engine holds it, from whatever was given: a block of this engine (rebuilt under `base`
// when it was built under another), or plain JSON hydrated — once per plain block and base.
/** What a reading reads through: the block itself, hydrated when plain. */
// Drafts.

// The state an op writes: the block it starts from frozen (O(1): every node of it is copied before it
// is written), a new owner, the fields shared until written.
/** The block of a draft. */
// The roots of a draft, its own to change.
// A run's record set in a draft (a new one, or one replaced).
// The record of run `id`, the draft's own to change: copied (and set) unless it is. `quiet` where its
// JSON stays as it was — its children, its place, its spans split — so its tuple and its piece's token
// stay too.
// The spans of run `id` in the id index: `added` set, `removed` taken where none of `added` stands at
// its offset; the record touched, as its JSON changed — unless `quiet`: the same slots, split.
// The rope: reading.

// The span holding slot `off` of a placed run; undefined past its length.
// The last span of a placed run.
// Whether the block holds the element `key` names: its run, long enough.
// The character a text's embed sits in: U+FFFC; its value is the slot's entry in `vals`.
const EMBED = '\uFFFC';

/** How many visible elements the field reads as. */
/** Every slot of the walk, tombstones included. */
/** What the slot at visible index `i` holds — before any value assigned to it. */
// The value of slot `k` of `span`: what an assignment set, else what it holds.
/** What visible [i, i + count) reads as, from the rope in O(log n + count). */
// The runs an element of which holds an assigned value.
// A list's visible elements made whole: a slot's value off its span, or its register where one was set.
// What the field reads as: the visible elements in order — kept per version; a text's from the rope's
// own cache, a list's made whole when nothing gave it from the version before (`derive`).
/**
 * A list's reading after an op, derived from the reading before it and what the op changed instead of
 * made whole. Kept as the block's reading when its length is the block's; nothing when `before` was
 * never read.
 */
// A list's reading to be derived when it is read: kept only where the reading before was made.
// The names of the visible elements in order, kept per version.
/**
 * Where the element `key` shows in the reading, or -1: its showing slot — the position run the newest
 * move named, else its own — read from the rope, O(log n).
 */
// The element at visible index `i`: its name, or null out of range.
// The slot visible index `i` shows at, as a cut range.
// The element at slot ordinal `slot` of the walk.
// Where a local insertion of `count` elements at visible index `i` goes: the anchor of a new run, or the
// run of this origin to extend — one of the newest piece (`isNew`): an older run is left as it is (a
// new run hangs after it), so what an op makes stays in the newest piece of a block written in pieces.
// Null when `i` is out of range. Fugue's rule, read off the rope.
// The visible elements [i, i + count) as cut ranges, grouped by run. Null when not within the field.
// A place in the field that survives edits around it. Null out of range.
// Where a slot of a placed run sits: the slots and visible slots before it, and whether it shows.
class Position {
  constructor(slots, visible, isVisible) {
    this.s = slots;
    this.v = visible;
    this.vis = isVisible;
  }
}
/**
 * The visible slots of `[off, off + length)` of run `run`, as the reading shows them: `{ index, count }`,
 * or null when the run is not placed here.
 */
/**
 * The visible slots of `[off, off + length)` of run `run` as the reading shows them, one `{ index, count }`
 * per stretch, merged where two meet; ascending; null when the run is not placed here.
 */
// Where a cursor is now. Null once the slot is gone — its run not here, or dropped by a reset.
// Where an anchor falls in the walk: the ordinal before the element for `<e`, after it for `>e`; the
// head for `^`, an anchor below the base, or an element dropped by it; the end for `$`; null while the
// element has not arrived.
// What waits in a block: runs out of the walk, cuts and extensions of runs not here, registers of
// elements no run holds, marks switched off before they arrived — the runs, the registers and the marks
// counted as they came (never walked here), the cuts and the extensions by their lists.
// Slots [from, to) of run `key` are here now — the run made, or grown: a register of one of them waits
// no more. Probed slot by slot only while a register waits; an op pays for every slot it lays anyway.
// The index a run's arrival (placed, or grown) leaves: none when an anchor waited for it.
/**
 * The block of a sequence field as the engine reads it — the block itself, or, when the record holds
 * plain JSON, its hydration under the field's floor, made once per plain block.
 */
/** What the engine counted, and the rope: `rehints` (hints set again for a head), `walks`. */
/** The spans of placed run `run` of a block, in offset order — `[off, len, alive]`; null unplaced. */
module.exports = {
  RunId,
  Run,
  Child,
  SPAN,
  keyOf,
  intern,
  normalizeJson,
  stampsMax,
  Span,
  counters,
  plainOf,
  runById,
  runOf,
  piecesOf,
  createSeq,
  isBelowBase,
  seal,
  segmentsOf,
  childrenAt,
  walkSubtree,
  hydrate,
  stampOfKey,
  asBlock,
  isSameBase,
  buildIndex,
  draft,
  finish,
  rootsOf,
  setRun,
  writableRun,
  setSpans,
  segOf,
  lastSegOf,
  holdsElem,
  lengthOf,
  totalOf,
  heldAt,
  valueAt,
  valuesAt,
  render,
  derive,
  deriveLater,
  elems,
  indexOfElem,
  hasElem,
  elemAt,
  slotAt,
  placeInsert,
  rangesOf,
  cursorAt,
  positionOfSlot,
  spanOf,
  spansOf,
  indexOfCursor,
  anchorOrdinal,
  pendingCount,
  waiting,
  arrivedSlots,
  arrived,
  indexOf,
  stats,
  segmentsIn,
  STATE,
  PIECES_MIN,
  PIECE_RUNS,
  recordOf,
  SEG_MAX,
  NONE,
  Walk,
  EMBED,
};
