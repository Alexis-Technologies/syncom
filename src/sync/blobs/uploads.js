'use strict';

// The attachments a dialed node waits for the bytes of, on disk. A push names them — every `_attachments/<name>`
// register a page the host took sets — and the bytes follow it (src/sync/blobs/transfers.js `#upload`); what has not gone
// up yet is kept here per node, by digest (the record and the name that named it), each a key of its own in the
// `uploads` kv namespace:
//
//   uploads/<digest>.<node>     { "v": 1, "url": "<url>", "sid": "<sid>", "name": "<name>", "at": <n> }
//
// `<node>` 20 characters of the SHA-256 of the node's url — a key names one entry of one node — and `at` its place
// in the order noted. So a restart takes them up again at the next hello, where memory alone forgot them and the
// host kept a register naming bytes it would never get.
//
// NO BOUND, and a key an entry (the owner's decision of 2026-12-13). There was one file of them all and 1024 a node:
// past it the oldest was let go without a word — no event, no line, never noted again — so of 1500 attachments made
// offline 476 never reached the host, with `pending: 0`; and the file was written whole at every note and every
// settle, O(n²) bytes (53.6 MiB of writes for a thousand entries). A key is written ONCE, when its entry is noted,
// and removed ONCE, when the entry goes — uploaded, refused for good, its node removed: n entries are n small
// writes. The writes run one after another on the queue's own chain (a put and the removal of its key never
// cross), never awaited by a push, and one that fails is logged (`sync.uploads.failed`), never thrown. `waiting` —
// this node lacks the bytes — and `parked` are not stored: the blobs store and the link say them again at the
// first upload after an open. A namespace of its own, not a field of the node's registry entry
// (src/sync/registry.js): that one is rewritten at every page received, and a relay may hold thousands of these for
// long. Requires blobs/door.js and crypto/digest.js only.

const { isDigest } = require('../../blobs/door.js');
const { hashText } = require('../../crypto/digest.js');

const NAMESPACE = 'uploads';
const UPLOADS_VERSION = 1;
const DIGEST_LENGTH = 64;
const NODE_KEY = 20;
// The key of the entry a node waits for a digest by: lower case — a key is a file's name on a file system that
// folds case.
const keyOf = (url, digest) => `${digest}.${hashText(url).slice(0, NODE_KEY).toLowerCase()}`;
const byOrder = (a, b) => a.at - b.at;
// An entry as the queue keeps it in memory: one shape, whoever made it.
const entryOf = (sid, name) => ({
  sid,
  name,
  waiting: false,
  parked: false,
  pushed: false,
  landed: false,
  attempts: 0,
  retryAt: 0,
});

class UploadQueue {
  #kv;
  #logger;
  #frozen;
  // By node url: a Map digest → `{ sid, name, waiting, parked, pushed, landed, attempts, retryAt }`, in the order
  // noted. `parked`: the bytes cannot go over the peer's link as it is (too large for a message, and no stream) —
  // passed over until its next hello. `pushed`: the host answered the page that names the register, or a later push
  // whole — an entry is noted BEFORE its page is sent, and one whose page may not have reached the host is asked
  // for by no upload. `landed`: the bytes came since a pass last looked (`waiting` may be that pass's stale word).
  // `attempts`: the uploads of it that failed and may be tried again; `retryAt`: no sooner than then.
  #nodes = new Map();
  // The writes of the keys, one after another.
  #saving = Promise.resolve();
  // The place of the next entry in the order noted.
  #next = 1;

  /** `kv` the database's; `frozen()` says whether nothing may be written (a database that turned read-only). */
  constructor(kv, logger, frozen) {
    this.#kv = kv;
    this.#logger = logger;
    this.#frozen = frozen;
  }

  // The entry under `key` as `{ url, digest, sid, name, at }`, or null: a text that does not read, a row that is
  // none, one that lies under another's key — said (`sync.uploads.unreadable`) and left where it is.
  async #read(key) {
    let row = null;
    try {
      const text = await this.#kv.get(NAMESPACE, key);
      if (text !== null) row = JSON.parse(text);
    } catch (error) {
      this.#logger.warn({ event: 'sync.uploads.unreadable', key, err: error });
      return null;
    }
    if (row === null || typeof row !== 'object' || row.v !== UPLOADS_VERSION) return null;
    const { url, sid, name, at } = row;
    const digest = key.slice(0, DIGEST_LENGTH);
    const isRow = typeof url === 'string' && typeof sid === 'string' && typeof name === 'string';
    if (!isRow || !Number.isSafeInteger(at) || at < 1 || !isDigest(digest) || keyOf(url, digest) !== key) {
      this.#logger.warn({ event: 'sync.uploads.unreadable', key, err: null });
      return null;
    }
    return { url, digest, sid, name, at };
  }

  /**
   * What the namespace holds, read: the entries of every node `held(url)` still registers, in the order noted. An
   * entry of a node that is registered no more is removed.
   */
  async load(held) {
    let keys = [];
    try {
      keys = await this.#kv.list(NAMESPACE);
    } catch (error) {
      this.#logger.warn({ event: 'sync.uploads.unreadable', key: null, err: error });
      return;
    }
    const rows = [];
    for (let i = 0; i < keys.length; i++) {
      const row = await this.#read(keys[i]);
      if (row === null) continue;
      if (held(row.url)) rows.push(row);
      else this.#erase(keys[i]);
    }
    rows.sort(byOrder);
    for (let i = 0; i < rows.length; i++) {
      const { url, digest, sid, name, at } = rows[i];
      this.of(url).set(digest, entryOf(sid, name));
      if (at >= this.#next) this.#next = at + 1;
    }
  }

  /** The entries of the node `url` by digest — the Map itself, which an upload walks. */
  of(url) {
    let queue = this.#nodes.get(url);
    if (queue === undefined) this.#nodes.set(url, (queue = new Map()));
    return queue;
  }

  /**
   * An attachment a page for the node `url` names: kept until its bytes went up. Answers whether it is NEW — one
   * kept already is looked at again: the bytes it waited for may have come another way (a local put of the same
   * bytes).
   */
  note(url, digest, sid, name) {
    const queue = this.of(url);
    const kept = queue.get(digest);
    if (kept !== undefined) {
      kept.waiting = false;
      return false;
    }
    queue.set(digest, entryOf(sid, name));
    const text = JSON.stringify({ v: UPLOADS_VERSION, url, sid, name, at: this.#next++ });
    this.#chain(() => this.#kv.put(NAMESPACE, keyOf(url, digest), text, { atomic: true }));
    return true;
  }

  /** An entry gone: its bytes went up, or the host refused them for good. */
  settle(url, digest) {
    const queue = this.#nodes.get(url);
    if (queue === undefined || !queue.delete(digest)) return;
    this.#erase(keyOf(url, digest));
  }

  /** A node removed: nothing waits for it. */
  forget(url) {
    const queue = this.#nodes.get(url);
    if (queue === undefined) return;
    this.#nodes.delete(url);
    for (const digest of queue.keys()) this.#erase(keyOf(url, digest));
  }

  /** Bytes that landed here: no node's entry waits for them any more — a link that is down takes them up at its next push. */
  landed(digest) {
    for (const queue of this.#nodes.values()) {
      const entry = queue.get(digest);
      if (entry === undefined) continue;
      entry.waiting = false;
      entry.landed = true;
    }
  }

  /** How many entries wait, over every node: what the gauge of what is owed reads. */
  get size() {
    let total = 0;
    for (const queue of this.#nodes.values()) total += queue.size;
    return total;
  }

  #erase(key) {
    this.#chain(() => this.#kv.remove(NAMESPACE, key));
  }

  // One write of the namespace behind the one before it; a failure is said and the chain goes on.
  #chain(write) {
    if (this.#frozen()) return;
    this.#saving = this.#saving.then(write).catch((error) => {
      this.#logger.warn({ event: 'sync.uploads.failed', err: error });
    });
  }

  /** Resolves once every write asked for is done. */
  drain() {
    return this.#saving;
  }
}

module.exports = { UploadQueue };
