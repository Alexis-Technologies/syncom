'use strict';

// A WORD: what an `advance` op says, and a snapshot's vector — that the state a node joined covers the ops of other
// streams up to a seq. Whoever takes one counts those ops as here and drops them as duplicates when they come, so what
// is taken of it, and on what proof, is one rule for everybody: a page (apply.js), a snapshot (join.js), a
// hub that forwards a push or shadows its topic (src/hubs/shared.js, through the seam). The PROOF of a stream is the
// header and the signature of an op of it at the seq the word names or past it (src/header.js `proofOf`): its origin
// made that many, whoever says so. Without one a word was believed on its speaker's name, and said again by everybody
// that took it: one host that lied, or was restored wrong, silenced a writer at every node behind it. Requires
// vector.js, scope.js, header.js, shape.js, crypto/digest.js and errors.js only.

const { keyScope, opKey } = require('../vector.js');
const { isInScope } = require('../scope.js');
const { headerText, opOfProof } = require('../header.js');
const { VERDICT } = require('../shape.js');
const { hashText } = require('../crypto/digest.js');
const { SyncomError } = require('../errors.js');

// The streams one op speaks of at most: with their proofs, some 40 KB — a record's size, not a hub's whole vector.
const MAX_WORD = 100;
// Signatures checked at once.
const CHECKED_AT_ONCE = 64;
// The streams a report names.
const NAMED = 32;

/**
 * What `vector` says past what is held of each stream (`heldOf(key)`), as `{ key: seq }`, or null where that is nothing.
 * Never a stream of `own`, the node that takes it: a seq moved there on another's word is a gap at every other peer. Of
 * `scopes` alone (null: every one), the global ones always.
 */
const newsOf = (vector, heldOf, { own, scopes = null }) => {
  let news = null;
  const keys = Object.keys(vector);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const seq = vector[key];
    if (key === '__proto__' || key === own || key.startsWith(`${own}@`)) continue;
    if (!Number.isSafeInteger(seq) || seq <= 0) continue;
    const scope = keyScope(key);
    if (scope !== null && !isInScope(scope, scopes)) continue;
    if (heldOf(key) >= seq) continue;
    (news ??= {})[key] = seq;
  }
  return news;
};

/**
 * The same as the words to say: `[{ scope, vector, proofs }]` (`scope` undefined for the global one), an op each, in the
 * stream of the merges of that scope (src/vector.js opKey) — so a word comes behind the state it speaks of wherever it
 * goes, and a peer is told of the scopes it takes alone: in one op for them all it named every other scope there is.
 * `proofs` is a Map by stream; a word has those of its own streams.
 */
const wordsOf = (news, proofs) => {
  const words = [];
  const open = new Map();
  const keys = Object.keys(news);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const scope = keyScope(key) ?? undefined;
    let word = open.get(scope);
    if (word === undefined || word.size === MAX_WORD) {
      word = { scope, vector: {}, proofs: [], size: 0 };
      open.set(scope, word);
      words.push(word);
    }
    word.vector[key] = news[key];
    word.size++;
    const proof = proofs.get(key);
    if (proof !== undefined) word.proofs.push(proof);
  }
  return words;
};

/**
 * The ops that say `news` as this node's own word on the state of `from`, unsigned and unlinked: each numbered after the
 * last of its stream, `seqOf(key)` the one held.
 */
const sayingOf = (core, news, proofs, { from, seqOf }) => {
  const ops = [];
  const seqs = new Map();
  const words = wordsOf(news, proofs);
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const op = { origin: core.nodeId, seq: 0, ts: core.clock.now(), type: 'advance', vector: word.vector };
    if (word.scope !== undefined) op.scope = word.scope;
    if (from) op.from = from;
    if (word.proofs.length > 0) op.proofs = word.proofs;
    const key = opKey(op);
    op.seq = (seqs.get(key) ?? seqOf(key)) + 1;
    seqs.set(key, op.seq);
    ops.push(op);
  }
  return ops;
};

// The proofs handed along with a word, by the stream each is of; what is no proof is left out.
const byStream = (proofs) => {
  const given = new Map();
  if (!Array.isArray(proofs)) return given;
  for (let i = 0; i < proofs.length; i++) {
    const op = opOfProof(proofs[i]);
    if (op === null) continue;
    const key = opKey(op);
    const held = given.get(key);
    if (held === undefined || held.op.seq < op.seq) given.set(key, { op, proof: proofs[i] });
  }
  return given;
};

// Whether the op of a proof is its origin's, contained: a check that throws is one that failed.
const isProven = async (core, op) => {
  try {
    return (await core.verify(op, 'require')) === VERDICT.OK;
  } catch {
    return false;
  }
};

/**
 * What this node takes of a word — `vector`, the `proofs` that came with it — past what it holds (`heldOf`), in `scopes`:
 * `{ news, proofs, heads, refused }`. `news` is `{ key: seq }`, or null for nothing; `proofs` a Map of what backs it, to
 * hand on; `heads` the fingerprint of the op a proof names at the very seq taken, which the stream's next op is held to;
 * `refused` `{ missing, forged, streams }` or null. A proof that does not check refuses its stream; a stream without
 * one is refused under `sync.signatures: 'require'` alone — where ops go unsigned there is nothing to show. A node that
 * checks no signatures takes the word and hands the proofs on as they came: whoever is behind it checks them.
 */
const takenOf = async (core, { vector, proofs }, heldOf, scopes = null) => {
  const news = newsOf(vector, heldOf, { own: core.nodeId, scopes });
  const taken = { news, proofs: new Map(), heads: {}, refused: null };
  if (news === null) return taken;
  const isChecking = core.verify !== null && core.signatures !== false;
  const given = byStream(proofs);
  const keys = Object.keys(news);
  const refuse = (key, reason) => {
    taken.refused ??= { missing: 0, forged: 0, streams: [] };
    taken.refused[reason]++;
    if (taken.refused.streams.length < NAMED) taken.refused.streams.push(key);
    delete news[key];
  };
  for (let start = 0; start < keys.length; start += CHECKED_AT_ONCE) {
    const checks = [];
    const end = Math.min(start + CHECKED_AT_ONCE, keys.length);
    for (let i = start; i < end; i++) {
      const held = given.get(keys[i]);
      // One of an op before the seq named proves that one alone.
      const isEnough = held !== undefined && held.op.seq >= news[keys[i]];
      checks.push(isEnough && isChecking ? isProven(core, held.op) : isEnough);
    }
    const verdicts = await Promise.all(checks);
    for (let i = start; i < end; i++) {
      const key = keys[i];
      const held = given.get(key);
      const isEnough = held !== undefined && held.op.seq >= news[key];
      if (isEnough && verdicts[i - start]) {
        taken.proofs.set(key, held.proof);
        if (isChecking && held.op.seq === news[key]) taken.heads[key] = [held.op.seq, hashText(headerText(held.op))];
      } else if (isEnough) refuse(key, 'forged');
      else if (isChecking && core.signatures === 'require') refuse(key, 'missing');
    }
  }
  if (taken.refused !== null && Object.keys(news).length === 0) taken.news = null;
  return taken;
};

/**
 * What was taken of the words of `from` in one go, and what was not, told: a line of the log and the counter — a vector
 * that jumped left no trace — and an `error` where a stream was refused, whose later ops are a gap here.
 */
const tellWords = (core, from, { streams, refused }) => {
  if (streams > 0) {
    core.logger.info({ event: 'sync.word.taken', from, streams });
    core.otel.recordWord('taken', streams);
  }
  if (refused === null) return;
  const { missing, forged } = refused;
  const named = refused.streams;
  core.logger.warn({ event: 'sync.word.refused', from, missing, forged, streams: named });
  if (missing > 0) core.otel.recordWord('missing', missing);
  if (forged > 0) core.otel.recordWord('forged', forged);
  const message = `The word of ${from} on ${missing + forged} streams is not taken: ${missing} without a proof, ${forged} with one that does not check`;
  core.emit(
    'error',
    new SyncomError(message, { code: 'ALX_ERR_WORD_UNPROVEN', from, missing, forged, streams: named }),
  );
};

/**
 * The proofs of the streams of `vector`, as far as it goes, for whoever is told of it: the log's, else what was kept of
 * them (src/proofs.js). A stream nobody signed, or that was taken without one, has none.
 */
const proofsOf = async (core, vector) => {
  const { log } = core;
  const proofs = [];
  const unknown = [];
  const keys = Object.keys(vector);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    let proof = log.proofOf(key, vector[key]);
    // An op of this node's own on its way to the disk may not be signed yet, and a vector may count it: waited for
    // then alone, or a snapshot would stand behind every write in flight.
    if (proof === null && core.sign !== null && log.entryOf(key, vector[key])?.op.origin === core.nodeId) {
      await core.drain();
      proof = log.proofOf(key, vector[key]);
    }
    if (proof === null) unknown.push(key);
    else proofs.push(proof);
  }
  if (unknown.length > 0) {
    for (const proof of (await core.proofs.read(unknown)).values()) proofs.push(proof);
  }
  return proofs;
};

module.exports = { newsOf, sayingOf, takenOf, tellWords, proofsOf };
