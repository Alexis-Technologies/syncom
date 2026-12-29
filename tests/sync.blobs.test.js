'use strict';

// A blob's bytes between a node and its host, as a stream neither end holds whole (src/host/blobs.js `blobPut`,
// src/sync/blobs/transfers.js #upload): the pieces written into a session of the host's store as they come, the dialer's
// store read a part at a time — and a stream that broke on its way told apart from bytes that are wrong: the first
// is tried again, the second refused for good.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { attachments, FIELD } = require('../src/attachments/attachments.js');
const { blobsEngine, memoryBlobs } = require('../src/blobs/blobs.js');
const { filesEngine } = require('../src/fs/files.js');
const { memory } = require('../src/memory/memory.js');
const { MAX_BLOB_BYTES } = require('../src/blobs/door.js');
const { DB } = require('../src/symbols.js');
const { hashBytes } = require('../src/crypto/digest.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');
const { pattern } = require('./suites/blobs.js');
const { s3Blobs } = require('../src/s3/s3.js');
const { createFakeS3 } = require('./utils/fake-aws-sdk.js');
const { DISABLED } = require('../src/telemetry/writer.js');
const { createTelemetry } = require('../src/telemetry/telemetry.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');
const { refusalOf } = require('./utils/refusal.js');

const MIB = 1024 * 1024;
let n = 0;
const open = async (t, engine, options = {}) => {
  const db = await syncom.createDatabase({
    engine,
    path: `sync-blobs-${++n}`,
    logger: false,
    defer: 0,
    plugins: [attachments()],
    ...options,
  });
  t.after(() => db.close().catch(() => {}));
  return db;
};
// A host that holds a record naming `bytes` under `f`, and what a peer would send for it.
const hosting = async (t, bytes, { engine = syncom.memoryEngine(), unit = {}, logger = false, telemetry } = {}) => {
  const host = await open(t, engine, { logger, telemetry });
  const digest = await hashBytes(bytes);
  const id = await host.insert({ [`${FIELD}/f`]: { digest, type: 'application/octet-stream', length: bytes.length } });
  const peer = async (hazards = {}) => {
    const link = new MemoryLink(host.sync.unit({ access: 'public', ...unit }), { streams: true, ...hazards });
    await link.call('syncom/hello', { node: `peer-${++n}`, version: 1 });
    return link;
  };
  return { host, digest, id, named: { digest, sid: id, name: 'f' }, peer };
};
// A stream announced, the call that names it, then the chunks — as the dialer does it.
const send = (link, args, chunks, { end = true, size = args.size } = {}) => {
  const stream = link.createStream('syncom/blobPut', size);
  const taking = link.call('syncom/blobPut', { ...args, stream: stream.id });
  taking.catch(() => {});
  for (const chunk of chunks) stream.write(chunk);
  if (end) stream.end();
  return Object.assign(taking, { stream });
};
// What a store's sessions and whole puts were asked, over a store in memory.
const recording = () => {
  const inner = memoryBlobs();
  const seen = { puts: 0, gets: 0, reads: 0, sessions: 0, chunks: [], aborted: 0 };
  const store = {
    name: 'recording',
    remove: (path) => inner.remove(path),
    async open(path) {
      const blobs = await inner.open(path);
      return {
        ...blobs,
        async get(digest) {
          seen.gets++;
          return blobs.get(digest);
        },
        async put(digest, bytes) {
          seen.puts++;
          return blobs.put(digest, bytes);
        },
        async read(digest, range) {
          seen.reads++;
          return blobs.read(digest, range);
        },
        async write(options) {
          seen.sessions++;
          const session = await blobs.write(options);
          return {
            async write(chunk) {
              seen.chunks.push(chunk.length);
              return session.write(chunk);
            },
            commit: (digest) => session.commit(digest),
            async abort() {
              seen.aborted++;
              return session.abort();
            },
          };
        },
      };
    },
  };
  return { store, seen, inner };
};

// A store whose readings are tracked as an object store's bodies are — a response's body is a connection held until
// its last chunk was read or its iterator returned — over a store in memory: `opened`, and of those `released` (read
// to the end, or let go of). `gets` counts the whole reads.
const tracking = ({ whole = false } = {}) => {
  const inner = memoryBlobs();
  const seen = { opened: 0, released: 0, gets: 0, sizes: 0 };
  const tracked = (reading) => {
    seen.opened++;
    let isOver = false;
    const over = () => {
      if (!isOver) seen.released++;
      isOver = true;
    };
    let iterator = null;
    const taken = () => {
      const source = reading.chunks[Symbol.asyncIterator]();
      return {
        async next() {
          const step = await source.next();
          if (step.done) over();
          return step;
        },
        async return() {
          over();
          await source.return?.();
          return { done: true, value: undefined };
        },
      };
    };
    return { size: reading.size, chunks: { [Symbol.asyncIterator]: () => (iterator ??= taken()) } };
  };
  const store = {
    name: 'tracking',
    remove: (path) => inner.remove(path),
    async open(path) {
      const blobs = await inner.open(path);
      const kept = {
        async get(digest) {
          seen.gets++;
          return blobs.get(digest);
        },
        has: (digest) => blobs.has(digest),
        list: () => blobs.list(),
        put: (digest, bytes) => blobs.put(digest, bytes),
        remove: (digest) => blobs.remove(digest),
      };
      // A store that keeps a blob whole has the five members alone.
      if (whole) return kept;
      return {
        ...kept,
        maxBytes: blobs.maxBytes,
        async size(digest) {
          seen.sizes++;
          return blobs.size(digest);
        },
        async read(digest, range) {
          const reading = await blobs.read(digest, range);
          return reading === null ? null : tracked(reading);
        },
        write: (options) => blobs.write(options),
        collect: (options) => blobs.collect(options),
      };
    },
  };
  return { store, seen };
};
// A node that dials `host`, with the errors its sync reported.
const dialHost = async (t, engine, host, unit = {}) => {
  const reported = [];
  const dialer = await open(t, engine, {
    sync: {
      connect: () => new MemoryLink(host.sync.unit({ access: 'public', ...unit }), { streams: true }),
      autoStart: false,
    },
  });
  dialer.sync.on('error', (error) => reported.push(error));
  await dialer.sync.addNode({ url: 'mem://host' });
  await dialer.sync.start();
  await dialer.sync.awaitInitialReplication();
  return { dialer, reported };
};

describe('a reading of a store is opened where it is read, and let go of on every way out', () => {
  it('should refuse a blob past one message over a connection without a stream before it opens a reading', async (t) => {
    const side = tracking();
    const host = await open(t, blobsEngine(syncom.memoryEngine(), side.store));
    const id = await host.insert({ title: 'a film' });
    const large = await host.attachments.put(id, 'film.bin', pattern(5 * MIB));
    const small = await host.attachments.put(id, 'note.txt', pattern(1000));
    const link = new MemoryLink(host.sync.unit({ access: 'public' }));
    await link.call('syncom/hello', { node: 'reader', version: 1 });
    side.seen.opened = 0;
    for (let i = 0; i < 20; i++) {
      await assert.rejects(
        link.call('syncom/blob', { digest: large.digest, sid: id, name: 'film.bin' }),
        refusalOf(413, 'NEEDS_STREAM'),
      );
    }
    assert.deepStrictEqual([side.seen.opened, side.seen.released], [0, 0], 'refused by the size, no reading opened');
    // One that fits is read to its end.
    const answer = await link.call('syncom/blob', { digest: small.digest, sid: id, name: 'note.txt' });
    assert.strictEqual(answer.size, 1000);
    assert.deepStrictEqual([side.seen.opened, side.seen.released], [1, 1]);
    // A blob that is not there is the one 404, with the size asked and no reading opened.
    await host[DB].blobs.remove(large.digest);
    await assert.rejects(link.call('syncom/blob', { digest: large.digest, sid: id, name: 'film.bin' }), { code: 404 });
    assert.deepStrictEqual([side.seen.opened, side.seen.released], [1, 1]);
  });

  it('should park an upload past one message on a link with no stream — said once, no byte of it read — and send it once a link carries one', async (t) => {
    const side = tracking();
    const host = await open(t, syncom.memoryEngine());
    const unit = host.sync.unit({ access: 'public', limits: { bytesPerBlob: Infinity } });
    let hasStreams = false;
    const reported = [];
    const dialer = await open(t, blobsEngine(syncom.memoryEngine(), side.store), {
      sync: { connect: () => new MemoryLink(unit, { streams: hasStreams }), autoStart: false },
    });
    dialer.sync.on('error', (error) => reported.push(error));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    const id = await dialer.insert({ title: 'a film' });
    const large = await dialer.attachments.put(id, 'film.bin', pattern(5 * MIB));
    const small = await dialer.attachments.put(id, 'note.txt', pattern(1000, 7));
    await waitUntil(() => reported.length === 1 && host[DB].blobs.has(small.digest));
    const failure = reported[0];
    assert.deepStrictEqual(
      [failure.code, failure.retry, failure.digest, failure.cause.code, failure.cause.reason],
      ['ALX_ERR_BLOB_UPLOAD_FAILED', true, large.digest, 'ALX_ERR_STREAMS_UNSUPPORTED', 'NEEDS_STREAM'],
    );
    assert.deepStrictEqual([failure.cause.size, failure.cause.max], [5 * MIB, 4 * MIB]);
    // The one that fits went as base64, read once; the large one was refused by its size, no reading opened.
    assert.deepStrictEqual([side.seen.opened, side.seen.released], [1, 1]);
    // More pushes over the same link: the entry waits and is not said again.
    await dialer.update(id, { title: 'a film, edited' });
    await dialer.sync.awaitDocumentPushed(id);
    await dialer.update(id, { title: 'a film, edited twice' });
    await dialer.sync.awaitDocumentPushed(id);
    assert.strictEqual(reported.length, 1);
    assert.strictEqual(await host[DB].blobs.has(large.digest), false);
    // A host takes no such bytes in a call either, whatever its unit's limit.
    const text = new MemoryLink(unit);
    await text.call('syncom/hello', { node: 'writer', version: 1 });
    const base64 = 'A'.repeat(Math.ceil((4 * MIB + 3) / 3) * 4);
    await assert.rejects(
      text.call('syncom/blobPut', { digest: large.digest, sid: id, name: 'film.bin', base64 }),
      refusalOf(413, 'NEEDS_STREAM'),
    );
    // Greeted anew over a link that carries a stream, it goes up.
    hasStreams = true;
    await dialer.sync.stop();
    await dialer.sync.start();
    await waitUntil(() => host[DB].blobs.has(large.digest));
    assert.strictEqual(reported.length, 1);
  });

  it('should let go of the reading where the transport refuses the stream it would be written to', async (t) => {
    const side = tracking();
    const host = await open(t, blobsEngine(syncom.memoryEngine(), side.store));
    const id = await host.insert({ title: 'a film' });
    const entry = await host.attachments.put(id, 'film.bin', pattern(2 * MIB));
    const link = new MemoryLink(host.sync.unit({ access: 'public' }), { streams: true });
    await link.call('syncom/hello', { node: 'reader', version: 1 });
    // wrpc refuses a stream past a connection's count of them (429).
    link.client.createStream = () => {
      throw Object.assign(new Error('Too many streams'), { code: 429 });
    };
    side.seen.opened = 0;
    await assert.rejects(link.call('syncom/blob', { digest: entry.digest, sid: id, name: 'film.bin' }), { code: 429 });
    assert.deepStrictEqual([side.seen.opened, side.seen.released], [1, 1]);
  });

  it('should probe with the size alone and open no reading where the host holds the bytes or refuses them', async (t) => {
    const host = await open(t, syncom.memoryEngine());
    const side = tracking();
    const { dialer, reported } = await dialHost(t, blobsEngine(syncom.memoryEngine(), side.store), host);
    const digests = [];
    for (let i = 0; i < 5; i++) {
      const bytes = pattern(64 * 1024, i + 1);
      // The host holds them already: another node sent them.
      await host[DB].blobs.put(await hashBytes(bytes), bytes);
      const id = await dialer.insert({ title: `record ${i}` });
      digests.push((await dialer.attachments.put(id, 'f', bytes)).digest);
    }
    await dialer.sync.awaitInSync();
    await waitUntil(() => side.seen.sizes >= 5);
    assert.deepStrictEqual([side.seen.opened, side.seen.released, reported.length], [0, 0, 0]);
    // A host that takes no blob that large says so by the probe's size: no reading either.
    const strict = await open(t, syncom.memoryEngine());
    const other = tracking();
    const second = await dialHost(t, blobsEngine(syncom.memoryEngine(), other.store), strict, {
      limits: { bytesPerBlob: 1024 },
    });
    const id = await second.dialer.insert({ title: 'too large for that host' });
    await second.dialer.attachments.put(id, 'f', pattern(64 * 1024));
    await waitUntil(() => second.reported.length === 1);
    assert.deepStrictEqual(
      [second.reported[0].code, second.reported[0].cause.code],
      ['ALX_ERR_BLOB_UPLOAD_FAILED', 413],
    );
    assert.deepStrictEqual([other.seen.opened, other.seen.released], [0, 0]);
  });

  it('should read a blob whole only once the host said it lacks it, over a store that keeps a blob whole', async (t) => {
    const host = await open(t, syncom.memoryEngine());
    const side = tracking({ whole: true });
    const { dialer } = await dialHost(t, blobsEngine(syncom.memoryEngine(), side.store), host);
    for (let i = 0; i < 5; i++) {
      const bytes = pattern(MIB, i + 1);
      await host[DB].blobs.put(await hashBytes(bytes), bytes);
      const id = await dialer.insert({ title: `record ${i}` });
      await dialer.attachments.put(id, 'f', bytes);
    }
    await dialer.sync.awaitInSync();
    assert.strictEqual(side.seen.gets, 0, 'five probes answered "have", and no blob read to send them');
    // One the host lacks is read once, and sent.
    const id = await dialer.insert({ title: 'new' });
    const entry = await dialer.attachments.put(id, 'f', pattern(MIB, 9));
    await waitUntil(() => host[DB].blobs.has(entry.digest));
    assert.strictEqual(side.seen.gets, 1);
  });

  it('should leave no body of a bucket open after a refusal, a probe the host answers "have" and an upload', async (t) => {
    const fake = createFakeS3();
    const bucket = s3Blobs({ client: fake.client, sdk: fake.sdk, bucket: 'bucket' });
    const host = await open(t, syncom.memoryEngine());
    const { dialer } = await dialHost(t, blobsEngine(syncom.memoryEngine(), bucket), host);
    const held = pattern(64 * 1024, 1);
    await host[DB].blobs.put(await hashBytes(held), held);
    const id = await dialer.insert({ title: 'two files' });
    await dialer.attachments.put(id, 'held', held);
    const sent = await dialer.attachments.put(id, 'sent', pattern(64 * 1024, 2));
    await waitUntil(() => host[DB].blobs.has(sent.digest));
    await dialer.sync.awaitInSync();
    // One body opened — the upload's — and read to its end; the probe of the blob the host held opened none.
    assert.deepStrictEqual(fake.bodies, { opened: 1, ended: 1, released: 0 });
    // The dialer as a host of its own, over a connection without a stream: 413 opens no body.
    const large = await dialer.attachments.put(id, 'large', pattern(5 * MIB, 3));
    const link = new MemoryLink(dialer.sync.unit({ access: 'public' }));
    await link.call('syncom/hello', { node: 'reader', version: 1 });
    const opened = fake.bodies.opened;
    await assert.rejects(link.call('syncom/blob', { digest: large.digest, sid: id, name: 'large' }), { code: 413 });
    assert.strictEqual(fake.bodies.opened, opened);
  });
});

describe('what a page names is owed from the moment the host may have the page', () => {
  // A dialer of `host` whose link loses one push that names an attachment: `after` the host took it (the answer is
  // lost with the link) or before it reached the host at all.
  const losing = async (t, host, when) => {
    const unit = host.sync.unit({ access: 'public' });
    const seen = { armed: false, lost: 0, link: null, puts: 0 };
    const connect = () => {
      const link = new MemoryLink(unit, { streams: true });
      seen.link = link;
      const { call } = link;
      link.call = async (name, args) => {
        if (name === 'syncom/blobPut') seen.puts++;
        const isNaming = seen.armed && name === 'syncom/push' && JSON.stringify(args).includes(FIELD);
        if (!isNaming) return call.call(link, name, args);
        seen.armed = false;
        seen.lost++;
        if (when === 'after') await call.call(link, name, args);
        link.disconnect();
        throw Object.assign(new Error('Connection closed'), { code: 503 });
      };
      return link;
    };
    const reported = [];
    const dialer = await open(t, syncom.memoryEngine(), { sync: { connect, autoStart: false } });
    dialer.sync.on('error', (error) => reported.push(error.code));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    return { dialer, seen, reported };
  };

  it('should send up the bytes of a register whose push the host took and whose answer was lost with the link', async (t) => {
    const host = await open(t, syncom.memoryEngine());
    const { dialer, seen, reported } = await losing(t, host, 'after');
    const id = await dialer.insert({ title: 'a film' });
    await dialer.sync.awaitInSync();
    seen.armed = true;
    const entry = await dialer.attachments.put(id, 'film.bin', pattern(100_000, 2));
    await waitUntil(() => seen.lost === 1);
    // The host holds the register, and nobody told this node so.
    await waitUntil(async () => (await host.get(id))?.[FIELD]?.['film.bin']?.digest === entry.digest);
    assert.strictEqual(await host[DB].blobs.has(entry.digest), false);
    // What the page named was noted, and on disk, before it went.
    assert.deepStrictEqual((await dialer[DB].kv.list('uploads')).length, 1);
    seen.link.reconnect();
    // The hello after finds the host's vector covering the op: nothing is pushed again — and the bytes go up.
    await waitUntil(() => host[DB].blobs.has(entry.digest));
    await dialer.sync.awaitInSync();
    assert.deepStrictEqual(
      reported.filter((code) => code === 'ALX_ERR_BLOB_UPLOAD_FAILED'),
      [],
    );
    await waitUntil(async () => (await dialer[DB].kv.list('uploads')).length === 0);
  });

  it('should bound an upload’s call by what a link’s own timer takes, its rounding included: never a timer past 2^31 − 1 ms', async (t) => {
    const host = await open(t, syncom.memoryEngine());
    const unit = host.sync.unit({ access: 'public' });
    const timeouts = [];
    const connect = () => {
      const link = new MemoryLink(unit, { streams: true });
      const { call } = link;
      link.call = (name, args, options) => {
        if (name === 'syncom/blobPut' && args.stream !== undefined) timeouts.push(options?.timeout);
        return call.call(link, name, args, options);
      };
      return link;
    };
    const dialer = await open(t, syncom.memoryEngine(), { sync: { connect, autoStart: false } });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    const id = await dialer.insert({ title: 'a film' });
    const entry = await dialer.attachments.put(id, 'film.bin', pattern(100_000, 3));
    await waitUntil(() => host[DB].blobs.has(entry.digest));
    assert.strictEqual(timeouts.length, 1, 'the bytes went up as a stream');
    const [timeout] = timeouts;
    // No clock of the link's bounds an upload (a default of seconds failed a long one for good) — and a transport
    // that keeps a call's deadline on a timer of its own may round it up: wrpc by a thirty-second. A timer past
    // 2^31 − 1 ms is one of 1 ms, which fired every millisecond for as long as the upload lasted.
    assert.ok(Number.isSafeInteger(timeout) && timeout >= 24 * 60 * 60 * 1000, 'longer than any upload');
    assert.ok(Math.ceil((timeout * 33) / 32) <= 2 ** 31 - 1, 'a timer takes it, rounded up');
  });

  it('should ask the host for nothing a page named until the host answered for the page: a push on its way, or one that never arrived, is no refusal of its bytes', async (t) => {
    const host = await open(t, syncom.memoryEngine());
    const unit = host.sync.unit({ access: 'public' });
    // A link that holds the push naming an attachment at a gate, before the host sees it.
    const gate = { isArmed: false, open: null, reached: null, puts: 0 };
    gate.opened = new Promise((resolve) => void (gate.open = resolve));
    gate.waiting = new Promise((resolve) => void (gate.reached = resolve));
    const connect = () => {
      const link = new MemoryLink(unit, { streams: true });
      const { call } = link;
      link.call = async (name, args) => {
        if (name === 'syncom/blobPut') gate.puts++;
        if (gate.isArmed && name === 'syncom/push' && JSON.stringify(args).includes(FIELD)) {
          gate.isArmed = false;
          gate.reached();
          await gate.opened;
        }
        return call.call(link, name, args);
      };
      return link;
    };
    const reported = [];
    const dialer = await open(t, syncom.memoryEngine(), { sync: { connect, autoStart: false } });
    dialer.sync.on('error', (error) => reported.push([error.code, error.cause?.details?.check]));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    const id = await dialer.insert({ title: 'a film' });
    await dialer.sync.awaitInSync();
    gate.isArmed = true;
    const entry = await dialer.attachments.put(id, 'film.bin', pattern(50_000, 4));
    await gate.waiting;
    // The register is noted — the page is on its way — and the host does not hold it yet. A pass for bytes runs
    // now (told as a fetch or a peer's upload tells that these bytes landed): asked for now, the host would say
    // for good that nothing names them (404 NOT_NAMED is final), and the upload would be dropped.
    assert.strictEqual((await dialer[DB].kv.list('uploads')).length, 1);
    dialer.sync.adoptBlob(entry.digest);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepStrictEqual([gate.puts, reported], [0, []], 'nothing asked of the host for it');
    gate.open();
    await waitUntil(() => host[DB].blobs.has(entry.digest));
    await dialer.sync.awaitInSync();
    assert.deepStrictEqual(reported, []);
  });
});

describe('bytes that failed to go up are owed: tried again in their time, and the node is not in sync meanwhile', () => {
  // A host whose store takes every byte of an upload and fails at the commit while `seen.isDown` — a bucket that is
  // away for a while — and a dialer of it over a link that carries streams.
  const failing = async (t) => {
    const inner = memoryBlobs();
    const seen = { sessions: 0, bytes: 0, isDown: true };
    const store = {
      name: 'failing',
      remove: (path) => inner.remove(path),
      async open(path) {
        const blobs = await inner.open(path);
        return {
          ...blobs,
          async write(options) {
            seen.sessions++;
            const session = await blobs.write(options);
            return {
              async write(chunk) {
                seen.bytes += chunk.length;
                return session.write(chunk);
              },
              async commit(digest) {
                if (!seen.isDown) return session.commit(digest);
                await session.abort();
                throw Object.assign(new Error('SlowDown'), { code: 'ALX_ERR_BLOB_STORE_FAILED' });
              },
              abort: () => session.abort(),
            };
          },
        };
      },
    };
    const host = await open(t, blobsEngine(syncom.memoryEngine(), store));
    const gauges = [];
    const meter = {
      createCounter: () => ({ add() {} }),
      createHistogram: () => ({ record() {} }),
      createObservableGauge: (name) => ({ addCallback: (callback) => gauges.push([name, callback]) }),
    };
    const failures = [];
    const dialer = await open(t, syncom.memoryEngine(), {
      telemetry: createTelemetry({ meter }),
      sync: {
        connect: () => new MemoryLink(host.sync.unit({ access: 'public' }), { streams: true }),
        autoStart: false,
      },
    });
    dialer.sync.on('error', (error) => {
      if (error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED') failures.push(error);
    });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    // What the gauge of what is owed reads now, whichever reader was registered for it.
    const owed = () => {
      const read = [];
      for (const [name, callback] of gauges) {
        if (name === 'syncom.uploads.pending') callback({ observe: (value) => read.push(value) });
      }
      return read;
    };
    return { host, dialer, seen, failures, owed };
  };

  it('should send a blob that fails once a wait that doubles, not once a push: thirty writes are no thirty uploads', async (t) => {
    const { host, dialer, seen, failures, owed } = await failing(t);
    const id = await dialer.insert({ title: 'a film' });
    const entry = await dialer.attachments.put(id, 'film.bin', pattern(MIB, 5));
    await waitUntil(() => failures.length === 1);
    assert.deepStrictEqual(
      [failures[0].retry, failures[0].attempt, failures[0].cause.code, failures[0].cause.details?.check],
      [true, 1, 503, 'STORE_FAILED'],
    );
    // The user goes on typing: thirty small writes, each a push — and each ended in a pass that sent the blob whole
    // again once (thirty sessions and thirty mebibytes on the host, thirty errors). The clock stands meanwhile: over a
    // slow link they take longer than the blob waits, a second, and its time came before the last of them.
    const now = Date.now;
    t.after(() => void (Date.now = now));
    const at = now();
    Date.now = () => at;
    for (let i = 0; i < 30; i++) {
      await dialer.update(id, { title: `a film ${i}` });
      await dialer.sync.awaitDocumentPushed(id);
    }
    assert.deepStrictEqual([seen.sessions, seen.bytes, failures.length], [1, MIB, 1], 'not its time yet');
    assert.deepStrictEqual(owed(), [1]);
    // Its time comes — by the clock, with no timer of this node's — and a sign of life on the link takes it up: a
    // page of the host's feed. The wait doubles at every failure.
    let ahead = 0;
    Date.now = () => now() + ahead;
    for (let attempt = 2; attempt <= 4; attempt++) {
      // What the last failure waits at most: its base, doubled, a quarter more.
      ahead += 1250 * 2 ** (attempt - 2) + 50;
      await host.insert({ title: `a word from the host ${attempt}` });
      await waitUntil(() => failures.length === attempt);
      assert.strictEqual(failures[attempt - 1].attempt, attempt);
      // And not before: half the wait it has now, and another page — nothing goes.
      ahead += 375 * 2 ** (attempt - 1);
      await host.insert({ title: 'another word' });
      await dialer.sync.awaitInSync({ signal: AbortSignal.timeout(40) }).catch(() => {});
      assert.strictEqual(seen.sessions, attempt, `no upload before its time (attempt ${attempt})`);
    }
    // The store back: asked for now, it goes — and nothing is owed.
    seen.isDown = false;
    await dialer.sync.sync();
    await waitUntil(() => host[DB].blobs.has(entry.digest));
    await dialer.sync.awaitInSync();
    assert.deepStrictEqual([failures.length, owed()], [4, [0]]);
    assert.deepStrictEqual(dialer.sync.peers()[0].uploads, { queued: 0, waiting: 0, failed: 0 });
  });

  it('should not be in sync while bytes are owed: awaitInSync waits for them, and the peer is listed with what it is owed', async (t) => {
    const { host, dialer, seen, failures } = await failing(t);
    const id = await dialer.insert({ title: 'a film' });
    const entry = await dialer.attachments.put(id, 'film.bin', pattern(100_000, 6));
    await waitUntil(() => failures.length === 1);
    // The push went, no pass runs, and the bytes did not go: owed. (This was "in sync", with nothing pending.)
    let isInSync = false;
    const inSync = dialer.sync.awaitInSync().then(() => void (isInSync = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const [peer] = dialer.sync.peers();
    assert.deepStrictEqual(
      [isInSync, peer.pending, peer.uploads, peer.behind],
      [false, 1, { queued: 1, waiting: 0, failed: 1 }, false],
    );
    assert.strictEqual(await host[DB].blobs.has(entry.digest), false);
    // A register whose bytes this node lacks itself is no debt it can pay: it waits, and holds nobody up.
    await dialer.update(id, { [`${FIELD}/far.bin`]: { digest: 'c'.repeat(64), type: 'x/y', length: 3 } });
    seen.isDown = false;
    await dialer.sync.sync();
    await inSync;
    assert.strictEqual(await host[DB].blobs.has(entry.digest), true);
    assert.deepStrictEqual(dialer.sync.peers()[0].uploads, { queued: 1, waiting: 1, failed: 0 });
    assert.strictEqual(dialer.sync.peers()[0].pending, 0);
  });
});

describe('a peer is sent a few uploads at once, the smaller first', () => {
  // A host whose store says how many write sessions it holds at once and in which order blobs were committed, and
  // holds every chunk a turn of the timers — so the uploads that run together are seen to.
  const watching = async (t, unitOptions = {}) => {
    const inner = memoryBlobs();
    const seen = { atOnce: 0, most: 0, landed: [] };
    const store = {
      name: 'watching',
      remove: (path) => inner.remove(path),
      async open(path) {
        const blobs = await inner.open(path);
        return {
          ...blobs,
          async write(options) {
            seen.atOnce++;
            seen.most = Math.max(seen.most, seen.atOnce);
            const session = await blobs.write(options);
            let isOver = false;
            const over = () => {
              if (!isOver) seen.atOnce--;
              isOver = true;
            };
            return {
              async write(chunk) {
                await new Promise((resolve) => setTimeout(resolve, 2));
                return session.write(chunk);
              },
              async commit(digest) {
                const committed = await session.commit(digest);
                seen.landed.push(digest);
                over();
                return committed;
              },
              async abort() {
                over();
                return session.abort();
              },
            };
          },
        };
      },
    };
    const busy = [];
    const telemetry = {
      ...DISABLED,
      enabled: true,
      recordBlob: (direction, result) => {
        if (result === 'busy') busy.push(direction);
      },
    };
    const host = await open(t, blobsEngine(syncom.memoryEngine(), store), { telemetry });
    const unit = host.sync.unit({ access: 'public', limits: { bytesPerBlob: Infinity }, ...unitOptions });
    const reported = [];
    const dialer = await open(t, syncom.memoryEngine(), {
      sync: { connect: () => new MemoryLink(unit, { streams: true }), autoStart: false },
    });
    dialer.sync.on('error', (error) => reported.push([error.code, error.cause?.details?.check]));
    await dialer.sync.addNode({ url: 'mem://host' });
    return { host, dialer, seen, busy, reported };
  };
  // A record made before the node dialed, naming `sizes` blobs in that order.
  const offline = async (dialer, sizes) => {
    const id = await dialer.insert({ title: 'made offline' });
    const entries = [];
    for (let i = 0; i < sizes.length; i++) {
      entries.push(await dialer.attachments.put(id, `f${i}.bin`, pattern(sizes[i], 20 + i)));
    }
    return { id, entries };
  };

  it('should send three at once and the smaller first: a kilobyte does not wait behind the megabytes noted before it', async (t) => {
    const { host, dialer, seen, reported } = await watching(t);
    // Noted in this order: two large, then five small. One at a time, in that order, every small one landed only
    // once both large ones had.
    const { entries } = await offline(dialer, [3 * MIB, 2 * MIB, 1000, 3000, 2000, 5000, 4000]);
    await dialer.sync.start();
    await waitUntil(() => seen.landed.length === entries.length, { timeout: 30_000 });
    await dialer.sync.awaitInSync();
    assert.deepStrictEqual(reported, []);
    assert.strictEqual(seen.most, 3, 'never more than three sessions at once, and three where there is work for them');
    // The five small ones are the first five to land, and the largest is the last.
    const order = seen.landed.map((digest) => entries.findIndex((entry) => entry.digest === digest));
    assert.deepStrictEqual(order.slice(0, 5).sort(), [2, 3, 4, 5, 6]);
    assert.deepStrictEqual(order.slice(5), [1, 0]);
    for (const entry of entries) assert.strictEqual(await host[DB].blobs.has(entry.digest), true);
  });

  it('should send one at a time to a host that carries one upload a peer: told to wait once, and no failure of it', async (t) => {
    const { host, dialer, seen, busy, reported } = await watching(t, {
      limits: { bytesPerBlob: Infinity, blobsPerPeer: 1 },
    });
    const { entries } = await offline(dialer, [40_000, 30_000, 20_000, 10_000, 50_000, 60_000]);
    await dialer.sync.start();
    await waitUntil(() => seen.landed.length === entries.length, { timeout: 30_000 });
    await dialer.sync.awaitInSync();
    // The first three set out together; the host took one and told the other two to wait. No error of that: the
    // bound was this node's to find — and it sends one at a time from there on.
    assert.deepStrictEqual([reported, busy, seen.most], [[], ['received', 'received'], 1]);
    for (const entry of entries) assert.strictEqual(await host[DB].blobs.has(entry.digest), true);
    assert.deepStrictEqual(dialer.sync.peers()[0].uploads, { queued: 0, waiting: 0, failed: 0 });
  });
});

describe('a sweep sees every register that lands while it runs', () => {
  // A node whose blobs store holds the removal of `gate.at` until the gate opens: its sweep stands between its
  // scan and the rest of what it removes.
  const sweeping = async (t) => {
    const inner = memoryBlobs();
    const gate = { at: null, open: null, reached: null };
    gate.opened = new Promise((resolve) => void (gate.open = resolve));
    gate.waiting = new Promise((resolve) => void (gate.reached = resolve));
    const store = {
      name: 'slow',
      remove: (path) => inner.remove(path),
      async open(path) {
        const blobs = await inner.open(path);
        const remove = async (digest) => {
          if (digest === gate.at) {
            gate.reached();
            await gate.opened;
          }
          return blobs.remove(digest);
        };
        return { ...blobs, remove };
      },
    };
    const host = await open(t, blobsEngine(syncom.memoryEngine(), store));
    return { host, gate };
  };
  // Bytes no record names, kept by hand in the node's store — two of them, the first sorting before the second: a
  // sweep removes what it listed in that order.
  const strays = async (host) => {
    const found = [];
    for (let salt = 50; found.length < 2; salt++) {
      const bytes = pattern(300, salt);
      found.push({ bytes, digest: await hashBytes(bytes) });
    }
    found.sort((a, b) => (a.digest < b.digest ? -1 : 1));
    for (const stray of found) await host[DB].blobs.put(stray.digest, stray.bytes);
    return found;
  };

  it('should keep the bytes of a register a peer pushed while the sweep ran, the host having answered that it holds them', async (t) => {
    const { host, gate } = await sweeping(t);
    const { dialer, reported } = await dialHost(t, syncom.memoryEngine(), host);
    const id = await dialer.insert({ title: 'a record' });
    await dialer.sync.awaitInSync();
    await waitUntil(() => host.hasRecord(id));
    const [first, second] = await strays(host);
    // The host sweeps: it lists both blobs, reads every record — none names either — and begins to remove the first.
    gate.at = first.digest;
    const swept = host.attachments.sweep();
    await gate.waiting;
    // Meanwhile a peer attaches the very bytes of the second: the register is pushed, and the probe is answered
    // `have` — so nobody sends them again.
    const entry = await dialer.attachments.put(id, 'f.bin', second.bytes);
    assert.strictEqual(entry.digest, second.digest);
    await dialer.sync.awaitInSync();
    await waitUntil(async () => (await host.get(id))?.[FIELD]?.['f.bin']?.digest === second.digest);
    gate.open();
    assert.strictEqual((await swept).removed, 1, 'the first alone: the second was named while the sweep ran');
    assert.deepStrictEqual(
      [await host[DB].blobs.has(first.digest), await host[DB].blobs.has(second.digest), reported],
      [false, true, []],
    );
    assert.strictEqual((await host.attachments.get(id, 'f.bin', { fetch: false })).digest, second.digest);
  });

  it('should have a peer send the bytes again where the sweep is removing them as its register lands', async (t) => {
    const { host, gate } = await sweeping(t);
    const { dialer, reported } = await dialHost(t, syncom.memoryEngine(), host);
    const id = await dialer.insert({ title: 'a record' });
    await dialer.sync.awaitInSync();
    await waitUntil(() => host.hasRecord(id));
    const [stray] = await strays(host);
    // The sweep found the bytes unnamed and is removing them NOW — too late to leave them.
    gate.at = stray.digest;
    const swept = host.attachments.sweep();
    await gate.waiting;
    await dialer.attachments.put(id, 'f.bin', stray.bytes);
    await waitUntil(async () => (await host.get(id))?.[FIELD]?.['f.bin']?.digest === stray.digest);
    // The host's answer to the probe waits for the removal: answered before it, "I hold them" was true for a moment.
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.strictEqual(dialer.sync.peers()[0].uploads.queued, 1, 'not answered yet');
    gate.open();
    assert.strictEqual((await swept).removed, 2);
    await dialer.sync.awaitInSync();
    assert.deepStrictEqual([await host[DB].blobs.has(stray.digest), reported], [true, []]);
    assert.strictEqual((await host.attachments.get(id, 'f.bin', { fetch: false })).digest, stray.digest);
  });

  it('should keep the bytes of a register a restore() brought back while the sweep ran', async (t) => {
    const { host: db, gate } = await sweeping(t);
    const id = await db.insert({ title: 'a record' });
    const bytes = pattern(400, 77);
    const entry = await db.attachments.put(id, 'a.bin', bytes);
    await db.tag('v1');
    // The name goes; its bytes stay until a sweep — this one, which does not ask the tags.
    await db.attachments.remove(id, 'a.bin');
    // A stray that sorts before them, for the sweep to stand at.
    let stray = null;
    for (let salt = 90; stray === null; salt++) {
      const other = pattern(300, salt);
      const digest = await hashBytes(other);
      if (digest < entry.digest) stray = { bytes: other, digest };
    }
    await db[DB].blobs.put(stray.digest, stray.bytes);
    gate.at = stray.digest;
    const swept = db.attachments.sweep({ tags: false });
    await gate.waiting;
    // The scan read the record without the register. A patch brings it back: an op like any other, and heard.
    assert.ok((await db.restore(id, { tag: 'v1' })) > 0);
    assert.deepStrictEqual((await db.get(id))[FIELD]['a.bin'], entry);
    gate.open();
    assert.strictEqual((await swept).removed, 1, 'the stray alone');
    assert.strictEqual((await db.attachments.get(id, 'a.bin', { fetch: false })).digest, entry.digest);
  });
});

describe('a node that closes ends the transfers of blobs it makes and serves', () => {
  it('should end an upload it is taking and a download it is serving at close(), wait for both to let go, and take no byte for a database that closed', async (t) => {
    const taking = recording();
    const reads = tracking();
    // Two hosts, so that each store says its own: one takes an upload, the other serves a download.
    const up = await open(t, blobsEngine(syncom.memoryEngine(), taking.store));
    const bytes = pattern(3 * MIB, 3);
    const digest = await hashBytes(bytes);
    const id = await up.insert({ [`${FIELD}/f`]: { digest, type: 'application/octet-stream', length: bytes.length } });
    const link = new MemoryLink(up.sync.unit({ access: 'public' }), { streams: true });
    await link.call('syncom/hello', { node: 'peer-1', version: 1 });
    const stream = link.createStream('syncom/blobPut', bytes.length);
    const answered = link.call('syncom/blobPut', { digest, sid: id, name: 'f', stream: stream.id, size: bytes.length });
    answered.catch(() => {});
    await stream.writeAll(bytes.subarray(0, MIB + 5));
    await waitUntil(() => taking.seen.chunks.length > 0);
    // The upload is under way — a megabyte in — and the database closes.
    await up.close();
    // By the time close() answered, the call was answered (no refusal of the bytes: the stream broke) and its
    // session was gone.
    await assert.rejects(answered, refusalOf(503, 'STREAM_STALLED'));
    assert.deepStrictEqual([taking.seen.sessions, taking.seen.aborted], [1, 1]);
    // The peer's link is still up — the transport is the application's to close — and the rest of the bytes come:
    // nothing of them lands, and a call made now is told the host is closing. (The call went on into the engine
    // once: a closed database's store took the blob, and over SQLite its file was opened again for it.)
    await stream.writeAll(bytes.subarray(MIB + 5)).catch(() => {});
    const closing = refusalOf(503, 'CLOSING');
    await assert.rejects(link.call('syncom/blobPut', { digest, sid: id, name: 'f', size: bytes.length }), closing);
    await assert.rejects(link.call('syncom/blob', { digest, sid: id, name: 'f' }), closing);
    assert.strictEqual(await (await taking.inner.open(up[DB].path)).has(digest), false);
    assert.strictEqual(taking.seen.sessions, 1, 'no session was opened after the close');

    // A download being read out: the stream is let go of, and the reading of the store handed back.
    const down = await open(t, blobsEngine(syncom.memoryEngine(), reads.store));
    const film = pattern(8 * MIB, 4);
    const did = await down.insert({ title: 'a film' });
    const entry = await down.attachments.put(did, 'film.bin', [film]);
    const reader = new MemoryLink(down.sync.unit({ access: 'public' }), { streams: true });
    await reader.call('syncom/hello', { node: 'peer-2', version: 1 });
    reads.seen.opened = 0;
    reads.seen.released = 0;
    const answer = await reader.call('syncom/blob', { digest: entry.digest, sid: did, name: 'film.bin' });
    const readable = reader.stream(answer.id);
    const iterator = readable[Symbol.asyncIterator]();
    await iterator.next();
    assert.deepStrictEqual([reads.seen.opened, reads.seen.released], [1, 0], 'being read out');
    await down.close();
    assert.deepStrictEqual([reads.seen.opened, reads.seen.released], [1, 1], 'let go of by the time close() answered');
    // The reader hears that its sender let go; it is no end of the blob.
    const rest = async () => {
      let size = 0;
      for (;;) {
        const step = await iterator.next();
        if (step.done) return size;
        size += step.value.length;
      }
    };
    const got = await rest().then(
      (size) => size,
      () => -1,
    );
    assert.ok(got < film.length, 'never the whole');
  });

  it('should let go of a peer under an upload without calling it a failure, and send the bytes once it dials again', async (t) => {
    // A host whose store takes its time over every chunk: an upload stands in the middle when the dialer stops.
    const inner = memoryBlobs();
    const seen = { chunks: 0 };
    const store = {
      name: 'slow',
      remove: (path) => inner.remove(path),
      async open(path) {
        const blobs = await inner.open(path);
        return {
          ...blobs,
          async write(options) {
            const session = await blobs.write(options);
            const write = async (chunk) => {
              seen.chunks++;
              await new Promise((resolve) => setTimeout(resolve, 10));
              return session.write(chunk);
            };
            return { ...session, write };
          },
        };
      },
    };
    const host = await open(t, blobsEngine(syncom.memoryEngine(), store));
    const { dialer, reported } = await dialHost(t, syncom.memoryEngine(), host);
    const id = await dialer.insert({ title: 'a film' });
    const entry = await dialer.attachments.put(id, 'film.bin', pattern(4 * MIB, 8));
    await waitUntil(() => seen.chunks > 2);
    const started = Date.now();
    await dialer.sync.stop();
    assert.ok(Date.now() - started < 2000, 'the pass ended with the link: a stop does not wait for the bytes');
    assert.strictEqual(await host[DB].blobs.has(entry.digest), false);
    // No failure of the upload: the peer was let go of under it, and the entry waits on disk.
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepStrictEqual(
      reported.filter((error) => error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED'),
      [],
    );
    assert.strictEqual((await dialer[DB].kv.list('uploads')).length, 1);
    await dialer.sync.start();
    await waitUntil(() => host[DB].blobs.has(entry.digest), { timeout: 20_000 });
    await dialer.sync.awaitInSync();
    assert.strictEqual((await dialer[DB].kv.list('uploads')).length, 0);
  });
});

describe('a size is a peer’s word', () => {
  it('should ask the next peer where one names a size past what this node takes, and say so only where none served the blob', async (t) => {
    const honest = await open(t, syncom.memoryEngine());
    const liar = await open(t, syncom.memoryEngine());
    const asked = [];
    // A hub that answers every blob as larger than anything.
    const lying = { ...liar.sync.unit({ access: 'public' }) };
    lying.blob = {
      ...lying.blob,
      handler: async (context, args) => {
        asked.push('liar');
        const stream = context.client.createStream('syncom/blob', 2 ** 40);
        return { id: stream.id, size: 2 ** 40, digest: args.digest };
      },
    };
    const serving = { ...honest.sync.unit({ access: 'public' }) };
    const { handler } = serving.blob;
    serving.blob = {
      ...serving.blob,
      handler: (context, args) => {
        asked.push('honest');
        return handler(context, args);
      },
    };
    const id = await honest.insert({ title: 'a document' });
    const entry = await honest.attachments.put(id, 'a.txt', pattern(5000, 4));
    const units = new Map([
      ['mem://liar', lying],
      ['mem://honest', serving],
    ]);
    const dialer = await open(t, syncom.memoryEngine(), {
      sync: { connect: ({ url }) => new MemoryLink(units.get(url), { streams: true }), autoStart: false },
    });
    dialer.sync.on('error', () => {});
    await dialer.sync.addNode({ url: 'mem://liar' });
    await dialer.sync.addNode({ url: 'mem://honest' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    await waitUntil(() => dialer.hasRecord(id));
    // Whole, and as a stream: the liar's word is passed, and the honest hub serves the bytes.
    assert.strictEqual((await dialer.attachments.get(id, 'a.txt')).digest, entry.digest);
    assert.deepStrictEqual(asked, ['liar', 'honest']);
    await dialer[DB].blobs.remove(entry.digest);
    asked.length = 0;
    const read = await dialer.attachments.stream(id, 'a.txt');
    let size = 0;
    for await (const chunk of read.bytes) size += chunk.length;
    assert.deepStrictEqual([size, asked], [5000, ['liar', 'honest']]);
    // Where nobody serves it, the word of the one that named it too large is what the reader is told.
    await dialer[DB].blobs.remove(entry.digest);
    await honest[DB].blobs.remove(entry.digest);
    await assert.rejects(dialer.sync.fetchBlob(entry.digest, { sid: id, name: 'a.txt' }), {
      name: 'DataError',
      code: 'ALX_ERR_BLOB_TOO_LARGE',
    });
    await assert.rejects(dialer.sync.fetchBytes(entry.digest, { sid: id, name: 'a.txt' }), {
      code: 'ALX_ERR_BLOB_TOO_LARGE',
    });
  });
});

describe('a unit carries no more transfers of a blob at once than it was told', () => {
  // A host whose store holds a session's every write until the gate opens, and what its unit counted as busy.
  const gated = async (t, limits) => {
    const inner = memoryBlobs();
    const gate = { open: null, held: 0 };
    gate.opened = new Promise((resolve) => void (gate.open = resolve));
    const store = {
      name: 'gated',
      remove: (path) => inner.remove(path),
      async open(path) {
        const blobs = await inner.open(path);
        return {
          ...blobs,
          async write(options) {
            const session = await blobs.write(options);
            const write = async (chunk) => {
              gate.held++;
              await gate.opened;
              return session.write(chunk);
            };
            return { ...session, write };
          },
        };
      },
    };
    const busy = [];
    const telemetry = {
      ...DISABLED,
      enabled: true,
      recordBlob: (direction, result) => {
        if (result === 'busy') busy.push(direction);
      },
    };
    const host = await open(t, blobsEngine(syncom.memoryEngine(), store), { telemetry });
    const unit = host.sync.unit({ access: 'public', limits });
    const peer = async (node) => {
      const link = new MemoryLink(unit, { streams: true });
      await link.call('syncom/hello', { node, version: 1 });
      return link;
    };
    // A record naming `count` blobs no other record of this host names, each `[named, bytes]`.
    let salt = 0;
    const named = async (count) => {
      const registers = {};
      const blobs = [];
      for (let i = 0; i < count; i++) {
        const bytes = pattern(3000, ++salt);
        const digest = await hashBytes(bytes);
        registers[`${FIELD}/f${i}`] = { digest, type: 'application/octet-stream', length: bytes.length };
        blobs.push([{ digest, name: `f${i}` }, bytes]);
      }
      const id = await host.insert(registers);
      return blobs.map(([args, bytes]) => [{ ...args, sid: id, size: bytes.length }, bytes]);
    };
    return { host, gate, busy, peer, named };
  };
  const BUSY = refusalOf(503, 'BUSY');

  it('should answer 503 past blobsAtOnce or blobsPerPeer, to be asked again, and give a slot back when its transfer ends — kept, refused or cut', async (t) => {
    const { host, gate, busy, peer, named } = await gated(t, { blobsAtOnce: 2, blobsPerPeer: 1 });
    const blobs = await named(4);
    const first = await peer('first');
    const second = await peer('second');
    const third = await peer('third');
    // One upload a peer, two on the host: the third peer, and a second of the first, are told to ask again.
    const one = send(first, blobs[0][0], [blobs[0][1]]);
    await waitUntil(() => gate.held === 1);
    await assert.rejects(send(first, blobs[1][0], [blobs[1][1]]), BUSY);
    const two = send(second, blobs[1][0], [blobs[1][1]]);
    await waitUntil(() => gate.held === 2);
    await assert.rejects(send(third, blobs[2][0], [blobs[2][1]]), BUSY);
    assert.deepStrictEqual(busy, ['received', 'received']);
    // A probe moves no byte and takes no slot.
    assert.deepStrictEqual(await third.call('syncom/blobPut', blobs[2][0]), {
      digest: blobs[2][0].digest,
      have: false,
      stream: true,
    });
    gate.open();
    assert.deepStrictEqual([(await one).have, (await two).have], [true, true]);
    // Both slots are back: the peer that was told to wait is taken now, and the first peer's second too.
    assert.strictEqual((await send(third, blobs[2][0], [blobs[2][1]])).have, true);
    assert.strictEqual((await send(first, blobs[3][0], [blobs[3][1]])).have, true);
    // A refusal gives its slot back as a kept upload does: wrong bytes, then the right ones.
    const more = await named(1);
    await assert.rejects(send(first, more[0][0], [pattern(3000, 99)]), refusalOf(400, 'BLOB_MISMATCH'));
    assert.strictEqual((await send(first, more[0][0], [more[0][1]])).have, true);
    // A download holds a slot until its stream was read to the end.
    const reading = await first.call('syncom/blob', { digest: blobs[0][0].digest, sid: blobs[0][0].sid, name: 'f0' });
    await assert.rejects(
      first.call('syncom/blob', { digest: blobs[1][0].digest, sid: blobs[1][0].sid, name: 'f1' }),
      BUSY,
    );
    assert.strictEqual(busy.at(-1), 'served');
    let size = 0;
    for await (const chunk of first.stream(reading.id)) size += chunk.length;
    assert.strictEqual(size, 3000);
    await waitUntil(async () => {
      const answer = await first.call('syncom/blob', { digest: blobs[1][0].digest, sid: blobs[1][0].sid, name: 'f1' });
      for await (const chunk of first.stream(answer.id)) assert.ok(chunk.length > 0);
      return true;
    });
    assert.deepStrictEqual([host.sync.sessions().length >= 3, busy.length], [true, 3]);
  });

  it('should count nothing where the unit names neither limit, and take a whole number or Infinity for each', async (t) => {
    const { gate, busy, peer, named } = await gated(t, undefined);
    const blobs = await named(6);
    const link = await peer('eager');
    const sent = blobs.map(([args, bytes]) => send(link, args, [bytes]));
    await waitUntil(() => gate.held === 6);
    gate.open();
    for (const answer of await Promise.all(sent)) assert.strictEqual(answer.have, true);
    assert.deepStrictEqual(busy, []);
    const host = await open(t, syncom.memoryEngine());
    for (const limits of [{ blobsAtOnce: 1.5 }, { blobsPerPeer: 0 }, { blobsAtOnce: '4' }, { blobsPerPeer: -1 }]) {
      assert.throws(() => host.sync.unit({ limits }), INVALID_ARGUMENT, JSON.stringify(limits));
    }
    host.sync.unit({ limits: { blobsAtOnce: Infinity, blobsPerPeer: 3 } });
  });
});

describe('a blob’s bytes between a node and its host', () => {
  it('should write a peer’s stream into a session of the host’s store as it comes, and read the dialer’s store a part at a time: neither end holds the blob', async (t) => {
    const bytes = pattern(3 * MIB + 17);
    const hostSide = recording();
    const host = await open(t, blobsEngine(syncom.memoryEngine(), hostSide.store));
    const dialSide = recording();
    const dialer = await open(t, blobsEngine(syncom.memoryEngine(), dialSide.store), {
      sync: {
        connect: () => new MemoryLink(host.sync.unit({ access: 'public' }), { streams: true }),
        autoStart: false,
      },
    });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    const id = await dialer.insert({ title: 'with a film' });
    const entry = await dialer.attachments.put(id, 'film.bin', bytes);
    await waitUntil(() => host[DB].blobs.has(entry.digest));
    assert.ok(Buffer.from(await host[DB].blobs.get(entry.digest)).equals(Buffer.from(bytes)));
    // The host: one session, the pieces as the link carried them — none past 64 KiB — and no whole put.
    assert.strictEqual(hostSide.seen.sessions, 1);
    assert.strictEqual(hostSide.seen.puts, 0);
    assert.strictEqual(hostSide.seen.aborted, 0);
    assert.strictEqual(Math.max(...hostSide.seen.chunks), 65_536);
    assert.strictEqual(
      hostSide.seen.chunks.reduce((sum, length) => sum + length, 0),
      bytes.length,
    );
    // The dialer: its own put apart, the upload read the store as a stream and never whole.
    assert.strictEqual(dialSide.seen.reads, 1);
    assert.strictEqual(dialSide.seen.gets, 0);
  });

  it('should ask its store whether it holds a blob once for a small upload — at the probe — and again only for a stream worth not reading', async (t) => {
    // The host's store, its `has` counted.
    const inner = memoryBlobs();
    let asked = 0;
    const store = {
      name: 'asked',
      remove: (path) => inner.remove(path),
      async open(path) {
        const blobs = await inner.open(path);
        const has = async (digest) => {
          asked++;
          return blobs.has(digest);
        };
        return { ...blobs, has };
      },
    };
    const bytes = pattern(5000, 2);
    const { host, digest, named, peer } = await hosting(t, bytes, {
      engine: blobsEngine(syncom.memoryEngine(), store),
    });
    const size = bytes.length;
    // Over a stream: the probe asks, the call that carries the bytes does not ask again.
    const link = await peer();
    assert.deepStrictEqual(await link.call('syncom/blobPut', { ...named, size }), {
      digest,
      have: false,
      stream: true,
    });
    assert.deepStrictEqual(await send(link, { ...named, size }, [bytes]), { digest, have: true });
    assert.strictEqual(asked, 1);
    // As base64 in the call the same: the bytes are here already.
    await host[DB].blobs.remove(digest);
    asked = 0;
    const text = await peer({ streams: false });
    await text.call('syncom/blobPut', { ...named, size });
    const inline = { ...named, size, base64: Buffer.from(bytes).toString('base64') };
    assert.deepStrictEqual(await text.call('syncom/blobPut', inline), { digest, have: true });
    assert.strictEqual(asked, 1);
    assert.ok(Buffer.from(await host[DB].blobs.get(digest)).equals(Buffer.from(bytes)));
  });

  it('should answer a stream that broke on its way with 503, to be sent again, and bytes that are wrong with 400, for good — and keep nothing of either', async (t) => {
    const bytes = pattern(200_000);
    const warned = [];
    const logger = { warn: (event) => warned.push(event), error: () => {}, info: () => {}, debug: () => {} };
    const counted = [];
    const telemetry = { ...DISABLED, enabled: true, recordBlob: (direction, result) => void counted.push(result) };
    const { host, digest, named, peer } = await hosting(t, bytes, { logger, telemetry });
    const size = bytes.length;
    const empty = (await host[DB].estimate()).usage;
    const pieces = [bytes.subarray(0, 65_536), bytes.subarray(65_536, 131_072), bytes.subarray(131_072)];
    const stalled = refusalOf(503, 'STREAM_STALLED');
    const bad = refusalOf(400, 'BAD_BLOB');
    // The transport's own failures of the stream, as wrpc 3.1 words them: this reader idle too long (408), the
    // sender too far ahead of it (413: a peer whose wrpc does not pace). No word on the bytes.
    for (const code of [408, 413]) {
      const link = await peer({ failStream: ({ received }) => (received > 100_000 ? code : undefined) });
      await assert.rejects(send(link, { ...named, size }, pieces), stalled, String(code));
    }
    // The sender's doing: it let go of its stream, ended it short, ran it past its size, sent other bytes.
    const cut = send(await peer(), { ...named, size }, [pieces[0]], { end: false });
    cut.stream.terminate();
    await assert.rejects(cut, bad);
    await assert.rejects(send(await peer(), { ...named, size }, pieces.slice(0, 2)), bad);
    await assert.rejects(send(await peer(), { ...named, size }, [...pieces, Uint8Array.of(1)]), bad);
    await assert.rejects(send(await peer(), { ...named, size }, [pattern(size, 5)]), refusalOf(400, 'BLOB_MISMATCH'));
    // Nothing of any of them: no blob, and no part of a session left in the store.
    assert.strictEqual(await host[DB].blobs.has(digest), false);
    assert.strictEqual((await host[DB].estimate()).usage, empty);
    assert.strictEqual(await host[DB].blobs.collect({ olderThan: 0 }), 0);
    // A failure that is not the peer's doing is logged as one; a refusal is not a failure.
    const failed = warned.filter((event) => event.event === 'sync.blobPut.failed');
    assert.deepStrictEqual(
      failed.map((event) => [event.reason, event.digest, event.err.code]),
      [
        ['STREAM_STALLED', digest, 408],
        ['STREAM_STALLED', digest, 413],
      ],
    );
    // Whose upload it was, and of which record: a failure with a digest alone could be asked of nobody.
    assert.ok(failed.every((event) => event.sid === named.sid && event.node.startsWith('peer-')));
    const refused = warned.filter((event) => event.event === 'sync.blobPut.refused');
    assert.deepStrictEqual(
      refused.map((event) => [event.code, event.reason]),
      [
        [400, 'BAD_BLOB'],
        [400, 'BAD_BLOB'],
        [400, 'BAD_BLOB'],
        [400, 'BLOB_MISMATCH'],
      ],
    );
    // Counted apart: a stream that broke failed, a size that is not the stream's was refused, and bytes that are
    // not the digest's are a mismatch — as they are where this node fetches them.
    assert.deepStrictEqual(counted, ['failed', 'failed', 'refused', 'refused', 'refused', 'mismatch']);
    // A refusal names the blob it was about: the digest, the record, the name and the size, as the call said them.
    for (const event of refused) {
      assert.deepStrictEqual([event.digest, event.sid, event.name, event.size], [digest, named.sid, 'f', size]);
    }
    // They are a peer's words, so each is logged only where it is the shape it should be, and a text cut to a name's.
    warned.length = 0;
    const link = await peer();
    const put = (args) => link.call('syncom/blobPut', args);
    await assert.rejects(put({ ...named, name: 'no such', size }), refusalOf(404, 'NOT_NAMED'));
    await assert.rejects(put({ ...named, size: 2 ** 40 }), refusalOf(413, 'BLOB_TOO_LARGE'));
    const junk = { digest: 'x'.repeat(5000), sid: { $ne: null }, name: 'n'.repeat(5000), size: 'many' };
    await assert.rejects(put(junk), refusalOf(400, 'BAD_DIGEST'));
    await assert.rejects(link.call('syncom/blob', { ...named, name: 'no such' }), { code: 404 });
    assert.deepStrictEqual(
      warned.map(({ event, reason, digest: of, sid, name, size: said }) => [event, reason, of, sid, name, said]),
      [
        ['sync.blobPut.refused', 'NOT_NAMED', digest, named.sid, 'no such', size],
        ['sync.blobPut.refused', 'BLOB_TOO_LARGE', digest, named.sid, 'f', 2 ** 40],
        ['sync.blobPut.refused', 'BAD_DIGEST', null, null, 'n'.repeat(256), null],
        ['sync.blob.refused', 'BLOB_NOT_FOUND', digest, named.sid, 'no such', null],
      ],
    );
    // The same bytes, whole, are taken.
    assert.deepStrictEqual(await send(await peer(), { ...named, size }, pieces), { digest, have: true });
    assert.ok(Buffer.from(await host[DB].blobs.get(digest)).equals(Buffer.from(bytes)));
  });

  it('should answer a store that failed under an upload with 503 STORE_FAILED, the session gone, and take the bytes once it holds', async (t) => {
    const bytes = pattern(150_000);
    const { store, seen, inner } = recording();
    let isDown = true;
    const flaky = {
      ...store,
      async open(path) {
        const blobs = await store.open(path);
        return {
          ...blobs,
          async write(options) {
            const session = await blobs.write(options);
            return {
              ...session,
              async write(chunk) {
                if (isDown && seen.chunks.length >= 1) {
                  throw Object.assign(new Error('the disk is full'), { code: 'ENOSPC' });
                }
                return session.write(chunk);
              },
            };
          },
        };
      },
    };
    const warned = [];
    const logger = { warn: (event) => warned.push(event), error: () => {}, info: () => {}, debug: () => {} };
    const { host, digest, named, peer } = await hosting(t, bytes, {
      engine: blobsEngine(syncom.memoryEngine(), flaky),
      logger,
    });
    const size = bytes.length;
    const pieces = [bytes.subarray(0, 65_536), bytes.subarray(65_536, 131_072), bytes.subarray(131_072)];
    // The sender has not ended its stream yet: the host's answer lets go of it, and the sender is told to stop.
    const taking = send(await peer(), { ...named, size }, pieces, { end: false });
    await assert.rejects(taking, refusalOf(503, 'STORE_FAILED'));
    assert.deepStrictEqual(
      [taking.stream.closed, taking.stream.error.code],
      [true, 499],
      'the host let go of the stream',
    );
    assert.strictEqual(seen.aborted, 1);
    assert.strictEqual(inner.size(host[DB].path), 0);
    assert.strictEqual(warned.find((event) => event.event === 'sync.blobPut.failed').err.code, 'ENOSPC');
    isDown = false;
    assert.deepStrictEqual(await send(await peer(), { ...named, size }, pieces), { digest, have: true });
  });

  it('should take 64 MiB a blob where the unit says nothing, the unit’s own limit where it is lower, and what the store takes where the unit lifts it', async (t) => {
    const bytes = pattern(10);
    const sizes = async (setup, size) => {
      const link = await setup.peer();
      return link.call('syncom/blobPut', { ...setup.named, size }).then(
        (answer) => answer.have,
        (error) => `${error.code} ${error.details.check}`,
      );
    };
    // A store that takes gigabytes does not open a host to them unasked.
    const unsaid = await hosting(t, bytes);
    assert.strictEqual(unsaid.host[DB].blobs.maxBytes, 5 * 1024 * MIB);
    assert.strictEqual(await sizes(unsaid, MAX_BLOB_BYTES), false);
    assert.strictEqual(await sizes(unsaid, MAX_BLOB_BYTES + 1), '413 BLOB_TOO_LARGE');
    const lower = await hosting(t, bytes, { unit: { limits: { bytesPerBlob: 1000 } } });
    assert.strictEqual(await sizes(lower, 1000), false);
    assert.strictEqual(await sizes(lower, 1001), '413 BYTES_PER_BLOB');
    // Lifted, the store's own cap is the bound: five gibibytes in parts, a whole blob where the store keeps it whole.
    const lifted = await hosting(t, bytes, { unit: { limits: { bytesPerBlob: Infinity } } });
    assert.strictEqual(await sizes(lifted, 5 * 1024 * MIB), false);
    assert.strictEqual(await sizes(lifted, 5 * 1024 * MIB + 1), '413 BLOB_TOO_LARGE');
    const whole = await hosting(t, bytes, {
      engine: filesEngine(memory()),
      unit: { limits: { bytesPerBlob: Infinity } },
    });
    assert.strictEqual(whole.host[DB].blobs.maxBytes, undefined);
    assert.strictEqual(await sizes(whole, MAX_BLOB_BYTES), false);
    assert.strictEqual(await sizes(whole, MAX_BLOB_BYTES + 1), '413 BLOB_TOO_LARGE');
    // A higher limit than the store takes is the store's cap all the same.
    const higher = await hosting(t, bytes, { unit: { limits: { bytesPerBlob: 6 * 1024 * MIB } } });
    assert.strictEqual(await sizes(higher, 5 * 1024 * MIB + 1), '413 BLOB_TOO_LARGE');
  });

  it('should refuse an upload past the host’s limit at the probe, by the size the dialer says: no stream is announced and no byte crosses', async (t) => {
    const bytes = pattern(200_000);
    const host = await open(t, syncom.memoryEngine());
    let link = null;
    const dialSide = recording();
    const dialer = await open(t, blobsEngine(syncom.memoryEngine(), dialSide.store), {
      sync: {
        connect: () => {
          const unit = host.sync.unit({ access: 'public', limits: { bytesPerBlob: 100_000 } });
          link = new MemoryLink(unit, { streams: true });
          return link;
        },
        autoStart: false,
      },
    });
    const failures = [];
    dialer.sync.on('error', (error) => {
      if (error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED') failures.push(error);
    });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    const id = await dialer.insert({ title: 'too large for this host' });
    await dialer.attachments.put(id, 'large.bin', bytes);
    await waitUntil(() => failures.length > 0);
    assert.deepStrictEqual(
      [failures[0].retry, failures[0].cause.code, failures[0].cause.details?.check],
      [false, 413, 'BYTES_PER_BLOB'],
    );
    assert.deepStrictEqual(
      link.calls.filter((method) => method === 'syncom/blobPut'),
      ['syncom/blobPut'],
      'the probe alone: the size it said was enough',
    );
    // A whole part of the blob was never read for it, and it is not asked again.
    assert.strictEqual(dialSide.seen.gets, 0);
    await dialer.update(id, { title: 'pushed again' });
    await dialer.sync.awaitInSync();
    assert.strictEqual(link.calls.filter((method) => method === 'syncom/blobPut').length, 1);
    assert.strictEqual(failures.length, 1);
  });

  it('should keep an upload whose stream broke and send it again once it has waited or is asked for, and report it as a failure that is no refusal', async (t) => {
    const bytes = pattern(300_000);
    const host = await open(t, syncom.memoryEngine());
    let breaks = 1;
    const failStream = ({ received }) => (breaks > 0 && received > 150_000 ? ((breaks -= 1), 408) : undefined);
    const dialer = await open(t, syncom.memoryEngine(), {
      sync: {
        connect: () => new MemoryLink(host.sync.unit({ access: 'public' }), { streams: true, failStream }),
        autoStart: false,
      },
    });
    const failures = [];
    dialer.sync.on('error', (error) => {
      if (error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED') failures.push(error);
    });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    const id = await dialer.insert({ title: 'kept' });
    const entry = await dialer.attachments.put(id, 'kept.bin', bytes);
    await waitUntil(() => failures.length > 0);
    assert.deepStrictEqual(
      [failures[0].retry, failures[0].attempt, failures[0].cause.code, failures[0].cause.details?.check],
      [true, 1, 503, 'STREAM_STALLED'],
    );
    assert.strictEqual(await host[DB].blobs.has(entry.digest), false);
    // Owed: listed so, and this node is not in sync while it is.
    assert.deepStrictEqual(dialer.sync.peers()[0].uploads, { queued: 1, waiting: 0, failed: 1 });
    assert.strictEqual(dialer.sync.peers()[0].pending, 1);
    // The next push does not send it again at once: a blob that fails went up whole at every push once.
    await dialer.update(id, { title: 'pushed again' });
    await dialer.sync.awaitDocumentPushed(id);
    assert.strictEqual(await host[DB].blobs.has(entry.digest), false, 'not its time yet');
    // Asked for, it goes now.
    await dialer.sync.sync();
    await waitUntil(() => host[DB].blobs.has(entry.digest));
    assert.ok(Buffer.from(await host[DB].blobs.get(entry.digest)).equals(Buffer.from(bytes)));
    assert.strictEqual(failures.length, 1);
    await dialer.sync.awaitInSync();
    assert.deepStrictEqual(dialer.sync.peers()[0].uploads, { queued: 0, waiting: 0, failed: 0 });
  });

  it('should let go of the stream and report the store’s own error when the dialer’s store fails under an upload, never the host’s word on a stream cut short', async (t) => {
    const bytes = pattern(2 * MIB);
    const host = await open(t, syncom.memoryEngine());
    const { store } = recording();
    let isBroken = true;
    const broken = {
      ...store,
      async open(path) {
        const blobs = await store.open(path);
        return {
          ...blobs,
          async read(digest, range) {
            const reading = await blobs.read(digest, range);
            if (reading === null || !isBroken) return reading;
            const chunks = (async function* torn() {
              let handed = 0;
              for await (const chunk of reading.chunks) {
                if (handed++ === 1) {
                  throw Object.assign(new Error('a part is gone'), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
                }
                yield chunk;
              }
            })();
            return { size: reading.size, chunks };
          },
        };
      },
    };
    const dialer = await open(t, blobsEngine(syncom.memoryEngine(), broken), {
      sync: {
        connect: () => new MemoryLink(host.sync.unit({ access: 'public' }), { streams: true }),
        autoStart: false,
      },
    });
    const failures = [];
    dialer.sync.on('error', (error) => {
      if (error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED') failures.push(error);
    });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    const id = await dialer.insert({ title: 'torn' });
    const entry = await dialer.attachments.put(id, 'torn.bin', bytes);
    await waitUntil(() => failures.length > 0);
    // The host answered 400 to a stream its sender let go of; the dialer knows better why, and tries again.
    assert.deepStrictEqual([failures[0].retry, failures[0].cause.code], [true, 'ALX_ERR_BLOB_NOT_FOUND']);
    assert.strictEqual(await host[DB].blobs.has(entry.digest), false);
    isBroken = false;
    await dialer.sync.sync();
    await waitUntil(() => host[DB].blobs.has(entry.digest));
  });
});

describe('what a transfer of a blob leaves in telemetry', () => {
  // A writer of a test's: the spans it was handed, the blobs counted with whether each was timed, and what a gauge
  // reads now.
  const writing = () => {
    const spans = [];
    const counted = [];
    const readers = [];
    const writer = {
      ...DISABLED,
      enabled: true,
      withSpan: (name, attributes, fn) => {
        const span = { name, attributes: { ...attributes }, error: null, isEnded: false };
        spans.push(span);
        return fn(span);
      },
      recordError: (span, error) => {
        span.error = error;
      },
      endSpan: (span, attributes) => {
        Object.assign(span.attributes, attributes);
        span.isEnded = true;
      },
      recordBlob: (direction, result, bytes, elapsed) => void counted.push([`${direction}/${result}`, typeof elapsed]),
      gauges: (read) => void readers.push(read),
    };
    const gauge = (key) => readers.map((read) => read()[key]).find((value) => typeof value === 'number');
    // The spans of transfers, as `[name, size, via, result, error code, ended]`.
    const transfers = () =>
      spans
        .filter((span) => span.name.startsWith('syncom.blob.'))
        .map(({ name, attributes, error, isEnded }) => [
          name,
          attributes['syncom.blob.size'],
          attributes['syncom.via'],
          attributes['syncom.result'] ?? null,
          error === null ? null : error.code,
          isEnded,
        ]);
    return { writer, spans, counted, gauge, transfers };
  };

  it('should make a span of every transfer — its size, how the bytes went, how it ended — time it, and count the write session it holds open', async (t) => {
    const { writer, spans, counted, gauge, transfers } = writing();
    // The dialer's store, whose sessions hold their writes while the gate is closed.
    const inner = memoryBlobs();
    const gate = { open: null, held: 0, isClosed: false };
    gate.opened = new Promise((resolve) => void (gate.open = resolve));
    const store = {
      name: 'gated',
      remove: (path) => inner.remove(path),
      async open(path) {
        const blobs = await inner.open(path);
        const write = async (options) => {
          const session = await blobs.write(options);
          const held = async (chunk) => {
            if (gate.isClosed) {
              gate.held++;
              await gate.opened;
            }
            return session.write(chunk);
          };
          return { ...session, write: held };
        };
        return { ...blobs, write };
      },
    };
    const host = await open(t, syncom.memoryEngine());
    const unit = host.sync.unit({ access: 'public' });
    const dialer = await open(t, blobsEngine(syncom.memoryEngine(), store), {
      telemetry: writer,
      sync: { connect: () => new MemoryLink(unit, { streams: true }), autoStart: false },
    });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    // Up: one span, ended as it went, and the upload timed.
    const id = await dialer.insert({ title: 'a film' });
    await dialer.attachments.put(id, 'up.bin', pattern(70_000, 1));
    await dialer.sync.awaitInSync();
    assert.deepStrictEqual(transfers(), [['syncom.blob.upload', 70_000, 'link', 'ok', null, true]]);
    assert.deepStrictEqual(
      counted.filter(([what]) => what.startsWith('uploaded')),
      [['uploaded/ok', 'number']],
    );
    // Down, into a store that holds its writes: the span is open and a write session counted for as long as it is.
    const down = pattern(90_000, 2);
    const wrong = pattern(50_000, 3);
    const digests = [await hashBytes(down), await hashBytes(wrong)];
    await host.update(id, {
      [`${FIELD}/down.bin`]: { digest: digests[0], type: 'application/octet-stream', length: down.length },
      [`${FIELD}/wrong.bin`]: { digest: digests[1], type: 'application/octet-stream', length: wrong.length },
    });
    await host[DB].blobs.put(digests[0], down);
    // Other bytes under the second digest: what the host serves for it is not the blob.
    await host[DB].blobs.put(digests[1], pattern(50_000, 4));
    await waitUntil(async () => (await dialer.get(id))?._attachments?.['wrong.bin'] !== undefined);
    spans.length = 0;
    assert.strictEqual(gauge('sessions'), 0);
    gate.isClosed = true;
    const fetching = dialer.sync.fetchBlob(digests[0], { sid: id, name: 'down.bin' });
    await waitUntil(() => gate.held === 1);
    assert.strictEqual(gauge('sessions'), 1);
    assert.deepStrictEqual(transfers(), [['syncom.blob.download', 90_000, 'link', null, null, false]]);
    gate.open();
    assert.deepStrictEqual(await fetching, { size: 90_000, via: 'mem://host' });
    assert.strictEqual(gauge('sessions'), 0);
    assert.deepStrictEqual(transfers(), [['syncom.blob.download', 90_000, 'link', 'ok', null, true]]);
    assert.deepStrictEqual(counted.at(-1), ['fetched/ok', 'number']);
    // A transfer that failed ends its span as failed, with why.
    spans.length = 0;
    await assert.rejects(dialer.sync.fetchBlob(digests[1], { sid: id, name: 'wrong.bin' }), { failed: 1 });
    assert.deepStrictEqual(transfers(), [
      ['syncom.blob.download', 50_000, 'link', 'failed', 'ALX_ERR_BLOB_MISMATCH', true],
    ]);
    assert.strictEqual(gauge('sessions'), 0);
  });

  it('should count a blob as served when its last piece went, not when its stream was announced: a reader that lets go was served none', async (t) => {
    const { writer, counted } = writing();
    const bytes = pattern(3 * MIB, 5);
    const { host, digest, named, peer } = await hosting(t, bytes, { telemetry: writer });
    await host[DB].blobs.put(digest, bytes);
    const link = await peer();
    const served = () => counted.filter(([what]) => what.startsWith('served'));
    // Announced, a few pieces written, and the reader gone: counted as it ended, and as what it was.
    const first = await link.call('syncom/blob', named);
    await new Promise((resolve) => void setTimeout(resolve, 20));
    assert.deepStrictEqual(served(), [], 'a stream announced is no blob served');
    link.stream(first.id).terminate();
    await waitUntil(() => served().length === 1);
    assert.deepStrictEqual(served(), [['served/failed', 'undefined']]);
    // Read to its end: served, and timed.
    const second = await link.call('syncom/blob', named);
    let size = 0;
    for await (const chunk of link.stream(second.id)) size += chunk.length;
    assert.strictEqual(size, bytes.length);
    await waitUntil(() => served().length === 2);
    assert.deepStrictEqual(served()[1], ['served/ok', 'number']);
  });
});

describe('a blob going up beside the pushes', () => {
  it('should send the bytes on a chain of their own: a write made while a large blob goes up reaches the host before the blob does, and awaitInSync waits for the bytes', async (t) => {
    const bytes = pattern(3 * MIB);
    // A host whose store holds an upload at its first chunk until the test lets it through.
    const { store } = recording();
    let release = null;
    let reached = null;
    const held = new Promise((resolve) => {
      reached = resolve;
    });
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const gated = {
      ...store,
      async open(path) {
        const blobs = await store.open(path);
        return {
          ...blobs,
          async write(options) {
            const session = await blobs.write(options);
            return {
              ...session,
              async write(chunk) {
                reached();
                await gate;
                return session.write(chunk);
              },
            };
          },
        };
      },
    };
    const host = await open(t, blobsEngine(syncom.memoryEngine(), gated));
    const dialer = await open(t, syncom.memoryEngine(), {
      sync: {
        connect: () => new MemoryLink(host.sync.unit({ access: 'public' }), { streams: true }),
        autoStart: false,
      },
    });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    const id = await dialer.insert({ title: 'with a film' });
    const entry = await dialer.attachments.put(id, 'film.bin', bytes);
    await held;
    // The upload is under way and held. A write made now is pushed, taken and acknowledged all the same.
    const meanwhile = await dialer.insert({ title: 'written meanwhile' });
    await dialer.sync.awaitDocumentPushed(meanwhile);
    assert.strictEqual(await host.hasRecord(meanwhile), true);
    assert.strictEqual(await host[DB].blobs.has(entry.digest), false);
    // Not in sync while bytes go up, and the peer is listed with something pending.
    let isInSync = false;
    const inSync = (async () => {
      await dialer.sync.awaitInSync();
      isInSync = true;
    })();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.strictEqual(isInSync, false);
    assert.strictEqual(dialer.sync.peers()[0].pending, 1);
    release();
    await inSync;
    assert.strictEqual(await host[DB].blobs.has(entry.digest), true);
    assert.strictEqual(dialer.sync.peers()[0].pending, 0);
  });

  it('should tell a transfer from its start to its end to whoever listens — a step once a mebibyte at most — in both directions, over a stream and over a text link', async (t) => {
    const bytes = pattern(3 * MIB + 17);
    const host = await open(t, syncom.memoryEngine());
    const connect = (streams) => () => new MemoryLink(host.sync.unit({ access: 'public' }), { streams });
    const dialer = await open(t, syncom.memoryEngine(), { sync: { connect: connect(true), autoStart: false } });
    const told = [];
    dialer.sync.on('transfer', (event) => told.push(event));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    const id = await dialer.insert({ title: 'with a film' });
    const entry = await dialer.attachments.put(id, 'film.bin', bytes);
    await dialer.sync.awaitInSync();
    // (`via`: over the link — a stream, or the call's own base64 — and not by a URL the host signed.)
    const of = {
      url: 'mem://host',
      digest: entry.digest,
      sid: id,
      attachment: 'film.bin',
      via: 'link',
      size: bytes.length,
    };
    assert.deepStrictEqual(told, [
      { direction: 'upload', ...of, bytes: 0, phase: 'start' },
      { direction: 'upload', ...of, bytes: 16 * 65_536, phase: 'progress' },
      { direction: 'upload', ...of, bytes: 32 * 65_536, phase: 'progress' },
      { direction: 'upload', ...of, bytes: 48 * 65_536, phase: 'progress' },
      { direction: 'upload', ...of, bytes: bytes.length, phase: 'end' },
    ]);
    // Down again, into the store: the same count of the same bytes, the other way.
    const steps = (direction) => [
      [direction, 'start', 0],
      [direction, 'progress', 16 * 65_536],
      [direction, 'progress', 32 * 65_536],
      [direction, 'progress', 48 * 65_536],
      [direction, 'end', bytes.length],
    ];
    told.length = 0;
    await dialer[DB].blobs.remove(entry.digest);
    await dialer.sync.fetchBlob(entry.digest, { sid: id, name: 'film.bin' });
    assert.deepStrictEqual(
      told.map((event) => [event.direction, event.phase, event.bytes]),
      steps('download'),
    );
    assert.ok(
      told.every((event) => event.sid === id && event.attachment === 'film.bin' && event.size === bytes.length),
    );
    // A whole fetch is told the same: `attachments.get()` of a blob this node lacks said nothing of its bytes.
    told.length = 0;
    await dialer[DB].blobs.remove(entry.digest);
    assert.strictEqual((await dialer.attachments.get(id, 'film.bin')).bytes.length, bytes.length);
    assert.deepStrictEqual(
      told.map((event) => [event.direction, event.phase, event.bytes]),
      steps('download'),
    );
    // Over a text link the bytes are one message: its start and its end. A blob of no bytes is told the same.
    const texting = await open(t, syncom.memoryEngine(), { sync: { connect: connect(false), autoStart: false } });
    const words = [];
    texting.sync.on('transfer', (event) => words.push([event.attachment, event.phase, event.bytes, event.size]));
    await texting.sync.addNode({ url: 'mem://host' });
    await texting.sync.start();
    await texting.sync.awaitInitialReplication();
    const note = await texting.insert({ title: 'small' });
    await texting.attachments.put(note, 'small.bin', pattern(5000));
    await texting.attachments.put(note, 'empty.bin', new Uint8Array(0));
    await texting.sync.awaitInSync();
    assert.deepStrictEqual(words.sort(), [
      ['empty.bin', 'end', 0, 0],
      ['empty.bin', 'start', 0, 0],
      ['small.bin', 'end', 5000, 5000],
      ['small.bin', 'start', 0, 5000],
    ]);
  });

  it('should say that a transfer failed, with why, and list the transfers in flight: a listener is not left at the last step of one that broke', async (t) => {
    const bytes = pattern(3 * MIB, 2);
    const digest = await hashBytes(bytes);
    const host = await open(t, syncom.memoryEngine());
    const id = await host.insert({
      [`${FIELD}/f`]: { digest, type: 'application/octet-stream', length: bytes.length },
    });
    await host[DB].blobs.put(digest, bytes);
    // The transport fails the host's stream two mebibytes in; the second link is whole.
    let isFailing = true;
    const failStream = ({ received }) => (isFailing && received > 2 * MIB ? 408 : undefined);
    const connect = () => new MemoryLink(host.sync.unit({ access: 'public' }), { streams: true, failStream });
    const dialer = await open(t, syncom.memoryEngine(), { sync: { connect, autoStart: false } });
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    await waitUntil(() => dialer.hasRecord(id));
    const told = [];
    const flying = [];
    dialer.sync.on('transfer', (event) => {
      told.push(event);
      // What is in flight as each word comes: the transfer itself until its end, none after.
      flying.push(dialer.sync.transfers());
    });
    assert.deepStrictEqual(dialer.sync.transfers(), []);
    await assert.rejects(dialer.sync.fetchBlob(digest, { sid: id, name: 'f' }), {
      code: 'ALX_ERR_BLOB_NOT_FOUND',
      failed: 1,
    });
    // Its start, the steps it made, and then — in place of a silence — that it failed, how far it was, and why.
    const phases = told.map((event) => event.phase);
    assert.deepStrictEqual([phases[0], phases[1], phases.at(-1)], ['start', 'progress', 'failed']);
    assert.ok(phases.slice(1, -1).every((phase) => phase === 'progress'));
    const last = told.at(-1);
    assert.ok(last.bytes >= MIB && last.bytes < bytes.length, `${last.bytes} of ${bytes.length}`);
    assert.strictEqual(last.error.code, 408);
    assert.ok(told.slice(0, -1).every((event) => !('error' in event)));
    // In flight from its start, with how far it is — a copy, not the transfer — and gone the moment it ended.
    const of = {
      direction: 'download',
      url: 'mem://host',
      digest,
      sid: id,
      attachment: 'f',
      via: 'link',
      size: bytes.length,
    };
    assert.deepStrictEqual(flying[0], [{ ...of, bytes: 0 }]);
    assert.deepStrictEqual(flying[1], [{ ...of, bytes: 16 * 65_536 }]);
    assert.deepStrictEqual([flying.at(-1), dialer.sync.transfers()], [[], []]);
    // Fetched again over a link that holds: a transfer of its own, from its start.
    isFailing = false;
    told.length = 0;
    await dialer.sync.fetchBlob(digest, { sid: id, name: 'f' });
    assert.deepStrictEqual([told[0].phase, told.at(-1).phase, told.at(-1).bytes], ['start', 'end', bytes.length]);
  });
});

describe('a node asks one peer for a few blobs at once, and a peer that says wait is no peer without the blob', () => {
  const ID = 'gallery';
  const URL = 'mem://gallery';
  const settled = () => new Promise((resolve) => void setTimeout(resolve, 30));
  // A host whose one record names `count` blobs, behind a store whose reads wait for the gate (`gate.read`: the
  // digests in the order the store was asked), and a node that dials it. `results` are the outcomes each end counted.
  const gallery = async (t, count, { limits } = {}) => {
    const inner = memoryBlobs();
    const gate = { open: null, read: [] };
    gate.opened = new Promise((resolve) => void (gate.open = resolve));
    const store = {
      name: 'gated',
      remove: (path) => inner.remove(path),
      async open(path) {
        const blobs = await inner.open(path);
        return {
          ...blobs,
          async read(digest, range) {
            gate.read.push(digest);
            await gate.opened;
            return blobs.read(digest, range);
          },
        };
      },
    };
    const results = { host: [], dialer: [] };
    const counting = (side) => ({
      ...DISABLED,
      enabled: true,
      recordBlob: (direction, result) => void results[side].push(`${direction}/${result}`),
    });
    const host = await open(t, blobsEngine(syncom.memoryEngine(), store), { telemetry: counting('host') });
    const registers = {};
    const blobs = [];
    for (let i = 0; i < count; i++) {
      const bytes = pattern(3000, i + 1);
      const digest = await hashBytes(bytes);
      registers[`${FIELD}/f${i}`] = { digest, type: 'application/octet-stream', length: bytes.length };
      await host[DB].blobs.put(digest, bytes);
      blobs.push({ digest, name: `f${i}` });
    }
    await host.set(ID, registers);
    const unit = host.sync.unit({ access: 'public', limits });
    const links = [];
    const dialer = await open(t, syncom.memoryEngine(), {
      telemetry: counting('dialer'),
      sync: {
        connect: () => {
          links.push(new MemoryLink(unit, { streams: true }));
          return links.at(-1);
        },
        autoStart: false,
      },
    });
    await dialer.sync.addNode({ url: URL });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    await waitUntil(() => dialer.hasRecord(ID));
    const link = links.at(-1);
    const asked = () => link.calls.filter((method) => method === 'syncom/blob').length;
    const fetch = (blob) => dialer.sync.fetchBlob(blob.digest, { sid: ID, name: blob.name });
    const digests = blobs.map((blob) => blob.digest);
    return { dialer, unit, link, gate, blobs, digests, results, asked, fetch };
  };
  const FETCHED = { size: 3000, via: URL };

  it('should ask a peer for six blobs at a time however many are read together, in the order they were asked for, and fetch them all', async (t) => {
    const { dialer, gate, blobs, digests, results, asked, fetch } = await gallery(t, 20);
    const fetching = blobs.map(fetch);
    await waitUntil(() => gate.read.length === 6);
    await settled();
    assert.strictEqual(asked(), 6, 'six calls out, fourteen waiting their turn');
    assert.deepStrictEqual(gate.read, digests.slice(0, 6));
    gate.open();
    for (const answer of await Promise.all(fetching)) assert.deepStrictEqual(answer, FETCHED);
    assert.strictEqual(asked(), 20);
    assert.deepStrictEqual(gate.read, digests, 'first come, first served');
    for (const digest of digests) assert.strictEqual(await dialer[DB].blobs.has(digest), true);
    assert.deepStrictEqual(
      results.host.filter((result) => result !== 'served/ok'),
      [],
    );
  });

  it('should ask again, in its turn, a peer that said to wait while others of its asks were in flight, and send that peer fewer at once from then on', async (t) => {
    const { dialer, gate, blobs, digests, results, asked, fetch } = await gallery(t, 20, {
      limits: { blobsPerPeer: 2 },
    });
    const fetching = blobs.map(fetch);
    // Six set out, the host carries two for one peer: the rest are told to wait, until two are in flight and no more.
    await waitUntil(() => gate.read.length === 2);
    await settled();
    const told = results.host.filter((result) => result === 'served/busy').length;
    assert.ok(told >= 4, `${told} told to wait`);
    assert.strictEqual(asked(), 2 + told, 'nobody asks on while the host is busy with this node');
    gate.open();
    for (const answer of await Promise.all(fetching)) assert.deepStrictEqual(answer, FETCHED);
    // Told to wait is neither a failure nor a miss, and what was found of the host holds: two at a time, none refused.
    assert.strictEqual(results.host.filter((result) => result === 'served/busy').length, told);
    assert.strictEqual(asked(), 20 + told);
    assert.deepStrictEqual(
      results.dialer.filter((result) => result !== 'fetched/ok'),
      [],
    );
    for (const digest of digests) assert.strictEqual(await dialer[DB].blobs.has(digest), true);
    // And an ask told to wait opened no reading of the host's store: twenty blobs, twenty readings.
    assert.strictEqual(gate.read.length, 20);
  });

  it('should say that the peer told it to wait, never that nobody holds the blob, where a peer asked alone is busy — a host’s 503 and a transport’s 429 alike', async (t) => {
    const { dialer, unit, link, gate, blobs, results, fetch } = await gallery(t, 3, { limits: { blobsAtOnce: 1 } });
    gate.open();
    // Another peer of the unit holds its one slot: a download announced and not read yet.
    const other = new MemoryLink(unit, { streams: true });
    await other.call('syncom/hello', { node: 'other', version: 1 });
    const held = await other.call('syncom/blob', { digest: blobs[0].digest, sid: ID, name: blobs[0].name });
    const waiting = (code, reason) => (error) => {
      assert.strictEqual(error.code, 'ALX_ERR_BLOB_NOT_FOUND');
      assert.deepStrictEqual(
        [error.asked, error.busy, error.cause.code, error.cause.details?.check],
        [1, 1, code, reason],
      );
      assert.match(error.message, /1 said to wait/);
      return true;
    };
    await assert.rejects(fetch(blobs[1]), waiting(503, 'BUSY'));
    assert.deepStrictEqual(results.dialer, ['fetched/busy']);
    // The slot given back, the same blob is served.
    for await (const chunk of other.stream(held.id)) assert.ok(chunk.length > 0);
    await waitUntil(() => fetch(blobs[1]).then(Boolean, () => false));
    // The transport's own refusal — wrpc answers 429 past the streams a connection carries — reads the same.
    const call = link.call.bind(link);
    link.call = async (method, args) => {
      if (method !== 'syncom/blob') return call(method, args);
      throw Object.assign(new Error('Too many streams'), { code: 429 });
    };
    await assert.rejects(fetch(blobs[2]), waiting(429, undefined));
    link.call = call;
    assert.deepStrictEqual(await fetch(blobs[2]), FETCHED);
    // And a blob nobody holds is still said so: no peer told this node to wait for it.
    await assert.rejects(dialer.sync.fetchBlob('0'.repeat(64), { sid: ID, name: 'none' }), (error) => {
      assert.deepStrictEqual([error.code, error.asked, error.busy], ['ALX_ERR_BLOB_NOT_FOUND', 1, 0]);
      assert.match(error.message, /No connected peer holds blob/);
      return true;
    });
    assert.strictEqual(results.dialer.at(-1), 'fetched/missing');
  });
});

describe('a blob fetched from a peer', () => {
  const NAME = 'f';
  const ID = 'shared-record';
  // A host that holds the record ID naming `bytes` under NAME, and the bytes — over `engine`.
  const holding = async (t, bytes, { engine = syncom.memoryEngine(), held = bytes } = {}) => {
    const host = await open(t, engine);
    const digest = await hashBytes(bytes);
    await host.set(ID, { [`${FIELD}/${NAME}`]: { digest, type: 'application/octet-stream', length: bytes.length } });
    if (held !== null) await host[DB].blobs.put(digest, held);
    return host;
  };
  // A node that dials every host of `hosts` (a Map of url to database), each over a link with `hazards(url)`.
  const dialing = async (t, hosts, { engine = syncom.memoryEngine(), hazards = () => ({}), logger = false } = {}) => {
    const links = new Map();
    const dialer = await open(t, engine, {
      logger,
      sync: {
        connect: (node) => {
          const unit = hosts.get(node.url).sync.unit({ access: 'public' });
          const link = new MemoryLink(unit, { streams: true, ...hazards(node.url) });
          links.set(node.url, link);
          return link;
        },
        autoStart: false,
      },
    });
    for (const url of hosts.keys()) await dialer.sync.addNode({ url });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    await waitUntil(() => dialer.hasRecord(ID));
    return { dialer, links };
  };
  const asked = (link) => link.calls.filter((method) => method === 'syncom/blob').length;
  const named = { sid: ID, name: NAME };

  it('should serve a blob from the host’s store a part at a time and write it into a session of the dialer’s: neither end holds it, and one transfer serves everyone who asks meanwhile', async (t) => {
    const bytes = pattern(3 * MIB + 17);
    const digest = await hashBytes(bytes);
    const hostSide = recording();
    const host = await holding(t, bytes, { engine: blobsEngine(syncom.memoryEngine(), hostSide.store) });
    const dialSide = recording();
    const { dialer, links } = await dialing(t, new Map([['mem://h', host]]), {
      engine: blobsEngine(syncom.memoryEngine(), dialSide.store),
    });
    hostSide.seen.gets = 0;
    const [one, two] = await Promise.all([dialer.sync.fetchBlob(digest, named), dialer.sync.fetchBlob(digest, named)]);
    assert.deepStrictEqual(one, { size: bytes.length, via: 'mem://h' });
    assert.strictEqual(two, one, 'the same transfer');
    assert.strictEqual(asked(links.get('mem://h')), 1);
    assert.ok(Buffer.from(await dialer[DB].blobs.get(digest)).equals(Buffer.from(bytes)));
    // The host read its store as a stream, never whole; the dialer wrote one session, in the link's pieces.
    assert.deepStrictEqual([hostSide.seen.reads, hostSide.seen.gets], [1, 0]);
    assert.deepStrictEqual([dialSide.seen.sessions, dialSide.seen.puts, dialSide.seen.aborted], [1, 0, 0]);
    assert.strictEqual(Math.max(...dialSide.seen.chunks), 65_536);
    // Fetched, the next one who asks is a new transfer: nothing is remembered past its end.
    await dialer[DB].blobs.remove(digest);
    assert.deepStrictEqual(await dialer.sync.fetchBlob(digest, named), one);
    assert.strictEqual(asked(links.get('mem://h')), 2);
  });

  it('should ask the next peer when a stream breaks on its way or the bytes are wrong — a broken stream never called a mismatch — and keep nothing of either', async (t) => {
    const bytes = pattern(400_000);
    const digest = await hashBytes(bytes);
    const warned = [];
    const logger = { warn: (event) => warned.push(event), error: () => {}, info: () => {}, debug: () => {} };
    // Three hosts in the order they are asked: one whose stream the transport fails, one that holds other bytes
    // under the digest, one that is right.
    const hosts = new Map([
      ['mem://stalls', await holding(t, bytes)],
      ['mem://lies', await holding(t, bytes, { held: pattern(400_000, 9) })],
      ['mem://right', await holding(t, bytes)],
    ]);
    const dialSide = recording();
    const { dialer, links } = await dialing(t, hosts, {
      engine: blobsEngine(syncom.memoryEngine(), dialSide.store),
      logger,
      hazards: (url) =>
        url === 'mem://stalls' ? { failStream: ({ received }) => (received > 200_000 ? 408 : undefined) } : {},
    });
    assert.deepStrictEqual(await dialer.sync.fetchBlob(digest, named), { size: 400_000, via: 'mem://right' });
    assert.deepStrictEqual([...links.values()].map(asked), [1, 1, 1]);
    const mismatches = warned.filter((event) => event.event === 'sync.blob.mismatch');
    assert.deepStrictEqual(
      mismatches.map((event) => event.url),
      ['mem://lies'],
      'the stream that broke said nothing of the bytes',
    );
    // The peer whose stream broke is said too, with what broke it: it was passed without a word.
    const failures = warned.filter((event) => event.event === 'sync.blob.fetch.failed');
    assert.deepStrictEqual(
      failures.map(({ url, digest: of, outcome, err }) => [url, of, outcome, err.code]),
      [['mem://stalls', digest, 'failed', 408]],
    );
    assert.deepStrictEqual([dialSide.seen.sessions, dialSide.seen.aborted], [3, 2]);
    assert.strictEqual(dialSide.inner.size(dialer[DB].path), 1);
    assert.ok(Buffer.from(await dialer[DB].blobs.get(digest)).equals(Buffer.from(bytes)));
    // None of the two that failed: not found, the last reason kept.
    await dialer[DB].blobs.remove(digest);
    await hosts.get('mem://right')[DB].blobs.remove(digest);
    await assert.rejects(dialer.sync.fetchBlob(digest, named), (error) => {
      assert.deepStrictEqual([error.code, error.asked, error.cause.code], ['ALX_ERR_BLOB_NOT_FOUND', 3, 404]);
      // Two of the three failed on the way — a stream, wrong bytes — and that is what the fetch says.
      assert.deepStrictEqual([error.failed, error.busy], [2, 0]);
      assert.match(error.message, /3 asked, 0 said to wait, 2 failed/);
      return true;
    });
  });

  it('should tell a fetch that failed on the way from a blob nobody holds: in the log, in the count and on the reader’s error', async (t) => {
    const bytes = pattern(300_000, 4);
    const digest = await hashBytes(bytes);
    const warned = [];
    const logger = { warn: (event) => warned.push(event), error: () => {}, info: () => {}, debug: () => {} };
    const counted = [];
    const telemetry = {
      ...DISABLED,
      enabled: true,
      recordBlob: (direction, result) => void counted.push(`${direction}/${result}`),
    };
    const hosts = new Map([['mem://breaks', await holding(t, bytes)]]);
    const links = new Map();
    const dialer = await open(t, syncom.memoryEngine(), {
      logger,
      telemetry,
      sync: {
        connect: (node) => {
          const unit = hosts.get(node.url).sync.unit({ access: 'public' });
          // The transport fails the host's stream a third of the way: this reader idle too long, as wrpc says it.
          const failStream = ({ received }) => (received > 100_000 ? 408 : undefined);
          links.set(node.url, new MemoryLink(unit, { streams: true, failStream }));
          return links.get(node.url);
        },
        autoStart: false,
      },
    });
    await dialer.sync.addNode({ url: 'mem://breaks' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    await waitUntil(() => dialer.hasRecord(ID));
    const failure = (fields) => (error) => {
      assert.strictEqual(error.code, 'ALX_ERR_BLOB_NOT_FOUND');
      assert.deepStrictEqual([error.asked, error.failed, error.busy, error.cause.code], [1, 1, 0, 408]);
      for (const key of Object.keys(fields)) assert.strictEqual(error[key], fields[key], key);
      return true;
    };
    await assert.rejects(dialer.sync.fetchBlob(digest, named), failure({ digest }));
    assert.deepStrictEqual(
      warned.map(({ event, url, outcome }) => [event, url, outcome]),
      [['sync.blob.fetch.failed', 'mem://breaks', 'failed']],
    );
    assert.deepStrictEqual(counted, ['fetched/failed'], 'never missing: the host holds it');
    // A reader of the attachment is told the same: the reason is not lost between the fetch and the plugin.
    for (const read of [
      () => dialer.attachments.get(ID, NAME),
      async () => (await dialer.attachments.stream(ID, NAME)).bytes,
    ]) {
      await assert.rejects(read, (error) => {
        assert.match(error.message, /are not here, and no connected peer served them \(1 asked\)/);
        return failure({ digest, sid: ID, attachment: NAME })(error);
      });
    }
    // A blob nobody holds is still said so, with no failure in it.
    await hosts.get('mem://breaks')[DB].blobs.remove(digest);
    warned.length = 0;
    await assert.rejects(dialer.sync.fetchBlob(digest, named), (error) => {
      assert.deepStrictEqual([error.asked, error.failed, error.busy, error.cause.code], [1, 0, 0, 404]);
      assert.match(error.message, /No connected peer holds blob/);
      return true;
    });
    assert.deepStrictEqual([warned, counted.at(-1)], [[], 'fetched/missing']);
  });

  it('should answer a blob past four mebibytes over a text link with 413 NEEDS_STREAM, and one within it inline', async (t) => {
    const large = pattern(4 * MIB + 1);
    const hostSide = recording();
    const host = await holding(t, large, { engine: blobsEngine(syncom.memoryEngine(), hostSide.store) });
    const fits = pattern(4 * MIB, 3);
    const fitsDigest = await hashBytes(fits);
    await host.update(ID, {
      [`${FIELD}/fits`]: { digest: fitsDigest, type: 'application/octet-stream', length: fits.length },
    });
    await host[DB].blobs.put(fitsDigest, fits);
    const { dialer } = await dialing(t, new Map([['mem://text', host]]), { hazards: () => ({ streams: false }) });
    await waitUntil(async () => (await dialer.get(ID))?._attachments?.fits !== undefined);
    hostSide.seen.gets = 0;
    await assert.rejects(dialer.sync.fetchBlob(await hashBytes(large), named), (error) => {
      assert.deepStrictEqual(
        [error.code, error.cause.code, error.cause.details?.check],
        ['ALX_ERR_BLOB_NOT_FOUND', 413, 'NEEDS_STREAM'],
      );
      return true;
    });
    assert.strictEqual(hostSide.seen.gets, 0, 'refused by its size, never read whole');
    assert.deepStrictEqual(await dialer.sync.fetchBlob(fitsDigest, { sid: ID, name: 'fits' }), {
      size: 4 * MIB,
      via: 'mem://text',
    });
  });

  it('should say a blob is larger than this node’s store takes once every peer said so, and throw this node’s own store’s failure with no other peer asked', async (t) => {
    const bytes = pattern(300_000);
    const digest = await hashBytes(bytes);
    const hosts = new Map([
      ['mem://one', await holding(t, bytes)],
      ['mem://two', await holding(t, bytes)],
    ]);
    // A store that takes a thousand bytes a blob.
    const small = recording();
    const capped = {
      ...small.store,
      open: async (path) => ({ ...(await small.store.open(path)), maxBytes: 1000 }),
    };
    const first = await dialing(t, hosts, { engine: blobsEngine(syncom.memoryEngine(), capped) });
    await assert.rejects(first.dialer.sync.fetchBlob(digest, named), {
      name: 'DataError',
      code: 'ALX_ERR_BLOB_TOO_LARGE',
      details: { length: 300_000, max: 1000 },
    });
    // A size is a peer's word, so the second host was asked too: both said the same, and that is the answer.
    assert.deepStrictEqual([...first.links.values()].map(asked), [1, 1]);
    assert.strictEqual(small.seen.sessions, 0, 'refused by the size the hosts said');
    // A store that fails under the fetch.
    const flaky = recording();
    const failing = {
      ...flaky.store,
      async open(path) {
        const blobs = await flaky.store.open(path);
        return {
          ...blobs,
          async write(options) {
            const session = await blobs.write(options);
            return {
              ...session,
              async write() {
                throw Object.assign(new Error('the disk is full'), { code: 'ENOSPC' });
              },
            };
          },
        };
      },
    };
    const second = await dialing(t, hosts, { engine: blobsEngine(syncom.memoryEngine(), failing) });
    await assert.rejects(second.dialer.sync.fetchBlob(digest, named), { code: 'ENOSPC' });
    assert.deepStrictEqual([...second.links.values()].map(asked), [1, 0]);
    assert.strictEqual(flaky.seen.aborted, 1);
  });

  it('should fetch a blob whole with fetchBytes, kept in the store where there is one, and refuse fetchBlob on a node whose engine keeps no blobs', async (t) => {
    const bytes = pattern(100_000);
    const digest = await hashBytes(bytes);
    const hosts = new Map([['mem://h', await holding(t, bytes)]]);
    const { dialer } = await dialing(t, hosts);
    const fetched = await dialer.sync.fetchBytes(digest, named);
    assert.ok(fetched instanceof Uint8Array && Buffer.from(fetched).equals(Buffer.from(bytes)));
    assert.strictEqual(await dialer[DB].blobs.has(digest), true);
    for (const fetch of ['fetchBlob', 'fetchBytes']) {
      await assert.rejects(dialer.sync[fetch]('nope'), {
        name: 'ArgumentError',
        message: new RegExp(`^${fetch}\\(\\) takes a digest`),
      });
      await assert.rejects(dialer.sync[fetch](digest, { sid: ID }), { name: 'ArgumentError' });
    }
    // An engine without a blobs store: the bytes are answered whole, and there is nowhere to fetch a blob into.
    const plain = syncom.memoryEngine();
    const without = Object.freeze({
      name: 'no-blobs',
      capabilities: Object.freeze({ ...plain.capabilities, blobs: false }),
      open: async (path, options) => {
        const { blobs, ...rest } = await plain.open(path, options);
        return Object.freeze(rest);
      },
      remove: (path) => plain.remove(path),
    });
    const bare = await syncom.createDatabase({
      engine: without,
      path: 'bare',
      logger: false,
      sync: {
        connect: () => new MemoryLink(hosts.get('mem://h').sync.unit({ access: 'public' }), { streams: true }),
        autoStart: false,
      },
    });
    t.after(() => bare.close().catch(() => {}));
    await bare.sync.addNode({ url: 'mem://h' });
    await bare.sync.start();
    await bare.sync.awaitInitialReplication();
    await waitUntil(() => bare.hasRecord(ID));
    assert.strictEqual((await bare.sync.fetchBytes(digest, named)).length, 100_000);
    await assert.rejects(bare.sync.fetchBlob(digest, named), {
      name: 'SyncomError',
      code: 'ALX_ERR_BLOBS_UNSUPPORTED',
    });
  });
});

describe('a host that cannot tell now which record names a blob', () => {
  // A logger that keeps its records by event.
  const listening = () => {
    const lines = [];
    const keep = (level) => (entry) => void lines.push([level, entry]);
    return {
      logger: { debug: keep('debug'), info: keep('info'), warn: keep('warn'), error: keep('error') },
      of: (event) => lines.filter(([, entry]) => entry.event === event),
    };
  };
  // A host that knows its peers' scopes, whose scope function throws while `trouble.isOn` and it is asked of a blob's
  // record — the store of rights away for a moment — and never as the host takes an op.
  const troubled = async (t) => {
    const trouble = { isOn: false };
    const { logger, of } = listening();
    const scope = (sid, data) => {
      if (trouble.isOn) throw new Error('the rights are away');
      return data.team ?? '*';
    };
    const host = await open(t, syncom.memoryEngine(), { logger, sync: { scope } });
    return { host, trouble, of };
  };

  it('should have an upload sent again where the host could not read whose the record is, never dropped for good', async (t) => {
    const { host, trouble, of } = await troubled(t);
    const unit = host.sync.unit({ scopes: () => ['a'] });
    // The trouble lasts for the calls of a blob alone: the record itself is pushed and taken.
    const connect = () => {
      const link = new MemoryLink(unit, { streams: true });
      const { call } = link;
      link.call = async (name, args) => {
        if (name === 'syncom/blobPut') trouble.isOn = trouble.isDown === true;
        try {
          return await call.call(link, name, args);
        } finally {
          trouble.isOn = false;
        }
      };
      return link;
    };
    trouble.isDown = true;
    const failures = [];
    const dialer = await open(t, syncom.memoryEngine(), {
      sync: { connect, autoStart: false, scope: (sid, data) => data.team ?? '*' },
    });
    dialer.sync.on('error', (error) => {
      if (error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED') failures.push(error);
    });
    await dialer.sync.addNode({ url: 'mem://host', scopes: ['a'] });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    const id = await dialer.insert({ title: 'a film', team: 'a' });
    const { digest } = await dialer.attachments.put(id, 'film.bin', pattern(50_000, 3));
    await waitUntil(() => failures.length === 1);
    assert.deepStrictEqual(
      [failures[0].retry, failures[0].cause.code, failures[0].cause.details?.check],
      [true, 503, 'STORE_FAILED'],
      'no word on the bytes: they are owed',
    );
    const [[level, line]] = of('sync.blob.failed');
    assert.deepStrictEqual(
      [level, line.operation, line.digest, line.sid, line.node, line.err.message],
      ['warn', 'scope', digest, id, dialer.nodeId, 'the rights are away'],
    );
    assert.deepStrictEqual(of('sync.blobPut.refused'), [], 'no refusal');
    // The rights are back: asked for now, the bytes go up.
    trouble.isDown = false;
    await dialer.sync.sync();
    await waitUntil(() => host[DB].blobs.has(digest));
    await dialer.sync.awaitInSync();
    assert.strictEqual(failures.length, 1);
  });

  it('should answer a blob asked of it 503 while the record does not read, and 404 for one nothing names', async (t) => {
    const bytes = pattern(1000, 7);
    const { logger, of } = listening();
    // A medium that fails to read a record while it is away.
    const inner = syncom.memoryEngine();
    let isAway = false;
    const engine = {
      ...inner,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        const away =
          (read) =>
          (...args) =>
            isAway ? Promise.reject(Object.assign(new Error('the disk is away'), { code: 'EIO' })) : read(...args);
        const { records } = db;
        return { ...db, records: { ...records, get: away(records.get), getMany: away(records.getMany) } };
      },
    };
    // A cache of one record: the one asked about is read from the medium.
    const host = await open(t, engine, { logger, cache: { max: 1 } });
    const digest = await hashBytes(bytes);
    const type = 'application/octet-stream';
    const sid = await host.insert({ [`${FIELD}/f`]: { digest, type, length: bytes.length } });
    await host.insert({ title: 'read last' });
    await host[DB].blobs.put(digest, bytes);
    const named = { digest, sid, name: 'f' };
    const link = new MemoryLink(host.sync.unit({ access: 'public' }), { streams: true });
    await link.call('syncom/hello', { node: 'a peer', version: 1 });
    isAway = true;
    await assert.rejects(link.call('syncom/blob', named), refusalOf(503, 'STORE_FAILED'));
    await assert.rejects(link.call('syncom/blobPut', { ...named, size: 1000 }), refusalOf(503, 'STORE_FAILED'));
    assert.deepStrictEqual(
      of('sync.blob.failed').map(([level, line]) => [level, line.operation, line.sid, line.err.code]),
      [
        ['warn', 'record', sid, 'EIO'],
        ['warn', 'record', sid, 'EIO'],
      ],
    );
    await assert.rejects(link.call('syncom/blob', { ...named, sid: 'nobody' }), refusalOf(404, 'BLOB_NOT_FOUND'));
    isAway = false;
    assert.strictEqual((await link.call('syncom/blobPut', { ...named, size: 1000 })).have, true);
  });
});
