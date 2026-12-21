'use strict';

// The key pairs on disk, shared by both crypto halves: `public.pem` and
// `private.pem` — the RSA pair that seals records — and `sign-public.pem`
// and `sign-private.pem` — the Ed25519 pair that signs ops and whose public
// key is the node id — in `store`, one namespace (src/engine.js: the `keys`
// namespace of a database's kv, or a directory of an fsi). A pair is read
// when both halves are there, made when neither is, refused when one is —
// unless the pair was being MADE when the process died (`<public>.making`):
// nothing ever used it, and it is made again. No requires beyond
// ../errors.js: the generator and the store are handed in.

const { SyncomError } = require('../errors.js');

// The mode a private key file is written with — owner-only where the store has permissions — kept by a copy (src/engines/copy.js).
const KEY_FILE_MODE = 0o600;

const KEY_FILES = { public: 'public.pem', private: 'private.pem' };
const SIGNING_FILES = { public: 'sign-public.pem', private: 'sign-private.pem' };
// The mark of a pair being made, beside its public half: put before the first half, removed after the second.
const MAKING = '.making';

const incomplete = (where, hasPublic, files) => {
  const missing = hasPublic ? files.private : files.public;
  return new SyncomError(`Key pair at ${where} is incomplete: ${missing} is missing`, {
    code: 'ALX_ERR_KEYS_INCOMPLETE',
  });
};

// Half a pair is refused, not replaced: without private.pem every sealed
// record is already unreadable, without public.pem the next one would be,
// and a fresh pair would hide both behind records that decrypt to garbage.
// The signing pair the same: without its private half the node cannot sign
// as itself, and a fresh pair would be another node to every peer.
//
// Half a pair under the mark of its making is another thing: the process that made it died between the two halves,
// at a node's first open — before the open finished, so nothing was sealed to that pair or signed by it. Such a node
// refused every open after (found by killing a process after each file it wrote, 2026-12-20); the pair is made again.
// What the store holds of a pair — its two halves and the mark of its making — from ONE listing where it lists (an
// open asked three times a pair), else asked key by key.
const presentIn = async (store, keys) => {
  const out = new Set();
  if (typeof store.list === 'function') {
    const listed = new Set(await store.list());
    for (let i = 0; i < keys.length; i++) if (listed.has(keys[i])) out.add(keys[i]);
    return out;
  }
  for (let i = 0; i < keys.length; i++) if (await store.has(keys[i])) out.add(keys[i]);
  return out;
};

const loadKeyPair = async (store, where, generateKeys, files = KEY_FILES) => {
  const mark = `${files.public}${MAKING}`;
  const present = await presentIn(store, [files.public, files.private, mark]);
  const hasPublic = present.has(files.public);
  const hasPrivate = present.has(files.private);
  if (hasPublic && hasPrivate) {
    // A making that wrote both halves and died before it took its mark away: the pair is whole, the mark goes — left,
    // it would let a half lost later be made again in silence, a pair the node's records were never sealed to.
    if (present.has(mark)) await store.remove(mark);
    return { publicKey: await store.get(files.public), privateKey: await store.get(files.private) };
  }
  if (hasPublic !== hasPrivate && !present.has(mark)) throw incomplete(where, hasPublic, files);
  const keys = await generateKeys();
  // Each half whole or not at all (a crash mid-write once left a PEM cut short, and the node could not open); the
  // private one owner-only where the store has permissions, a hint elsewhere.
  await store.put(mark, '1', { atomic: true });
  await store.put(files.public, keys.publicKey, { atomic: true });
  await store.put(files.private, keys.privateKey, { atomic: true, mode: KEY_FILE_MODE });
  await store.remove(mark);
  return { publicKey: keys.publicKey, privateKey: keys.privateKey };
};

module.exports = { KEY_FILE_MODE, KEY_FILES, SIGNING_FILES, loadKeyPair };
