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
const { DB } = require('../src/symbols.js');
const { responseOf, variantOf } = require('../src/blobs/response.js');
const { refusalOf } = require('./utils/refusal.js');

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
// The name of the copy of a register's bytes, worked out apart from the source: `<digest>` for bytes to download
// that say nothing else, `<digest>.<16 hex digits of the SHA-256 of what the copy says>` otherwise.
const variantNow = ({ type, encoding = '', disposition = '' }) => {
  if (type === 'application/octet-stream' && encoding === '' && disposition !== '') return '';
  return sha(`${type}\n${encoding}\n${disposition}`).slice(0, 16);
};
const named = (entry) => {
  const variant = variantNow(responseOf(entry));
  return variant === '' ? entry.digest : `${entry.digest}.${variant}`;
};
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
    const png = variantNow({ type: 'image/png' });
    assert.strictEqual(await variantOf(responseOf(entry)), png);
    assert.deepStrictEqual(copied, [
      {
        path: db.path,
        digest: entry.digest,
        type: 'image/png',
        encoding: undefined,
        disposition: undefined,
        variant: png,
      },
    ]);
    requests.length = 0;
    const open = await db.attachments.url(id, 'avatar.png', { expires: 5 });
    assert.deepStrictEqual(open, {
      url: `${origin}/public/${encodeURIComponent(db.path)}/${named(entry)}`,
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
    const stale = `${origin}/public/${encodeURIComponent(db.path)}/${named(plain)}`;
    assert.strictEqual((await read(stale)).status, 200);
    assert.deepStrictEqual(await db.attachments.sweep({ dryRun: true }), {
      blobs: 2,
      marked: 2,
      removed: 0,
      pending: 0,
      unpublished: 1,
      sessions: 0,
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
    assert.deepStrictEqual([...copies.keys()], [`${db.path}\n${named(plain)}`]);
    assert.deepStrictEqual(
      seen.map((asked) => [asked.sid, asked.name, asked.entry.digest, asked.data.title, asked.node]).sort(),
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
    assert.strictEqual(copies.has(`${db.path}\n${named(late)}`), true);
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
      'sessions',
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
    await waitUntil(() => copies.has(`${host.path}\n${named(entry)}`));
    calls.length = 0;
    const open = await db.attachments.url(id, 'avatar.png', { expires: 30 });
    assert.deepStrictEqual(open, {
      url: `${origin}/public/${encodeURIComponent(host.path)}/${named(entry)}`,
      expires: null,
      public: true,
    });
    assert.deepStrictEqual(calls, [
      ['syncom/blob', { digest: entry.digest, link: true, sid: id, name: 'avatar.png', expires: 30 }],
    ]);
    assert.deepStrictEqual(await read(open.url), { status: 200, type: 'image/png', digest: entry.digest });
    const asked = await db.sync.blobLink(entry.digest, { sid: id, name: 'avatar.png' });
    assert.deepStrictEqual([asked.public, asked.expires, asked.size, asked.type], [true, null, 800, 'image/png']);
    // What is not marked gets a signed link, and no copy.
    const scan = await db.attachments.put(id, 'scan.png', pattern(600, 7), { type: 'image/png' });
    await db.sync.awaitInSync();
    const signed = await db.attachments.url(id, 'scan.png');
    assert.deepStrictEqual([signed.public, typeof signed.expires], [false, 'number']);
    assert.strictEqual(copies.has(`${host.path}\n${named(scan)}`), false);
    // Marked later, on the dialer: the register replicates, and the link asked next lays the copy.
    await db.attachments.publish(id, 'scan.png');
    await db.sync.awaitInSync();
    await waitUntil(async () => (await host.get(id))._attachments['scan.png'].access === 'public');
    assert.strictEqual((await db.attachments.url(id, 'scan.png')).public, true);
    assert.strictEqual(copies.has(`${host.path}\n${named(scan)}`), true);
    // A copy that cannot be laid now is said, and the reader gets a signed link.
    copies.delete(`${host.path}\n${named(scan)}`);
    hazard.publish = new Error('the bucket is away');
    warned.length = 0;
    assert.strictEqual((await db.attachments.url(id, 'scan.png')).public, false);
    assert.deepStrictEqual(
      warned.map((event) => [event.event, event.digest, event.sid, typeof event.node]),
      [['sync.blob.publish.failed', scan.digest, id, 'string']],
    );
    // Said once a run of failures: the link asked next finds the bucket away still, and adds no line. Once a copy
    // was laid again, the next failure is a line of its own.
    assert.strictEqual((await db.attachments.url(id, 'scan.png')).public, false);
    assert.strictEqual(warned.length, 1);
    hazard.publish = null;
    assert.strictEqual((await db.attachments.url(id, 'scan.png')).public, true);
    copies.delete(`${host.path}\n${named(scan)}`);
    hazard.publish = new Error('away again');
    assert.strictEqual((await db.attachments.url(id, 'scan.png')).public, false);
    assert.deepStrictEqual(
      warned.map((event) => event.err.message),
      ['the bucket is away', 'away again'],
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
    assert.deepStrictEqual(Object.keys(first).sort(), ['data', 'entry', 'name', 'node', 'sid']);
    assert.deepStrictEqual(
      [first.sid, first.name, first.entry.digest, first.data.title, first.node],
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
        [error.code, error.cause.code, error.cause.details?.check],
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

  it('should go by the node’s rule wherever this node publishes — its own url(), a put, a publish, a peer’s link, a sweep — and by a rule of the call before it', async (t) => {
    for (const publicAccess of ['marked', 'all']) {
      // A node that publishes NOTHING, whatever a register or its store says.
      const asked = [];
      const isPublic = (given) => {
        asked.push([given.name, given.node, given.data.title]);
        return false;
      };
      const kept = await publishing(t, { publicAccess }, { plugins: [attachments({ isPublic })] });
      const { db: host, origin, copies, copied } = kept;
      const unit = host.sync.unit({ access: 'public', direct: true });
      const { db } = await dialing(t, unit, { direct: { origins: [origin] } });
      // A peer writes a record with an attachment it MARKS public.
      const id = await db.insert({ title: 'a private scan' });
      const entry = await db.attachments.put(id, 'scan.png', pattern(2048, 9), { type: 'image/png', access: 'public' });
      await db.sync.awaitInSync();
      await waitUntil(async () => (await host.get(id))?._attachments?.['scan.png'] !== undefined);
      const where = `${origin}/public/${encodeURIComponent(host.path)}/${named(entry)}`;
      // The peer's link, the node's own link, its own put and its own publish: a signed link, and no copy.
      const viaPeer = await db.attachments.url(id, 'scan.png');
      const own = await host.attachments.url(id, 'scan.png', { expires: 60 });
      assert.deepStrictEqual(
        [viaPeer.public, typeof viaPeer.expires, own.public, typeof own.expires],
        [false, 'number', false, 'number'],
        publicAccess,
      );
      await host.attachments.put(id, 'own.png', pattern(300, 2), { type: 'image/png', access: 'public' });
      await host.attachments.publish(id, 'scan.png');
      assert.deepStrictEqual([copied.length, copies.size, (await read(where)).status === 200], [0, 0, false]);
      // The rule was asked with the record, and with who asks: a peer by its node id, this node's own calls by null.
      assert.deepStrictEqual(asked[0], ['scan.png', db.nodeId, 'a private scan']);
      assert.deepStrictEqual(asked.at(-1), ['scan.png', null, 'a private scan']);
      // A rule of the call has the first word. Yes over the node's no: the copy is laid, and read with no signature.
      const open = await host.attachments.url(id, 'scan.png', { isPublic: () => true });
      assert.deepStrictEqual(open, { url: where, expires: null, public: true });
      assert.deepStrictEqual(await read(where), { status: 200, type: 'image/png', digest: entry.digest });
      // No, over a copy that is there: a signed link.
      const closed = await host.attachments.url(id, 'scan.png', { isPublic: () => false });
      assert.deepStrictEqual([closed.public, typeof closed.expires], [false, 'number']);
      await host.attachments.publish(id, 'own.png', { isPublic: (given) => given.name === 'own.png' });
      assert.strictEqual(copies.size, 2);
      // A sweep goes by the same order: by the call's rule both copies are a live register's, by the node's none is.
      assert.strictEqual((await host.attachments.sweep({ isPublic: () => true })).unpublished, 0);
      assert.strictEqual((await host.attachments.sweep()).unpublished, 2);
      assert.strictEqual(copies.size, 0);
      for (const rule of [true, 'all', {}]) {
        assert.throws(() => attachments({ isPublic: rule }), {
          ...INVALID_ARGUMENT,
          message: /isPublic is a function/,
        });
        await assert.rejects(host.attachments.url(id, 'scan.png', { isPublic: rule }), INVALID_ARGUMENT);
        await assert.rejects(host.attachments.publish(id, 'scan.png', { isPublic: rule }), INVALID_ARGUMENT);
        await assert.rejects(host.attachments.sweep({ isPublic: rule }), INVALID_ARGUMENT);
      }
    }
    // A unit's own rule stays the last word for its peers, over the node's: yes where the node says no.
    const kept = await publishing(t, { publicAccess: 'marked' }, { plugins: [attachments({ isPublic: () => false })] });
    const unit = kept.db.sync.unit({ access: 'public', direct: { isPublic: () => true } });
    const { db } = await dialing(t, unit, { direct: { origins: [kept.origin] } });
    const id = await db.insert({ title: 'a profile' });
    await db.attachments.put(id, 'avatar.png', pattern(500, 3), { type: 'image/png' });
    await db.sync.awaitInSync();
    await waitUntil(() => kept.copies.size === 1);
    assert.strictEqual((await db.attachments.url(id, 'avatar.png')).public, true);
    assert.strictEqual((await kept.db.attachments.url(id, 'avatar.png')).public, false, 'the node’s own, by its own');
  });

  it('should publish nothing by a rule that throws, and say so: a link is signed, and a sweep goes on', async (t) => {
    const isPublic = (given) => {
      if (given.name.startsWith('boom')) throw new Error('a rule that fails');
      return true;
    };
    const { db, copies, warned } = await publishing(
      t,
      { publicAccess: 'all' },
      { plugins: [attachments({ isPublic })] },
    );
    const id = await db.insert({ title: 'a profile' });
    const fine = await db.attachments.put(id, 'fine.png', pattern(400, 1), { type: 'image/png' });
    warned.length = 0;
    const boom = await db.attachments.put(id, 'boom.png', pattern(400, 2), { type: 'image/png' });
    await db.attachments.put(id, 'boom-2.png', pattern(400, 3), { type: 'image/png' });
    assert.deepStrictEqual([...copies.keys()], [`${db.path}\n${named(fine)}`]);
    assert.deepStrictEqual(
      warned.map((event) => [event.event, event.sid, event.name, event.err.message]),
      [
        ['attachments.public.failed', id, 'boom.png', 'a rule that fails'],
        ['attachments.public.failed', id, 'boom-2.png', 'a rule that fails'],
      ],
    );
    warned.length = 0;
    const link = await db.attachments.url(id, 'boom.png');
    assert.deepStrictEqual([link.public, typeof link.expires, warned.length], [false, 'number', 1]);
    assert.strictEqual(warned[0].digest, boom.digest);
    // A sweep does not fail of it, keeps what the rule publishes, and says the rule's failure once.
    warned.length = 0;
    const swept = await db.attachments.sweep();
    assert.deepStrictEqual([swept.removed, swept.unpublished, copies.size], [0, 0, 1]);
    assert.deepStrictEqual(
      warned.map((event) => event.event),
      ['attachments.public.failed'],
    );
  });

  it('should keep, in a sweep under way, the copy a host answered a peer with meanwhile', async (t) => {
    const signing = await createPresignStore(t, { publicAccess: 'marked' });
    // A store whose first copy taken back waits at a gate: the sweep stands between its scan and the copies it has
    // still to take back.
    const gate = { open: null, reached: null, isArmed: true };
    gate.opened = new Promise((resolve) => void (gate.open = resolve));
    gate.waiting = new Promise((resolve) => void (gate.reached = resolve));
    const gated = {
      ...signing.store,
      async open(path) {
        const blobs = await signing.store.open(path);
        const unpublish = async (digest, variant) => {
          if (gate.isArmed) {
            gate.isArmed = false;
            gate.reached();
            await gate.opened;
          }
          return blobs.publication.unpublish(digest, variant);
        };
        return { ...blobs, publication: { ...blobs.publication, unpublish } };
      },
    };
    const host = await syncom.createDatabase({
      engine: blobsEngine(syncom.memoryEngine(), gated),
      path: `public-${++n}`,
      logger: false,
      defer: 0,
      plugins: [attachments()],
    });
    t.after(() => host.close().catch(() => {}));
    const unit = host.sync.unit({ access: 'public', direct: true });
    const id = await host.insert({ title: 'a profile' });
    // Two public attachments, in the order a sweep reaches their copies: by digest.
    const put = async (name, salt) => {
      const entry = await host.attachments.put(id, name, pattern(700, salt), { type: 'image/png', access: 'public' });
      return { name, entry, key: `${host.path}\n${named(entry)}` };
    };
    const pair = [await put('avatar.png', 8), await put('cover.png', 9)];
    pair.sort((one, other) => (one.entry.digest < other.entry.digest ? -1 : 1));
    const [early, late] = pair;
    // Both marks are taken back: the copies stay until a sweep. And a blob nobody names, for the sweep to remove.
    await host.attachments.unpublish(id, early.name);
    await host.attachments.unpublish(id, late.name);
    const loose = pattern(50, 5);
    await host[DB].blobs.put(sha(loose), loose);
    assert.deepStrictEqual([signing.copies.has(early.key), signing.copies.has(late.key)], [true, true]);
    const sweeping = host.attachments.sweep();
    await gate.waiting;
    // The sweep listed both copies and read the record as not public; it is taking the first back. Now a peer's op
    // marks the second, and a peer asks a link to it.
    await host.update(id, { [`_attachments/${late.name}`]: late.entry });
    const context = { client: { data: {} } };
    await unit.hello.handler(context, { node: 'reader', scopes: ['*'], protocol: 1 });
    const link = await unit.blob.handler(context, { digest: late.entry.digest, sid: id, name: late.name, link: true });
    assert.deepStrictEqual([link.public, link.expires], [true, null]);
    gate.open();
    const swept = await sweeping;
    // One copy taken back, the one a peer was answered with kept — and the blob nobody names removed after them.
    assert.deepStrictEqual([swept.removed, swept.unpublished], [1, 1]);
    assert.deepStrictEqual([signing.copies.has(early.key), signing.copies.has(late.key)], [false, true]);
    assert.strictEqual((await read(link.url)).status, 200, 'the URL the peer holds is still read');
  });

  it('should lay a copy for what each register says: two registers of the same bytes as two types read two copies, and a sweep takes back the one no register says', async (t) => {
    const { db, origin, copies } = await publishing(t, { publicAccess: 'all' });
    const id = await db.insert({ title: 'a logo' });
    const logo = pattern(900, 4);
    // The same bytes, named twice: as a picture, and as a page (which no browser is shown under this URL).
    const picture = await db.attachments.put(id, 'logo.png', logo, { type: 'image/png' });
    const page = await db.attachments.put(id, 'logo.html', logo, { type: 'text/html' });
    assert.strictEqual(picture.digest, page.digest);
    const shown = await db.attachments.url(id, 'logo.png');
    const downloaded = await db.attachments.url(id, 'logo.html');
    const base = `${origin}/public/${encodeURIComponent(db.path)}`;
    assert.deepStrictEqual([shown.url, downloaded.url], [`${base}/${named(picture)}`, `${base}/${named(page)}`]);
    assert.notStrictEqual(shown.url, downloaded.url);
    // Each copy says its own register's words, whichever was laid first.
    const said = (entry) => {
      const { type, disposition } = copies.get(`${db.path}\n${named(entry)}`);
      return [type, disposition];
    };
    assert.deepStrictEqual(
      [said(picture), said(page)],
      [
        ['image/png', undefined],
        ['text/html', 'attachment'],
      ],
    );
    assert.strictEqual((await read(shown.url)).type, 'image/png');
    // A register that says a third thing of them is a third copy; plain bytes are the copy with no variant.
    const plain = await db.attachments.put(id, 'logo.bin', logo);
    assert.strictEqual((await db.attachments.url(id, 'logo.bin')).url, `${base}/${plain.digest}`);
    assert.strictEqual(copies.size, 3);
    // The name of the page goes: its copy is no live register's, and the sweep takes it back alone — the blob stays.
    await db.attachments.remove(id, 'logo.html');
    const swept = await db.attachments.sweep();
    assert.deepStrictEqual([swept.removed, swept.unpublished], [0, 1]);
    assert.deepStrictEqual(
      [...copies.keys()].sort(),
      [`${db.path}\n${named(picture)}`, `${db.path}\n${plain.digest}`].sort(),
    );
    assert.deepStrictEqual([(await read(downloaded.url)).status, (await read(shown.url)).status], [404, 200]);
  });

  it('should believe a register at a host’s door only as far as it is one: no link, no bytes and no copy for one without a type, with an encoding of a peer’s making or an access that is no word', async (t) => {
    const { db: host, copies, warned } = await publishing(t, { publicAccess: 'all' });
    const unit = host.sync.unit({ access: 'public', direct: true });
    const id = await host.insert({ title: 'mine' });
    const entry = await host.attachments.put(id, 'a.png', pattern(600, 3), { type: 'image/png' });
    const { digest } = entry;
    // Registers as a peer may write them: the digest of bytes this host holds, and words that are none.
    await host.transact((tx) =>
      tx.update(id, {
        '_attachments/evil.png': { digest, type: 'image/png', length: 600, encoding: 'x-evil, br' },
        '_attachments/bare.png': { digest },
        '_attachments/loud.png': { digest, type: 'image/png', length: 600, access: 'all' },
        '_attachments/long.png': { digest, type: 'image/png', length: -1 },
      }),
    );
    const context = { client: { data: {} } };
    await unit.hello.handler(context, { node: 'peer', scopes: ['*'], protocol: 1 });
    copies.clear();
    warned.length = 0;
    const NOT_FOUND = refusalOf(404, 'BLOB_NOT_FOUND');
    for (const name of ['evil.png', 'bare.png', 'loud.png', 'long.png']) {
      await assert.rejects(unit.blob.handler(context, { digest, sid: id, name, link: true }), NOT_FOUND, name);
      await assert.rejects(unit.blob.handler(context, { digest, sid: id, name }), NOT_FOUND, name);
      // Nor are bytes taken for it: nobody reads through a register that is none.
      await assert.rejects(
        unit.blobPut.handler(context, { digest, sid: id, name, size: 600 }),
        refusalOf(404, 'NOT_NAMED'),
      );
    }
    assert.strictEqual(copies.size, 0, 'and nothing was published for them');
    // The register that is one is served as before, its copy saying its own words.
    const link = await unit.blob.handler(context, { digest, sid: id, name: 'a.png', link: true });
    assert.deepStrictEqual([link.public, link.type], [true, 'image/png']);
    assert.deepStrictEqual([...copies.keys()], [`${host.path}\n${named(entry)}`]);
    assert.strictEqual(copies.get(`${host.path}\n${named(entry)}`).encoding, undefined);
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
    await waitUntil(() => copies.has(`${host.path}\n${named(entry)}`));
    assert.strictEqual(copies.get(`${host.path}\n${named(entry)}`).type, 'video/mp4');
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
        [error.code, error.cause.code, error.cause.details?.check],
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
    assert.strictEqual((await far.db.sync.blobLink(lines.digest, { sid: text, name: 'lines.txt' })).size, 6000);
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
