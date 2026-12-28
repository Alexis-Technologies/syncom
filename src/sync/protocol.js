'use strict';

// What both halves of the sync protocol agree on: the version hello carries,
// the page size a host serves and a dialer pushes by, the shape of a
// peer's schema in hello, and what of a vector either tells the other (`scopedVector`). The dialing side is
// src/sync/manager.js, the hosting side src/sync/hosting.js. Requires scope.js, grants.js and vector.js only.

const { GLOBAL_SCOPE } = require('../scope.js');
const { isEverything, exceptionsOf } = require('../grants.js');
const { keyScope } = require('../vector.js');

// PROTOCOL 1 is the wire as of the first publication: every op type and
// every packOps slot added before it (the per-stream chain's `prev` among
// them) is pre-release and bumps nothing. After publication a new type, or a
// slot an older reader cannot take as null, bumps this number (see
// src/CLAUDE.md, "packOps is 21 positional slots").
const PROTOCOL = 1;
const DEFAULT_PAGE_SIZE = 500;

// The kind plugins a peer runs with, as hello carries them — names; a peer
// that names none holds none. A peer's word, kept with its session: at most
// MAX_KINDS names of MAX_NAME characters, the rest left out.
const MAX_KINDS = 64;
const MAX_NAME = 128;
const kindsOf = (value) => {
  if (!Array.isArray(value)) return [];
  const names = [];
  for (let i = 0; i < value.length && names.length < MAX_KINDS; i++) {
    const name = value[i];
    if (typeof name === 'string' && name.length <= MAX_NAME && name !== '__proto__') names.push(name);
  }
  return names;
};

// A peer's schema as hello carries it — `{ version, hash }` — or null for
// a peer without one (or one speaking a shape this node does not read); a
// hash past MAX_NAME characters is none (a SHA-256 is 64).
const schemaOf = (value) => {
  if (!value || typeof value !== 'object' || !Number.isInteger(value.version)) return null;
  const hash = typeof value.hash === 'string' && value.hash.length <= MAX_NAME ? value.hash : null;
  return { version: value.version, hash };
};

// What a hello's `challenge` is signed over (`syncom/prove`): both node ids bound in, the dialer's and the host's.
const proveMessage = (challenge, host, node) => JSON.stringify([1, 'prove', challenge, host, node]);

// Of the streams of a gap, those not told of yet, each marked in `told` as it is (`name(key)` its name there), or null
// for none: what came past a hole comes again with every page, and is news once.
const untoldOf = (streams, told, name = (key) => key) => {
  let untold = null;
  for (const key of Object.keys(streams ?? {})) {
    const mark = name(key);
    if (told.has(mark)) continue;
    told.add(mark);
    (untold ??= {})[key] = streams[key];
  }
  return untold;
};

// How many of a page's refusals (`applyRemote`'s `refused`) were for `reason`.
const refusedFor = (refused, reason) => {
  let count = 0;
  if (refused === undefined) return count;
  for (let i = 0; i < refused.length; i++) {
    if (refused[i].reason === reason) count++;
  }
  return count;
};

// The part of a vector that a peer of `scopes` is told, or tells: the global streams, those of its scopes, and — of
// every scope — those of `node`, whose own they are: what a host holds of them past the node's own log is what a rewound
// node finds itself out by. Whole where the scopes are every one, none left out. A hello answered the host's whole once:
// every other tenant's scopes by name, who writes in them and how much, to a client of one.
const scopedVector = (vector, scopes, node = null) => {
  if (isEverything(scopes)) return vector;
  const asked = new Set(scopes);
  const left = asked.has(GLOBAL_SCOPE) ? new Set(exceptionsOf(scopes)) : null;
  const out = {};
  const keys = Object.keys(vector);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const scope = keyScope(key);
    const isIn = scope === null || (left === null ? asked.has(scope) : !left.has(scope));
    if (isIn || (node !== null && key.startsWith(`${node}@`))) out[key] = vector[key];
  }
  return out;
};

/** The part of a vector that is of scopes alone: what a snapshot without the global records says. */
const withoutGlobal = (vector) => {
  const out = {};
  const keys = Object.keys(vector);
  for (let i = 0; i < keys.length; i++) if (keyScope(keys[i]) !== null) out[keys[i]] = vector[keys[i]];
  return out;
};

module.exports = {
  PROTOCOL,
  DEFAULT_PAGE_SIZE,
  kindsOf,
  schemaOf,
  proveMessage,
  untoldOf,
  refusedFor,
  scopedVector,
  withoutGlobal,
};
