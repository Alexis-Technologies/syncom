'use strict';

// What proves how far a stream went once the log let go of its ops: the header and the signature of the last of them
// (src/header.js `proofOf`), by stream, in the `proofs` kv namespace — kept as compaction drops the op, and as a word is
// taken (src/replication/word.js), whose streams this node never held an op of. Apart from the log's index, which is written whole at
// every compaction and is one document of a database: a hub's streams are its devices, and a proof is some 400 bytes.
// So a shard a part of them, by the CRC of the stream's key; a compaction writes the shards it touched, and the streams
// that went quiet are written once. Requires crc32.js only.

const { crc32 } = require('./crc32.js');

const FORMAT = 1;

const shardOf = (key) => `${crc32(key).slice(-2)}.json`;

// The seq of the op a proof is of, 0 for what is none.
const seqOf = (proof) => (Array.isArray(proof) && Array.isArray(proof[0]) ? (proof[0][2] ?? 0) : 0);

class ProofStore {
  #store;
  #logger;
  // One write after another: a shard is read, changed and written back.
  #tail = Promise.resolve();

  constructor(store, logger) {
    this.#store = store;
    this.#logger = logger;
  }

  // A shard as a Map by stream; one that does not read is empty, and said so: its streams are unproven, no more.
  async #load(name) {
    const text = await this.#store.get(name);
    const held = new Map();
    if (text === null) return held;
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      this.#logger.warn({ event: 'proofs.unreadable', shard: name, err: error });
      return held;
    }
    const proofs = parsed?.format === FORMAT ? parsed.proofs : null;
    if (proofs === null || typeof proofs !== 'object') return held;
    for (const key of Object.keys(proofs)) held.set(key, proofs[key]);
    return held;
  }

  /** The proofs held of `keys`, as a Map; a stream without one is not in it. */
  async read(keys) {
    await this.#tail.catch(() => {});
    const byShard = new Map();
    for (let i = 0; i < keys.length; i++) {
      const name = shardOf(keys[i]);
      const list = byShard.get(name);
      if (list === undefined) byShard.set(name, [keys[i]]);
      else list.push(keys[i]);
    }
    const found = new Map();
    for (const pair of byShard) {
      const held = await this.#load(pair[0]);
      const wanted = pair[1];
      for (let i = 0; i < wanted.length; i++) {
        const proof = held.get(wanted[i]);
        if (proof !== undefined) found.set(wanted[i], proof);
      }
    }
    return found;
  }

  /** Keeps `proofs`, a Map by stream: the later op of a stream wins. Rejects where a shard was not written. */
  keep(proofs) {
    if (proofs.size === 0) return Promise.resolve();
    const run = this.#tail.catch(() => {}).then(() => this.#write(proofs));
    this.#tail = run.catch(() => {});
    return run;
  }

  async #write(proofs) {
    const byShard = new Map();
    for (const pair of proofs) {
      const name = shardOf(pair[0]);
      const list = byShard.get(name);
      if (list === undefined) byShard.set(name, [pair]);
      else list.push(pair);
    }
    for (const entry of byShard) {
      const held = await this.#load(entry[0]);
      const given = entry[1];
      let hasMoved = false;
      for (let i = 0; i < given.length; i++) {
        const key = given[i][0];
        const proof = given[i][1];
        if (seqOf(held.get(key)) >= seqOf(proof)) continue;
        held.set(key, proof);
        hasMoved = true;
      }
      if (!hasMoved) continue;
      const text = JSON.stringify({ format: FORMAT, proofs: Object.fromEntries(held) });
      await this.#store.put(entry[0], text, { atomic: true });
    }
  }
}

module.exports = { ProofStore };
