'use strict';

// Public attachments: a register marked `access: 'public'`, the published copy a store keeps of its blob
// (`publication`, tests/utils/presign-store.js — the S3 store's own is held in tests/s3.test.js), the URL that does
// not end, the rule of a host that has the last word, and the sweep that takes back what nothing publishes.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const syncom = require('../src/all/all.js');
const { attachments } = require('../src/attachments/attachments.js');
const { blobsEngine } = require('../src/blobs/blobs.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');
const { createPresignStore } = require('./utils/presign-store.js');
const { pattern } = require('./suites/blobs.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
let n = 0;
// A database over a store that publishes (`publicAccess`) and, unless told not to, signs; what it warned of.
const publishing = async (t, storeOptions, options = {}) => {
  const kept = await createPresignStore(t, storeOptions);
  const warned = [];
  const logger = { info: () => {}, debug: () => {}, error: () => {}, warn: (event) => warned.push(event) };
  const db = await syncom.createDatabase({
    engine: blobsEngine(syncom.memoryEngine(), kept.store),
    path: `public-${++n}`,
    logger,
    defer: 0,
    plugins: [attachments()],
    ...options,
  });
  t.after(() => db.close().catch(() => {}));
  return { ...kept, db, warned };
};
// A dialer of `unit` over an engine of its own, with the calls its link made.
const dialing = async (t, unit, sync = {}) => {
  const calls = [];
  const connect = () => {
    const link = new MemoryLink(unit);
    const { call } = link;
    link.call = (name, args) => {
      calls.push([name, args]);
      return call.call(link, name, args);
    };
    return link;
  };
  const db = await syncom.createDatabase({
    engine: syncom.memoryEngine(),
    path: `public-${++n}`,
    logger: false,
    defer: 0,
    plugins: [attachments()],
    sync: { connect, autoStart: false, ...sync },
  });
  t.after(() => db.close().catch(() => {}));
  await db.sync.addNode({ url: 'mem://host' });
  await db.sync.start();
  await db.sync.awaitInitialReplication();
  return { db, calls };
};
const read = async (url) => {
  const response = await fetch(url);
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { status: response.status, type: response.headers.get('content-type'), digest: sha(bytes) };
};

describe('public attachments', () => {
  it('should mark an attachment public on its register, lay its copy where the store publishes, and answer the URL that does not end — a signed one for the rest', async (t) => {
    const { db, origin, copies, copied, requests, hazard, warned } = await publishing(t, { publicAccess: 'marked' });
    const id = await db.insert({ title: 'a profile' });
    const photo = pattern(900, 4);
    // Not marked: private, a signed link.
    const plain = await db.attachments.put(id, 'scan.png', photo, { type: 'image/png' });
    assert.strictEqual(plain.access, undefined);
    assert.deepStrictEqual(copied, []);
    const signed = await db.attachments.url(id, 'scan.png');
    assert.deepStrictEqual([signed.public, typeof signed.expires], [false, 'number']);
    // Marked at the put: the register says so, and the copy is there before the put answers.
    const avatar = pattern(700, 8);
    const entry = await db.attachments.put(id, 'avatar.png', avatar, { type: 'image/png', access: 'public' });
    assert.deepStrictEqual(entry, { digest: sha(avatar), type: 'image/png', length: 700, access: 'public' });
    assert.deepStrictEqual((await db.get(id))._attachments['avatar.png'], entry);
    assert.deepStrictEqual(copied, [{ path: db.path, digest: entry.digest, type: 'image/png', encoding: undefined }]);
    requests.length = 0;
    const open = await db.attachments.url(id, 'avatar.png', { expires: 5 });
    assert.deepStrictEqual(open, {
      url: `${origin}/public/${encodeURIComponent(db.path)}/${entry.digest}`,
      expires: null,
      public: true,
    });
    assert.strictEqual(copied.length, 1, 'there already: not laid again');
    assert.deepStrictEqual(await read(open.url), { status: 200, type: 'image/png', digest: entry.digest });
    assert.deepStrictEqual(
      requests.map((request) => request.kind),
      ['public'],
      'no ticket: no signature',
    );
    await assert.rejects(db.attachments.put(id, 'x.png', photo, { access: 'private' }), INVALID_ARGUMENT);
    await assert.rejects(db.attachments.put(id, 'x.png', photo, { access: true }), INVALID_ARGUMENT);
    // publish(): the mark on a register that had none, and the copy now — laid anew where it was there.
    const marked = await db.attachments.publish(id, 'scan.png');
    assert.deepStrictEqual(marked, { ...plain, access: 'public' });
    assert.deepStrictEqual((await db.get(id))._attachments['scan.png'], marked);
    assert.strictEqual(copied.length, 2);
    assert.strictEqual((await db.attachments.url(id, 'scan.png')).public, true);
    let commits = 0;
    const counting = () => commits++;
    db.on('commit', counting);
    assert.deepStrictEqual(await db.attachments.publish(id, 'scan.png'), marked, 'public already');
    assert.strictEqual(commits, 0, 'and nothing written');
    assert.strictEqual(copied.length, 3, 'and the copy laid again, with what the register says now');
    assert.strictEqual(await db.attachments.publish(id, 'no-such.png'), null);
    assert.strictEqual(await db.attachments.unpublish(id, 'no-such.png'), null);
    // unpublish(): the mark taken back; the link is a signed one again, and the copy is read until a sweep.
    assert.deepStrictEqual(await db.attachments.unpublish(id, 'scan.png'), plain);
    assert.deepStrictEqual((await db.get(id))._attachments['scan.png'], plain);
    commits = 0;
    assert.deepStrictEqual(await db.attachments.unpublish(id, 'scan.png'), plain, 'private already');
    assert.strictEqual(commits, 0);
    db.off('commit', counting);
    assert.strictEqual((await db.attachments.url(id, 'scan.png')).public, false);
    const stale = `${origin}/public/${encodeURIComponent(db.path)}/${plain.digest}`;
    assert.strictEqual((await read(stale)).status, 200);
    assert.deepStrictEqual(await db.attachments.sweep({ dryRun: true }), {
      blobs: 2,
      marked: 2,
      removed: 0,
      pending: 0,
      unpublished: 1,
    });
    assert.strictEqual((await read(stale)).status, 200, 'a dry run takes nothing back');
    assert.strictEqual((await db.attachments.sweep()).unpublished, 1);
    assert.strictEqual((await read(stale)).status, 404);
    assert.strictEqual((await read(open.url)).status, 200, 'what a live register publishes stays');
    assert.strictEqual((await db.attachments.sweep()).unpublished, 0);
    // A sweep may be told the rule a host goes by: what it publishes is kept, whatever the registers say.
    await db.attachments.publish(id, 'scan.png');
    await db.attachments.unpublish(id, 'scan.png');
    const seen = [];
    const isPublic = (asked) => {
      seen.push(asked);
      return asked.name === 'scan.png';
    };
    assert.strictEqual((await db.attachments.sweep({ isPublic })).unpublished, 1, 'the avatar’s, by that rule');
    assert.deepStrictEqual([...copies.keys()], [`${db.path}\n${plain.digest}`]);
    assert.deepStrictEqual(
      seen.map((asked) => [asked.id, asked.name, asked.entry.digest, asked.data.title, asked.node]).sort(),
      [
        [id, 'avatar.png', entry.digest, 'a profile', null],
        [id, 'scan.png', plain.digest, 'a profile', null],
      ],
    );
    await assert.rejects(db.attachments.sweep({ isPublic: 'all' }), INVALID_ARGUMENT);
    assert.strictEqual((await db.attachments.sweep({ dryRun: true, isPublic: () => 1 })).unpublished, 1, 'only true');
    // A copy that cannot be laid now fails no write: it is said, and the first url() lays it.
    hazard.publish = new Error('the bucket is away');
    const late = await db.attachments.put(id, 'late.png', pattern(300, 2), { type: 'image/png', access: 'public' });
    assert.deepStrictEqual(
      warned.map((event) => [event.event, event.digest, event.err.message]),
      [['attachments.publish.failed', late.digest, 'the bucket is away']],
    );
    assert.strictEqual((await db.get(id))._attachments['late.png'].access, 'public');
    await assert.rejects(db.attachments.url(id, 'late.png'), /the bucket is away/);
    hazard.publish = null;
    assert.strictEqual((await db.attachments.url(id, 'late.png')).public, true);
    assert.strictEqual(copies.has(`${db.path}\n${late.digest}`), true);
    // A register whose access is no word of the vocabulary is no register.
    await db.transact((tx) =>
      tx.update(id, { '_attachments/odd.png': { digest: late.digest, type: 'image/png', length: 300, access: 'all' } }),
    );
    await assert.rejects(db.attachments.url(id, 'odd.png'), { code: 'ALX_ERR_ATTACHMENT_INVALID' });
    // An attachment removed, and swept: its blob goes, and its copy with it — beside the copy the rule above kept.
    await db.attachments.remove(id, 'late.png');
    await db.transact((tx) => tx.unset(id, ['_attachments/odd.png']));
    const swept = await db.attachments.sweep();
    assert.deepStrictEqual([swept.removed, swept.unpublished], [1, 2]);
    assert.deepStrictEqual([...copies.keys()], []);
  });

  it('should publish every attachment where the store says all are public, and none where the store publishes nothing', async (t) => {
    const { db, copied } = await publishing(t, { publicAccess: 'all' });
    const id = await db.insert({ title: 'a gallery' });
    const entry = await db.attachments.put(id, 'one.png', pattern(100, 1), { type: 'image/png' });
    assert.strictEqual(entry.access, undefined, 'no mark is needed');
    assert.strictEqual(copied.length, 1);
    assert.deepStrictEqual(
      [(await db.attachments.url(id, 'one.png')).public, (await db.attachments.url(id, 'one.png')).expires],
      [true, null],
    );
    // The mark changes nothing there, either way: a register is public by the store's rule.
    await db.attachments.publish(id, 'one.png');
    await db.attachments.unpublish(id, 'one.png');
    assert.strictEqual((await db.attachments.url(id, 'one.png')).public, true);
    assert.strictEqual((await db.attachments.sweep()).unpublished, 0);
    // A copy whose blob this store does not hold cannot be laid: the link is asked of whoever signs, as before.
    await db.transact((tx) =>
      tx.update(id, { '_attachments/far.png': { digest: 'c'.repeat(64), type: 'image/png', length: 5 } }),
    );
    await assert.rejects(db.attachments.url(id, 'far.png'), { code: 'ALX_ERR_BLOB_URL_UNAVAILABLE' });
    // No publication: the mark is a word on the register and nothing else here.
    const plain = await publishing(t, {});
    const other = await plain.db.insert({ title: 'private' });
    const marked = await plain.db.attachments.put(other, 'a.png', pattern(50, 3), {
      type: 'image/png',
      access: 'public',
    });
    assert.strictEqual(marked.access, 'public');
    assert.deepStrictEqual(plain.copied, []);
    assert.strictEqual((await plain.db.attachments.url(other, 'a.png')).public, false);
    assert.deepStrictEqual(Object.keys(await plain.db.attachments.sweep()).sort(), [
      'blobs',
      'marked',
      'pending',
      'removed',
    ]);
  });

  it('should answer a dialer the published copy’s URL for a public attachment, publish what a peer uploads, and give the host’s rule the last word', async (t) => {
    const { db: host, origin, copies, hazard, warned } = await publishing(t, { publicAccess: 'marked' });
    const unit = host.sync.unit({ access: 'public', direct: true });
    // (This dialer sends its bytes over the link: the host publishes what it kept from a stream too.)
    const { db, calls } = await dialing(t, unit, { direct: { put: false, origins: [origin] } });
    const id = await db.insert({ title: 'a profile' });
    const avatar = pattern(800, 6);
    const entry = await db.attachments.put(id, 'avatar.png', avatar, { type: 'image/png', access: 'public' });
    await db.sync.awaitInSync();
    // The host took the upload and published it at once: the copy is there before anybody asks for a link.
    await waitUntil(() => copies.has(`${host.path}\n${entry.digest}`));
    calls.length = 0;
    const open = await db.attachments.url(id, 'avatar.png', { expires: 30 });
    assert.deepStrictEqual(open, {
      url: `${origin}/public/${encodeURIComponent(host.path)}/${entry.digest}`,
      expires: null,
      public: true,
    });
    assert.deepStrictEqual(calls, [
      ['syncom/blob', { digest: entry.digest, link: true, id, name: 'avatar.png', expires: 30 }],
    ]);
    assert.deepStrictEqual(await read(open.url), { status: 200, type: 'image/png', digest: entry.digest });
    const asked = await db.sync.blobLink(entry.digest, { id, name: 'avatar.png' });
    assert.deepStrictEqual([asked.public, asked.expires, asked.size, asked.type], [true, null, 800, 'image/png']);
    // What is not marked gets a signed link, and no copy.
    const scan = await db.attachments.put(id, 'scan.png', pattern(600, 7), { type: 'image/png' });
    await db.sync.awaitInSync();
    const signed = await db.attachments.url(id, 'scan.png');
    assert.deepStrictEqual([signed.public, typeof signed.expires], [false, 'number']);
    assert.strictEqual(copies.has(`${host.path}\n${scan.digest}`), false);
    // Marked later, on the dialer: the register replicates, and the link asked next lays the copy.
    await db.attachments.publish(id, 'scan.png');
    await db.sync.awaitInSync();
    await waitUntil(async () => (await host.get(id))._attachments['scan.png'].access === 'public');
    assert.strictEqual((await db.attachments.url(id, 'scan.png')).public, true);
    assert.strictEqual(copies.has(`${host.path}\n${scan.digest}`), true);
    // A copy that cannot be laid now is said, and the reader gets a signed link.
    copies.delete(`${host.path}\n${scan.digest}`);
    hazard.publish = new Error('the bucket is away');
    warned.length = 0;
    assert.strictEqual((await db.attachments.url(id, 'scan.png')).public, false);
    assert.deepStrictEqual(
      warned.map((event) => [event.event, event.digest, event.id]),
      [['sync.blob.publish.failed', scan.digest, id]],
    );
    hazard.publish = null;
    // The host's rule has the last word: it is handed the register and the record, and decides whatever they say.
    const seen = [];
    const ruled = host.sync.unit({
      access: 'public',
      direct: {
        isPublic: (given) => {
          seen.push(given);
          if (given.name === 'boom.png') throw new Error('a rule that fails');
          return given.name === 'scan.png';
        },
      },
    });
    const other = await dialing(t, ruled, { direct: { origins: [origin] } });
    await waitUntil(async () => (await other.db.get(id))?._attachments?.['scan.png']?.access === 'public');
    assert.strictEqual((await other.db.attachments.url(id, 'avatar.png')).public, false, 'marked, and refused');
    assert.strictEqual((await other.db.attachments.url(id, 'scan.png')).public, true);
    const [first] = seen;
    assert.deepStrictEqual(Object.keys(first).sort(), ['data', 'entry', 'id', 'name', 'node']);
    assert.deepStrictEqual(
      [first.id, first.name, first.entry.digest, first.data.title, first.node],
      [id, 'avatar.png', entry.digest, 'a profile', other.db.nodeId],
    );
    // A rule that fails publishes nothing, and is said.
    await host.attachments.put(id, 'boom.png', pattern(40, 1), { type: 'image/png', access: 'public' });
    await waitUntil(async () => (await other.db.get(id))?._attachments?.['boom.png'] !== undefined);
    warned.length = 0;
    assert.strictEqual((await other.db.attachments.url(id, 'boom.png')).public, false);
    assert.deepStrictEqual(
      warned.map((event) => [event.event, event.err.message]),
      [['sync.blob.public.failed', 'a rule that fails']],
    );
    // A public attachment whose bytes this host does not hold has no copy to lay, and no link.
    await host.transact((tx) =>
      tx.update(id, {
        '_attachments/far.png': { digest: 'c'.repeat(64), type: 'image/png', length: 5, access: 'public' },
      }),
    );
    await waitUntil(async () => (await db.get(id))?._attachments?.['far.png'] !== undefined);
    await assert.rejects(db.attachments.url(id, 'far.png'), (error) => {
      assert.deepStrictEqual([error.code, error.cause.code], ['ALX_ERR_BLOB_URL_UNAVAILABLE', 404]);
      return true;
    });
    // A unit that answers no download URLs hands out no link, public or not.
    const closed = host.sync.unit({ access: 'public', direct: { get: false } });
    const third = await dialing(t, closed, { direct: { origins: [origin] } });
    await waitUntil(() => third.db.hasRecord(id));
    await assert.rejects(third.db.attachments.url(id, 'avatar.png'), (error) => {
      assert.deepStrictEqual(
        [error.code, error.cause.code, error.cause.reason],
        ['ALX_ERR_BLOB_URL_UNAVAILABLE', 403, 'NO_LINKS'],
      );
      return true;
    });
    for (const isPublic of [true, 'all', {}]) {
      assert.throws(() => host.sync.unit({ direct: { isPublic } }), {
        ...INVALID_ARGUMENT,
        message: /isPublic is a function/,
      });
    }
  });

  it('should publish an upload that went straight to the store once the host found it there, and hand out public links from a store that signs nothing', async (t) => {
    // A direct upload: the host is told `done`, finds the bytes, and publishes them.
    const { db: host, origin, copies } = await publishing(t, { publicAccess: 'all' });
    const unit = host.sync.unit({ access: 'public', direct: true });
    const { db, calls } = await dialing(t, unit, { direct: { origins: [origin] } });
    const id = await db.insert({ title: 'a film' });
    const entry = await db.attachments.put(id, 'clip.mp4', pattern(5000, 3), { type: 'video/mp4' });
    await db.sync.awaitInSync();
    assert.ok(calls.some(([name, args]) => name === 'syncom/blobPut' && args.done === true));
    await waitUntil(() => copies.has(`${host.path}\n${entry.digest}`));
    assert.strictEqual(copies.get(`${host.path}\n${entry.digest}`).type, 'video/mp4');
    // A store that publishes and signs nothing: the unit is made, a public link is answered, a private one refused.
    const bare = await publishing(t, { publicAccess: 'marked', presigns: false });
    const lean = bare.db.sync.unit({ access: 'public', direct: true });
    const reader = await dialing(t, lean, { direct: { origins: [bare.origin] } });
    const record = await bare.db.insert({ title: 'two files' });
    await bare.db.attachments.put(record, 'open.png', pattern(90, 1), { type: 'image/png', access: 'public' });
    await bare.db.attachments.put(record, 'shut.png', pattern(90, 2), { type: 'image/png' });
    await waitUntil(async () => (await reader.db.get(record))?._attachments?.['shut.png'] !== undefined);
    assert.strictEqual((await reader.db.attachments.url(record, 'open.png')).public, true);
    await assert.rejects(reader.db.attachments.url(record, 'shut.png'), (error) => {
      assert.deepStrictEqual(
        [error.code, error.cause.code, error.cause.reason],
        ['ALX_ERR_BLOB_URL_UNAVAILABLE', 403, 'NO_LINKS'],
      );
      return true;
    });
    // On the node itself the private one has nobody to sign it.
    await assert.rejects(bare.db.attachments.url(record, 'shut.png'), { code: 'ALX_ERR_BLOB_URL_UNAVAILABLE' });
    // A unit that answers no URLs publishes nothing of what it takes: the copy is laid when this node is asked.
    const quiet = await publishing(t, { publicAccess: 'all' });
    const writer = await dialing(t, quiet.db.sync.unit({ access: 'public' }));
    const kept = await writer.db.insert({ title: 'kept' });
    const file = await writer.db.attachments.put(kept, 'a.png', pattern(70, 5), { type: 'image/png' });
    await writer.db.sync.awaitInSync();
    await waitUntil(() => quiet.db.attachments.has(kept, 'a.png'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual([quiet.copied, quiet.warned], [[], []]);
    assert.strictEqual((await quiet.db.attachments.url(kept, 'a.png')).public, true);
    assert.deepStrictEqual(
      quiet.copied.map((copy) => copy.digest),
      [file.digest],
    );
    // The size a link says is the attachment's own, whatever its stored bytes are.
    const zipping = await publishing(t, {}, { plugins: [attachments({ compression: 'gzip' })] });
    const far = await dialing(t, zipping.db.sync.unit({ access: 'public', direct: true }), {
      direct: { origins: [zipping.origin] },
    });
    const text = await zipping.db.insert({ title: 'a text' });
    const lines = await zipping.db.attachments.put(text, 'lines.txt', 'the same line. '.repeat(400), {
      type: 'text/plain',
    });
    await waitUntil(async () => (await far.db.get(text))?._attachments?.['lines.txt'] !== undefined);
    assert.strictEqual((await far.db.sync.blobLink(lines.digest, { id: text, name: 'lines.txt' })).size, 6000);
    // A store that does neither is refused when the unit is made.
    const none = await syncom.createDatabase({
      engine: syncom.memoryEngine(),
      path: `public-${++n}`,
      logger: false,
      plugins: [attachments()],
    });
    t.after(() => none.close().catch(() => {}));
    assert.throws(() => none.sync.unit({ direct: true }), {
      ...INVALID_ARGUMENT,
      message: /signs no URLs and publishes none/,
    });
  });
});
