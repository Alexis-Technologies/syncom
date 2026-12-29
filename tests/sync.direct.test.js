'use strict';

// A blob's bytes straight to and from where a host's store keeps them (src/sync/blobs/direct.js): the host answers a URL
// its store signed (`unit({ direct })`), and a dialer that asks for one (`sync.direct`) fetches it with the
// platform's fetch — over stores whose URLs are a server of this process (tests/utils/presign-store.js). The
// options of both sides, what a URL is held to, a download that passes through no host, and the link taking over
// where a URL does not give the bytes.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const syncom = require('../src/all/all.js');
const { attachments } = require('../src/attachments/attachments.js');
const { blobsEngine, memoryBlobs } = require('../src/blobs/blobs.js');
const { dialerDirect, directGet, directPut } = require('../src/sync/blobs/direct.js');
const { responseOf } = require('../src/blobs/response.js');
const browserBody = require('../src/sync/blobs/direct-body.browser.js');
const { isPublicHost, PIECE } = require('../src/sync/blobs/direct-body.js');

const isPublicBrowserHost = browserBody.isPublicHost;
const { DB } = require('../src/symbols.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');
const { createPresignStore } = require('./utils/presign-store.js');
const { pattern } = require('./suites/blobs.js');
const { runBlobStoreTests } = require('./suites/blob-store.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');
const { DISABLED } = require('../src/telemetry/writer.js');
const { refusalOf } = require('./utils/refusal.js');

const MIB = 1024 * 1024;
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const FAILED = { name: 'SyncomError', code: 'ALX_ERR_DIRECT_FAILED' };
let n = 0;
const open = async (t, engine, options = {}) => {
  const db = await syncom.createDatabase({
    engine,
    path: `direct-${++n}`,
    logger: false,
    defer: 0,
    plugins: [attachments()],
    ...options,
  });
  t.after(() => db.close().catch(() => {}));
  return db;
};
const whole = async (chunks) => {
  const parts = [];
  for await (const chunk of chunks) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
};
// A host over a store that signs, with what its server was asked and what it warned of.
const hosting = async (t, unitOptions = { direct: true }) => {
  const signing = await createPresignStore(t);
  const warned = [];
  const logger = { info: () => {}, debug: () => {}, error: () => {}, warn: (event) => warned.push(event) };
  const engine = blobsEngine(syncom.memoryEngine(), signing.store);
  const host = await open(t, engine, { logger });
  const unit = host.sync.unit({ access: 'public', limits: { bytesPerBlob: Infinity }, ...unitOptions });
  return { ...signing, host, unit, warned, engine, path: `direct-${n}` };
};
// A dialer of `unit`, with the calls its link made; `streams` says whether the link carries binary streams.
const dialing = async (t, unit, { direct, streams = false, logger = false, engine = syncom.memoryEngine() } = {}) => {
  const calls = [];
  const links = [];
  const connect = () => {
    const link = new MemoryLink(unit, { streams });
    links.push(link);
    const { call } = link;
    link.call = (name, args) => {
      calls.push([name, args]);
      return call.call(link, name, args);
    };
    return link;
  };
  const sync = { connect, autoStart: false };
  if (direct !== undefined) sync.direct = direct;
  const db = await open(t, engine, { sync, logger });
  await db.sync.addNode({ url: 'mem://host' });
  await db.sync.start();
  await db.sync.awaitInitialReplication();
  return { db, calls, links };
};

describe('a direct transfer', () => {
  it('should take sync.direct and unit({ direct }) as true, false or their options, and refuse a host whose store signs nothing', async (t) => {
    assert.strictEqual(dialerDirect(undefined), null);
    assert.strictEqual(dialerDirect(false), null);
    assert.strictEqual(dialerDirect({ get: false, put: false }), null);
    const both = dialerDirect(true);
    assert.deepStrictEqual(
      { get: both.get, put: both.put, timeout: both.timeout, origins: [...both.origins] },
      { get: true, put: true, timeout: 30_000, origins: [] },
    );
    assert.strictEqual(both.fetch, globalThis.fetch);
    const fetcher = async () => new Response('');
    const own = dialerDirect({ put: false, fetch: fetcher, origins: ['http://127.0.0.1:9000'], timeout: 5 });
    assert.deepStrictEqual([own.get, own.put, own.fetch, own.timeout], [true, false, fetcher, 5]);
    assert.deepStrictEqual([...own.origins], ['http://127.0.0.1:9000']);
    for (const direct of [
      'yes',
      7,
      { get: 'yes' },
      { put: 1 },
      { fetch: 'fetch' },
      { timeout: 0 },
      { timeout: 1.5 },
      { timeout: 2 ** 31 },
      { origins: 'https://a.example' },
      { origins: ['a.example'] },
      { origins: ['https://a.example/'] },
      { origins: ['https://a.example/path'] },
      { origins: [7] },
      { expires: 60 },
    ]) {
      assert.throws(() => dialerDirect(direct), INVALID_ARGUMENT, JSON.stringify(direct));
      await assert.rejects(
        syncom.createDatabase({ engine: syncom.memoryEngine(), path: `bad-${++n}`, logger: false, sync: { direct } }),
        INVALID_ARGUMENT,
      );
    }
    // The host's side: both ways for a minute by default, a link an hour at most.
    const signing = await createPresignStore(t);
    const host = await open(t, blobsEngine(syncom.memoryEngine(), signing.store));
    for (const direct of [true, {}, { get: false }, { put: false, expires: 5, maxExpires: 10 }, { expires: 604_800 }]) {
      assert.strictEqual(typeof host.sync.unit({ direct }).blob.handler, 'function');
    }
    for (const direct of [
      'yes',
      { get: 1 },
      { expires: 0 },
      { expires: 1.5 },
      { expires: 604_801 },
      { maxExpires: 604_801 },
      { expires: 100, maxExpires: 50 },
      { origins: [] },
    ]) {
      assert.throws(() => host.sync.unit({ direct }), INVALID_ARGUMENT, JSON.stringify(direct));
    }
    // A store that signs no URLs: said when the unit is made. Neither way asked for is no direct at all.
    const plain = await open(t, blobsEngine(syncom.memoryEngine(), memoryBlobs()));
    assert.throws(() => plain.sync.unit({ direct: true }), { ...INVALID_ARGUMENT, message: /signs no URLs/ });
    assert.strictEqual(typeof plain.sync.unit({ direct: false }).blob.handler, 'function');
    assert.strictEqual(typeof plain.sync.unit({ direct: { get: false, put: false } }).blob.handler, 'function');
  });

  it('should ask a URL only of an origin named where any is — else https, to no address and no private name — follow it nowhere, send no header but the store’s own and a type of bytes, and give up where no byte moves', async (t) => {
    const { store, origin, hazard, requests } = await createPresignStore(t);
    const blobs = await store.open('/policy');
    const bytes = pattern(300_000, 2);
    const digest = sha(bytes);
    await blobs.put(digest, bytes);
    const options = dialerDirect({ origins: [origin], timeout: 2000 });
    const signed = async () => ({ ...(await blobs.presign.get(digest, { expiresIn: 60 })), size: bytes.length });
    // The URL itself.
    const got = await directGet(options, await signed());
    assert.strictEqual(got.size, bytes.length);
    assert.strictEqual(sha(await whole(got.chunks)), digest);
    // A download nobody reads is let go of — the body cancelled, the timer cleared — whether or not a chunk was
    // asked for, by whoever holds the reading: its chunks have one iterator.
    const cancelled = [];
    const answered = async () => {
      const body = new ReadableStream({
        pull: (controller) => controller.enqueue(new Uint8Array(1000)),
        cancel: () => void cancelled.push('cancelled'),
      });
      return new Response(body, { status: 200 });
    };
    const lone = dialerDirect({ fetch: answered, timeout: 60_000 });
    const unread = await directGet(lone, { url: 'https://bucket.example/blob', size: 1000 });
    assert.strictEqual(unread.chunks[Symbol.asyncIterator](), unread.chunks[Symbol.asyncIterator]());
    await unread.chunks[Symbol.asyncIterator]().return();
    await unread.chunks[Symbol.asyncIterator]().return();
    assert.deepStrictEqual(cancelled, ['cancelled']);
    assert.deepStrictEqual(await unread.chunks[Symbol.asyncIterator]().next(), { done: true, value: undefined });
    const { url } = await signed();
    for (const bad of [
      url.replace('127.0.0.1', 'localhost'),
      url.replace('http://', 'http://user:pass@'),
      'https://user@bucket.example/x',
      'ftp://bucket.example/x',
      'file:///etc/passwd',
      'not a url',
      undefined,
      7,
    ]) {
      await assert.rejects(directGet(options, { url: bad, size: 1 }), { ...FAILED, reason: 'url' }, String(bad));
    }
    await assert.rejects(directGet(dialerDirect(true), { url, size: 1 }), { ...FAILED, reason: 'url' });
    assert.strictEqual(requests.length, 1, 'none of them was asked');
    // Origins named are the WHOLE list: https of another origin is none, and neither is a `blob:` URL whose origin
    // is a named one — no request to it.
    for (const bad of [
      'https://bucket.example/blob',
      `blob:${origin}/3f2a`,
      `${origin.replace('http:', 'https:')}/x`,
    ]) {
      await assert.rejects(directGet(options, { url: bad, size: 1 }), { ...FAILED, reason: 'url' }, bad);
    }
    // A fetch that says what it was asked with.
    const asked = [];
    const fetcher = async (target, init) => {
      asked.push([String(target), init]);
      return new Response(new Uint8Array([1, 2, 3]));
    };
    // No origin named: https alone, and under Node.js to nothing a host could name inside this node's network — an
    // address written as numbers in any way a URL takes one, a loopback, a name of a private network. None is asked.
    const anywhere = dialerDirect({ fetch: fetcher });
    for (const bad of [
      'https://10.0.0.7:6443/api/v1/secrets',
      'https://169.254.169.254/latest/api/token',
      'https://127.0.0.1/x',
      'https://2130706433/x',
      'https://0x7f.1/x',
      'https://[::1]/x',
      'https://[fd00::1]:9000/x',
      'https://localhost/x',
      'https://db.localhost:8443/x',
      'https://metadata/x',
      'https://vault.internal/x',
      'https://nas.local./x',
      'https://files.corp/x',
      'https://printer.home.arpa/x',
      'http://bucket.example/blob',
    ]) {
      await assert.rejects(directGet(anywhere, { url: bad, size: 1 }), { ...FAILED, reason: 'url' }, bad);
      await assert.rejects(
        directPut(anywhere, { url: bad, method: 'PUT', headers: {} }, { size: 0, chunks: [] }),
        FAILED,
        bad,
      );
    }
    assert.deepStrictEqual(asked, []);
    // A browser has its own rules for those: its half names every host public (the page stands in no server's network).
    assert.deepStrictEqual(
      [
        isPublicBrowserHost('10.0.0.7'),
        isPublicHost('10.0.0.7'),
        isPublicHost('bucket.example'),
        isPublicHost('s3.eu-central-1.amazonaws.com'),
      ],
      [true, false, true, true],
    );
    const over = await directGet(anywhere, {
      url: 'https://bucket.example/blob?sig=1',
      size: 3,
    });
    assert.deepStrictEqual([...(await whole(over.chunks))], [1, 2, 3]);
    assert.strictEqual(asked[0][0], 'https://bucket.example/blob?sig=1');
    assert.deepStrictEqual(
      [asked[0][1].method, asked[0][1].redirect, asked[0][1].credentials, asked[0][1].signal instanceof AbortSignal],
      ['GET', 'error', 'omit', true],
    );
    // What the store answers that is no blob: its status; a redirect is followed nowhere; a URL past its time.
    hazard.status = 503;
    await assert.rejects(directGet(options, await signed()), { ...FAILED, reason: 'status', statusCode: 503 });
    hazard.redirect = 'https://elsewhere.example/';
    await assert.rejects(directGet(options, await signed()), { ...FAILED, reason: 'network' });
    hazard.redirect = null;
    const brief = { ...(await blobs.presign.get(digest, { expiresIn: -1 })), size: bytes.length };
    await assert.rejects(directGet(options, brief), { ...FAILED, reason: 'status', statusCode: 403 });
    // A body cut on its way fails the read of it; one that stands still is given up.
    hazard.cut = true;
    const torn = await directGet(options, await signed());
    await assert.rejects(whole(torn.chunks), { ...FAILED, reason: 'network' });
    hazard.cut = false;
    hazard.hang = true;
    const quick = dialerDirect({ origins: [origin], timeout: 80 });
    await assert.rejects(directGet(quick, await signed()), { ...FAILED, reason: 'stalled' });
    hazard.hang = false;
    // A reader that leaves lets go of the body.
    const left = await directGet(options, await signed());
    for await (const chunk of left.chunks) {
      assert.ok(chunk.length > 0);
      break;
    }
    // An upload: a PUT with the headers the host said, each a type or the store's own.
    const fresh = pattern(200_000, 5);
    const asyncReading = () => ({
      size: fresh.length,
      chunks: (async function* chunks() {
        yield fresh.subarray(0, 70_000);
        yield fresh.subarray(70_000);
      })(),
    });
    const put = await blobs.presign.put(sha(fresh), { length: fresh.length, expiresIn: 60 });
    assert.strictEqual(await directPut(options, put, asyncReading()), true);
    assert.strictEqual(await blobs.has(sha(fresh)), true);
    assert.deepStrictEqual(await blobs.presign.check(sha(fresh)), { size: fresh.length, sha256: sha(fresh) });
    const sent = requests.at(-1);
    assert.deepStrictEqual(
      [sent.method, sent.status, sent.headers['content-length'], sent.headers.cookie],
      ['PUT', 200, String(fresh.length), undefined],
    );
    for (const bad of [
      { ...put, method: 'POST' },
      { ...put, method: 'DELETE' },
      { ...put, headers: { ...put.headers, authorization: 'Bearer x' } },
      { ...put, headers: { ...put.headers, cookie: 'a=b' } },
      { ...put, headers: { ...put.headers, host: 'elsewhere' } },
      { ...put, headers: { 'x-amz-meta': 7 } },
      // The type is bytes: a PUT is no request with a body of the host's choosing.
      { ...put, headers: { ...put.headers, 'content-type': 'application/json' } },
      { ...put, headers: { ...put.headers, 'content-type': 'application/octet-stream; charset=utf-8' } },
      { ...put, headers: null },
      { ...put, url: 'http://elsewhere.example/put' },
    ]) {
      await assert.rejects(directPut(options, bad, asyncReading()), { ...FAILED, reason: 'url' });
    }
    // What the store refuses is its status — other bytes than the URL was signed for, another length; a source that
    // fails is the request's failure.
    const other = await blobs.presign.put(sha(bytes), { length: fresh.length, expiresIn: 60 });
    await assert.rejects(directPut(options, other, asyncReading()), { ...FAILED, reason: 'status', statusCode: 400 });
    const longer = await blobs.presign.put(sha(fresh), { length: fresh.length + 1, expiresIn: 60 });
    await assert.rejects(directPut(options, longer, asyncReading()), { ...FAILED, reason: 'status', statusCode: 403 });
    const broken = new Error('the disk is gone');
    const failing = {
      size: fresh.length,
      chunks: (async function* chunks() {
        yield fresh.subarray(0, 10);
        throw broken;
      })(),
    };
    await assert.rejects(
      directPut(options, await blobs.presign.put(sha(fresh), { length: fresh.length, expiresIn: 60 }), failing),
      {
        ...FAILED,
        reason: 'network',
      },
    );
  });

  it('should hand a request its body a piece at a pull, whatever the store’s chunks are: a blob read as one chunk is given up only where no byte moves, and told as far as it went', async () => {
    const SIZE = 8 * MIB;
    const film = pattern(SIZE, 9);
    // A fetch whose request takes its body steadily over about 400 ms — bytes moving the whole time — and is given
    // up by the signal like the platform's.
    const pieces = [];
    // A store's reading: its chunks as they come.
    const read = (parts) =>
      (async function* chunks() {
        yield* parts;
      })();
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const steady = (url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        const taking = async () => {
          const reader = init.body.getReader();
          const hash = crypto.createHash('sha256');
          for (;;) {
            const step = await reader.read();
            if (step.done) break;
            pieces.push(step.value.length);
            hash.update(step.value);
            await pause(3);
          }
          resolve(new Response(null, { status: 200, headers: { 'x-sha': hash.digest('hex') } }));
        };
        taking().catch(reject);
      });
    // A store that reads a blob as ONE chunk (the files engine): handed whole, the request pulled once, and the
    // time no byte may stand still was the time the whole upload had.
    const direct = dialerDirect({ fetch: steady, timeout: 150 });
    const told = [];
    const put = { url: 'https://bucket.example/blob', method: 'PUT', headers: {} };
    assert.strictEqual(
      await directPut(direct, put, { size: SIZE, chunks: read([film]) }, (bytes) => told.push(bytes)),
      true,
    );
    assert.strictEqual(pieces.length, SIZE / PIECE);
    assert.ok(pieces.every((length) => length === PIECE));
    // Told as the request took the bytes: from nothing, never down, never past what was taken, the whole at the end.
    assert.deepStrictEqual([told[0], told.at(-1)], [0, SIZE]);
    assert.ok(told.every((bytes, index) => index === 0 || bytes >= told[index - 1]));
    assert.ok(told.length > SIZE / PIECE);
    // Chunks that are small already go as they are, and an empty blob is a body of nothing.
    pieces.length = 0;
    const small = [film.subarray(0, 1000), film.subarray(1000, 70_000), film.subarray(70_000, 70_001)];
    assert.strictEqual(await directPut(direct, put, { size: 70_001, chunks: read(small) }), true);
    assert.deepStrictEqual(pieces, [1000, PIECE, 69_000 - PIECE, 1]);
    pieces.length = 0;
    assert.strictEqual(await directPut(direct, put, { size: 0, chunks: read([]) }), true);
    assert.deepStrictEqual(pieces, []);
    // A request that stops taking is given up: the body stands still.
    const stuck = (url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        init.body.getReader().read();
      });
    await assert.rejects(
      directPut(dialerDirect({ fetch: stuck, timeout: 60 }), put, { size: SIZE, chunks: read([film]) }),
      {
        ...FAILED,
        reason: 'stalled',
      },
    );
  });

  it('should make a browser’s body a Blob of the chunks, and none for a blob past what a page holds at once', async () => {
    const moved = [];
    const chunks = (async function* chunksOf() {
      yield new Uint8Array([1, 2]);
      yield new Uint8Array([3]);
    })();
    const made = await browserBody.bodyOf({ size: 3, chunks }, () => moved.push(1));
    assert.ok(made.body instanceof Blob);
    assert.deepStrictEqual([...new Uint8Array(await made.body.arrayBuffer())], [1, 2, 3]);
    assert.deepStrictEqual(made.headers, {}, 'the length is the Blob’s own: a script sets none');
    assert.strictEqual(made.duplex, undefined);
    assert.strictEqual(moved.length, 2);
    // No word comes of how far a Blob is on its way: the whole of it has a `timeout` a mebibyte, one at least.
    assert.strictEqual(made.span, 1);
    const sized = async (size) => (await browserBody.bodyOf({ size, chunks: [new Uint8Array(1)] }, () => {})).span;
    assert.deepStrictEqual(
      [await sized(MIB), await sized(MIB + 1), await sized(64 * MIB), await sized(0)],
      [1, 2, 64, 1],
    );
    assert.strictEqual(browserBody.MAX_BODY, 64 * MIB);
    let isRead = false;
    const large = {
      size: browserBody.MAX_BODY + 1,
      chunks: (async function* never() {
        isRead = true;
        yield new Uint8Array(1);
      })(),
    };
    assert.strictEqual(await browserBody.bodyOf(large, () => {}), null);
    assert.strictEqual(isRead, false, 'not a chunk is read of a blob that will go another way');
  });

  it('should fetch a blob by the URL its host signed, the bytes passing through no host: over a link that carries no stream, hashed as they are kept, told as a transfer', async (t) => {
    const { host, unit, origin, requests, inner, hazard, warned, tickets } = await hosting(t);
    const sid = await host.insert({ title: 'a film' });
    const film = pattern(6 * MIB + 5, 3);
    const entry = await host.attachments.put(sid, 'film.bin', [film], { type: 'video/mp4' });
    // What the host's store is asked to read, from here on.
    const space = await inner.open(host[DB].path);
    assert.strictEqual(await space.size(entry.digest), film.length);
    const { db, calls } = await dialing(t, unit, { direct: { origins: [origin] } });
    await waitUntil(() => db.hasRecord(sid));
    const told = [];
    db.sync.on('transfer', (event) => told.push(event));
    requests.length = 0;
    calls.length = 0;
    // A link with no stream answers 4 MiB inline at most: six mebibytes come by the URL or not at all.
    const reading = await db.attachments.stream(sid, 'film.bin');
    assert.strictEqual(sha(await whole(reading.bytes)), entry.digest);
    assert.deepStrictEqual(
      calls.filter(([name]) => name === 'syncom/blob'),
      [['syncom/blob', { digest: entry.digest, sid, name: 'film.bin', direct: true }]],
    );
    assert.deepStrictEqual(
      requests.map((request) => [request.method, request.status, request.bytes]),
      [['GET', 200, film.length]],
    );
    assert.strictEqual(requests[0].headers.cookie, undefined);
    // A transfer's URL says bytes to download, whatever the register says the bytes are: a peer's to fetch, never
    // a page's to show.
    assert.deepStrictEqual(
      [...tickets.values()].map((ticket) => [ticket.kind, ticket.type, ticket.disposition]),
      [['get', 'application/octet-stream', 'attachment']],
    );
    assert.strictEqual(await db[DB].blobs.has(entry.digest), true, 'kept in this node’s store');
    assert.ok(told.length >= 6, `${told.length} words of progress`);
    assert.deepStrictEqual([told[0].phase, told[0].bytes, told[0].via], ['start', 0, 'direct']);
    assert.deepStrictEqual(
      { ...told.at(-1) },
      {
        direction: 'download',
        url: 'mem://host',
        digest: entry.digest,
        sid,
        attachment: 'film.bin',
        via: 'direct',
        bytes: film.length,
        size: film.length,
        phase: 'end',
      },
    );
    // A whole read is a transfer like any other: `get()` told nothing of its bytes.
    told.length = 0;
    // A whole read does the same.
    await db[DB].blobs.remove(entry.digest);
    requests.length = 0;
    assert.strictEqual(sha((await db.attachments.get(sid, 'film.bin')).bytes), entry.digest);
    assert.strictEqual(requests.length, 1);
    assert.deepStrictEqual(
      [told[0].phase, told.at(-1).phase, told.at(-1).bytes, told.at(-1).via],
      ['start', 'end', film.length, 'direct'],
    );
    assert.deepStrictEqual(db.sync.transfers(), [], 'none in flight once it ended');
    // A blob the store does not hold is not signed for: the one answer of a host that lacks it.
    await host.transact((tx) =>
      tx.update(sid, { '_attachments/gone.bin': { digest: 'a'.repeat(64), type: 'x', length: 1 } }),
    );
    await waitUntil(async () => (await db.get(sid))?._attachments?.['gone.bin'] !== undefined);
    await assert.rejects(db.attachments.stream(sid, 'gone.bin'), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
    const signFailures = () => warned.filter((event) => event.event === 'sync.blob.sign.failed');
    assert.deepStrictEqual(signFailures(), [], 'the one answer of a host that lacks a blob: no failure of its store');
    // A store that cannot sign now serves the bytes the usual way, and says so: here a blob within what a link
    // without a stream carries.
    const small = pattern(1000, 9);
    const kept = await host.attachments.put(sid, 'small.bin', small);
    await waitUntil(async () => (await db.get(sid))?._attachments?.['small.bin'] !== undefined);
    hazard.sign = new Error('no credentials');
    requests.length = 0;
    assert.strictEqual(sha((await db.attachments.get(sid, 'small.bin')).bytes), kept.digest);
    assert.deepStrictEqual(requests, []);
    assert.deepStrictEqual(
      signFailures().map((event) => [event.digest, event.err]),
      [[kept.digest, hazard.sign]],
    );
  });

  it('should ask for no URL without sync.direct, take none it did not ask for, and be answered the bytes by a host that signs none', async (t) => {
    const { host, unit, origin, requests } = await hosting(t);
    const sid = await host.insert({ title: 'small' });
    const bytes = pattern(100_000, 4);
    const entry = await host.attachments.put(sid, 'a.bin', bytes);
    // A dialer that does not ask: the bytes over the link, the server never asked.
    const plain = await dialing(t, unit, {});
    await waitUntil(() => plain.db.hasRecord(sid));
    assert.strictEqual(sha((await plain.db.attachments.get(sid, 'a.bin')).bytes), entry.digest);
    assert.deepStrictEqual(
      plain.calls.filter(([name]) => name === 'syncom/blob').map(([, args]) => args.direct),
      [undefined],
    );
    assert.deepStrictEqual(requests, []);
    // A dialer that asks for downloads alone asks; one that asks for uploads alone does not.
    const upOnly = await dialing(t, unit, { direct: { get: false, origins: [origin] } });
    await waitUntil(() => upOnly.db.hasRecord(sid));
    await upOnly.db.attachments.get(sid, 'a.bin');
    assert.deepStrictEqual(
      upOnly.calls.filter(([name]) => name === 'syncom/blob').map(([, args]) => args.direct),
      [undefined],
    );
    assert.deepStrictEqual(requests, []);
    // A host that signs no downloads answers the bytes to one who asks for a URL.
    const quietHost = await hosting(t, { direct: { get: false } });
    const { host: quiet, unit: quietUnit, requests: quietRequests } = quietHost;
    const quietId = await quiet.insert({ title: 'small' });
    await quiet.attachments.put(quietId, 'a.bin', bytes);
    const asking = await dialing(t, quietUnit, { direct: { origins: [quietHost.origin] } });
    await waitUntil(() => asking.db.hasRecord(quietId));
    assert.strictEqual(sha((await asking.db.attachments.get(quietId, 'a.bin')).bytes), entry.digest);
    assert.deepStrictEqual(quietRequests, []);
    // A URL nobody asked for is no answer — a good one too, to a dialer that could ask it: a host that sends one
    // unasked is passed over, and its URL never asked.
    const { presign } = host[DB].blobs;
    const unasked = async () => ({
      digest: entry.digest,
      size: bytes.length,
      url: (await presign.get(entry.digest, { expiresIn: 60 })).url,
    });
    const lying = { ...unit, blob: { ...unit.blob, handler: unasked } };
    const wary = await dialing(t, lying, { direct: { get: false, origins: [origin] } });
    await waitUntil(() => wary.db.hasRecord(sid));
    await assert.rejects(wary.db.attachments.get(sid, 'a.bin'), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
    assert.deepStrictEqual(requests, []);
  });

  it('should send a blob to the URL its host signed and tell the host, which finds it in its store: the bytes passing through no host, told as a transfer, and sent on by a hub', async (t) => {
    // The host is a hub: it dials another host, which waits for the bytes of what the hub pushes on.
    const upstream = await open(t, syncom.memoryEngine());
    const above = upstream.sync.unit({ access: 'public', limits: { bytesPerBlob: Infinity } });
    const signing = await createPresignStore(t);
    const { origin, requests, inner } = signing;
    const host = await open(t, blobsEngine(syncom.memoryEngine(), signing.store), {
      sync: { connect: () => new MemoryLink(above, { streams: true }), autoStart: false },
    });
    await host.sync.addNode({ url: 'mem://upstream' });
    await host.sync.start();
    await host.sync.awaitInitialReplication();
    const unit = host.sync.unit({ access: 'public', limits: { bytesPerBlob: Infinity }, direct: true });
    const { db, calls } = await dialing(t, unit, { direct: { origins: [origin] } });
    const told = [];
    db.sync.on('transfer', (event) => told.push(event));
    const sid = await db.insert({ title: 'a film' });
    const film = pattern(6 * MIB + 9, 8);
    // Over a link that carries no stream, where six mebibytes go up by the URL or as one base64 call.
    const entry = await db.attachments.put(sid, 'film.bin', [film], { type: 'video/mp4' });
    // (In the store the moment the PUT ended; in sync once the host was told and answered.)
    await db.sync.awaitInSync();
    assert.strictEqual(await host.attachments.has(sid, 'film.bin'), true);
    const puts = calls.filter(([name]) => name === 'syncom/blobPut').map(([, args]) => args);
    assert.deepStrictEqual(puts, [
      { digest: entry.digest, sid, name: 'film.bin', size: film.length, direct: true },
      { digest: entry.digest, sid, name: 'film.bin', size: film.length, done: true },
    ]);
    assert.deepStrictEqual(
      requests.map((request) => [request.method, request.status, request.bytes]),
      [['PUT', 200, film.length]],
    );
    const sent = requests[0].headers;
    assert.deepStrictEqual(
      [sent['content-length'], sent['content-type'], sent.cookie, sent.authorization],
      [String(film.length), 'application/octet-stream', undefined, undefined],
    );
    assert.strictEqual(sha(Buffer.from(await (await inner.open(host[DB].path)).get(entry.digest))), entry.digest);
    assert.deepStrictEqual(
      { ...told.at(-1) },
      {
        direction: 'upload',
        url: 'mem://host',
        digest: entry.digest,
        sid,
        attachment: 'film.bin',
        via: 'direct',
        bytes: film.length,
        size: film.length,
        phase: 'end',
      },
    );
    assert.deepStrictEqual([told[0].phase, told[0].bytes], ['start', 0]);
    assert.ok(told.every((event) => event.via === 'direct'));
    assert.strictEqual(db.sync.peers()[0].pending, 0);
    // Told that the bytes are in its store, the hub sends them on to the host it dials.
    await waitUntil(() => upstream.attachments.has(sid, 'film.bin'));
    assert.strictEqual(sha((await upstream.attachments.get(sid, 'film.bin', { fetch: false })).bytes), entry.digest);
    // Bytes the host holds already cross by no road.
    const again = await db.insert({ title: 'the same film' });
    requests.length = 0;
    calls.length = 0;
    await db.attachments.put(again, 'film.bin', film);
    await waitUntil(() => host.attachments.has(again, 'film.bin'));
    assert.deepStrictEqual(requests, []);
    assert.strictEqual(calls.filter(([name]) => name === 'syncom/blobPut').length, 1);
    // A dialer that asks for downloads alone sends its bytes over the link.
    const downOnly = await dialing(t, unit, { direct: { put: false, origins: [origin] } });
    const third = await downOnly.db.insert({ title: 'by the link' });
    await downOnly.db.attachments.put(third, 'small.bin', pattern(1000, 13));
    await downOnly.db.sync.awaitInSync();
    assert.strictEqual(await host.attachments.has(third, 'small.bin'), true);
    assert.deepStrictEqual(
      downOnly.calls.filter(([name]) => name === 'syncom/blobPut').map(([, args]) => args.direct),
      [undefined, undefined],
    );
    assert.deepStrictEqual(requests, []);
  });

  it('should sign an upload only for a peer that asked, through the door of every upload, and never believe that the bytes went: what the store holds says', async (t) => {
    const { host, unit, store, hazard, warned } = await hosting(t);
    const { db } = await dialing(t, unit, {});
    const sid = await db.insert({ title: 'named' });
    const bytes = pattern(50_000, 9);
    const digest = sha(bytes);
    // The register lands on the host without its bytes: the dialer's own store holds none to send.
    await db.update(sid, { '_attachments/a.bin': { digest, type: 'x', length: bytes.length } });
    await waitUntil(async () => (await host.get(sid))?._attachments?.['a.bin'] !== undefined);
    const context = { client: { data: {} } };
    await unit.hello.handler(context, { node: 'probe', scopes: ['*'], protocol: 1 }).catch(() => {});
    const call = (args) => unit.blobPut.handler(context, { digest, sid, name: 'a.bin', size: bytes.length, ...args });
    // The host's keyspace, as its store hands it out: what lies there is laid there by hand below.
    const space = await store.open(host[DB].path);
    // A probe that asks for no URL is answered none; one that asks is answered a PUT of exactly these bytes.
    assert.deepStrictEqual(Object.keys(await call({})).sort(), ['digest', 'have', 'stream']);
    const probe = await call({ direct: true });
    assert.deepStrictEqual([probe.have, probe.put.method, typeof probe.put.url], [false, 'PUT', 'string']);
    assert.ok(probe.put.expires > Date.now() + 50_000 && probe.put.expires <= Date.now() + 60_000);
    assert.deepStrictEqual(Object.keys(probe.put.headers).sort(), ['content-type', 'x-amz-checksum-sha256']);
    // Through the door: a blob no record names is signed for by nobody, nor one past what the host takes.
    await assert.rejects(call({ direct: true, name: 'other.bin' }), refusalOf(404, 'NOT_NAMED'));
    await assert.rejects(call({ done: true, name: 'other.bin' }), refusalOf(404, 'NOT_NAMED'));
    const capped = host.sync.unit({ access: 'public', direct: true, limits: { bytesPerBlob: 10 } });
    await capped.hello.handler(context, { node: 'probe', scopes: ['*'], protocol: 1 }).catch(() => {});
    await assert.rejects(
      capped.blobPut.handler(context, { digest, sid, name: 'a.bin', size: bytes.length, direct: true }),
      {
        code: 413,
      },
    );
    // The capped unit greeted this client anew, so the URL signed above is no session's any more — and a `done`
    // with no URL of the session's behind it is answered as a probe is: nothing there, and no refusal of the bytes
    // (they are sent again, over the link); bytes there, `have`, with nothing checked and nothing read.
    await unit.hello.handler(context, { node: 'probe', scopes: ['*'], protocol: 1 }).catch(() => {});
    await assert.rejects(call({ done: true }), refusalOf(409, 'NOT_UPLOADED'));
    for (const bad of [{ done: 'yes' }, { done: true, size: undefined }, { done: true, base64: 'AA==' }]) {
      await assert.rejects(call(bad), refusalOf(400, 'BAD_BLOB'));
    }
    // A URL signed for this session, and then: bytes of another size, and other bytes of the same size, under the
    // digest — taken away, and refused. The URL's word is spent with it: said again, it is a probe's answer.
    const signed = async () => assert.strictEqual(typeof (await call({ direct: true })).put.url, 'string');
    await signed();
    await space.put(digest, bytes.subarray(0, 100));
    await assert.rejects(call({ done: true }), refusalOf(400, 'BLOB_MISMATCH'));
    assert.strictEqual(await space.has(digest), false, 'what was no blob is gone');
    await assert.rejects(call({ done: true }), refusalOf(409, 'NOT_UPLOADED'));
    const other = bytes.slice();
    other[9] ^= 1;
    await signed();
    await space.put(digest, other);
    await assert.rejects(call({ done: true }), refusalOf(400, 'BLOB_MISMATCH'));
    assert.strictEqual(await space.has(digest), false);
    // The one thing a host takes away is said, with what it was and whose word it was — and the refusal names the
    // blob too: a line with a code and a reason alone could be traced to nothing.
    const linesOf = (name) => warned.filter((event) => event.event === name);
    assert.deepStrictEqual(
      linesOf('sync.blobPut.removed').map((event) => [event.digest, event.sid, event.name, event.node, event.size]),
      [
        [digest, sid, 'a.bin', 'probe', 100],
        [digest, sid, 'a.bin', 'probe', bytes.length],
      ],
    );
    assert.deepStrictEqual(
      linesOf('sync.blobPut.refused')
        .filter((event) => event.reason === 'BLOB_MISMATCH')
        .map((event) => [event.digest, event.sid, event.name, event.size]),
      [
        [digest, sid, 'a.bin', bytes.length],
        [digest, sid, 'a.bin', bytes.length],
      ],
    );
    // The digest's bytes, laid there with no checksum of the store's to tell: read back and hashed, then taken.
    assert.strictEqual(await host.attachments.has(sid, 'a.bin'), false);
    await signed();
    await space.put(digest, bytes);
    assert.deepStrictEqual(await space.presign.check(digest), { size: bytes.length, sha256: null });
    assert.deepStrictEqual(await call({ done: true }), { digest, have: true });
    assert.strictEqual(sha((await host.attachments.get(sid, 'a.bin', { fetch: false })).bytes), digest);
    // A blob is one for every record that names it: a peer's wrong word of its size takes nobody's away.
    assert.deepStrictEqual(await call({ done: true, size: 7 }), { digest, have: true });
    assert.strictEqual(await space.has(digest), true);
    // A host that signs no uploads answers no URL, and checks no word for one — it answers what its store holds;
    // nor does a store that cannot sign.
    await space.remove(digest);
    const quiet = host.sync.unit({ access: 'public', direct: { put: false } });
    await quiet.hello.handler(context, { node: 'probe', scopes: ['*'], protocol: 1 }).catch(() => {});
    const quietly = (args) =>
      quiet.blobPut.handler(context, { digest, sid, name: 'a.bin', size: bytes.length, ...args });
    assert.strictEqual((await quietly({ direct: true })).put, undefined);
    await assert.rejects(quietly({ done: true }), refusalOf(409, 'NOT_UPLOADED'));
    await space.put(digest, bytes);
    assert.deepStrictEqual(await quietly({ done: true }), { digest, have: true });
    assert.deepStrictEqual(await quietly({}), { digest, have: true }, 'the bytes are there, by a probe too');
    await space.remove(digest);
    await unit.hello.handler(context, { node: 'probe', scopes: ['*'], protocol: 1 }).catch(() => {});
    hazard.sign = new Error('no credentials');
    assert.strictEqual((await call({ direct: true })).put, undefined);
    assert.deepStrictEqual(
      warned
        .filter((event) => event.event === 'sync.blobPut.sign.failed')
        .map((event) => [event.digest, event.sid, event.node, event.err]),
      [[digest, sid, 'probe', hazard.sign]],
    );
  });

  it('should check a report that the bytes went against the store once, for a URL this session was signed, and read nothing for any other', async (t) => {
    const signing = await createPresignStore(t);
    // What the host asks of its store: the checks, and the bytes read back.
    const seen = { checks: 0, reads: 0, bytes: 0, atOnce: 0, most: 0, remembered: 0 };
    const counting = {
      name: signing.store.name,
      remove: (dir) => signing.store.remove(dir),
      async open(dir, options) {
        const blobs = await signing.store.open(dir, options);
        // A check of what a peer says it sent asks the store NOW (`fresh`), whatever the store remembers of the
        // digest: counted apart is any that would have been answered from memory.
        const check = async (digest, asked) => {
          seen.checks++;
          if (asked?.fresh !== true) seen.remembered++;
          return blobs.presign.check(digest, asked);
        };
        const read = async (digest, range) => {
          const reading = await blobs.read(digest, range);
          if (reading === null) return null;
          seen.reads++;
          seen.most = Math.max(seen.most, ++seen.atOnce);
          const chunks = (async function* counted() {
            try {
              for await (const chunk of reading.chunks) {
                seen.bytes += chunk.length;
                yield chunk;
              }
            } finally {
              seen.atOnce--;
            }
          })();
          return { size: reading.size, chunks };
        };
        return { ...blobs, presign: { ...blobs.presign, check }, read };
      },
    };
    // What the host counts as received.
    const received = [];
    const telemetry = {
      ...DISABLED,
      enabled: true,
      recordBlob: (direction, result, bytes) => {
        if (direction === 'received') received.push([result, bytes]);
      },
    };
    const host = await open(t, blobsEngine(syncom.memoryEngine(), counting), { telemetry });
    const unit = host.sync.unit({ access: 'public', direct: true, limits: { bytesPerBlob: Infinity } });
    const sid = await host.insert({ title: 'a film' });
    // A blob that came over the link, or by a local put: the store keeps no SHA-256 of the whole of it.
    const entry = await host.attachments.put(sid, 'film.bin', pattern(2 * MIB, 3));
    const session = async (node) => {
      const context = { client: { data: {} } };
      await unit.hello.handler(context, { node, scopes: ['*'], protocol: 1 });
      return (args) => unit.blobPut.handler(context, { digest: entry.digest, sid, name: 'film.bin', ...args });
    };
    const call = await session('reporter');
    // No URL was ever signed for it: twenty reports that it went are twenty probes' answers, and nothing is read.
    for (let i = 0; i < 20; i++) {
      assert.deepStrictEqual(await call({ size: 1, done: true }), { digest: entry.digest, have: true });
    }
    assert.deepStrictEqual([seen.checks, seen.reads, seen.bytes, received], [0, 0, 0, []]);
    // A blob the host lacks, a URL signed, the bytes laid: the report is checked — read back, here — and once.
    const bytes = pattern(MIB, 5);
    const digest = sha(bytes);
    await host.update(sid, { '_attachments/new.bin': { digest, type: 'x', length: bytes.length } });
    const space = await signing.store.open(host[DB].path);
    const fresh = (args) => call({ digest, name: 'new.bin', size: bytes.length, ...args });
    assert.strictEqual(typeof (await fresh({ direct: true })).put.url, 'string');
    await space.put(digest, bytes);
    for (let i = 0; i < 5; i++) assert.deepStrictEqual(await fresh({ done: true }), { digest, have: true });
    assert.deepStrictEqual([seen.checks, seen.reads, seen.bytes], [1, 1, bytes.length]);
    // Counted once, and by what the store holds: never by the size a peer says.
    assert.deepStrictEqual(received, [['direct', bytes.length]]);
    // Two sessions signed a URL for one digest and both report at once: one check, one read, for both.
    const again = pattern(MIB, 6);
    const shared = sha(again);
    await host.update(sid, { '_attachments/shared.bin': { digest: shared, type: 'x', length: again.length } });
    const second = await session('another');
    const both = [call, second].map(
      (each) => (args) => each({ digest: shared, name: 'shared.bin', size: again.length, ...args }),
    );
    for (const each of both) assert.strictEqual(typeof (await each({ direct: true })).put.url, 'string');
    await space.put(shared, again);
    const answers = await Promise.all(both.map((each) => each({ done: true })));
    assert.deepStrictEqual(answers, [
      { digest: shared, have: true },
      { digest: shared, have: true },
    ]);
    assert.deepStrictEqual([seen.checks, seen.reads, seen.most], [2, 2, 1]);
    assert.strictEqual(seen.remembered, 0, 'every check of a report asked the store now');
    // A report of bytes that are nowhere — a URL signed and nothing under the digest, or no URL signed at all — is
    // 409, no refusal, and counted: a peer whose uploads keep landing nowhere has a bucket or a CORS rule that is wrong.
    const nowhere = pattern(500, 8);
    const missing = sha(nowhere);
    await host.update(sid, { '_attachments/gone.bin': { digest: missing, type: 'x', length: nowhere.length } });
    const lost = (args) => call({ digest: missing, name: 'gone.bin', size: nowhere.length, ...args });
    received.length = 0;
    assert.strictEqual(typeof (await lost({ direct: true })).put.url, 'string');
    await assert.rejects(lost({ done: true }), refusalOf(409, 'NOT_UPLOADED'));
    await assert.rejects(lost({ done: true }), refusalOf(409, 'NOT_UPLOADED'));
    assert.deepStrictEqual(received, [
      ['absent', 0],
      ['absent', 0],
    ]);
  });

  it('should say a failure of its own store, count it and answer 503 STORE_FAILED wherever a blob procedure asks the store — never a raw error, never a refusal', async (t) => {
    const signing = await createPresignStore(t);
    const hazard = { has: false, size: false, read: false, check: false };
    const failing = {
      ...signing.store,
      async open(path) {
        const blobs = await signing.store.open(path);
        const held =
          (name, call) =>
          async (...args) => {
            if (hazard[name]) throw Object.assign(new Error(`the store failed at ${name}`), { code: 'EIO' });
            return call(...args);
          };
        return {
          ...blobs,
          has: held('has', blobs.has),
          size: held('size', blobs.size),
          read: held('read', blobs.read),
          presign: { ...blobs.presign, check: held('check', blobs.presign.check) },
        };
      },
    };
    const warned = [];
    const logger = { info: () => {}, debug: () => {}, error: () => {}, warn: (event) => warned.push(event) };
    const counted = [];
    const telemetry = {
      ...DISABLED,
      enabled: true,
      recordBlob: (direction, result) => {
        if (result === 'failed') counted.push(direction);
      },
    };
    const host = await open(t, blobsEngine(syncom.memoryEngine(), failing), { logger, telemetry });
    const unit = host.sync.unit({ access: 'public', direct: true, limits: { bytesPerBlob: Infinity } });
    const sid = await host.insert({ title: 'a film' });
    const entry = await host.attachments.put(sid, 'film.bin', pattern(3000, 3));
    // A register whose bytes this host lacks: what a peer uploads.
    const bytes = pattern(2000, 4);
    const lacked = sha(bytes);
    await host.update(sid, { '_attachments/late.bin': { digest: lacked, type: 'x', length: bytes.length } });
    const context = { client: { data: {} } };
    await unit.hello.handler(context, { node: 'peer', scopes: ['*'], protocol: 1 });
    const held = { digest: entry.digest, sid, name: 'film.bin' };
    const late = { digest: lacked, sid, name: 'late.bin' };
    const failedAt = async (name, call) => {
      hazard[name] = true;
      try {
        await assert.rejects(call(), refusalOf(503, 'STORE_FAILED'));
      } finally {
        hazard[name] = false;
      }
      const said = warned.at(-1);
      return [said.event, said.operation, said.digest, said.sid, said.node, said.err.code];
    };
    const told = (operation, digest) => ['sync.blob.failed', operation, digest, sid, 'peer', 'EIO'];
    // A download over a connection without a stream: the size is asked first, then the reading.
    assert.deepStrictEqual(await failedAt('size', () => unit.blob.handler(context, held)), told('size', entry.digest));
    assert.deepStrictEqual(await failedAt('read', () => unit.blob.handler(context, held)), told('read', entry.digest));
    // An upload: the probe, and a report with no URL behind it, ask whether the bytes are here.
    assert.deepStrictEqual(await failedAt('has', () => unit.blobPut.handler(context, late)), told('has', lacked));
    const done = { ...late, size: bytes.length, done: true };
    assert.deepStrictEqual(await failedAt('has', () => unit.blobPut.handler(context, done)), told('has', lacked));
    // A report for a URL this session was signed is checked against the store.
    const probe = await unit.blobPut.handler(context, { ...late, size: bytes.length, direct: true });
    assert.strictEqual(typeof probe.put.url, 'string');
    assert.deepStrictEqual(await failedAt('check', () => unit.blobPut.handler(context, done)), told('check', lacked));
    assert.deepStrictEqual(counted, ['served', 'served', 'received', 'received', 'received']);
    // Five failures said, and none of them as a refusal of the peer.
    assert.deepStrictEqual(
      warned.map((event) => event.event),
      ['sync.blob.failed', 'sync.blob.failed', 'sync.blob.failed', 'sync.blob.failed', 'sync.blob.failed'],
    );
    // The store back, the same calls are answered.
    assert.strictEqual((await unit.blob.handler(context, held)).size, 3000);
    assert.deepStrictEqual(await unit.blobPut.handler(context, late), { digest: lacked, have: false, stream: false });
  });

  it('should send on bytes a probe finds in the store though nobody reported them: an upload whose report was lost with the link', async (t) => {
    // device → hub (a bucket that signs) → upstream. The device's PUT lands in the hub's bucket, and its `done` is
    // lost with the link: the hub's next answer to the device is `have` — and that answer is what tells the hub.
    const signing = await createPresignStore(t);
    const upstream = await open(t, syncom.memoryEngine());
    const hub = await open(t, blobsEngine(syncom.memoryEngine(), signing.store), {
      sync: {
        connect: () => new MemoryLink(upstream.sync.unit({ access: 'public' }), { streams: true }),
        autoStart: false,
      },
    });
    const reported = [];
    hub.sync.on('error', (error) => reported.push(error.code));
    await hub.sync.addNode({ url: 'mem://upstream' });
    await hub.sync.start();
    await hub.sync.awaitInitialReplication();
    const unit = hub.sync.unit({ access: 'public', limits: { bytesPerBlob: Infinity }, direct: true });
    // The hub passed the register on, looked for the bytes in its store and found none: from here on only a word sends
    // them. One whose own push went out after the PUT had landed found them there by itself, and needed no probe.
    const hasLooked = () => hub.sync.peers()[0].uploads.waiting === 1;
    let lost = 0;
    const connect = () => {
      const link = new MemoryLink(unit, { streams: true });
      const { call } = link;
      link.call = async (name, args) => {
        if (name !== 'syncom/blobPut' || lost > 0) return call.call(link, name, args);
        if (args.done === true) {
          lost++;
          throw Object.assign(new Error('the link went'), { code: 503 });
        }
        // The answer to the probe is the URL to PUT to: held back until then.
        const answer = await call.call(link, name, args);
        await waitUntil(hasLooked);
        return answer;
      };
      return link;
    };
    const device = await open(t, syncom.memoryEngine(), {
      sync: { connect, autoStart: false, direct: { origins: [signing.origin] } },
    });
    device.sync.on('error', () => {});
    await device.sync.addNode({ url: 'mem://hub' });
    await device.sync.start();
    await device.sync.awaitInitialReplication();
    const sid = await device.insert({ title: 'a film' });
    const entry = await device.attachments.put(sid, 'film.bin', pattern(50_000, 3));
    await waitUntil(() => lost === 1 && hub[DB].blobs.has(entry.digest));
    assert.strictEqual(await upstream[DB].blobs.has(entry.digest), false, 'the hub was told nothing yet');
    // The device's next try takes up what the failed pass left: a probe, answered `have`.
    await device.sync.sync();
    await waitUntil(() => upstream[DB].blobs.has(entry.digest));
    assert.deepStrictEqual(reported, []);
    // And a hub that lacked the bytes when it first looked asks its store again once it greets its host anew.
    const later = pattern(20_000, 4);
    const second = sha(later);
    await hub.update(sid, { '_attachments/late.bin': { digest: second, type: 'x', length: later.length } });
    await waitUntil(async () => (await upstream.get(sid))?._attachments?.['late.bin'] !== undefined);
    await hub.sync.awaitInSync();
    // The bytes arrive in the hub's store with no word to anybody.
    await (await signing.store.open(hub[DB].path)).put(second, later);
    await hub.update(sid, { title: 'another push, and nothing told' });
    await hub.sync.awaitInSync();
    assert.strictEqual(await upstream[DB].blobs.has(second), false);
    await hub.sync.stop();
    await hub.sync.start();
    await waitUntil(() => upstream[DB].blobs.has(second));
  });

  it('should send the bytes over the link where the URL does not take them or the host does not find them there, and ask that host for no URL until it is greeted again', async (t) => {
    const { host, unit, origin, requests, hazard } = await hosting(t);
    const warnings = [];
    const logger = { info: () => {}, debug: () => {}, error: () => {}, warn: (event) => warnings.push(event) };
    const { db, calls, links } = await dialing(t, unit, { direct: { origins: [origin] }, streams: true, logger });
    const failures = [];
    db.sync.on('error', (error) => failures.push(error));
    const told = [];
    db.sync.on('transfer', (event) => told.push(event.via));
    const puts = () =>
      calls.filter(([name]) => name === 'syncom/blobPut').map(([, args]) => Object.keys(args).sort().join());
    // The store refuses the PUT: the same pass sends the bytes as a stream of the link's, read from the store anew.
    const sid = await db.insert({ title: 'a film' });
    const film = pattern(2 * MIB + 3, 10);
    hazard.status = 503;
    const entry = await db.attachments.put(sid, 'film.bin', [film]);
    await db.sync.awaitInSync();
    assert.strictEqual(sha((await host.attachments.get(sid, 'film.bin', { fetch: false })).bytes), entry.digest);
    assert.deepStrictEqual(puts(), ['digest,direct,name,sid,size', 'digest,name,sid,size,stream']);
    assert.deepStrictEqual(
      requests.map((request) => [request.method, request.status]),
      [['PUT', 503]],
    );
    assert.deepStrictEqual(
      warnings.filter((event) => event.event === 'sync.direct.failed').map((event) => [event.reason, event.statusCode]),
      [['status', 503]],
    );
    assert.strictEqual(told.at(-1), 'link', 'told as it went in the end: over the link');
    assert.deepStrictEqual(failures, [], 'no upload failed: the bytes went another way');
    // No URL is asked of that host again while the link stands.
    calls.length = 0;
    requests.length = 0;
    const other = pattern(MIB, 11);
    const second = await db.insert({ title: 'another' });
    await db.attachments.put(second, 'b.bin', other);
    await db.sync.awaitInSync();
    assert.strictEqual(await host.attachments.has(second, 'b.bin'), true);
    assert.deepStrictEqual(puts(), ['digest,name,sid,size', 'digest,name,sid,size,stream']);
    assert.deepStrictEqual(requests, []);
    // A store that answers a PUT and keeps nothing of it: the host does not find the bytes this node says it sent
    // (409), and they go over the link — no upload failed.
    links[0].disconnect();
    await links[0].reconnect();
    await waitUntil(() => db.sync.peers()[0].connected);
    await db.sync.awaitInSync();
    hazard.lose = true;
    calls.length = 0;
    warnings.length = 0;
    const third = await db.insert({ title: 'lost on its way' });
    const lost = pattern(MIB + 5, 12);
    const kept = await db.attachments.put(third, 'c.bin', lost);
    await db.sync.awaitInSync();
    assert.strictEqual(sha((await host.attachments.get(third, 'c.bin', { fetch: false })).bytes), kept.digest);
    assert.deepStrictEqual(puts(), [
      'digest,direct,name,sid,size',
      'digest,done,name,sid,size',
      'digest,name,sid,size,stream',
    ]);
    assert.deepStrictEqual(
      requests.map((request) => [request.method, request.status]),
      [['PUT', 200]],
    );
    // Said as what it is: the URL took the bytes, and the host does not find them there.
    assert.deepStrictEqual(
      warnings
        .filter((event) => event.event === 'sync.direct.failed')
        .map((event) => [event.direction, event.reason, event.statusCode, event.cause]),
      [['upload', 'absent', undefined, null]],
    );
    assert.deepStrictEqual(failures, []);
  });

  it('should give up a request to a URL the moment the node stops: it goes over no link, so closing the links ended none', async (t) => {
    const { host, unit, origin, hazard } = await hosting(t);
    const sid = await host.insert({ title: 'a film' });
    const entry = await host.attachments.put(sid, 'film.bin', [pattern(2 * MIB + 5, 3)]);
    // A link with no stream, so the bytes come by the URL or not at all — and the store behind the URL never answers.
    const { db } = await dialing(t, unit, { direct: { origins: [origin], timeout: 60_000 } });
    await waitUntil(() => db.hasRecord(sid));
    hazard.hang = true;
    const fetching = db.sync.fetchBlob(entry.digest, { sid, name: 'film.bin' });
    fetching.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    const started = Date.now();
    await db.sync.stop();
    // Not after the minute no byte may stand still: at the stop, with the stop's own word — no failure of the URL.
    await assert.rejects(fetching, { code: 'ALX_ERR_CLOSED' });
    assert.ok(Date.now() - started < 2000);
    hazard.hang = false;
    // Another run is another: started again, the node fetches.
    await db.sync.start();
    await db.sync.awaitInitialReplication();
    assert.strictEqual((await db.sync.fetchBlob(entry.digest, { sid, name: 'film.bin' })).size, 2 * MIB + 5);
  });

  it('should say a URL that failed by its reason, its direction and the name of what the fetch threw — never the URL — and list the peer as asked for none meanwhile', async (t) => {
    const { host, unit, origin, tickets } = await hosting(t);
    const sid = await host.insert({ title: 'a film' });
    const entry = await host.attachments.put(sid, 'film.bin', [pattern(2 * MIB + 5, 3)], { type: 'video/mp4' });
    const records = [];
    const keep = (level) => (event) => records.push({ level, ...event });
    const logger = { info: keep('info'), debug: keep('debug'), error: keep('error'), warn: keep('warn') };
    // A fetch that names what it could not reach in what it throws — a browser's does, and many a wrapper of an
    // application's: the URL is a signed one, good for as long as its signature.
    const fetcher = async (url) => {
      throw Object.assign(new TypeError(`Failed to fetch ${url}`), { code: 'ECONNRESET' });
    };
    const { db, links } = await dialing(t, unit, {
      direct: { origins: [origin], fetch: fetcher },
      streams: true,
      logger,
    });
    await waitUntil(() => db.hasRecord(sid));
    assert.strictEqual(db.sync.peers()[0].direct, true);
    records.length = 0;
    const reading = await db.attachments.stream(sid, 'film.bin');
    assert.strictEqual(sha(await whole(reading.bytes)), entry.digest, 'over the link');
    assert.deepStrictEqual(
      records.filter((event) => event.event === 'sync.direct.failed'),
      [
        {
          level: 'warn',
          db: db.name,
          event: 'sync.direct.failed',
          url: 'mem://host',
          digest: entry.digest,
          direction: 'download',
          reason: 'network',
          statusCode: undefined,
          cause: { name: 'TypeError', code: 'ECONNRESET' },
        },
      ],
    );
    // Nothing of the URL the host signed is in any record this node wrote, nor in what it says of its peer.
    assert.strictEqual(tickets.size > 0, true);
    const written = JSON.stringify([records, db.sync.peers()], (key, value) =>
      value instanceof Error ? { message: value.message, cause: value.cause, stack: value.stack } : value,
    );
    for (const token of tickets.keys()) assert.strictEqual(written.includes(token), false);
    assert.deepStrictEqual([written.includes('X-Amz-'), written.includes(origin)], [false, false]);
    // Asked for no URL from here on, and listed so — until the peer is greeted anew.
    assert.strictEqual(db.sync.peers()[0].direct, false);
    links[0].disconnect();
    await links[0].reconnect();
    await waitUntil(() => db.sync.peers()[0].connected);
    await db.sync.awaitInSync();
    assert.strictEqual(db.sync.peers()[0].direct, true);
    // A node that asks for no URL at all lists none of its peers as asked.
    const plain = await dialing(t, unit, { streams: true });
    assert.strictEqual(plain.db.sync.peers()[0].direct, false);
  });

  it('should take the bytes over the link where a URL does not give them, and ask that host for no URL until it is greeted again', async (t) => {
    const { host, unit, origin, requests, hazard } = await hosting(t);
    const sid = await host.insert({ title: 'a film' });
    const bytes = pattern(300_000, 6);
    const entry = await host.attachments.put(sid, 'a.bin', bytes);
    const other = pattern(300_000, 7);
    const second = await host.attachments.put(sid, 'b.bin', other);
    const warnings = [];
    const logger = { info: () => {}, debug: () => {}, error: () => {}, warn: (event) => warnings.push(event) };
    const { db, calls, links } = await dialing(t, unit, { direct: { origins: [origin], timeout: 300 }, logger });
    await waitUntil(() => db.hasRecord(sid));
    const asked = () => calls.filter(([name]) => name === 'syncom/blob').map(([, args]) => args.direct);
    // The store answers 503 to the URL: the same host is asked for the bytes, and gives them.
    hazard.status = 503;
    assert.strictEqual(sha((await db.attachments.get(sid, 'a.bin')).bytes), entry.digest);
    assert.deepStrictEqual(asked(), [true, undefined], 'a URL, then the bytes');
    assert.deepStrictEqual(
      requests.map((request) => request.status),
      [503],
    );
    const failures = warnings.filter((event) => event.event === 'sync.direct.failed');
    assert.deepStrictEqual(
      failures.map((event) => [event.url, event.digest, event.reason, event.statusCode]),
      [['mem://host', entry.digest, 'status', 503]],
    );
    // No URL is asked of it again while the link stands.
    calls.length = 0;
    requests.length = 0;
    assert.strictEqual(sha((await db.attachments.get(sid, 'b.bin')).bytes), second.digest);
    assert.deepStrictEqual(asked(), [undefined]);
    assert.deepStrictEqual(requests, []);
    // Greeted again — the link reconnected, the same peer — it is asked again.
    links[0].disconnect();
    await links[0].reconnect();
    await waitUntil(() => db.sync.peers()[0].connected);
    await db.sync.awaitInSync();
    await db[DB].blobs.remove(second.digest);
    calls.length = 0;
    assert.strictEqual(sha((await db.attachments.get(sid, 'b.bin')).bytes), second.digest);
    assert.deepStrictEqual(asked(), [true]);
    assert.deepStrictEqual(
      requests.map((request) => request.status),
      [200],
    );
    // Bytes behind a URL that are not the digest's are a mismatch like any other, and nothing of them is kept — and
    // the URL is one that failed: the same host is asked once more, for the bytes themselves, exactly as after a URL
    // that answered nothing. What the host sees next does not tell it whether its URL answered.
    await db[DB].blobs.remove(entry.digest);
    hazard.other = true;
    calls.length = 0;
    warnings.length = 0;
    assert.strictEqual(sha((await db.attachments.get(sid, 'a.bin')).bytes), entry.digest);
    assert.deepStrictEqual(asked(), [true, undefined]);
    assert.deepStrictEqual(
      warnings.map((event) => [event.event, event.reason]),
      [
        ['sync.blob.mismatch', undefined],
        ['sync.direct.failed', 'mismatch'],
      ],
    );
    hazard.other = false;
    // (No URL is asked of that host until it is greeted again: greeted here, for what follows.)
    links[0].disconnect();
    await links[0].reconnect();
    await waitUntil(() => db.sync.peers()[0].connected);
    await db.sync.awaitInSync();
    await db[DB].blobs.remove(entry.digest);
    // A body cut on its way is a URL that did not give the bytes: the link takes over.
    hazard.cut = true;
    calls.length = 0;
    const reading = await db.attachments.stream(sid, 'a.bin');
    assert.strictEqual(sha(await whole(reading.bytes)), entry.digest);
    assert.deepStrictEqual(asked(), [true, undefined]);
  });
  it('should hand out a URL to an attachment for a reader: signed by this node’s store where it signs and holds the bytes, by a host it dials otherwise, for as long as asked within what the host allows', async (t) => {
    const { host, unit: unused, origin, requests, hazard, warned, engine, path } = await hosting(t);
    assert.ok(unused);
    const unit = host.sync.unit({ access: 'public', direct: { expires: 60, maxExpires: 600 } });
    const sid = await host.insert({ title: 'with a photo' });
    const photo = pattern(5000, 3);
    const entry = await host.attachments.put(sid, 'photo.png', photo, { type: 'image/png' });
    await host.attachments.put(sid, 'page.html', '<script>alert(1)</script>', { type: 'text/html' });
    const near = (time, seconds) => Math.abs(time - (Date.now() + seconds * 1000)) < 5000;
    const read = async (url) => {
      const response = await fetch(url);
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        status: response.status,
        type: response.headers.get('content-type'),
        disposition: response.headers.get('content-disposition'),
        digest: sha(bytes),
      };
    };
    // On the node whose store signs: a minute where nothing is said, the response the register's type.
    const local = await host.attachments.url(sid, 'photo.png');
    assert.deepStrictEqual([typeof local.url, local.public, near(local.expires, 60)], ['string', false, true]);
    assert.deepStrictEqual(await read(local.url), {
      status: 200,
      type: 'image/png',
      disposition: null,
      digest: entry.digest,
    });
    assert.ok(near((await host.attachments.url(sid, 'photo.png', { expires: 5 })).expires, 5));
    // What a browser may not show is a download, whatever its register says it is.
    const page = await read((await host.attachments.url(sid, 'page.html')).url);
    assert.deepStrictEqual([page.status, page.type, page.disposition], [200, 'text/html', 'attachment']);
    assert.strictEqual(await host.attachments.url(sid, 'no-such.png'), null);
    assert.ok(near((await host.attachments.url(sid, 'photo.png', { expires: 604_800 })).expires, 604_800), 'a week');
    // A week is what a signature may last: this node's bound, since this node signs. A time that is none is refused
    // whoever signs.
    await assert.rejects(host.attachments.url(sid, 'photo.png', { expires: 604_801 }), {
      ...INVALID_ARGUMENT,
      message: /a URL this node signs is good for 604800 seconds/,
    });
    for (const expires of [0, 1.5, -1, '60', Infinity]) {
      await assert.rejects(host.attachments.url(sid, 'photo.png', { expires }), INVALID_ARGUMENT);
    }
    // The rule itself: shown is what cannot run in the page; a type that is no media type is not said at all.
    const download = (type) => ({ type, disposition: 'attachment' });
    for (const type of ['image/png', 'image/jpeg', 'image/webp', 'audio/mpeg', 'video/mp4']) {
      assert.deepStrictEqual(responseOf({ type }), { type });
    }
    for (const type of ['image/svg+xml', 'text/html', 'application/pdf', 'text/plain; charset=utf-8', 'IMAGE/PNG']) {
      assert.deepStrictEqual(responseOf({ type }), download(type));
    }
    for (const type of ['x', 'image/png\r\nset-cookie: a=b', 'text/html; <script>', `video/${'a'.repeat(250)}`]) {
      assert.deepStrictEqual(responseOf({ type }), download('application/octet-stream'));
    }
    assert.deepStrictEqual(responseOf({ type: `video/${'a'.repeat(249)}` }), { type: `video/${'a'.repeat(249)}` });
    assert.deepStrictEqual(responseOf(null), download('application/octet-stream'));
    assert.deepStrictEqual(responseOf({ type: 'image/png', encoding: 'gzip' }), {
      type: 'image/png',
      encoding: 'gzip',
    });
    // A compressed attachment says its encoding, so a reader gets the plain bytes.
    const zipping = await createPresignStore(t);
    const zipped = await open(t, blobsEngine(syncom.memoryEngine(), zipping.store), {
      plugins: [attachments({ compression: 'gzip' })],
    });
    const zid = await zipped.insert({ title: 'compressed' });
    const text = 'the same line, again and again. '.repeat(200);
    const kept = await zipped.attachments.put(zid, 'song.mp3', text, { type: 'audio/mpeg' });
    assert.strictEqual(kept.encoding, 'gzip');
    const song = await fetch((await zipped.attachments.url(zid, 'song.mp3')).url);
    assert.deepStrictEqual(
      [song.headers.get('content-encoding'), song.headers.get('content-type'), await song.text()],
      ['gzip', 'audio/mpeg', text],
    );
    for (const expires of [0, -1, 1.5, '60', 604_801]) {
      await assert.rejects(host.attachments.url(sid, 'photo.png', { expires }), INVALID_ARGUMENT);
    }
    // On a node that dials it: the host signs, for a peer whose record names the blob.
    const { db, calls } = await dialing(t, unit, { direct: { origins: [origin] } });
    await waitUntil(async () => (await db.get(sid))?._attachments?.['page.html'] !== undefined);
    assert.strictEqual(await db.attachments.has(sid, 'photo.png'), false, 'a link needs none of the bytes here');
    requests.length = 0;
    const link = await db.attachments.url(sid, 'photo.png');
    assert.deepStrictEqual(Object.keys(link).sort(), ['expires', 'public', 'url']);
    assert.deepStrictEqual([link.public, near(link.expires, 60)], [false, true]);
    assert.deepStrictEqual(
      calls.filter(([name]) => name === 'syncom/blob'),
      [['syncom/blob', { digest: entry.digest, link: true, sid, name: 'photo.png' }]],
    );
    assert.deepStrictEqual(requests, [], 'signed, not fetched');
    assert.strictEqual((await read(link.url)).digest, entry.digest);
    assert.strictEqual(await db.attachments.has(sid, 'photo.png'), false);
    assert.ok(near((await db.attachments.url(sid, 'photo.png', { expires: 30 })).expires, 30));
    assert.ok(near((await db.attachments.url(sid, 'photo.png', { expires: 6000 })).expires, 600), 'the host’s most');
    // One check of a link's time, and one bound where nobody here signs: the host's. More than a week asked of a
    // node that signs nothing was refused by `url()` and passed by `blobLink` — the same number.
    assert.ok(near((await db.attachments.url(sid, 'photo.png', { expires: 700_000 })).expires, 600));
    assert.ok(near((await db.sync.blobLink(entry.digest, { sid, name: 'photo.png', expires: 700_000 })).expires, 600));
    await assert.rejects(db.attachments.url(sid, 'photo.png', { expires: 0 }), INVALID_ARGUMENT);
    assert.strictEqual((await read((await db.attachments.url(sid, 'page.html')).url)).disposition, 'attachment');
    // The sync manager's own: what the host said of the blob beside the URL.
    const asked = await db.sync.blobLink(entry.digest, { sid, name: 'photo.png', expires: 10 });
    assert.deepStrictEqual(
      [asked.size, asked.type, asked.via, asked.public, near(asked.expires, 10)],
      [5000, 'image/png', 'mem://host', false, true],
    );
    await assert.rejects(db.sync.blobLink('nope'), INVALID_ARGUMENT);
    await assert.rejects(db.sync.blobLink(entry.digest, { expires: 0 }), INVALID_ARGUMENT);
    // Through the door of the bytes: a blob no record names, one the store lacks, a time that is none.
    const none = { code: 'ALX_ERR_BLOB_URL_UNAVAILABLE', digest: entry.digest, asked: 1 };
    await assert.rejects(db.sync.blobLink(entry.digest, { sid, name: 'other.png' }), (error) => {
      assert.deepStrictEqual([error.code, error.asked, error.cause.code], [none.code, 1, 404]);
      return true;
    });
    await assert.rejects(db.sync.blobLink(entry.digest), { ...none }, 'by digest alone, to a host that serves by name');
    const context = { client: { data: {} } };
    await unit.hello.handler(context, { node: 'probe', scopes: ['*'], protocol: 1 }).catch(() => {});
    const ask = (args) =>
      unit.blob.handler(context, { digest: entry.digest, sid, name: 'photo.png', link: true, ...args });
    for (const expires of [0, 1.5, '60', -5]) {
      await assert.rejects(ask({ expires }), refusalOf(400, 'BAD_EXPIRES'));
    }
    hazard.sign = new Error('no credentials');
    warned.length = 0;
    await assert.rejects(ask({}), refusalOf(503, 'SIGN_FAILED'));
    assert.deepStrictEqual(
      warned.map((event) => [event.event, event.digest, event.err?.message]),
      [['sync.blob.sign.failed', entry.digest, 'no credentials']],
    );
    hazard.sign = null;
    // A database that only reads — a follower over the same engine — signs as its writer does: a URL writes nothing.
    const reader = await syncom.createDatabase({
      engine,
      path,
      readOnly: true,
      logger: false,
      plugins: [attachments()],
    });
    t.after(() => reader.close().catch(() => {}));
    await waitUntil(() => reader.hasRecord(sid));
    assert.strictEqual((await read((await reader.attachments.url(sid, 'photo.png')).url)).digest, entry.digest);
    // By digest alone, where the host serves so: no register says what it is, so it is a download of bytes.
    const any = host.sync.unit({ access: 'public', direct: true, allow: { blob: 'any' } });
    const loose = await dialing(t, any, { direct: { origins: [origin] } });
    const bare = await read((await loose.db.sync.blobLink(entry.digest)).url);
    assert.deepStrictEqual(bare, {
      status: 200,
      type: 'application/octet-stream',
      disposition: 'attachment',
      digest: entry.digest,
    });
    // A node whose own store signs but lacks the bytes asks the host: a URL to nothing is no link.
    const signer = await createPresignStore(t);
    const hub = await dialing(t, unit, {
      direct: { origins: [origin] },
      engine: blobsEngine(syncom.memoryEngine(), signer.store),
    });
    await waitUntil(() => hub.db.hasRecord(sid));
    const far = await hub.db.attachments.url(sid, 'photo.png');
    assert.strictEqual(new URL(far.url).origin, origin, 'the host’s store, not this node’s');
    await hub.db.attachments.get(sid, 'photo.png');
    const own = await hub.db.attachments.url(sid, 'photo.png');
    assert.strictEqual(new URL(own.url).origin, signer.origin, 'its own, once it holds them');
    await host.transact((tx) =>
      tx.update(sid, { '_attachments/gone.bin': { digest: 'a'.repeat(64), type: 'x', length: 1 } }),
    );
    await waitUntil(async () => (await db.get(sid))?._attachments?.['gone.bin'] !== undefined);
    await assert.rejects(db.attachments.url(sid, 'gone.bin'), (error) => {
      assert.deepStrictEqual([error.code, error.cause.code], ['ALX_ERR_BLOB_URL_UNAVAILABLE', 404]);
      return true;
    });
  });

  it('should hand out no URL where nobody signs one, nor one a host answered that is no URL to hand on', async (t) => {
    const { host, origin } = await hosting(t);
    const sid = await host.insert({ title: 'with a photo' });
    const entry = await host.attachments.put(sid, 'photo.png', pattern(100, 1), { type: 'image/png' });
    const unavailable = { name: 'SyncomError', code: 'ALX_ERR_BLOB_URL_UNAVAILABLE' };
    // A host that answers no URLs, and one that answers uploads alone: asked, and refused.
    for (const direct of [false, { get: false }]) {
      const quiet = host.sync.unit({ access: 'public', direct });
      const { db } = await dialing(t, quiet, { direct: { origins: [origin] } });
      await waitUntil(() => db.hasRecord(sid));
      await assert.rejects(db.attachments.url(sid, 'photo.png'), (error) => {
        assert.deepStrictEqual(
          [error.code, error.digest, error.asked, error.cause.code],
          [unavailable.code, entry.digest, 1, 403],
        );
        return true;
      });
    }
    // A node whose store signs nothing and that dials nobody, or has no sync at all.
    const alone = await open(t, syncom.memoryEngine());
    const own = await alone.insert({ title: 'alone' });
    await alone.attachments.put(own, 'a.bin', pattern(10));
    await assert.rejects(alone.attachments.url(own, 'a.bin'), { ...unavailable, asked: 0 });
    const lean = await require('../src/index.js').createDatabase({
      engine: syncom.memoryEngine(),
      path: `lean-${++n}`,
      logger: false,
      plugins: [attachments()],
    });
    t.after(() => lean.close().catch(() => {}));
    const leanId = await lean.insert({ title: 'no sync' });
    await lean.attachments.put(leanId, 'a.bin', pattern(10));
    await assert.rejects(lean.attachments.url(leanId, 'a.bin'), {
      ...unavailable,
      sid: leanId,
      attachment: 'a.bin',
      asked: 0,
    });
    // A URL that is none this node hands on: not https, of no origin named — a host's word is not a reader's link.
    const unit = host.sync.unit({ access: 'public', direct: true });
    const wary = await dialing(t, unit, {});
    await waitUntil(() => wary.db.hasRecord(sid));
    await assert.rejects(wary.db.attachments.url(sid, 'photo.png'), (error) => {
      assert.deepStrictEqual(
        [error.code, error.cause.code, error.cause.reason],
        [unavailable.code, 'ALX_ERR_DIRECT_FAILED', 'url'],
      );
      return true;
    });
    // What a host answers is held to its shape: a URL that does not end says no time, and only `true` is public.
    const [link] = wary.links;
    const { call } = link;
    let answer = { digest: entry.digest, size: 100, type: 'image/png', url: 'https://cdn.example/photo', public: true };
    link.call = (name, args) => (name === 'syncom/blob' ? Promise.resolve(answer) : call.call(link, name, args));
    assert.deepStrictEqual(await wary.db.attachments.url(sid, 'photo.png'), {
      url: 'https://cdn.example/photo',
      expires: null,
      public: true,
    });
    answer = { ...answer, expires: 'soon', public: 'yes' };
    assert.deepStrictEqual(await wary.db.attachments.url(sid, 'photo.png'), {
      url: 'https://cdn.example/photo',
      expires: null,
      public: false,
    });
    answer = { ...answer, url: 'https://user:secret@cdn.example/photo' };
    await assert.rejects(wary.db.attachments.url(sid, 'photo.png'), unavailable);
    answer = null;
    await assert.rejects(wary.db.attachments.url(sid, 'photo.png'), unavailable);
    // A peer that is not connected is not asked.
    await wary.db.sync.stop();
    await assert.rejects(wary.db.attachments.url(sid, 'photo.png'), { ...unavailable, asked: 0, cause: null });
    const trusting = await dialing(t, unit, { direct: { get: false, put: false, origins: [origin] } });
    await waitUntil(() => trusting.db.hasRecord(sid));
    await assert.rejects(trusting.db.attachments.url(sid, 'photo.png'), unavailable, 'no origins without sync.direct');
  });
});

// What the tests of sync and of the plugin take for a store that signs and publishes is a store: held to the
// contract every store is held to, or what they prove of a host is proven over something that is none.
describe('the store contract over the test store that signs URLs (tests/utils/presign-store.js)', () => {
  const closers = [];
  let signing = null;
  let root = 0;
  before(async () => {
    signing = await createPresignStore({ after: (close) => closers.push(close) }, { publicAccess: 'all' });
  });
  after(async () => {
    for (const close of closers) await close();
  });
  runBlobStoreTests({ create: () => signing.store, root: async () => `/contract-${++root}` });
});
