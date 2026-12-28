'use strict';

// What an entry of the shared log says, one JSON text of `{ v: 1, node, … }`: ops (`ops`, packed as they cross between
// peers), a marker (`mark`), or a word of the hubs' own — what was dropped, taken back, bound, refused, landed, asked,
// answered. The one writer of the text (`…Text`) and its one reader (`parseEntry`), which takes nothing of an entry's
// shape on trust. Requires wire.js, revocations.js and shape.js only.

const { packOps, unpackOps } = require('../sync/wire.js');
const { isMark } = require('../host/revocations.js');
const { asJson, isPlainObject, isStreamName } = require('../shape.js');

const ENTRY_VERSION = 1;

const entryText = (node, ops) => JSON.stringify({ v: ENTRY_VERSION, node, ops: packOps(ops) });
// Of the inbox, a push as the hub that took it knows its pusher: the scopes it was granted, whether the hub's unit names
// it in `relays`, its key proved there, who is behind it (`forwardedOf`, src/host/unit.js: never the principal whole)
// and the author its ops may name.
const inboxText = (ops, { node, scopes, isRelay, principal, author }) => {
  const entry = { v: ENTRY_VERSION, node, ops: packOps(ops), scopes };
  if (isRelay) entry.relay = true;
  if (principal !== null) entry.principal = asJson(principal);
  if (author !== null) entry.actor = author.actor;
  return JSON.stringify(entry);
};
// Ops a host refused and this hub undid, or refused of a client's, with the records as they are without them.
// `records` null: as they are by each hub's own log, where the topic takes no entry of their size.
const refusedText = (node, refused, records) => JSON.stringify({ v: ENTRY_VERSION, node, refused, records });
// Whose a node is, told by the hub that bound or released it (src/host/nodes.js): its row.
const bindingText = (node, binding) => JSON.stringify({ v: ENTRY_VERSION, node, binding });
// What a hub new to the topic asks, and an answer to it: `tables` as a hub's manager reads them out, `isLast` its end.
const askText = (node) => JSON.stringify({ v: ENTRY_VERSION, node, ask: true });
const tablesText = (node, to, tables, isLast) => JSON.stringify({ v: ENTRY_VERSION, node, to, tables, last: isLast });
const markText = (node) => JSON.stringify({ v: ENTRY_VERSION, node, mark: true });
// What a writer did not take of an inbox entry — `[[key, seq]…]`, each op's stream key and seq — for the followers
// to let go of the hold they keep for it.
const droppedText = (node, dropped, inbox) => JSON.stringify({ v: ENTRY_VERSION, node, dropped, inbox });
// The digests of the bytes a read-only hub kept in the engine's store (a peer's upload), told to the writer through
// the inbox: its manager sends them on to the hosts it dials.
const landedText = (node, landed) => JSON.stringify({ v: ENTRY_VERSION, node, landed });
// What was taken back from a node, and given back (`sync.revoke`, `sync.unrevoke`), for every hub of the log to fold: the
// node and its marks (src/host/revocations.js).
const revokedText = (node, revoked, marks) =>
  JSON.stringify({ v: ENTRY_VERSION, node, revoked: { node: revoked, marks } });

// The scopes an inbox entry carries, as the forwarding hub granted them: strings, or null (a page for every scope).
const scopesOf = (value) => {
  if (!Array.isArray(value)) return null;
  const scopes = [];
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] === 'string') scopes.push(value[i]);
  }
  return scopes;
};

// The pairs a `dropped` entry names: `[key, seq]`, each a stream key and a positive integer.
const droppedOf = (value) => {
  if (!Array.isArray(value)) return null;
  const pairs = [];
  for (let i = 0; i < value.length; i++) {
    const pair = value[i];
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !Number.isSafeInteger(pair[1]) || pair[1] <= 0) continue;
    pairs.push([pair[0], pair[1]]);
  }
  return pairs;
};

// The revocations of a node as an entry carries them, `{ node, marks }`; null for a shape that is none.
const revokedOf = (value) => {
  if (!isPlainObject(value) || !isStreamName(value.node) || !Array.isArray(value.marks)) return null;
  const marks = [];
  for (let i = 0; i < value.marks.length; i++) if (isMark(value.marks[i])) marks.push(value.marks[i]);
  return marks.length === 0 ? null : { node: value.node, marks };
};

// The plain objects of a list, whatever else it holds.
const objectsOf = (list) => {
  const objects = [];
  if (!Array.isArray(list)) return objects;
  for (let i = 0; i < list.length; i++) if (isPlainObject(list[i])) objects.push(list[i]);
  return objects;
};

// What an entry says of whose a node is, a row of src/host/nodes.js: `{ node, principal, at, released }`, or null.
const bindingOf = (said) => {
  if (!isPlainObject(said) || !isStreamName(said.node)) return null;
  const { node, principal, at, released } = said;
  if (!Number.isFinite(at) || !Number.isFinite(released)) return null;
  if (principal !== null && (typeof principal !== 'string' || principal.length === 0)) return null;
  return { node, principal, at, released };
};

/**
 * What an entry of the shared log carries: `{ node, ops, scopes }` (the
 * appender's node id, the ops unpacked, the scopes an inbox entry was
 * forwarded under or null) — with `dropped` (`[[key, seq]…]`, `ops` empty)
 * for what a writer did not take of an inbox entry, with `revoked`
 * (`{ node, marks }`, `ops` empty) for what the hubs took back from a node,
 * with `landed` (digests, `ops` empty) for bytes a read-only hub kept, with
 * `binding` (`ops` empty) for whose a node is, with `refused` and `records`
 * (`ops` empty) for what a host refused, with `ask` for a hub that asks for
 * what the others keep of the nodes and `to`, `tables` and `isLast` for an
 * answer to it (`ops` empty); an inbox entry with `relay`,
 * `principal` and `actor` as the hub that forwarded it knows its pusher —
 * null for a marker, undefined for a text that is no entry of ours.
 */
const parseEntry = (text) => {
  if (typeof text !== 'string') return undefined;
  let value = null;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(value) || value.v !== ENTRY_VERSION || typeof value.node !== 'string') return undefined;
  if (value.mark === true) return null;
  if (Array.isArray(value.dropped)) {
    return { node: value.node, ops: [], scopes: null, dropped: droppedOf(value.dropped) };
  }
  if (value.revoked !== undefined) {
    const revoked = revokedOf(value.revoked);
    return revoked === null ? undefined : { node: value.node, ops: [], scopes: null, revoked };
  }
  if (Array.isArray(value.landed)) return { node: value.node, ops: [], scopes: null, landed: value.landed };
  if (value.ask === true) return { node: value.node, ops: [], scopes: null, ask: true };
  if (isPlainObject(value.tables)) {
    const { to, tables } = value;
    const revoked = [];
    const nodes = [];
    for (const said of objectsOf(tables.revoked)) {
      const row = revokedOf(said);
      if (row !== null) revoked.push(row);
    }
    for (const row of objectsOf(tables.nodes)) {
      const binding = bindingOf(row);
      if (binding !== null) nodes.push(binding);
    }
    return { node: value.node, ops: [], scopes: null, to, tables: { revoked, nodes }, isLast: value.last === true };
  }
  if (value.binding !== undefined) {
    const binding = bindingOf(value.binding);
    return binding === null ? undefined : { node: value.node, ops: [], scopes: null, binding };
  }
  if (Array.isArray(value.refused)) {
    return {
      node: value.node,
      ops: [],
      scopes: null,
      refused: objectsOf(value.refused),
      // None at all is another thing than none of these: each hub goes by its own log then (src/sync/undoing.js).
      records: value.records === null ? null : objectsOf(value.records),
    };
  }
  if (!Array.isArray(value.ops)) return undefined;
  const entry = { node: value.node, ops: unpackOps(value.ops), scopes: scopesOf(value.scopes) };
  entry.relay = value.relay === true;
  if (isPlainObject(value.principal)) entry.principal = value.principal;
  if (value.actor === null || typeof value.actor === 'string') entry.actor = value.actor;
  return entry;
};

// What an entry says beside ops that a hub takes as it takes one: `parsed` itself, null for any other.
const wordOf = (parsed) => {
  const { revoked, binding, refused, tables } = parsed;
  return revoked !== undefined || binding !== undefined || refused !== undefined || tables !== undefined
    ? parsed
    : null;
};

// The records the ops of an entry name, each once (`parsed` as `parseEntry` answers: none for a marker or no entry).
const sidsOf = (parsed) => {
  const sids = [];
  if (parsed === null || parsed === undefined) return sids;
  const seen = new Set();
  for (let i = 0; i < parsed.ops.length; i++) {
    const { sid } = parsed.ops[i];
    if (typeof sid !== 'string' || seen.has(sid)) continue;
    seen.add(sid);
    sids.push(sid);
  }
  return sids;
};

// The newest stamp among the ops of an entry, 0 for none.
const newestTs = (ops) => {
  let newest = 0;
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].ts > newest) newest = ops[i].ts;
  }
  return newest;
};

module.exports = {
  entryText,
  inboxText,
  refusedText,
  bindingText,
  askText,
  tablesText,
  markText,
  droppedText,
  landedText,
  revokedText,
  parseEntry,
  wordOf,
  sidsOf,
  newestTs,
};
