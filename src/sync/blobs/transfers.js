'use strict';

// The dialing side of a blob's bytes. src/sync/manager.js lends its peers and keeps the public doors as delegates;
// here is what they do. What this node owes its hosts goes UP: the registers a pushed page named are noted
// (`noteUploads`), kept on disk (./uploads.js) and uploaded on a chain of the peer's own, beside its pushes
// (`uploadSoon`: a probe, then the bytes — over the link's stream, as base64 where no stream goes, or to a URL the
// host signed, ./direct.js). What it lacks comes DOWN when it is read: `fetchBlob` into the store in pieces,
// `fetchBytes` whole, `blobLink` a URL for a reader. The `transfer` event says how far a blob is. The rules are
// the zone's (the CLAUDE.md beside this file).
// Requires direct.js, named.js, uploads.js, chunks.js, hooks.js, shape.js, symbols.js, errors.js, digest.js, pem.js,
// door.js, response.js, stream.js, bounds.js and pipe.js only.

const { directFailed, dialerDirect, urlOf, directGet, directPut } = require('./direct.js');
const { MAX_INLINE_BLOB, namedBlobs } = require('./named.js');
const { UploadQueue } = require('./uploads.js');
const { pump, drain, collect } = require('../chunks.js');
const { notify } = require('../../hooks.js');
const { isPlainObject } = require('../../shape.js');
const { DB } = require('../../symbols.js');
const { SyncomError, ArgumentError } = require('../../errors.js');
const { hashBytes } = require('../../crypto/digest.js');
const { fromBase64, toBase64 } = require('../../crypto/pem.js');
const { isDigest, MAX_BLOB_BYTES } = require('../../blobs/door.js');
const { isSeconds } = require('../../blobs/response.js');
const { hasStreams, letGo, streamed } = require('../../blobs/stream.js');
const { tooLarge: pastCap } = require('../../blobs/bounds.js');
const { keep } = require('../../blobs/pipe.js');

// What a host's refusal of an upload is, rather than a failure of the transport: the same bytes would be refused
// again (a digest that is none, bytes that are not it, a record that does not name them, past a limit, a hub that
// writes nothing more).
const FINAL_UPLOAD = new Set([400, 403, 404, 413]);
// How often a transfer of a blob's bytes is told (`transfer`): once this many bytes went since the last word.
const TRANSFER_STEP = 1024 * 1024;
// A hub that forwarded the register and whose writer has not landed it yet (`NOT_YET`): no refusal and no failure —
// asked again at the host's next lull.
const UPLOAD_NOT_YET = 425;
// The host does not find the bytes where this node said it put them (`NOT_UPLOADED`): no refusal of them — they go
// over the link.
const UPLOAD_NOT_THERE = 409;
// How long an upload that failed is left alone before it is tried again, doubling at every failure up to the most:
// what a push that failed waits (src/sync/manager.js RECOVER_BACKOFF). A stamp on the entry, never a timer.
const RETRY_BACKOFF = 1000;
const MAX_RETRY_BACKOFF = 60_000;
// How many uploads go to one peer at once: one at a time, in the order noted, a blob of half a gigabyte held every
// kilobyte behind it. A host that bounds what it carries for one peer below this says so (503 `BUSY`), and is sent
// one at a time from there on.
const UPLOADS_AT_ONCE = 3;
const HOST_BUSY = 503;
// How many blobs are asked of one peer at once (`syncom/blob` and the bytes that follow): the rest wait their turn,
// first come first served. A gallery that reads four hundred attachments made four hundred calls together, and past
// what a connection carries of streams (wrpc: 256) the transport's refusal read as "no peer holds it".
const FETCHES_AT_ONCE = 6;
// A peer that cannot serve NOW — the transport's or the host's rate (429), a host that carries as many as it may, is
// closing, or whose store failed (503): no word on the blob. How often one peer is asked again for one blob.
const WAIT = new Set([429, HOST_BUSY]);
// A host that carries as many blobs at once as it may, told from one whose store failed or that is closing: all 503,
// and what crosses the wire of a refusal beside its code is its `details` (`coded`, src/host/rules.js).
const isFullHost = (error) => error?.code === HOST_BUSY && error.details?.check === 'BUSY';
const MAX_ASKS = 4;
// The longest an upload's call may last (12 days): half of what a timer takes, 2^31 − 1 ms. Not the whole of it: a
// link keeps a call's deadline on a timer of its own and may round it up (wrpc: by a thirty-second), and a timer
// past 2^31 − 1 is one of 1 ms — it fired every millisecond for as long as an upload lasted.
const MAX_CALL = 2 ** 30;
// A peer that says the blob is not there, or not served to this node: no failure of the fetch, and nothing to say.
const ABSENT = new Set([403, 404]);

// Why a peer that was asked for a blob did not serve it, in a word: `busy` — it said to wait; `absent` — it said
// the blob is not there (or it was gone before its turn came); `mismatch` — its bytes were not the digest's;
// `large` — it named a size past what this node takes; `failed` — anything else: a stream that broke on its way, a
// link's failure, an answer that is none.
const outcomeOf = (cause, isBusy) => {
  if (isBusy) return 'busy';
  if (cause === null || ABSENT.has(cause.code)) return 'absent';
  if (cause.code === 'ALX_ERR_BLOB_MISMATCH') return 'mismatch';
  return cause.code === 'ALX_ERR_BLOB_TOO_LARGE' ? 'large' : 'failed';
};
const bySize = (a, b) => a.size - b.size;

// `work(item)` over `items` in their order, as many at once as `slots()` says — asked again before every item, so
// a bound that is cut while the pool runs ends the runners past it once the item each holds is done. `work` never
// rejects, and may add to `items`.
const pooled = async (items, slots, work) => {
  let next = 0;
  let live = 0;
  const run = async () => {
    live++;
    while (next < items.length && live <= slots()) await work(items[next++]);
    live--;
  };
  const runners = [];
  const count = Math.min(slots(), items.length);
  for (let i = 0; i < count; i++) runners.push(run());
  await Promise.all(runners);
};

// What a probe says of a blob beside its name: its size where this node's store told one without the bytes — a host
// refuses by it (413) before a byte crosses, and signs a URL for exactly it — and nothing more where it did not.
const probeOf = (args, size, shouldAskUrl) => {
  if (size === null) return args;
  return shouldAskUrl ? { ...args, size, direct: true } : { ...args, size };
};

// A blob that goes over this link in no way: past what one message carries (MAX_INLINE_BLOB — as base64 it was the
// whole blob in this node's memory several times over, and past 512 MiB no string at all), on a link with no stream
// and no URL to send it to.
const needsStream = (size) =>
  new SyncomError(`A blob of ${size} bytes goes up over a binary stream alone, and this link carries none`, {
    code: 'ALX_ERR_STREAMS_UNSUPPORTED',
    reason: 'NEEDS_STREAM',
    size,
    max: MAX_INLINE_BLOB,
  });

class BlobTransfers {
  #storage;
  #otel;
  // The manager's own, lent: its peers by url, the emitter the `transfer` event leaves through, and how a peer's
  // failure and a waiter's turn are told (`fail(peer, error)`, `settle()`).
  #peers;
  #emitter;
  #manager;
  // The attachments each node waits for the bytes of, on disk too (./uploads.js): a restart takes them up.
  #uploads;
  // The blobs being fetched into this node's store, by digest: whoever asks for one meanwhile waits for it.
  #fetching = new Map();
  // The transfers under way (`#begin`).
  #flying = new Set();
  // By peer: the turns of its asks for a blob (`#askPeer`).
  #turns = new WeakMap();
  // `sync.direct` (./direct.js): whether this node asks a host for a URL in place of the bytes; null: never.
  #direct = null;

  constructor({ storage, otel, peers, emitter, direct, fail, settle, ending, keeping }) {
    this.#storage = storage;
    this.#otel = otel;
    this.#peers = peers;
    this.#emitter = emitter;
    // `ending()`: the signal that ends what this node transfers now — the manager's, aborted as it stops. A request
    // to a URL goes over no link and a stream is kept by a store that knows no link, so closing the links ended
    // neither: a fetch went on into a database that had closed.
    // `keeping`: the write sessions open for a blob crossing a link (`{ open }`, the manager's gauge).
    this.#manager = { fail, settle, ending, keeping };
    this.#direct = dialerDirect(direct);
    this.#uploads = new UploadQueue(storage[DB].kv, storage.logger, () => storage.readOnly);
  }

  /** The queue read from the disk: the entries of the nodes `isKnown(url)` still names. */
  load(isKnown) {
    return this.#uploads.load(isKnown);
  }

  /** What the node `url` waits for, forgotten with it. */
  forget(url) {
    this.#uploads.forget(url);
  }

  /** Resolves once what the queue has to save is saved. */
  drain() {
    return this.#uploads.drain();
  }

  /** The entries of the node `url` by digest — the Map itself, which a peer of it walks. */
  of(url) {
    return this.#uploads.of(url);
  }

  /**
   * A peer greeted anew: what it waits for and this node lacked is asked of the store again at its next pass. The
   * bytes may have come by a way that told nobody (`blobLanded` is one word, and a word is lost with a link).
   */
  recheck(peer) {
    for (const entry of peer.uploads.values()) {
      entry.waiting = false;
      // The link is another now, and may carry what the last one did not.
      entry.parked = false;
      // And what failed over the last one is tried at once: its backoff was that link's.
      entry.attempts = 0;
      entry.retryAt = 0;
    }
    peer.owed = 0;
    peer.owedAt = 0;
    // And what the last host carried for this node at once is asked of this one anew.
    peer.slots = UPLOADS_AT_ONCE;
    const turns = this.#turns.get(peer);
    if (turns !== undefined) turns.most = FETCHES_AT_ONCE;
  }

  /**
   * A sign of life on the peer's link — a page of its feed, an op to relay to it: what failed to go up and has waited
   * its time is tried again. No timer of this node's: the link's own life is what paces a retry. `now`: whatever
   * waited or not (`sync()`).
   */
  resume(peer, now = false) {
    if (peer.owedAt === 0 || (!now && Date.now() < peer.owedAt)) return;
    if (now) {
      for (const entry of peer.uploads.values()) entry.retryAt = 0;
    }
    this.uploadSoon(peer);
  }

  /** What the peer's queue holds, for `peers()`: every entry, those whose bytes this node lacks, those that failed. */
  counts(peer) {
    let waiting = 0;
    let failed = 0;
    for (const entry of peer.uploads.values()) {
      if (entry.waiting) waiting++;
      if (entry.attempts > 0) failed++;
    }
    return { queued: peer.uploads.size, waiting, failed };
  }

  /** The attachments whose bytes a dialed host still waits for, over every node: the gauge's. */
  get pending() {
    return this.#uploads.size;
  }

  #fail(peer, error) {
    this.#manager.fail(peer, error);
  }

  /** The fetches under way, each as its promise: what a stop waits for, within its time. */
  fetches() {
    return [...this.#fetching.values()];
  }

  #settle() {
    this.#manager.settle();
  }

  // The attachments a page names — every register an op of it sets — kept for #upload by digest (the record and
  // name of the first op naming it), as many as there are, and saved (./uploads.js: a key an entry): noted here, an
  // entry outlives the process. Noted BEFORE the page is sent, and answered with what is new of it (`{ key, digest,
  // sid, name }` each, `key` the op's) for `pushed` to settle against the host's answer. Noted from the answer, an
  // entry was lost with the answer: the host took the page, the link went before its word came back, the hello after
  // found the host's vector covering the ops — nothing pushed again, nothing noted, the bytes never sent and the
  // dialer in sync. A withheld op names nothing. A page a hub forwarded is noted like any other: the hub takes the
  // bytes once its writer landed the page ("not yet" until then, #upload), or says for good that it takes none.
  noteUploads(peer, page) {
    const noted = [];
    if (peer.closed || this.#storage[DB]?.blobs === undefined) return noted;
    const { url } = peer.node;
    const named = [];
    // The digests this page is the first to name: every op of it that names one is told to `pushed`.
    let fresh = null;
    for (let i = 0; i < page.length; i++) {
      const op = page[i];
      if (!isPlainObject(op.data) || typeof op.sid !== 'string') continue;
      named.length = 0;
      namedBlobs(op.data, named);
      for (let j = 0; j < named.length; j++) {
        const name = named[j][0];
        const digest = named[j][1];
        if (this.#uploads.note(url, digest, op.sid, name)) (fresh ??= new Set()).add(digest);
        if (fresh === null || !fresh.has(digest)) continue;
        const key = `${op.origin}@${op.scope ?? ''}:${op.seq}`;
        noted.push({ key, digest, sid: op.sid, name });
      }
    }
    return noted;
  }

  /** Resolves once what `noteUploads` noted is on disk: awaited by the push of the page that named it, by no other. */
  noted() {
    return this.#uploads.drain();
  }

  // The host's answer to the page `noteUploads` noted for. A register of an op the host refused names nothing the
  // host holds: its entry goes — unless another op of the page names the digest too and was taken, whose record and
  // name the entry then stands for. What is left the host holds the register of (`pushed`) — not where the answer
  // says gaps: ops the host did not take in order, which a later push carries.
  pushed(peer, noted, answer) {
    if (noted.length === 0) return;
    const { url } = peer.node;
    let refused = null;
    if (Array.isArray(answer?.refused)) {
      refused = new Set();
      for (let i = 0; i < answer.refused.length; i++) {
        const { origin, scope, seq } = answer.refused[i];
        refused.add(`${origin}@${scope ?? ''}:${seq}`);
      }
    }
    // By digest: the first naming of it the host took, or null where it took none.
    const taken = new Map();
    for (let i = 0; i < noted.length; i++) {
      const naming = noted[i];
      const isRefused = refused !== null && refused.has(naming.key);
      if (!taken.has(naming.digest) || (taken.get(naming.digest) === null && !isRefused)) {
        taken.set(naming.digest, isRefused ? null : naming);
      }
    }
    const queue = this.#uploads.of(url);
    const isWhole = !(answer?.gaps > 0);
    for (const pair of taken) {
      const digest = pair[0];
      const naming = pair[1];
      let entry = queue.get(digest);
      if (entry === undefined) continue;
      if (naming === null || entry.sid !== naming.sid || entry.name !== naming.name) {
        this.#uploads.settle(url, digest);
        if (naming === null) continue;
        this.#uploads.note(url, digest, naming.sid, naming.name);
        entry = queue.get(digest);
      }
      if (isWhole) entry.pushed = true;
    }
  }

  // Every page of a push was answered, and none with a gap: the host holds every op this node had for it, so the
  // register of every entry noted before — by a push whose answer was lost, by a process that ended before its
  // pages were answered — is the host's now, or will never be.
  confirm(peer) {
    for (const entry of peer.uploads.values()) entry.pushed = true;
  }

  // The bytes this node holds of the attachments the peer waits for, uploaded (`syncom/blobPut`): a probe first, so
  // bytes the host holds never cross, then the bytes — as a stream of the link's where the host reads one (#streamUp),
  // as base64 in the call where no stream goes. Bytes this node lacks (a relay that never read them) wait — asked after
  // no push again — until they land here (blobLanded says so on the entry). A refusal is final and a failure is OWED,
  // tried again in its time; both are reported (`ALX_ERR_BLOB_UPLOAD_FAILED`), never thrown — the push stands. An
  // entry goes from the node's queue, and from the disk, once its bytes went up or were refused for good — never asked
  // again, a restart later neither. "Not yet" (425: a hub that forwarded the register, its writer still to land it) is
  // neither: the entry stays, nothing is reported, and the host's next lull asks again (`peer.deferred`, #receive) —
  // the host's word, FORWARD_TTL long at most, then its answer is the bytes taken or a refusal. Runs on the peer's
  // own chain for bytes (uploadSoon).
  //
  // A FEW AT ONCE, THE SMALLER FIRST. What may go is asked its size of this node's store, then sent
  // `UPLOADS_AT_ONCE` at a time in the order of the sizes (the order noted among equals, and where the store tells
  // none): one at a time in the order noted, a kilobyte landed only once the half gigabyte before it had, and every
  // attachment cost its two round trips alone on the link. A host that carries fewer for one peer (503 `BUSY`) is no
  // failure the first time: the entry goes back in the line and the peer is sent one at a time until it is greeted
  // anew (`peer.slots`).
  async #upload(peer) {
    const { uploads } = peer;
    const store = this.#storage[DB]?.blobs;
    peer.deferred = false;
    // What stays owed after this pass — failed, and to be tried again — and the soonest any of it may be.
    const left = { owed: 0, owedAt: 0 };
    const line = [];
    if (store !== undefined) {
      const now = Date.now();
      for (const pair of uploads) {
        const entry = pair[1];
        // Bytes that landed since a pass last looked are looked at whatever the flag says: a pass that asked the
        // store before they came set it since. Told once that it cannot go over this link, an entry waits for the
        // next hello; one whose page may not have reached the host yet is asked for by nobody — the host would say
        // for good that nothing names it.
        if ((entry.waiting && !entry.landed) || entry.parked || !entry.pushed) continue;
        // Failed, and not its time yet: every push ends in a pass, and a blob that fails went up whole at each of
        // them — thirty small writes were thirty sessions of four mebibytes on the host.
        if (entry.retryAt > now) this.#owes(left, entry);
        else line.push({ digest: pair[0], entry, size: 0, error: null });
      }
      const isLive = () => !peer.closed && peer.connected && peer.link !== null;
      const slots = () => (isLive() ? peer.slots : 0);
      // The sizes first: what the store says of each, and whether this node holds the bytes at all.
      await pooled(line, slots, (item) => this.#sized(store, item));
      line.sort(bySize);
      await pooled(line, slots, (item) => this.#sent(peer, store, item, line, left));
    }
    // A pass cut short (the link went) counts what it did not reach at the next hello's.
    peer.owed = left.owed;
    peer.owedAt = left.owedAt;
  }

  #owes(left, entry) {
    left.owed++;
    if (left.owedAt === 0 || entry.retryAt < left.owedAt) left.owedAt = entry.retryAt;
  }

  // The size of an entry's bytes as this node's store tells it — none where a size is a whole read (a store that
  // keeps a blob whole: it says only that it holds the blob) — and whether the bytes are here at all. A store that
  // fails is the entry's failure, told where it is sent.
  async #sized(store, item) {
    const { digest, entry } = item;
    entry.landed = false;
    try {
      if (hasStreams(store)) {
        const size = await streamed(store).size(digest);
        entry.waiting = size === null;
        item.size = size ?? 0;
      } else entry.waiting = !(await store.has(digest));
    } catch (error) {
      item.error = error;
    }
  }

  // One entry of the line sent, and what became of it settled: gone, waiting, owed or refused.
  async #sent(peer, store, item, line, left) {
    const { digest, entry } = item;
    // This node lacks the bytes: the entry waits for them.
    if (item.error === null && entry.waiting) return;
    const { url } = peer.node;
    const { sid, name } = entry;
    // How many went to the peer at once when this one set out.
    const atOnce = peer.slots;
    try {
      if (item.error !== null) throw item.error;
      const started = Date.now();
      const sent = await this.#uploadOne(peer, store, digest, entry, hasStreams(store) ? item.size : null);
      if (sent === null) return;
      this.#uploads.settle(url, digest);
      if (sent > 0) this.#otel.recordBlob('uploaded', 'ok', sent, Date.now() - started);
    } catch (error) {
      if (error?.code === UPLOAD_NOT_YET) {
        peer.deferred = true;
        return;
      }
      // The peer was let go of under the upload (a stop, a node removed): no failure of the bytes, which wait on
      // disk for its next hello.
      if (peer.closed) return;
      // The host carries fewer for one peer than this node sent it at once: one at a time from here on, and this
      // one again behind the rest — no failure, the bound was this node's to find. (Sent alone and still told to
      // wait, the host is busy with others: owed, like any failure.)
      if (isFullHost(error) && atOnce > 1) {
        peer.slots = 1;
        line.push({ digest, entry, size: item.size, error: null });
        return;
      }
      const isFinal = FINAL_UPLOAD.has(error?.code);
      entry.attempts++;
      if (isFinal) this.#uploads.settle(url, digest);
      else if (error?.code === 'ALX_ERR_STREAMS_UNSUPPORTED') entry.parked = true;
      else {
        // Jittered (±25 %), as a push that failed is: nodes that failed together try apart.
        const wait = Math.min(RETRY_BACKOFF * 2 ** (entry.attempts - 1), MAX_RETRY_BACKOFF);
        entry.retryAt = Date.now() + wait * (0.75 + Math.random() / 2);
        this.#owes(left, entry);
      }
      this.#otel.recordBlob('uploaded', isFinal ? 'refused' : 'failed', 0);
      const message = `${peer.node.url} did not take the bytes of ${sid}/${name}`;
      const fields = { digest, sid, attachment: name, cause: error, retry: !isFinal, attempt: entry.attempts };
      this.#fail(peer, new SyncomError(message, { code: 'ALX_ERR_BLOB_UPLOAD_FAILED', ...fields }));
    }
  }

  // One attachment's bytes to the peer. The PROBE first, and it opens no reading: it says the blob's `size` where the
  // store told one without the bytes (a keyspace that streams: `#sized`) and nothing of it where a size is a whole
  // read (a store that keeps a blob whole) — a reading is a connection held over a bucket and the blob in memory
  // over a whole store, and most probes are answered `have: true`. The reading is opened only once the host said it
  // lacks the bytes, and let go of on every way out. Answers the bytes sent — 0 where the host held them — or null
  // where this node lacks them.
  async #uploadOne(peer, store, digest, entry, size) {
    const { sid, name } = entry;
    const view = streamed(store);
    const canTellSize = size !== null;
    const args = { digest, sid, name };
    // A URL to send the bytes to is asked for where this node asks for them and the peer's last one did not fail.
    const shouldAskUrl = this.#direct !== null && this.#direct.put && peer.direct;
    let probe = await peer.link.call('syncom/blobPut', probeOf(args, size, shouldAskUrl));
    if (probe?.have === true) return 0;
    // Too large for a message, and neither a stream nor a URL to send it by: said before a byte of it is read.
    const hasStream = probe?.stream === true && typeof peer.link.createStream === 'function';
    if (size !== null && size > MAX_INLINE_BLOB && !hasStream && !probe?.put) throw needsStream(size);
    const reading = await view.read(digest);
    // Gone since the probe: sent by nobody, and waited for like any blob this node lacks.
    if (reading === null) {
      entry.waiting = true;
      return null;
    }
    try {
      // A store that keeps a blob whole told its size only now: a URL is asked for with it.
      if (shouldAskUrl && !canTellSize) {
        probe = await peer.link.call('syncom/blobPut', probeOf(args, reading.size, true));
        if (probe?.have === true) return 0;
      }
      const told = { direction: 'upload', url: peer.node.url, digest, sid, attachment: name };
      // A URL the host answered unasked is none this node takes.
      await this.#sendBytes(peer, args, shouldAskUrl ? probe : { ...probe, put: undefined }, reading, told);
      return reading.size;
    } finally {
      await letGo(reading.chunks);
    }
  }

  // A blob's bytes to a host that lacks them: by the URL it signed, where it answered one (`probe.put`); over the
  // link otherwise, and where the URL did not take them — read from the store anew then, what the URL's request
  // read of the first reading being spent and the rest of it let go of (a blob gone from the store meanwhile is
  // sent by nobody).
  async #sendBytes(peer, args, probe, reading, told) {
    const went = probe?.put ? await this.#putDirect(peer, args, probe.put, reading, told) : false;
    if (went === true) return;
    if (went === false) {
      await this.#sendUp(peer, args, probe, reading, { ...told, via: 'link' });
      return;
    }
    await letGo(reading.chunks);
    const again = await streamed(this.#storage[DB].blobs).read(args.digest);
    if (again === null) return;
    try {
      await this.#sendUp(peer, args, probe, again, { ...told, via: 'link' });
    } finally {
      await letGo(again.chunks);
    }
  }

  // A blob over the link: as a stream of the link's where the host reads one (#streamUp), as base64 in the call
  // where no stream goes.
  async #sendUp(peer, args, probe, reading, told) {
    const { size } = reading;
    const canStream = probe?.stream === true && typeof peer.link.createStream === 'function';
    // One message of the whole, in memory as bytes and again as text: within what one message should be.
    if (!canStream && size > MAX_INLINE_BLOB) throw needsStream(size);
    const flying = this.#begin(told, size);
    try {
      if (canStream) await this.#streamUp(peer.link, args, { size, chunks: this.#counted(reading.chunks, flying) });
      else {
        const bytes = await collect(reading.chunks, size);
        await peer.link.call('syncom/blobPut', { ...args, base64: toBase64(bytes) });
        flying.moved(size);
      }
    } catch (error) {
      flying.end(error);
      throw error;
    }
    flying.end();
  }

  // A blob sent to the URL the host signed (./direct.js), and the host then told that it is there (`done`) —
  // which it checks against what its store holds, and answers. True: it went, and the host has it. False: this
  // platform has no body for a blob that size, and not a chunk of the reading was read. Null: the URL did not take
  // the bytes, or the host does not find them there (409) — said, and no URL is asked of this peer until its next
  // hello. What the host REFUSES of them is the upload's refusal, thrown like any other.
  async #putDirect(peer, args, put, reading, told) {
    const { size } = reading;
    // Begun when the request is made (`sent(0)`): a platform with no body for the blob made none, and tells nothing.
    let flying = null;
    // How far it is, is the request's to say — the bytes it TOOK, never the chunks the body was handed (laid
    // together first, a browser's Blob had told the whole upload done before a byte left).
    const sent = (bytes) => {
      flying ??= this.#begin({ ...told, via: 'direct' }, size);
      flying.moved(bytes);
    };
    try {
      if (!(await directPut(this.#direct, put, reading, sent, this.#manager.ending()))) return false;
      await peer.link.call('syncom/blobPut', { ...args, size, done: true });
      flying?.end();
      return true;
    } catch (error) {
      const isUrls = error?.code === 'ALX_ERR_DIRECT_FAILED';
      // What a URL's request threw may name the URL, which is signed: a listener is handed the failure without it.
      flying?.end(isUrls ? directFailed(error.reason) : error);
      if (!isUrls && error?.code !== UPLOAD_NOT_THERE) throw error;
      this.#noDirect(peer, args.digest, error, 'upload');
      return null;
    }
  }

  // The bytes a peer waits for, sent on a chain of their own — one pass at a time a peer, beside its pushes and
  // never on their chain: an upload of a gigabyte holds none of this node's ops back, and a push that follows
  // names more bytes for the next pass. ONE pass waits at most: it walks the queue as it stands when it starts, so
  // whatever is noted until then is its own — a pass a push queued thirty of them behind a blob that failed.
  // `uploading` says a pass runs or waits; the waiters are told when one ends.
  uploadSoon(peer) {
    if (peer.passQueued) return;
    peer.passQueued = true;
    peer.uploading++;
    peer.sending = peer.sending
      .then(() => {
        peer.passQueued = false;
        return this.#upload(peer);
      })
      .catch((error) => this.#fail(peer, error))
      .finally(() => {
        peer.uploading--;
        this.#settle();
      });
  }

  // A transfer of a blob's bytes under way: in the list `transfers()` answers from here to its end, and told to
  // whoever listens (`transfer`) — its `start`, how far it is (`progress`: once a TRANSFER_STEP at most), and its
  // `end` or its failure (`failed`, with the `error`), once. Ticks alone told a listener neither that a transfer had
  // begun nor that it was over: one that broke stood at its last step for good.
  #begin(told, size) {
    const transfer = { ...told, bytes: 0, size };
    this.#flying.add(transfer);
    const tell = (phase, error) => {
      if (this.#emitter.listenerCount('transfer') === 0) return;
      const event = { ...transfer, phase };
      if (error !== undefined) event.error = error;
      notify(this.#emitter, this.#storage.logger, 'transfer', event);
    };
    tell('start');
    // The transfer as a span, from here to its end: its size and how the bytes go, then how it ended.
    let endSpan = null;
    const otel = this.#otel;
    if (otel.enabled) {
      const attributes = { 'syncom.blob.size': size, 'syncom.via': told.via };
      const spanned = (handle) =>
        new Promise((resolve) => {
          endSpan = (error) => {
            if (error !== null) otel.recordError(handle, error);
            otel.endSpan(handle, { 'syncom.result': error === null ? 'ok' : 'failed' });
            resolve();
          };
        });
      void otel.withSpan(`syncom.blob.${told.direction}`, attributes, spanned);
    }
    let last = 0;
    return {
      moved: (bytes) => {
        transfer.bytes = bytes;
        if (bytes - last < TRANSFER_STEP) return;
        last = bytes;
        tell('progress');
      },
      end: (error = null) => {
        if (!this.#flying.delete(transfer)) return;
        endSpan?.(error);
        if (error !== null) return void tell('failed', error);
        // It went whole: a reader that had all it wanted never asked for the chunk after the last.
        transfer.bytes = size;
        tell('end');
      },
    };
  }

  /** The transfers of a blob's bytes under way: `[{ direction, url, digest, sid, attachment, via, bytes, size }]`. */
  transfers() {
    const list = [];
    for (const transfer of this.#flying) list.push({ ...transfer });
    return list;
  }

  // The chunks of a transfer as they go by, counted: a chunk when the next is asked for — so when the link took it,
  // or the store.
  #counted(chunks, flying) {
    return (async function* counted() {
      let bytes = 0;
      for await (const chunk of chunks) {
        yield chunk;
        bytes += chunk.length;
        flying.moved(bytes);
      }
    })();
  }

  // A blob as bytes: the stream announced, the call that names it sent at once — the host reads the pieces as they
  // land and answers when it has them all — and the bytes pumped from the store into the stream, a chunk read only
  // when the link took the one before (`pump`, src/sync/chunks.js): this node holds a part of the blob, never the
  // blob. A host that answers before the last piece (a refusal, the bytes landed there another way) lets go of the
  // stream, and the transport stops the writer: the rest is neither read nor sent. A link that went with bytes on
  // their way fails the call (503). A read that fails under the pump is this node's failure, not the host's word:
  // the stream is let go of and the read's error is what is thrown — whatever the host makes of a stream cut short.
  // The call is answered once the last byte is kept, so it lasts as long as the bytes take: no clock of the link's
  // bounds it (wrpc's `callTimeout` is 7 s, and an upload that took longer failed with 408 and went up again whole,
  // for good), `MAX_CALL` does. The stream bounds it instead: wrpc ends one that stands still, and the
  // host answers that it stalled; past the last byte the answer is the host's store committing, bounded by its own.
  async #streamUp(link, args, reading) {
    const stream = link.createStream('syncom/blobPut', reading.size);
    const taking = link.call(
      'syncom/blobPut',
      { ...args, stream: stream.id, size: reading.size },
      { timeout: MAX_CALL },
    );
    // Awaited once the bytes went: a refusal that comes first is no unhandled rejection meanwhile.
    taking.catch(() => {});
    try {
      await pump(stream, reading.chunks);
    } catch (error) {
      stream.terminate?.();
      await taking.catch(() => {});
      throw error;
    }
    await taking;
  }

  // Bytes that landed here — a peer's upload, a fetch — go on to every peer that waits for them, on the chain its
  // bytes go up on; a node whose link is down, or that is not dialed now, waits for them no more and takes them up
  // at its next push.
  blobLanded(digest) {
    this.#uploads.landed(digest);
    for (const peer of this.#peers.values()) {
      if (peer.closed || !peer.connected || !peer.uploads.has(digest)) continue;
      this.uploadSoon(peer);
    }
  }

  // The turns of a peer: how many blobs are asked of it now, how many may be, and who waits (first come, first
  // served).
  #turnsOf(peer) {
    let turns = this.#turns.get(peer);
    if (turns === undefined) this.#turns.set(peer, (turns = { open: 0, most: FETCHES_AT_ONCE, queue: [] }));
    return turns;
  }

  // A turn given back: handed to whoever waits first, unless the peer carries fewer now than are in flight.
  #passOn(turns) {
    if (turns.queue.length > 0 && turns.open <= turns.most) turns.queue.shift()();
    else turns.open--;
  }

  // One peer asked for a blob, in its turn. `{ done }` is the fetch's answer; `{ next, isBusy }` why this peer's was
  // none — `isBusy` where it said WAIT, which is no word on the blob. A URL that did not give the bytes is this peer
  // asked once more, for the bytes themselves. Told it is FULL (429, 503 `BUSY`) while other asks of this node's are in
  // flight to it, the peer carries fewer at once than it was sent: one fewer from here on (until its next hello), and
  // this one asked again in its turn — MAX_ASKS times at most; told so when asked alone, it is the next peer's turn.
  async #askPeer(peer, args, digest, take) {
    const turns = this.#turnsOf(peer);
    let isDirect = this.#direct !== null && this.#direct.get && peer.direct;
    for (let asks = 1; ; asks++) {
      if (turns.open < turns.most) turns.open++;
      else await new Promise((resolve) => void turns.queue.push(resolve));
      let cause = null;
      let inFlight = 0;
      try {
        if (!peer.connected || peer.link === null) return { next: null, isBusy: false };
        let answer = null;
        let isAnswered = true;
        try {
          answer = await peer.link.call('syncom/blob', isDirect ? { ...args, direct: true } : args);
        } catch (error) {
          cause = error;
          isAnswered = false;
        }
        if (isAnswered) {
          const taken = await take(peer, answer, isDirect);
          if (taken.done !== undefined) return taken;
          cause = taken.next;
        }
        inFlight = turns.open;
      } finally {
        this.#passOn(turns);
      }
      if (isDirect && cause?.code === 'ALX_ERR_DIRECT_FAILED') {
        isDirect = false;
        this.#noDirect(peer, digest, cause, 'download');
        continue;
      }
      const isBusy = WAIT.has(cause?.code);
      // Only a peer that is FULL is asked again: one that is closing, or whose store failed, gains nothing by it.
      const isFull = isBusy && (cause.code !== HOST_BUSY || isFullHost(cause));
      if (!isFull || inFlight === 1 || asks >= MAX_ASKS) return { next: cause, isBusy };
      turns.most = Math.max(1, Math.min(turns.most, inFlight - 1));
    }
  }

  // Every connected peer asked in turn for a blob (`syncom/blob`), until `take(peer, answer)` made something of an
  // answer: `{ done }` is the fetch's own answer, `{ next }` why this peer's was no good — the next one is asked. A
  // peer that does not answer (404: not there; 403: not served; 413: no stream on this link for a blob that needs
  // one; a transport's failure) is passed the same way — and so is one that names a size past what this node takes
  // (`{ next }` with `ALX_ERR_BLOB_TOO_LARGE`: its word ended the fetch for every peer once, an honest one behind it
  // never asked), which is what the fetch throws where nobody served the blob. What `take` THROWS ends the fetch:
  // this node's own trouble, which no other peer mends. None: `ALX_ERR_BLOB_NOT_FOUND` (`digest`, `asked`, `cause`
  // the last reason, `busy` how many of them said to WAIT — 429, 503: no word on the blob — and `failed` how many
  // failed on the way: counted `failed` or `busy`, never `missing`, which is a blob every peer said it lacks. A
  // stream that broke and a host's 5xx were a peer passed without a word, and the fetch "no peer holds it").
  async #askForBlob(label, digest, { sid, name }, take) {
    if (!isDigest(digest)) throw new ArgumentError(`${label}() takes a digest: SHA-256 as hex`);
    const isNamed = typeof sid === 'string' && typeof name === 'string';
    if ((sid !== undefined || name !== undefined) && !isNamed) {
      throw new ArgumentError(`${label}(digest, { sid, name }): the record sid and the attachment name are strings`);
    }
    // Named, a host serves the digest to a peer whose scopes hold the record naming it (allow.blob 'named', the
    // default); by digest alone only a host with allow.blob 'any' answers.
    const args = isNamed ? { digest, sid, name } : { digest };
    let asked = 0;
    let busy = 0;
    let failed = 0;
    let cause = null;
    // The first peer that said the blob is larger than this node takes: what the fetch says where none served it.
    let tooLarge = null;
    // The signal of THIS run: a stop aborts it and makes another for the next.
    const ending = this.#manager.ending();
    for (const peer of this.#peers.values()) {
      if (ending.aborted) break;
      if (!peer.connected || peer.link === null) continue;
      asked++;
      const taken = await this.#askPeer(peer, args, digest, take);
      if (taken.done !== undefined) return taken.done;
      cause = taken.next;
      const outcome = this.#passed(peer, digest, cause, taken.isBusy === true);
      if (outcome === 'busy') busy++;
      else if (outcome !== 'absent') failed++;
      if (outcome === 'large') tooLarge ??= cause;
    }
    // The node stopped under the fetch: its reason is the fetch's — no peer lacked the blob.
    if (ending.aborted) throw ending.reason;
    // A size is a peer's word: one that named more than this node takes was passed like any other that did not serve
    // the blob, and its word stands only where nobody served it.
    if (tooLarge !== null) throw tooLarge;
    let result = 'missing';
    if (failed > 0) result = 'failed';
    else if (busy > 0) result = 'busy';
    this.#otel.recordBlob('fetched', result, 0);
    const fields = { digest, asked, busy, failed, cause };
    if (isNamed) {
      fields.sid = sid;
      fields.attachment = name;
    }
    const message =
      result === 'missing'
        ? `No connected peer holds blob ${digest} (${asked} asked)`
        : `No connected peer served blob ${digest} now (${asked} asked, ${busy} said to wait, ${failed} failed)`;
    throw new SyncomError(message, { code: 'ALX_ERR_BLOB_NOT_FOUND', ...fields });
  }

  // A peer that was asked and did not serve the blob: said (`sync.blob.fetch.failed`), unless it said the blob is
  // not there — no failure — or its bytes were wrong, which `sync.blob.mismatch` said. Answers the outcome.
  #passed(peer, digest, cause, isBusy) {
    const outcome = outcomeOf(cause, isBusy);
    if (outcome !== 'absent' && outcome !== 'mismatch') {
      const { url } = peer.node;
      this.#storage.logger.warn({
        event: 'sync.blob.fetch.failed',
        url,
        node: peer.ref.node,
        digest,
        outcome,
        err: cause,
      });
    }
    return outcome;
  }

  // A URL this peer answered that did not give or take the bytes: said, and no URL asked of it until its next hello
  // (`peers()[i].direct` says so meanwhile). The record names the failure by its `reason` — `'absent'` where the URL
  // took the bytes and the host does not find them there (409) — and of what the platform's `fetch` threw only the
  // error's NAME and CODE: its message is the platform's, or an application's own `fetch`'s, and names the URL it
  // could not reach — a signed URL, in a log line, for as long as its signature is good.
  #noDirect(peer, digest, error, direction) {
    peer.direct = false;
    const isAbsent = error.code === UPLOAD_NOT_THERE;
    const { cause } = error;
    this.#storage.logger.warn({
      event: 'sync.direct.failed',
      url: peer.node.url,
      digest,
      direction,
      reason: isAbsent ? 'absent' : error.reason,
      statusCode: error.statusCode,
      cause: cause === undefined || cause === null ? null : { name: cause.name, code: cause.code },
    });
  }

  /** Whether URLs are asked of the peer now: this node asks for them, and the peer's last one did not fail. */
  asksDirect(peer) {
    return this.#direct !== null && peer.direct;
  }

  // A peer's answer that was bytes, and not the digest's: said, counted, and the next peer asked. Where they came
  // by a URL (`isByUrl`) it is the URL that failed, like one that answered nothing: the same peer is asked once
  // more, for the bytes themselves — what it sees next must not tell it whether its URL answered (a host that
  // answers the address of something inside this node's network learned so from a retry that came, or did not).
  #mismatched(peer, digest, isByUrl, flying) {
    this.#storage.logger.warn({ event: 'sync.blob.mismatch', url: peer.node.url, node: peer.ref.node, digest });
    this.#otel.recordBlob('fetched', 'mismatch', 0);
    const message = `What ${peer.node.url} answered for blob ${digest} is not its bytes`;
    const wrong = new SyncomError(message, { code: 'ALX_ERR_BLOB_MISMATCH', digest });
    flying.end(wrong);
    return { next: isByUrl ? directFailed('mismatch') : wrong };
  }

  // What a download from `peer` is told as: of which blob, for which record and name, how its bytes come.
  #download(peer, digest, named, source) {
    return {
      direction: 'download',
      url: peer.node.url,
      digest,
      sid: named.sid ?? null,
      attachment: named.name ?? null,
      via: source.via,
    };
  }

  /**
   * A blob fetched from the peers this node dials INTO its blobs store, by digest (`syncom/blob`), and held whole by
   * neither end: the first connected peer that holds it answers a stream where the transport carries one, and its
   * pieces are counted, hashed and written into a session of the store as they come (`keep`), committed only if
   * they are the digest's. Resolves to `{ size, via }`: the blob's bytes and the url of the peer they came from.
   * Bytes that are wrong are `sync.blob.mismatch` and the next peer's turn; a stream that broke on its way is no
   * word on the bytes, and the next peer's turn too. So is a size past what this node's store takes — a size is a
   * peer's word — which is `ALX_ERR_BLOB_TOO_LARGE` only where no peer served the blob. A failure of the store is
   * thrown as it is: no other peer mends it. None holds it: `ALX_ERR_BLOB_NOT_FOUND` (`digest`, `asked`). Whoever asks for a digest while it is being fetched waits for
   * that one transfer.
   */
  fetchBlob(digest, named = {}) {
    const store = this.#storage[DB]?.blobs;
    if (store === undefined) {
      const message = 'fetchBlob() keeps the blob in this node’s blobs store, and its engine has none: fetchBytes()';
      return Promise.reject(new SyncomError(message, { code: 'ALX_ERR_BLOBS_UNSUPPORTED' }));
    }
    const running = this.#fetching.get(digest);
    if (running !== undefined) return running;
    const view = streamed(store);
    const keeping = this.#manager.keeping;
    const fetching = this.#askForBlob('fetchBlob', digest, named, async (peer, answer, isDirect) => {
      const started = Date.now();
      let source = null;
      try {
        source = await this.#blobSource(peer.link, answer, view.maxBytes, isDirect);
      } catch (error) {
        return { next: error };
      }
      const flying = this.#begin(this.#download(peer, digest, named, source), source.size);
      const chunks = this.#counted(source.chunks, flying);
      keeping.open++;
      const kept = await keep(view, chunks, { digest, length: source.size, signal: this.#manager.ending() });
      keeping.open--;
      // Whatever was not kept: the peer's stream, or the response behind its URL, is let go of — `keep` lets go of
      // what it iterated, and a counting wrapper that was never begun says nothing to what it wraps.
      if (kept.outcome !== 'kept') await letGo(source.chunks);
      if (kept.outcome === 'kept') {
        flying.end();
        // Kept: what this node pushed the register of goes on to the hosts that wait for it.
        this.blobLanded(digest);
        if (this.#otel.enabled) this.#otel.recordBlob('fetched', 'ok', kept.size, Date.now() - started);
        return { done: { size: kept.size, via: peer.node.url } };
      }
      // This node's own store (nothing a peer mends), or a stream that broke on its way (no word on the bytes).
      if (kept.outcome === 'store' || kept.outcome === 'stalled') {
        flying.end(kept.error);
        if (kept.outcome === 'store') throw kept.error;
        return { next: kept.error };
      }
      return this.#mismatched(peer, digest, source.via === 'direct', flying);
    }).finally(() => this.#fetching.delete(digest));
    // The same transfer for whoever asks meanwhile; a digest that is none is refused before any is noted.
    if (isDigest(digest)) this.#fetching.set(digest, fetching);
    return fetching;
  }

  /**
   * A URL to a blob for a reader — to hand to a browser, a player, another program — asked of the peers this node
   * dials (`syncom/blob { link: true }`): the first connected host that answers URLs (`unit({ direct })`) signs one,
   * good for `expires` seconds (its own default where none is asked, its `maxExpires` at most). Resolves to `{
   * url, expires, public, size, type, via }`: `expires` a time in milliseconds, `via` the url of the peer that
   * signed. The URL is held to what one may be (`https:`, or an origin of `sync.direct.origins`), and NOTHING
   * checks the bytes behind it: whoever asks it reads what that host's store holds. None signs:
   * `ALX_ERR_BLOB_URL_UNAVAILABLE` (`digest`, `asked`, `cause`).
   */
  async blobLink(digest, { sid, name, expires } = {}) {
    if (!isDigest(digest)) throw new ArgumentError('blobLink() takes a digest: SHA-256 as hex');
    // The host clamps what is asked to its own `direct.maxExpires`: no bound of this node's.
    if (expires !== undefined && !isSeconds(expires, Infinity)) {
      throw new ArgumentError('blobLink(digest, { expires }): expires is whole seconds, 1 or more');
    }
    const args = { digest, link: true };
    if (typeof sid === 'string' && typeof name === 'string') {
      args.sid = sid;
      args.name = name;
    }
    if (expires !== undefined) args.expires = expires;
    const origins = this.#direct === null ? new Set() : this.#direct.origins;
    let asked = 0;
    let cause = null;
    for (const peer of this.#peers.values()) {
      if (!peer.connected || peer.link === null) continue;
      asked++;
      try {
        const answer = await peer.link.call('syncom/blob', args);
        const url = String(urlOf(answer?.url, origins));
        const { size, type, expires: until } = answer;
        // A URL that ends says when, as a number; one that does not is a published copy's (null).
        const ends = typeof until === 'number' ? until : null;
        return { url, expires: ends, public: answer.public === true, size, type, via: peer.node.url };
      } catch (error) {
        cause = error;
      }
    }
    throw new SyncomError(`No connected peer signs a URL to blob ${digest} (${asked} asked)`, {
      code: 'ALX_ERR_BLOB_URL_UNAVAILABLE',
      digest,
      asked,
      cause,
    });
  }

  /**
   * The bytes of a blob asked of the peers this node dials, by digest (`syncom/blob`), WHOLE: what a reader that
   * wants a Uint8Array asks (`db.attachments.get`). The first connected peer that holds them answers, the bytes are
   * checked against the digest and kept in this node's blobs store where it has one (a store that refuses is
   * `sync.blob.keep.failed`, and the checked bytes are answered all the same). Within `MAX_BLOB_BYTES`: a larger
   * blob is `fetchBlob`'s. None has them: `ALX_ERR_BLOB_NOT_FOUND` (`digest`, `asked`).
   */
  fetchBytes(digest, named = {}) {
    return this.#askForBlob('fetchBytes', digest, named, async (peer, answer, isDirect) => {
      const started = Date.now();
      let bytes = null;
      let size = 0;
      let isByUrl = false;
      let flying = null;
      try {
        const source = await this.#blobSource(peer.link, answer, MAX_BLOB_BYTES, isDirect);
        ({ size } = source);
        isByUrl = source.via === 'direct';
        flying = this.#begin(this.#download(peer, digest, named, source), size);
        bytes = await collect(this.#counted(source.chunks, flying), size);
      } catch (error) {
        flying?.end(error);
        return { next: error };
      }
      if (bytes === null || bytes.length !== size || (await hashBytes(bytes)) !== digest) {
        return this.#mismatched(peer, digest, isByUrl, flying);
      }
      flying.end();
      const store = this.#storage[DB]?.blobs;
      if (store !== undefined) {
        try {
          await store.put(digest, bytes);
          this.blobLanded(digest);
        } catch (error) {
          // Kept next time: the checked bytes are answered all the same.
          this.#storage.logger.warn({ event: 'sync.blob.keep.failed', digest, err: error });
        }
      }
      if (this.#otel.enabled) this.#otel.recordBlob('fetched', 'ok', bytes.length, Date.now() - started);
      return { done: bytes };
    });
  }

  // A blob as a host answers it, as a source of chunks, the size it says and how the bytes come (`via`): the
  // pieces of a stream as they come, the bytes of the answer's own base64 — or, where this node asked for one
  // (`isDirect`), what lies behind a URL the host signed (./direct.js), which is never taken unasked. Past
  // `max` — what this node can take — it is `ALX_ERR_BLOB_TOO_LARGE`, and a stream the host had announced is let go
  // of, which stops its writer.
  async #blobSource(link, answer, max, isDirect) {
    if (answer === null || typeof answer !== 'object') {
      throw new SyncomError('A blob answer that is no object', { code: 'ALX_ERR_BAD_PAGE' });
    }
    // What every keyspace says of a blob past its cap (src/blobs/bounds.js): one error, one shape.
    const tooLarge = (length) => pastCap('a fetch', length, max);
    if (typeof answer.url === 'string') {
      if (!isDirect) throw new SyncomError('A URL this node did not ask for', { code: 'ALX_ERR_BAD_PAGE' });
      if (!Number.isSafeInteger(answer.size) || answer.size < 0) {
        throw new SyncomError('A blob behind a URL, of no size', { code: 'ALX_ERR_BAD_PAGE' });
      }
      if (answer.size > max) throw tooLarge(answer.size);
      return { ...(await directGet(this.#direct, answer, this.#manager.ending())), via: 'direct' };
    }
    if (typeof answer.base64 === 'string') {
      if (answer.base64.length > (max / 3) * 4 + 4) throw tooLarge(Math.floor((answer.base64.length / 4) * 3));
      const bytes = fromBase64(answer.base64);
      return { size: bytes.length, chunks: [bytes], via: 'link' };
    }
    if (typeof link.stream !== 'function') {
      throw new SyncomError('The host streamed a blob but the link cannot read streams', {
        code: 'ALX_ERR_STREAMS_UNSUPPORTED',
      });
    }
    const { size } = answer;
    const readable = link.stream(answer.id);
    if (!Number.isSafeInteger(size) || size < 0) {
      readable.terminate?.();
      throw new SyncomError('A streamed blob of no size', { code: 'ALX_ERR_BAD_PAGE' });
    }
    if (size > max) {
      readable.terminate?.();
      throw tooLarge(size);
    }
    return { size, chunks: drain(readable), via: 'link' };
  }
}

module.exports = { BlobTransfers };
