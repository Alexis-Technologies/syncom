'use strict';

// A shared log over MongoDB (`mongoSharedLog()`, @alexify/syncom/mongodb): the
// contract `createDatabase({ sync: { sharedLog } })` takes — `append`, `read`,
// `parseId`, the shape of wrpc's `BrokerLog` — over two collections of the
// driver's database, for the hubs of a mesh that share a MongoDB and no
// broker. An entry is a document `{ topic, n, v, h, at }` — unique by
// `{ topic, n }`, its `_id` MongoDB's ObjectId — its id `<epoch>.<n>`: the
// topic's head document (`{ topic, epoch, next, first }`, unique by `topic`)
// hands out `n` with one `findOneAndUpdate` — the one round trip two
// appenders agree through — and the entry is inserted after, so a reader that
// finds `n + 1` before `n` waits for `n` (`gapTimeout`, 2 s: an appender's
// insert is one round trip behind its number), reads it once more, and then
// yields a HOLE — `{ id, value: null, headers: { hole: '1' } }` — never passes
// it in silence: a crashed appender's number is told. An append whose insert
// failed marks its number a tombstone (`hole: true`, best effort) and one that
// took longer than `gapTimeout` — a reader may have passed it — marks its
// number and takes a fresh one (three times, then 503); a tombstone is passed
// without a word (nothing was lost: the entry failed or moved). A read is a
// range by `n` over an index, the head read once per page, then a tail: woken
// by a change stream on the collection where the server has them (`changes`, a
// replica set; a watchdog every `poll × 40` ms), polled every `poll` ms
// otherwise — a stream that fails falls back to the poll. `after` names an
// entry of another epoch or one trimmed past as 410, a malformed id or one past
// the tip as 400, the codes wrpc's feeds speak. `trim(topic, keep)` drops all
// but the newest `keep`; `retention.maxEntries` does it on every 64th append to
// the topics `retention.topics` names (every topic when it names none — name
// them where an inbox is in play: the writer trims the inbox past its cursor
// through `trimBefore(topic, id)`). The client is the caller's: nothing here
// connects or closes it. Requires nothing of the core.

const { ArgumentError } = require('../argument-errors.js');
const { randomText } = require('../random.js');

const DEFAULT_COLLECTION = 'shared';
const LOG_ID = /^[A-Za-z0-9_-]{1,64}\.\d{1,16}$/;
const PAGE = 256;
// A retention check every so many appends.
const TRIM_EVERY = 64;
// An append slower than gapTimeout takes a fresh number this many times before it fails.
const MAX_RENUMBER = 3;
// With a live change stream the tail's timer is a watchdog, this many polls long.
const WATCHDOG = 40;

const decoder = new TextDecoder();

const coded = (message, code) => {
  const error = new Error(message);
  error.code = code;
  error.expose = true;
  return error;
};

const toText = (value) => {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return decoder.decode(value);
  throw new ArgumentError('mongoSharedLog.append: value must be a string or a Uint8Array');
};

// Headers as a plain string map; a key no one should set as a field stays a plain entry.
const toHeaders = (value) => {
  const headers = {};
  if (value === undefined || value === null || typeof value !== 'object') return headers;
  for (const key of Object.keys(value)) {
    const entry = value[key];
    if (entry === undefined || entry === null) continue;
    headers[key] = typeof entry === 'string' ? entry : `${entry}`;
  }
  return headers;
};

const epochOf = () => `${Date.now().toString(36)}${randomText(6)}`;
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return void resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener?.('abort', done, { once: true });
  });

const requireTopic = (topic, where) => {
  if (typeof topic !== 'string' || topic.length === 0) {
    throw new ArgumentError(`${where}: topic must be a non-empty string`);
  }
};

// A change stream closed, its failure ignored: it is over already, or its connection with it.
const closeQuietly = (stream) => {
  try {
    stream.close()?.catch?.(() => {});
  } catch {
    // Closed already.
  }
};

/**
 * A shared log over the MongoDB database `db` (or `client.db(name)`): the
 * entries in `collection`, the topics' heads in `<collection>_heads`.
 */
const mongoSharedLog = ({
  client = null,
  db = null,
  name = 'syncom',
  collection = DEFAULT_COLLECTION,
  changes = true,
  poll = 250,
  gapTimeout = 2000,
  retention = null,
  logger = null,
} = {}) => {
  if (db === null && (client === null || typeof client.db !== 'function')) {
    throw new ArgumentError('mongoSharedLog: a connected MongoClient (client) or a Db (db) is required');
  }
  if (typeof collection !== 'string' || collection.length === 0) {
    throw new ArgumentError('mongoSharedLog: collection must be a non-empty string');
  }
  if (!Number.isFinite(poll) || poll <= 0) throw new ArgumentError('mongoSharedLog: poll must be a positive number');
  if (!Number.isFinite(gapTimeout) || gapTimeout < 0) {
    throw new ArgumentError('mongoSharedLog: gapTimeout must be a non-negative number');
  }
  const maxEntries = retention?.maxEntries;
  if (maxEntries !== undefined && !(Number.isInteger(maxEntries) && maxEntries > 0)) {
    throw new ArgumentError('mongoSharedLog: retention.maxEntries must be a positive integer');
  }
  // The topics retention trims: every one without a list.
  let trimmed = null;
  if (retention?.topics !== undefined && retention.topics !== null) {
    let isValid = Array.isArray(retention.topics);
    for (let i = 0; isValid && i < retention.topics.length; i++) {
      isValid = typeof retention.topics[i] === 'string' && retention.topics[i].length > 0;
    }
    if (!isValid) throw new ArgumentError('mongoSharedLog: retention.topics must be an array of topic names');
    trimmed = new Set(retention.topics);
  }
  const database = db ?? client.db(name);
  const entries = database.collection(collection);
  const heads = database.collection(`${collection}_heads`);
  let indexed = null;
  // The keys, unique: an entry's `{ topic, n }`, a head's `topic` — `_id` is MongoDB's.
  const ensure = () => {
    indexed ??= (async () => {
      await entries.createIndex({ topic: 1, n: 1 }, { unique: true });
      await heads.createIndex({ topic: 1 }, { unique: true });
    })().catch((error) => {
      indexed = null;
      throw error;
    });
    return indexed;
  };
  const appends = new Map();
  // One tail per topic of this instance, shared by every reader of it: the
  // change stream (or the poll) wakes every waiter once.
  const tails = new Map();
  let isClosed = false;

  // The head of a topic, its `next` taken one up: the number of this append and the topic's epoch.
  const number = async (topic) => {
    const taken = await heads.findOneAndUpdate(
      { topic },
      [
        {
          $set: {
            next: { $add: [{ $ifNull: ['$next', 1] }, 1] },
            epoch: { $ifNull: ['$epoch', epochOf()] },
            first: { $ifNull: ['$first', 1] },
          },
        },
      ],
      { upsert: true, returnDocument: 'after', includeResultMetadata: false },
    );
    const head = taken?.value ?? taken;
    return { n: head.next - 1, epoch: head.epoch, first: head.first };
  };

  const trimTo = async (topic, floor) => {
    await entries.deleteMany({ topic, n: { $lt: floor } });
    await heads.updateOne({ topic }, { $max: { first: floor } });
  };

  // A number whose entry failed or moved: a tombstone, so a reader passes it without a word (best effort).
  const tombstone = async (topic, entryNumber) => {
    try {
      await entries.replaceOne(
        { topic, n: entryNumber },
        { topic, n: entryNumber, v: null, hole: true, at: new Date() },
        { upsert: true },
      );
    } catch (error) {
      logger?.warn?.({ event: 'shared.tombstone.failed', topic, n: entryNumber, err: error });
    }
  };

  const append = async (topic, value, options = {}) => {
    requireTopic(topic, 'mongoSharedLog.append');
    if (isClosed) throw coded('The shared log is closed', 503);
    const text = toText(value);
    const headers = toHeaders(options.headers);
    await ensure();
    let numbered = null;
    for (let attempt = 1; ; attempt++) {
      const startedMs = Date.now();
      numbered = await number(topic);
      const { n: entryNumber } = numbered;
      try {
        await entries.insertOne({
          topic,
          n: entryNumber,
          v: text,
          h: headers,
          at: new Date(),
        });
      } catch (error) {
        // The number is out and its entry never comes: marked, so no reader waits the gap out for it.
        await tombstone(topic, entryNumber);
        throw error;
      }
      // Landed within the gap a reader waits: no reader passed the number.
      if (Date.now() - startedMs < gapTimeout) break;
      // Slower than the gap: a live reader may have passed the number as a hole — the entry moves to a fresh one.
      await tombstone(topic, entryNumber);
      if (attempt >= MAX_RENUMBER) {
        throw coded(`mongoSharedLog.append: ${attempt} inserts slower than gapTimeout (${gapTimeout} ms)`, 503);
      }
    }
    const { n: entryNumber, epoch, first } = numbered;
    if (maxEntries !== undefined && (trimmed === null || trimmed.has(topic))) {
      const count = (appends.get(topic) ?? 0) + 1;
      appends.set(topic, count % TRIM_EVERY);
      const floor = entryNumber - maxEntries + 1;
      if (count % TRIM_EVERY === 0 && floor > first) await trimTo(topic, floor);
    }
    const tail = tails.get(topic);
    if (tail !== undefined) tail.wake();
    return `${epoch}.${entryNumber}`;
  };

  const parseId = (text) => (typeof text === 'string' && LOG_ID.test(text) ? text : null);

  // The tail of a topic: a change stream on the collection, matched to the
  // topic on the server, wakes the waiters; where there is none, or it
  // failed, the waiters wake every `poll` ms.
  const tailOf = (topic) => {
    let tail = tails.get(topic);
    if (tail !== undefined) return tail;
    const waiters = new Set();
    let stream = null;
    let readers = 0;
    const wake = () => {
      if (waiters.size === 0) return;
      const woken = [...waiters];
      waiters.clear();
      for (let i = 0; i < woken.length; i++) woken[i]();
    };
    const listen = () => {
      if (!changes || stream !== null) return;
      try {
        stream = entries.watch([{ $match: { 'fullDocument.topic': topic } }], { fullDocument: 'updateLookup' });
      } catch (error) {
        logger?.warn?.({ event: 'shared.stream.failed', topic, err: error });
        stream = null;
        return;
      }
      const over = (error) => {
        if (stream === null) return;
        const closing = stream;
        stream = null;
        logger?.warn?.({ event: 'shared.stream.failed', topic, err: error });
        closeQuietly(closing);
        wake();
      };
      stream.on('change', wake);
      stream.on('error', over);
      stream.on('close', () => over(new Error(`the change stream on ${topic} closed`)));
      stream.on('end', () => over(new Error(`the change stream on ${topic} ended`)));
    };
    tail = {
      wake,
      enter() {
        readers++;
        listen();
      },
      leave() {
        if (--readers > 0) return;
        tails.delete(topic);
        if (stream !== null) {
          const closing = stream;
          stream = null;
          closeQuietly(closing);
        }
      },
      // Until an entry lands, the poll elapses (a watchdog's length with a live stream) or the reader is done.
      wait(signal) {
        return new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            waiters.delete(done);
            signal?.removeEventListener?.('abort', done);
            resolve();
          };
          const timer = setTimeout(done, stream === null ? poll : poll * WATCHDOG);
          timer.unref?.();
          waiters.add(done);
          signal?.addEventListener?.('abort', done, { once: true });
        });
      },
    };
    tails.set(topic, tail);
    return tail;
  };

  const read = (topic, { after = null, from = 'latest', signal = null } = {}) => {
    requireTopic(topic, 'mongoSharedLog.read');
    if (from !== 'latest' && from !== 'earliest') {
      throw new ArgumentError("mongoSharedLog.read: from must be 'latest' or 'earliest'");
    }
    // The entries from `start` on, a page at a time, then the tail as they land; `knownEpoch` null until a head
    // names one.
    const follow = async function* (start, knownEpoch, tail) {
      let position = start;
      let epoch = knownEpoch;
      // How long the entry at `position` has been waited for: past `gapTimeout` it is read once more, then told as
      // a hole.
      let waitedSince = 0;
      for (;;) {
        if (signal?.aborted || isClosed) return;
        const query = { topic, n: { $gte: position } };
        // oxlint-disable-next-line no-restricted-properties -- the driver's find, not an array's
        const found = entries.find(query, { sort: { n: 1 }, limit: PAGE, projection: { _id: 0 } });
        const docs = await found.toArray();
        if (docs.length === 0) {
          if (signal?.aborted || isClosed) return;
          await tail.wait(signal);
          continue;
        }
        // The head once per page: another epoch, or a trim past the reader, is 410.
        const current = await heads.findOne({ topic }, { projection: { _id: 0, epoch: 1, first: 1 } });
        if (current === null) throw coded('Event id belongs to another log', 410);
        if (epoch === null) epoch = current.epoch;
        else if (current.epoch !== epoch) throw coded('Event id belongs to another log', 410);
        if (position < current.first) throw coded('Event history was trimmed past this reader', 410);
        let hasYielded = false;
        for (let i = 0; i < docs.length; i++) {
          let doc = docs[i];
          if (doc.n > position) {
            // A number handed out whose entry is not here yet, or never will be: waited for, read once more.
            if (waitedSince === 0) waitedSince = Date.now();
            if (Date.now() - waitedSince < gapTimeout) break;
            const late = await entries.findOne({ topic, n: position }, { projection: { _id: 0 } });
            waitedSince = 0;
            if (late === null) {
              // A crashed appender's number: told, never passed in silence.
              logger?.warn?.({ event: 'shared.hole', topic, n: position });
              const id = `${epoch}.${position}`;
              position++;
              hasYielded = true;
              yield { id, value: null, headers: { hole: '1' } };
              i--;
              continue;
            }
            doc = late;
            i--;
          }
          waitedSince = 0;
          position = doc.n + 1;
          // A tombstone: an append that failed, or moved to a fresh number — nothing to tell.
          if (doc.hole === true) continue;
          hasYielded = true;
          yield { id: `${epoch}.${doc.n}`, value: doc.v, headers: { ...doc.h } };
        }
        if (!hasYielded) await sleep(Math.min(poll, 50), signal);
      }
    };
    const iterate = async function* () {
      if (isClosed) throw coded('The shared log is closed', 503);
      await ensure();
      const head = await heads.findOne({ topic }, { projection: { _id: 0 } });
      // A topic never appended to has no epoch yet: the first head seen is its.
      const epoch = head?.epoch ?? null;
      let position = 0;
      if (after !== null && after !== undefined) {
        const id = parseId(after);
        if (id === null) throw coded('Malformed event id', 400);
        const dot = id.lastIndexOf('.');
        const entryNumber = Number(id.slice(dot + 1));
        if (epoch === null || id.slice(0, dot) !== epoch) throw coded('Event id belongs to another log', 410);
        if (entryNumber >= head.next) throw coded('Event id is beyond the end of the log', 400);
        if (entryNumber + 1 < head.first) throw coded('Event history was trimmed past this id', 410);
        position = entryNumber + 1;
      } else position = from === 'earliest' ? (head?.first ?? 1) : (head?.next ?? 1);
      const tail = tailOf(topic);
      tail.enter();
      try {
        yield* follow(position, epoch, tail);
      } finally {
        tail.leave();
      }
    };
    return { ready: Promise.resolve(), [Symbol.asyncIterator]: () => iterate() };
  };

  const trim = async (topic, keep) => {
    requireTopic(topic, 'mongoSharedLog.trim');
    if (!Number.isInteger(keep) || keep < 0) {
      throw new ArgumentError('mongoSharedLog.trim: keep must be a non-negative integer');
    }
    const head = await heads.findOne({ topic }, { projection: { _id: 0 } });
    if (head === null) return;
    const floor = head.next - keep;
    if (floor > head.first) await trimTo(topic, floor);
  };

  // Everything of `topic` at or before the entry `id` names dropped: what a writer landed of its inbox.
  const trimBefore = async (topic, id) => {
    requireTopic(topic, 'mongoSharedLog.trimBefore');
    const parsed = parseId(id);
    if (parsed === null) throw new ArgumentError('mongoSharedLog.trimBefore: id must be an event id');
    const head = await heads.findOne({ topic }, { projection: { _id: 0 } });
    if (head === null) return;
    const dot = parsed.lastIndexOf('.');
    if (parsed.slice(0, dot) !== head.epoch) return;
    const floor = Number(parsed.slice(dot + 1)) + 1;
    if (floor > head.first) await trimTo(topic, Math.min(floor, head.next));
  };

  return Object.freeze({
    name: 'mongodb',
    append,
    read,
    parseId,
    trim,
    trimBefore,
    /** The topic's head: its epoch, the next number and the oldest kept, or null for a topic never appended to. */
    async head(topic) {
      requireTopic(topic, 'mongoSharedLog.head');
      const doc = await heads.findOne({ topic }, { projection: { _id: 0 } });
      return doc === null ? null : { epoch: doc.epoch, next: doc.next, first: doc.first };
    },
    /** Stops every tail; a read after it fails with 503. The client is the caller's. */
    async close() {
      isClosed = true;
      for (const tail of tails.values()) tail.wake();
    },
  });
};

module.exports = { closeQuietly, mongoSharedLog };
