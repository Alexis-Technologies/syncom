'use strict';

// What both halves of the sync protocol agree on: the version hello carries,
// the page size a host serves and a dialer pushes by, and the shape of a
// peer's schema in hello. The dialing side is src/sync/manager.js, the hosting side
// src/sync/hosting.js. No requires.

// PROTOCOL 1 is the wire as of the first publication: every op type and
// every packOps slot added before it (the per-stream chain's `prev` among
// them) is pre-release and bumps nothing. After publication a new type, or a
// slot an older reader cannot take as null, bumps this number (see
// src/CLAUDE.md, "packOps is 19 positional slots").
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

module.exports = { PROTOCOL, DEFAULT_PAGE_SIZE, kindsOf, schemaOf, proveMessage, untoldOf, refusedFor };
