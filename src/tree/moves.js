'use strict';

// The tree behind the `tree` field kind: nodes with a parent and a place
// among their siblings, moved without ever forming a cycle (Kleppmann,
// Mulligan, Beresford & Gomes, "A highly-available move operation for
// replicated trees", 2021; Loro's movable tree). A block keeps, per node, the
// moves made of it — `[ts, origin, parent, fi]`, stamped — and the tree is
// the fold of every move in stamp order: a move whose target is the node
// itself or a descendant of it, at that point of the fold, does nothing. Two
// nodes that apply the same moves hold the same fold, so they agree on which
// move lost, and the loser is kept: a later move can make it moot or revive
// it. Two moves under one stamp (forged — honest clocks never repeat) tie by
// node id, in the fold, the dedupe and the join alike, so every node agrees
// which lost. Siblings order by a fractional index (`@alexify/syncom/order`,
// at most MAX_FI characters), then by stamp, then by the node's first move
// that took (the fold's order). A removal is a move under `$trash`; what
// hangs there is not read.
// A tree reads MAX_DEPTH levels: what hangs deeper is folded but not shown,
// the same on every node (a 4 000-deep chain would throw in the render and
// in JSON.stringify, and a throw on the apply path stops a stream). The
// fold's cycle check walks up from a move's parent MAX_WALK ancestors at
// most: a move whose parent sits deeper than that, at that point of the
// fold, is moot like one that would make a cycle — a function of the moves
// alone, so every node folds it the same. A field holds MAX_MOVES moves,
// every node's together: a move past it is a `bound` refusal, a peer's
// block holding more is not taken, and a join keeps the oldest MAX_MOVES in
// the fold's order.
//
// THE FOLD IS KEPT, not redone. A block reads as plain JSON — `{ k, ts,
// moves }`, `moves` made from the engine's state when read, once per version
// — and its fold lives in a module-private WeakMap: every node's parent and
// place, every parent's children in order, every move in the fold's order
// with what it found (the node's parent and place before it), the reading
// with every shown node's object in it. An op hands that state on to the
// block it makes, the HEAD of the lineage; the block before keeps what makes
// its JSON again from the next one's (the node and its moves before the op)
// and is folded again from that JSON if it is ever read as a tree
// (`walks.folds`). A move newest in the fold's order — every local move, a
// peer's arriving in stamp order — is one step: the walk, the node out of its
// siblings and among the new ones, O(MAX_WALK + siblings + log moves). A move
// older than some is the paper's undo–do–redo: the newer moves undone,
// newest first, the move done, the newer ones done again (`walks.undone`) —
// O(newer · (MAX_WALK + siblings)); past half the log, or when a node's
// first move places a name a walk exactly MAX_WALK long ended on (that walk
// is one step longer now: its move is moot), the fold from scratch. What the
// op changed is read from the nodes it moved, as they were (kept while it
// runs, with the lists it changed): their siblings next to them before and
// after, and what hangs under them at the levels that cross a cut — in the
// order the two readings diffed would list it. The reading is path-copied:
// a new object for every node from a changed list up to the roots, the rest
// shared with the reading before, nothing changed in place. A JSON block (a
// file, a peer's, a join, a prune) is folded once, from scratch:
// O(moves · log moves + moves · MAX_WALK). Requires ../vector.js,
// ../order/order.js (a place among siblings must be a fractional index:
// anything else would throw in `between()` on every local move landing next
// to it) and ../args.js (the node-id rule, the one the write API checks with).

const { compareClock } = require('../vector.js');
const { isKey } = require('../order/order.js');
const { isNodeId } = require('../args.js');

const TRASH = '$trash';
const MAX_DEPTH = 512;
const MAX_FI = 1024;
// The ancestors the cycle check walks: a parent the tree reads (MAX_DEPTH
// levels) is never past it, and a local move under one deeper is refused
// anyway (ALX_ERR_OUT_OF_RANGE), so only a peer's move under a node no reading
// shows is moot by it. Unbounded, a chain of n nodes cost the fold n²/2
// steps — 10 000 nodes, one snapshot block of 330 KB, four seconds of the
// mutation queue on every later op of the field.
const MAX_WALK = MAX_DEPTH;
// The moves a field holds. A fold from scratch — a block read from JSON —
// sorts them, then walks at worst (a chain MAX_WALK deep, every other move
// under its last node) MAX_WALK steps each: at 2¹⁶ some 25 ms under one
// root, 50 ms in a random tree and 100 ms at worst (bench/tree.js); an op
// folds one move, or the moves newer than it. An outline of thousands of nodes moved
// about a few times each fits; a field at the bound takes nothing more
// until a reset — `compact(sid)` makes one move per node.
const MAX_MOVES = 1 << 16;
// The level of a node no reading shows.
const HIDDEN = MAX_DEPTH + 1;
const NONE = Object.freeze([]);

const hasControl = (value) => {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 32) return true;
  }
  return false;
};
const isParent = (value) => value === null || value === TRASH || isNodeId(value);
const isStamp = (value) => Number.isSafeInteger(value) && value > 0;
const isOrigin = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 128 && !value.includes('@') && !hasControl(value);
const isFi = (value) => typeof value === 'string' && value.length <= MAX_FI && isKey(value);
const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);
// A move is `[ts, origin, …]`: a stamp as compareClock reads one.
const byStamp = (a, b) => compareClock(a, b);

const createTree = () => ({ k: 'tree', ts: 0, moves: {} });

const stampsMax = (tree) => {
  let ts = 0;
  for (const node of Object.keys(tree.moves)) {
    for (const move of tree.moves[node]) ts = Math.max(ts, move[0]);
  }
  return ts;
};

// What the folds did, for the tests and the bench: the steps the walks
// took, the folds from scratch, the moves undone to land an older one.
const walks = { steps: 0, folds: 0, undone: 0 };

// A peer's block rebuilt into the trusted shape: node ids and parents of
// the right form, moves sorted by stamp with duplicates dropped. Null when
// nothing is left, or more than MAX_MOVES moves are.
const normalizeTree = (raw) => {
  if (!raw || typeof raw !== 'object' || !raw.moves || typeof raw.moves !== 'object') return null;
  const tree = createTree();
  let total = 0;
  for (const node of Object.keys(raw.moves)) {
    if (!isNodeId(node) || !Array.isArray(raw.moves[node])) continue;
    const list = [];
    for (const move of raw.moves[node]) {
      if (!Array.isArray(move) || move.length !== 4) continue;
      const ts = move[0];
      const origin = move[1];
      const parent = move[2];
      const fractionalIndex = move[3];
      if (!isStamp(ts) || !isOrigin(origin) || !isParent(parent) || !isFi(fractionalIndex)) continue;
      list.push([ts, origin, parent, fractionalIndex]);
    }
    list.sort(byStamp);
    // A stamp seen twice is one move: the list compacted in place.
    let kept = 0;
    for (let i = 0; i < list.length; i++) {
      if (i === 0 || byStamp(list[i], list[i - 1]) !== 0) list[kept++] = list[i];
    }
    list.length = kept;
    total += kept;
    if (total > MAX_MOVES) return null;
    if (kept > 0) tree.moves[node] = list;
  }
  if (total === 0) return null;
  tree.ts = stampsMax(tree);
  return tree;
};

const cloneTree = (tree) => ({ k: 'tree', ts: tree.ts, moves: { ...tree.moves } });

// The first of a node's moves (in stamp order, as every list is kept) not
// older than the stamp `[ts, origin]`: a binary search.
const firstFrom = (moves, ts, origin) => {
  let lo = 0;
  let hi = moves.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const move = moves[mid];
    if (move[0] < ts || (move[0] === ts && move[1] < origin)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

// The reset rule: moves stamped below the base are gone. Null when nothing is left.
const pruneTree = (tree, base) => {
  if (base === null) return tree;
  let next = null;
  for (const node of Object.keys(tree.moves)) {
    const moves = tree.moves[node];
    const first = firstFrom(moves, base[0], base[1]);
    if (first === 0) continue;
    next ??= cloneTree(tree);
    if (first === moves.length) delete next.moves[node];
    else next.moves[node] = moves.slice(first);
  }
  const out = next ?? tree;
  if (Object.keys(out.moves).length === 0) return null;
  if (next !== null) next.ts = stampsMax(next);
  return out;
};

// The oldest MAX_MOVES of a tree's moves in the fold's order — by stamp,
// then (two moves of different nodes with one stamp, forged: a clock never
// repeats) by node id, so the order is a function of the moves alone.
const oldest = (tree) => {
  const all = [];
  for (const node of Object.keys(tree.moves)) {
    for (const move of tree.moves[node]) all.push([node, move]);
  }
  all.sort((x, y) => byStamp(x[1], y[1]) || (x[0] < y[0] ? -1 : 1));
  const out = createTree();
  for (let i = 0; i < MAX_MOVES; i++) {
    const node = all[i][0];
    const move = all[i][1];
    (own(out.moves, node) ?? (out.moves[node] = [])).push(move);
  }
  return out;
};

// Two nodes' pictures of one tree: the union of moves — past MAX_MOVES,
// the oldest of it in the fold's order (the same whichever side holds
// which: the newest is what the op path would have refused).
const joinTrees = (a, b) => {
  let out = createTree();
  let count = 0;
  for (const node of Object.keys(a.moves)) out.moves[node] = a.moves[node];
  for (const node of Object.keys(b.moves)) {
    const mine = own(out.moves, node);
    if (mine === undefined) {
      out.moves[node] = b.moves[node];
      continue;
    }
    // Both lists in stamp order, merged; a stamp both hold is kept once, as mine.
    const theirs = b.moves[node];
    const all = [];
    let i = 0;
    let j = 0;
    while (i < mine.length || j < theirs.length) {
      let move = null;
      if (j >= theirs.length) move = mine[i++];
      else if (i >= mine.length) move = theirs[j++];
      else {
        const order = byStamp(mine[i], theirs[j]);
        move = order <= 0 ? mine[i++] : theirs[j++];
      }
      if (all.length === 0 || byStamp(move, all[all.length - 1]) !== 0) all.push(move);
    }
    out.moves[node] = all;
  }
  for (const node of Object.keys(out.moves)) count += out.moves[node].length;
  if (count > MAX_MOVES) out = oldest(out);
  out.ts = stampsMax(out);
  return out;
};

// The fold.

// A block's state: the head of its lineage (the block an op hands it to),
// the nodes by id in the order the block's JSON lists them, every parent's
// children in order (keyed by the parent's name: null, the trash, a node, a
// name no move places), every move in the fold's order, how many, the names
// a walk exactly MAX_WALK long ended on (`frag`), the reading of the head
// (null until read), and — while an op runs — every node and list it touched
// as they were before it (`was`, `wasKids`).
// A node: its moves (stamp order, a new array per change), its parent
// (undefined: not placed) and the parent's node when the parent is one
// (`up`: what a walk follows — a step through the map by name took 35 ns,
// a second and more a fold at MAX_MOVES, at worst), the move that put it
// there (`place`), its first move that took in the fold's order (`first`),
// its height when known (`h`, 0 when not: valid while nothing under it
// changes) and its object in the reading (`r`). A move of the log: the node, the move, and — when it
// took — what it found (`w`: the node's parent, place and first before it).
const STATE = new WeakMap();

const nodeOf = (id, moves) => ({
  id,
  moves,
  parent: undefined,
  up: undefined,
  place: null,
  first: null,
  h: 0,
  r: null,
});
const entryOf = (node, move) => ({ n: node, m: move, w: null });
const stateNow = (node) => [node.parent, node.place, node.first];

// Whether node `a` reads before node `b` among their siblings: by place,
// then by stamp, then — ties only a forged stamp makes — by the first move
// of each that took, in the fold's order.
const sooner = (a, b) => {
  const x = a.place;
  const y = b.place;
  if (x[3] !== y[3]) return x[3] < y[3];
  if (x[0] !== y[0]) return x[0] < y[0];
  if (x[1] !== y[1]) return x[1] < y[1];
  const firstA = a.first;
  const firstB = b.first;
  if (firstA[0] !== firstB[0]) return firstA[0] < firstB[0];
  return firstA[1] !== firstB[1] ? firstA[1] < firstB[1] : a.id < b.id;
};
// Whether move `entry` of the log comes after `other` in the fold's order.
const later = (entry, other) => {
  const a = entry.m;
  const b = other.m;
  if (a[0] !== b[0]) return a[0] > b[0];
  return a[1] !== b[1] ? a[1] > b[1] : entry.n.id > other.n.id;
};
// The first index of a sorted list whose item `after` says comes after.
const bisect = (list, after) => {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (after(list[mid])) hi = mid;
    else lo = mid + 1;
  }
  return lo;
};

// A list about to change, as it was before the op; a height known above it
// is no longer — up from its parent to the first node not known, whose
// ancestors are not either.
const listOf = (state, key) => {
  let list = state.kids.get(key);
  if (list === undefined) state.kids.set(key, (list = []));
  if (state.wasKids !== null && !state.wasKids.has(key)) state.wasKids.set(key, list.slice());
  for (let at = state.nodes.get(key); at !== undefined && at.h !== 0; at = at.up) at.h = 0;
  return list;
};
// The node out of its siblings, at what `position` says (as it was before the
// op, the first time), and among its new siblings.
const put = (state, node, position) => {
  if (state.was !== null && !state.was.has(node)) state.was.set(node, stateNow(node));
  if (node.parent !== undefined) {
    const list = listOf(state, node.parent);
    list.splice(list.indexOf(node), 1);
  }
  node.parent = position[0];
  node.place = position[1];
  node.first = position[2];
  node.up = state.nodes.get(node.parent);
  if (node.parent !== undefined) {
    const list = listOf(state, node.parent);
    list.splice(
      bisect(list, (sibling) => sooner(node, sibling)),
      0,
      node,
    );
  }
};

// One move of the fold: up from its parent MAX_WALK ancestors at most —
// `at` ends undefined at the top (a root, the trash, a name no move places,
// a node not placed yet), or on the node itself (a cycle), or on the first
// ancestor past the walk (moot). The walk needs no set of the names it has
// seen: the parents are a forest — a node's parent is set only when the walk
// up from the new one ended without meeting the node, so no move closes a
// loop, and every walk ends. `live` keeps the lists and what the op changed;
// a fold from scratch sorts the lists once at the end.
const step = (state, entry, live) => {
  const node = entry.n;
  const move = entry.m;
  let at = state.nodes.get(move[2]);
  let last = null;
  let walked = 0;
  while (at !== undefined && at !== node && walked < MAX_WALK) {
    walked++;
    last = at;
    at = at.up;
  }
  walks.steps += walked;
  entry.w = null;
  if (at !== undefined) return;
  // A walk that took all its steps and ended on a name no move places: a
  // move that places the name makes it one step longer — past MAX_WALK.
  if (walked === MAX_WALK && typeof last.parent === 'string') state.frag.add(last.parent);
  entry.w = stateNow(node);
  const position = [move[2], move, node.first ?? move];
  if (live) put(state, node, position);
  else {
    node.parent = position[0];
    node.place = position[1];
    node.first = position[2];
    node.up = state.nodes.get(node.parent);
  }
};

// The fold from scratch, over the log as it is ordered.
const fold = (state) => {
  walks.folds++;
  for (const node of state.nodes.values()) {
    node.parent = node.up = undefined;
    node.place = node.first = null;
    node.h = 0;
  }
  state.frag = new Set();
  state.kids = new Map();
  const log = state.log;
  for (let i = 0; i < log.length; i++) step(state, log[i], false);
  for (const node of state.nodes.values()) {
    if (node.parent === undefined) continue;
    const list = state.kids.get(node.parent);
    if (list === undefined) state.kids.set(node.parent, [node]);
    else list.push(node);
  }
  for (const list of state.kids.values()) list.sort((a, b) => (sooner(a, b) ? -1 : 1));
};

// A block's JSON folded into a state the block heads.
const hydrate = (block) => {
  const moves = block.moves;
  const state = { head: block, nodes: new Map(), kids: null, log: [], count: 0, frag: null, reading: null, was: null };
  state.wasKids = null;
  for (const id of Object.keys(moves)) {
    const node = nodeOf(id, moves[id]);
    state.nodes.set(id, node);
    for (let i = 0; i < node.moves.length; i++) state.log.push(entryOf(node, node.moves[i]));
  }
  state.count = state.log.length;
  state.log.sort((a, b) => (later(a, b) ? 1 : -1));
  fold(state);
  STATE.set(block, { s: state, json: moves, next: null, id: null, list: undefined });
  return state;
};

/** The fold of a block, its head: kept while the block is the newest of its lineage, made again from its JSON otherwise. */
const stateOf = (block) => {
  const kept = STATE.get(block);
  return kept !== undefined && kept.s.head === block ? kept.s : hydrate(block);
};

// A block's JSON: the head's made from its nodes; an older block's from the
// next block's JSON with the node the op moved set back — the chain walked
// to a block whose JSON is made, the JSON copied once — and kept.
const movesOf = (block) => {
  const kept = STATE.get(block);
  const chain = [];
  let keptAt = kept;
  for (let at = block; keptAt.json === null && keptAt.s.head !== at; keptAt = STATE.get(at)) {
    chain.push(keptAt);
    at = keptAt.next;
  }
  if (keptAt.json === null) {
    keptAt.json = {};
    for (const node of keptAt.s.nodes.values()) keptAt.json[node.id] = node.moves;
  }
  if (chain.length > 0) {
    const out = { ...keptAt.json };
    for (let i = chain.length - 1; i >= 0; i--) {
      if (chain[i].list === undefined) delete out[chain[i].id];
      else out[chain[i].id] = chain[i].list;
    }
    kept.json = out;
    kept.next = null;
  }
  return kept.json;
};

// A move into the log at its place in the fold's order: one step when it is
// the newest, else the moves after it undone, newest first, and done again
// — or, past half the log or when its node's first move lengthens a walk,
// the fold from scratch (then the reading is made again whole).
const land = (state, incoming, fresh) => {
  const log = state.log;
  const i =
    log.length > 0 && later(incoming, log[log.length - 1])
      ? log.length
      : bisect(log, (other) => later(other, incoming));
  if ((fresh && state.frag.has(incoming.n.id)) || (log.length - i) * 2 > log.length) {
    for (const node of state.nodes.values()) state.was.set(node, stateNow(node));
    for (const entry of state.kids) {
      const key = entry[0];
      const list = entry[1];
      state.wasKids.set(key, list);
    }
    log.splice(i, 0, incoming);
    fold(state);
    for (const key of state.kids.keys()) {
      if (!state.wasKids.has(key)) state.wasKids.set(key, NONE);
    }
    state.reading = null;
    return;
  }
  for (let j = log.length - 1; j >= i; j--) {
    if (log[j].w !== null) put(state, log[j].n, log[j].w);
  }
  walks.undone += log.length - i;
  log.splice(i, 0, incoming);
  for (let j = i; j < log.length; j++) step(state, log[j], true);
};

// What a reading shows.

// A node's parent now, or (`before`) before the op.
const parentIn = (state, node, before) => (before && state.was.has(node) ? state.was.get(node)[0] : node.parent);
// A parent's children now, or before the op.
const kidsIn = (state, key, before) => (before ? state.wasKids.get(key) : undefined) ?? state.kids.get(key) ?? NONE;

// The level `node` reads at — a root is 1 — or HIDDEN: under the trash, a name
// no move places, a node not placed, or deeper than MAX_DEPTH.
const levelOf = (state, node, before = false) => {
  let level = 0;
  for (let at = node; at !== undefined && level < MAX_DEPTH;) {
    const parent = parentIn(state, at, before);
    if (parent === undefined) break;
    level++;
    if (parent === null) return level;
    at = state.nodes.get(parent);
  }
  return HIDDEN;
};

// The objects of the reading for `top` at `level` and what hangs under it.
const build = (state, top, level) => {
  top.r = { id: top.id, children: [] };
  const stack = [[top, level]];
  while (stack.length > 0) {
    const item = stack.pop();
    const node = item[0];
    const at = item[1];
    const list = at < MAX_DEPTH ? (state.kids.get(node.id) ?? NONE) : NONE;
    for (let i = 0; i < list.length; i++) {
      list[i].r = { id: list[i].id, children: [] };
      node.r.children.push(list[i].r);
      stack.push([list[i], at + 1]);
    }
  }
  return top.r;
};
// A changed list's parent made anew, and every node above it: the path
// from the list to the roots, the rest of the reading shared.
const refresh = (state, key) => {
  for (let at = key; ;) {
    const list = kidsIn(state, at, false);
    const children = [];
    for (let i = 0; i < list.length; i++) children.push(list[i].r);
    if (at === null) return void (state.reading = children);
    const node = state.nodes.get(at);
    node.r = { id: at, children };
    at = node.parent;
  }
};

/**
 * What the field reads as: the roots and their children, nested —
 * `[{ id, children }]`, MAX_DEPTH levels at most. What hangs under `$trash`,
 * an unknown parent or below the last level is not there. Never change it:
 * the next reading shares what an op did not touch.
 */
const renderTree = (tree) => {
  const state = stateOf(tree);
  if (state.reading === null) {
    const roots = kidsIn(state, null, false);
    state.reading = [];
    for (let i = 0; i < roots.length; i++) state.reading.push(build(state, roots[i], 1));
  }
  return state.reading;
};

// What an op changed.

// Two changes in a reading's order, by their keys — a node's index and its
// ancestors', the root's first: the roots, then the children of the last
// root, of its last child…: every parent's children together, the parents in
// a walk down the reading that takes the last child first.
const byKey = (x, y) => {
  const a = x[0];
  const b = y[0];
  const lastA = a.length - 1;
  const lastB = b.length - 1;
  for (let i = 0; i < lastA && i < lastB; i++) {
    if (a[i] !== b[i]) return b[i] - a[i];
  }
  return lastA !== lastB ? lastA - lastB : a[lastA] - b[lastB];
};

// What the reading shows of the op, as the two readings diffed would say
// it — the nodes whose place changed (`treeMove`, with the parent and the
// sibling before), in the later reading's order, then the nodes gone whose
// parent is still there, or that were roots (`treeRemove`), in the earlier
// one's — and the reading path-copied. A node's place changes when its
// parent does (a node the op moved) or the sibling before it does (the node
// after a moved one, before the op and after it); a node shows or goes when
// the level of a moved node above it changes — the levels between the two
// cuts, read down from it, past nothing else that moved.
const changesOf = (state) => {
  const moved = new Set();
  for (const entry of state.was) {
    const node = entry[0];
    const previous = entry[1];
    if (previous[0] !== node.parent || previous[1] !== node.place || previous[2] !== node.first) moved.add(node);
  }
  if (moved.size === 0) return [];
  // A node's siblings in a view and its index among them: found by halves
  // in a list as it is (sorted by `sooner`), by a scan in one as it was.
  const spot = (node, before) => {
    const list = kidsIn(state, parentIn(state, node, before), before);
    return [list, before ? list.indexOf(node) : bisect(list, (sibling) => sibling === node || sooner(node, sibling))];
  };
  const candidates = new Set();
  const whole = [];
  for (const node of moved) {
    candidates.add(node);
    const placeBefore = spot(node, true);
    const was = placeBefore[0];
    const i = placeBefore[1];
    if (i >= 0 && i + 1 < was.length) candidates.add(was[i + 1]);
    const placeAfter = spot(node, false);
    const is = placeAfter[0];
    const j = placeAfter[1];
    if (j + 1 < is.length) candidates.add(is[j + 1]);
    const from = levelOf(state, node, true);
    const to = levelOf(state, node);
    if (to === HIDDEN || from === to) continue;
    // Shown from nowhere: all of it; lifted: what was below the cut; lowered: the level now below it.
    const lo = from === HIDDEN ? 1 : MAX_DEPTH - Math.max(from, to) + 1;
    const hi = to < from ? MAX_DEPTH - to : lo;
    if (from !== HIDDEN && heightOf(state, node.id) <= lo) continue;
    whole.push([node, to]);
    const stack = [[node, 0]];
    while (stack.length > 0) {
      const item = stack.pop();
      const at = item[0];
      const depth = item[1];
      if (depth >= lo) candidates.add(at);
      const list = depth < hi ? kidsIn(state, at.id, false) : NONE;
      for (let k = 0; k < list.length; k++) {
        if (!moved.has(list[k])) stack.push([list[k], depth + 1]);
      }
    }
  }
  // A node's key in a reading's order (`byKey`).
  const keyOf = (node, before) => {
    const key = [];
    for (let at = node; at !== undefined; at = state.nodes.get(parentIn(state, at, before))) {
      key.push(spot(at, before)[1]);
    }
    key.reverse();
    return key;
  };
  const shown = [];
  const gone = [];
  for (const node of candidates) {
    const from = levelOf(state, node, true);
    if (levelOf(state, node) !== HIDDEN) {
      const placeAfter = spot(node, false);
      const list = placeAfter[0];
      const i = placeAfter[1];
      const is = [parentIn(state, node, false), i === 0 ? null : list[i - 1].id];
      let was = null;
      if (from !== HIDDEN) {
        const placeBefore = spot(node, true);
        const old = placeBefore[0];
        const j = placeBefore[1];
        was = [parentIn(state, node, true), j === 0 ? null : old[j - 1].id];
      }
      if (was === null || was[0] !== is[0] || was[1] !== is[1]) {
        shown.push([keyOf(node, false), { action: 'treeMove', node: node.id, parent: is[0], after: is[1] }]);
      }
    } else if (from !== HIDDEN) {
      const parent = parentIn(state, node, true);
      if (parent === null || levelOf(state, state.nodes.get(parent)) !== HIDDEN) {
        gone.push([keyOf(node, true), { action: 'treeRemove', node: node.id }]);
      }
    }
  }
  shown.sort(byKey);
  gone.sort(byKey);
  const out = [];
  for (let i = 0; i < shown.length; i++) out.push(shown[i][1]);
  for (let i = 0; i < gone.length; i++) out.push(gone[i][1]);
  // The reading: what came into it or crossed a cut made whole, then every
  // changed list that shows, up to the roots.
  if (state.reading !== null) {
    for (let i = 0; i < whole.length; i++) build(state, whole[i][0], whole[i][1]);
    for (const key of state.wasKids.keys()) {
      const node = state.nodes.get(key);
      if (key === null || (node !== undefined && levelOf(state, node) < MAX_DEPTH)) refresh(state, key);
    }
  }
  return out;
};

/**
 * A `tree` op: one more move of the node, kept in stamp order and folded —
 * `{ tree, changed, reason, change }`, `change` what the reading shows of it.
 * The same stamp twice changes nothing, and a move past MAX_MOVES is refused
 * (`bound`, with the count and the limit). The block given hands its fold
 * to the block made.
 */
const applyTreeMove = (tree, stamp, payload) => {
  if (!payload || typeof payload !== 'object') return { tree, changed: false, reason: 'malformed' };
  const { node, parent, fi: fractionalIndex } = payload;
  if (!isNodeId(node) || !isParent(parent) || !isFi(fractionalIndex) || parent === node) {
    return { tree, changed: false, reason: 'malformed' };
  }
  const state = stateOf(tree);
  const move = [stamp[0], stamp[1], parent, fractionalIndex];
  let target = state.nodes.get(node);
  const moves = target === undefined ? [] : target.moves.slice();
  const at = firstFrom(moves, move[0], move[1]);
  if (at < moves.length && byStamp(moves[at], move) === 0) return { tree, changed: false, reason: null };
  const count = state.count + 1;
  if (count > MAX_MOVES) return { tree, changed: false, reason: 'bound', detail: 'moves', count, max: MAX_MOVES };
  moves.splice(at, 0, move);
  const next = {
    k: 'tree',
    ts: Math.max(tree.ts, stamp[0]),
    get moves() {
      return movesOf(this);
    },
  };
  STATE.set(next, { s: state, json: null, next: null, id: null, list: undefined });
  // The block given keeps what makes its JSON again from the next one's.
  const kept = STATE.get(tree);
  if (kept.json === null) {
    kept.next = next;
    kept.id = node;
    kept.list = target?.moves;
  }
  state.head = next;
  state.count = count;
  state.was = new Map();
  state.wasKids = new Map();
  const isFresh = target === undefined;
  if (isFresh) {
    state.nodes.set(node, (target = nodeOf(node, moves)));
    // What waited under the name hangs under the node now.
    const waiting = kidsIn(state, node, false);
    for (let i = 0; i < waiting.length; i++) waiting[i].up = target;
  } else target.moves = moves;
  land(state, entryOf(target, move), isFresh);
  const change = changesOf(state);
  state.was = state.wasKids = null;
  return { tree: next, changed: true, reason: null, change };
};

// The readers below take the fold (`stateOf`) the block keeps.

// Whether `name` is `node` or hangs under it — what a move of `node` may not target.
const under = (state, node, name) => {
  for (let at = name; typeof at === 'string';) {
    if (at === node) return true;
    const current = state.nodes.get(at);
    if (current === undefined || current.parent === undefined) return false;
    at = current.parent;
  }
  return false;
};

// The children of `parent` in order — nodes, each with its `id` and its
// place (`place[3]` the fractional index). Never change them.
const kidsOf = (state, parent) => state.kids.get(parent) ?? NONE;

// Whether node `id` shows in the reading.
const shows = (tree, id) => {
  const state = stateOf(tree);
  const node = state.nodes.get(id);
  return node !== undefined && levelOf(state, node) !== HIDDEN;
};

// The level `name` sits at in the fold — a root is 1, a node under a parent
// the fold does not know counts up to it — and how tall the subtree under
// `name` is, itself included (1 for a node not in the tree yet), kept per
// node until something under it changes.
const depthOf = (state, name) => {
  let depth = 0;
  for (let at = state.nodes.get(name); at !== undefined && at.parent !== undefined; at = at.up) depth++;
  return depth;
};
const heightOf = (state, name) => {
  const top = state.nodes.get(name);
  if (top !== undefined && top.h > 0) return top.h;
  // A walk down to what is known, then back up: every node after what hangs under it.
  const order = [name];
  for (let i = 0; i < order.length; i++) {
    const list = kidsIn(state, order[i], false);
    for (let j = 0; j < list.length; j++) {
      if (list[j].h === 0) order.push(list[j].id);
    }
  }
  let height = 1;
  for (let i = order.length - 1; i >= 0; i--) {
    const list = kidsIn(state, order[i], false);
    height = 1;
    for (let j = 0; j < list.length; j++) height = Math.max(height, list[j].h + 1);
    const node = state.nodes.get(order[i]);
    if (node !== undefined) node.h = height;
  }
  return height;
};

module.exports = {
  isNodeId,
  TRASH,
  MAX_DEPTH,
  MAX_FI,
  MAX_WALK,
  MAX_MOVES,
  createTree,
  walks,
  normalizeTree,
  pruneTree,
  joinTrees,
  stateOf,
  renderTree,
  applyTreeMove,
  under,
  kidsOf,
  shows,
  depthOf,
  heightOf,
};
