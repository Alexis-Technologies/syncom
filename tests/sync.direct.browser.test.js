'use strict';

// Direct transfers over the browser halves (package.json#browser): the body of an upload is a Blob there, which goes
// with no word of how far it is — so a request has a time for the whole of it, by its size, where a stream is given
// up by how long no byte moved.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { installBrowserGlobals, requireBrowserAll, prime } = require('./utils/browser-env.js');
// Before everything it loads: direct.js resolves its body to the browser's half.
prime();
const { dialerDirect, directPut } = require('../src/sync/blobs/direct.js');
const body = require('../src/sync/blobs/direct-body.js');
const browserBody = require('../src/sync/blobs/direct-body.browser.js');
const { blobsEngine } = require('../src/blobs/blobs.js');
const { attachments } = require('../src/attachments/attachments.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');
const { createPresignStore } = require('./utils/presign-store.js');
const { film, hollowStore } = require('./utils/hollow-store.js');
const { pattern } = require('./suites/blobs.js');
const { DB } = require('../src/symbols.js');

const MIB = 1024 * 1024;
const FAILED = { name: 'SyncomError', code: 'ALX_ERR_DIRECT_FAILED' };
const put = { url: 'https://bucket.example/blob', method: 'PUT', headers: {} };
// A fetch that answers `ms` after it was asked, and is given up by the signal like the platform's.
const answering =
  (ms, seen = []) =>
  (url, init) =>
    new Promise((resolve, reject) => {
      seen.push(init.body);
      const timer = setTimeout(() => resolve(new Response(null, { status: 200 })), ms);
      init.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(init.signal.reason);
        },
        { once: true },
      );
    });
const blobOf = (size) => ({ size, chunks: [new Uint8Array(size)] });
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

describe('a direct transfer (browser)', () => {
  let env = null;
  let browser = null;
  let n = 0;
  before(() => {
    env = installBrowserGlobals();
    browser = requireBrowserAll();
  });
  after(() => env.uninstall());
  const open = async (t, engine, options = {}) => {
    const db = await browser.createDatabase({
      engine,
      path: `direct-browser-${++n}`,
      logger: false,
      defer: 0,
      plugins: [attachments()],
      ...options,
    });
    t.after(() => db.close().catch(() => {}));
    return db;
  };

  it('should run over the browser’s half of the body', () => {
    assert.strictEqual(body.bodyOf, browserBody.bodyOf);
    assert.strictEqual(body.isPublicHost('10.0.0.7'), true, 'where a page’s fetch may go is the browser’s to rule');
  });

  it('should give a Blob a time by its size — a timeout a mebibyte — where no byte can be seen to move, and tell its progress only once it went', async () => {
    const seen = [];
    // 300 ms on its way: more than the time no byte may stand still (100 ms), and within a 4 MiB body's 400 ms.
    const direct = dialerDirect({ fetch: answering(300, seen), timeout: 100 });
    const told = [];
    assert.strictEqual(await directPut(direct, put, blobOf(4 * MIB), (bytes) => told.push(bytes)), true);
    assert.ok(seen[0] instanceof Blob);
    assert.strictEqual(seen[0].size, 4 * MIB);
    // Laid together first, the Blob told the whole upload done before a byte left: the request made, and nothing
    // more said until it went.
    assert.deepStrictEqual(told, [0, 4 * MIB]);
    // The same request with a mebibyte to send has a mebibyte's time: given up.
    const late = [];
    await assert.rejects(
      directPut(direct, put, blobOf(MIB), (bytes) => late.push(bytes)),
      { ...FAILED, reason: 'stalled' },
    );
    assert.deepStrictEqual(late, [0]);
    // And a blob past what a page holds at once has no direct body at all: nothing is asked.
    seen.length = 0;
    let isRead = false;
    const large = {
      size: browserBody.MAX_BODY + 1,
      chunks: (async function* never() {
        isRead = true;
        yield new Uint8Array(1);
      })(),
    };
    assert.strictEqual(await directPut(direct, put, large), false);
    assert.deepStrictEqual([seen.length, isRead], [0, false]);
  });

  it('should carry an attachment to and from the URL a host signed, end to end: the upload one Blob, told once, the download kept by the page’s own hasher', async (t) => {
    const signing = await createPresignStore(t);
    const host = await open(t, blobsEngine(browser.memoryEngine(), signing.store));
    const unit = host.sync.unit({ access: 'public', direct: true, limits: { bytesPerBlob: Infinity } });
    const calls = [];
    const connect = () => {
      const link = new MemoryLink(unit);
      const { call } = link;
      link.call = (name, args) => {
        calls.push(name === 'syncom/blobPut' ? Object.keys(args).sort().join(',') : name);
        return call.call(link, name, args);
      };
      return link;
    };
    const dialer = await open(t, browser.memoryEngine(), {
      sync: { connect, autoStart: false, direct: { origins: [signing.origin] } },
    });
    const reported = [];
    const told = [];
    dialer.sync.on('error', (error) => reported.push(error.code));
    dialer.sync.on('transfer', (event) => told.push([event.phase, event.direction, event.via, event.bytes]));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    const id = await dialer.insert({ title: 'a film' });
    const bytes = pattern(2 * 1024 * 1024 + 9, 6);
    const entry = await dialer.attachments.put(id, 'film.bin', [bytes]);
    await dialer.sync.awaitInSync();
    // A probe that asks for a URL, one PUT of the whole to it, and the word that it went: no byte over the link.
    assert.deepStrictEqual(
      calls.filter((name) => name.includes('digest')),
      ['digest,direct,name,sid,size', 'digest,done,name,sid,size'],
    );
    assert.deepStrictEqual(
      signing.requests.map((request) => [request.method, request.status, request.headers['content-length']]),
      [['PUT', 200, String(bytes.length)]],
    );
    assert.strictEqual(sha((await host.attachments.get(id, 'film.bin', { fetch: false })).bytes), entry.digest);
    // A Blob goes with no word of how far it is: its start as the request is made, and its end when the store took
    // it — the one step between them told as it ends.
    assert.deepStrictEqual(told, [
      ['start', 'upload', 'direct', 0],
      ['progress', 'upload', 'direct', bytes.length],
      ['end', 'upload', 'direct', bytes.length],
    ]);
    // And back by a URL: kept in this node's store as its chunks came, named by the hasher of this platform.
    await dialer[DB].blobs.remove(entry.digest);
    signing.requests.length = 0;
    const reading = await dialer.attachments.stream(id, 'film.bin');
    const parts = [];
    for await (const chunk of reading.bytes) parts.push(Buffer.from(chunk));
    assert.strictEqual(sha(Buffer.concat(parts)), entry.digest);
    assert.deepStrictEqual(
      signing.requests.map((request) => [request.method, request.status]),
      [['GET', 200]],
    );
    assert.deepStrictEqual(reported, []);
  });

  it('should send a blob past what a page holds at once over the link, though the host signed a URL for it: not a byte is laid together', async (t) => {
    const SIZE = browserBody.MAX_BODY + MIB;
    // Stores that keep no bytes, so the size is what is measured; the host's also signs — a URL nobody will ask.
    const kept = hollowStore();
    const signed = { url: 'https://bucket.example/blob', method: 'PUT', headers: {} };
    const signing = {
      ...kept.store,
      async open(path) {
        const blobs = await kept.store.open(path);
        const presign = { put: async () => signed, get: async () => ({ url: signed.url }), check: async () => null };
        return { ...blobs, presign };
      },
    };
    const host = await open(t, blobsEngine(browser.memoryEngine(), signing));
    const unit = host.sync.unit({ access: 'public', direct: true, limits: { bytesPerBlob: Infinity } });
    const source = hollowStore();
    const asked = [];
    const fetcher = async (url) => {
      asked.push(String(url));
      return new Response(null, { status: 200 });
    };
    const dialer = await open(t, blobsEngine(browser.memoryEngine(), source.store), {
      sync: { connect: () => new MemoryLink(unit, { streams: true }), autoStart: false, direct: { fetch: fetcher } },
    });
    const reported = [];
    const vias = new Set();
    dialer.sync.on('error', (error) => reported.push(error.code));
    dialer.sync.on('transfer', (event) => vias.add(event.via));
    await dialer.sync.addNode({ url: 'mem://host' });
    await dialer.sync.start();
    await dialer.sync.awaitInitialReplication();
    const id = await dialer.insert({ title: 'a long film' });
    const seen = { made: 0, onMade: null };
    const entry = await dialer.attachments.put(id, 'film.bin', film(SIZE, seen));
    assert.strictEqual(entry.length, SIZE);
    await dialer.sync.awaitInSync();
    await waitUntil(() => host[DB].blobs.has(entry.digest));
    assert.deepStrictEqual([asked, reported, [...vias]], [[], [], ['link']]);
    assert.strictEqual(kept.stats.written, SIZE, 'every byte came over the link, into the host’s store');
    assert.strictEqual(dialer.sync.peers()[0].direct, true, 'no URL failed: the body was this platform’s to refuse');
  });
});
