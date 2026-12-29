'use strict';

// Attachments: bytes beside a record in the engine's blobs store, named on the
// record as a register that replicates; the bytes fetched from a peer on
// demand, checked by digest; compression; the at-rest wrapper sealing them;
// copyEngine carrying them.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { attachments, FIELD } = require('../src/attachments/attachments.js');
const { blobsEngine, memoryBlobs } = require('../src/blobs/blobs.js');
const { atRestEngine } = require('../src/encryption/at-rest-engine.js');
const { atRest } = require('../src/encryption/encryption.js');
const { copyEngine } = require('../src/engines/copy.js');
const { filesEngine } = require('../src/fs/files.js');
const { DB } = require('../src/symbols.js');
const { hashBytes } = require('../src/crypto/digest.js');
const { MAX_BLOB_BYTES } = require('../src/blobs/door.js');
const { memory } = require('../src/memory/memory.js');
const { createMesh, settle, untilAttached, waitUntil } = require('./utils/mesh.js');
const { refusalOf } = require('./utils/refusal.js');

const bytesOf = (text) => new TextEncoder().encode(text);
const same = (a, b) => assert.deepStrictEqual([...a], [...b]);

describe('Attachments', () => {
  const engine = syncom.memoryEngine();
  const createStorage = async (t2, name, options = {}) => {
    const storage = await syncom.createDatabase({
      engine,
      path: `${t2.name}/${name}`,
      logger: false,
      defer: 0,
      plugins: [attachments()],
      ...options,
    });
    t2.after(() => storage.close().catch(() => {}));
    return storage;
  };

  it('should take, serve and keep the bytes of an attachment a record held for a newer schema version names', async (t2) => {
    const schema = { version: 1, entities: { Post: {} } };
    const mesh = await createMesh(t2, ['H', 'A', 'B'], [['A', 'H']], createStorage, {
      nodes: {
        H: { schema: { ...schema, ahead: 'hold' } },
        A: { schema: { ...schema, version: 2 } },
        B: { schema: { ...schema, version: 2 } },
      },
    });
    const [h, a, b] = ['H', 'A', 'B'].map((name) => mesh.get(name));
    const errors = [];
    a.sync.on('error', (error) => errors.push(error.code));
    const post = await a.Post.insert({ name: 'new' });
    const { digest } = await a.attachments.put(post.sid, 'f.txt', bytesOf('held'), { type: 'text/plain' });
    await settle([h, a]);
    await waitUntil(() => h[DB].blobs.has(digest));
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(await h.get(post.sid), null, 'the record is held');
    assert.strictEqual((await h.attachments.sweep()).removed, 0, 'named by what is held');
    await b.sync.addNode({ url: 'mem://H' });
    await settle([h, b]);
    same((await b.attachments.get(post.sid, 'f.txt')).bytes, bytesOf('held'));
    await h.close();
    const upgraded = await createStorage(t2, 'H', { schema: { ...schema, version: 2 } });
    same((await upgraded.attachments.get(post.sid, 'f.txt', { fetch: false })).bytes, bytesOf('held'));
    await upgraded.attachments.remove(post.sid, 'f.txt');
    assert.strictEqual((await upgraded.attachments.sweep()).removed, 1, 'landed, it is marked by its record alone');
  });

  it("should store a blob at the cap at rest — what the seal adds is the store's to hold — and refuse one past it with BLOB_TOO_LARGE at the door", async (t2) => {
    const sealed = atRest(syncom.memoryEngine(), { key: new Uint8Array(32).fill(3) });
    const db = await syncom.createDatabase({
      engine: sealed,
      path: 'cap',
      logger: false,
      defer: 0,
      plugins: [attachments()],
    });
    t2.after(() => db.close().catch(() => {}));
    const id = await db.insert({ title: 'at the cap' });
    const atCap = new Uint8Array(MAX_BLOB_BYTES);
    atCap[0] = 1;
    atCap[MAX_BLOB_BYTES - 1] = 2;
    const entry = await db.attachments.put(id, 'cap.bin', atCap, { type: 'application/octet-stream' });
    assert.strictEqual(entry.length, MAX_BLOB_BYTES);
    const got = await db.attachments.get(id, 'cap.bin', { fetch: false });
    assert.strictEqual(got.bytes.length, MAX_BLOB_BYTES);
    assert.deepStrictEqual([got.bytes[0], got.bytes[MAX_BLOB_BYTES - 1]], [1, 2]);
    await assert.rejects(db.attachments.put(id, 'over.bin', new Uint8Array(MAX_BLOB_BYTES + 1)), {
      code: 'ALX_ERR_BLOB_TOO_LARGE',
    });
    await assert.rejects(db[DB].blobs.put('a'.repeat(64), new Uint8Array(MAX_BLOB_BYTES + 1)), {
      code: 'ALX_ERR_BLOB_TOO_LARGE',
    });
  });

  it('should keep the bytes under their digest on put and name them on the record; get, has, list, remove; a name shared by two records is one blob', async (t2) => {
    const db = await createStorage(t2, 'A');
    const id = await db.insert({ title: 'with a file' });
    const entry = await db.attachments.put(id, 'notes.txt', bytesOf('hello attachments'), { type: 'text/plain' });
    assert.match(entry.digest, /^[0-9a-f]{64}$/);
    assert.strictEqual(entry.digest, await hashBytes(bytesOf('hello attachments')));
    assert.deepStrictEqual(entry, { digest: entry.digest, type: 'text/plain', length: 17 });
    // The name is a register on the record, as any field: readable, and what a peer gets.
    const data = await db.get(id);
    assert.deepStrictEqual(data[FIELD], { 'notes.txt': entry });
    const got = await db.attachments.get(id, 'notes.txt');
    same(got.bytes, bytesOf('hello attachments'));
    assert.strictEqual(got.type, 'text/plain');
    assert.strictEqual(got.length, 17);
    assert.strictEqual(got.digest, entry.digest);
    assert.strictEqual(await db.attachments.has(id, 'notes.txt'), true);
    assert.strictEqual(await db.attachments.has(id, 'other'), false);
    assert.strictEqual(await db.attachments.get(id, 'other'), null);
    // The default type; a string is UTF-8; an ArrayBuffer is its bytes.
    await db.attachments.put(id, 'raw.bin', new Uint8Array([0, 255, 7]).buffer);
    await db.attachments.put(id, 'text', 'as text');
    assert.strictEqual((await db.attachments.get(id, 'raw.bin')).type, 'application/octet-stream');
    same((await db.attachments.get(id, 'raw.bin')).bytes, [0, 255, 7]);
    same((await db.attachments.get(id, 'text')).bytes, bytesOf('as text'));
    assert.deepStrictEqual(
      (await db.attachments.list(id)).map((a) => a.name),
      ['notes.txt', 'raw.bin', 'text'],
    );
    // Two names, two records, the same bytes: one blob in the store.
    const other = await db.insert({ title: 'another' });
    await db.attachments.put(other, 'copy.txt', bytesOf('hello attachments'));
    assert.strictEqual((await db[DB].blobs.list()).length, 3);
    // A removed name is gone from the record; its bytes stay (the other record names them).
    await db.attachments.remove(id, 'notes.txt');
    assert.strictEqual(await db.attachments.get(id, 'notes.txt'), null);
    assert.deepStrictEqual(
      (await db.attachments.list(id)).map((a) => a.name),
      ['raw.bin', 'text'],
    );
    same((await db.attachments.get(other, 'copy.txt')).bytes, bytesOf('hello attachments'));
    assert.deepStrictEqual(await db.attachments.list('missing-record'), []);
    // The arguments are checked; a record that is not there refuses the put.
    await assert.rejects(() => db.attachments.put(id, 'bad/name', bytesOf('x')), {
      name: 'ArgumentError',
      message: /name/,
    });
    await assert.rejects(() => db.attachments.put('bad id!', 'x', bytesOf('x')), {
      name: 'DataError',
      message: /record sid/,
    });
    await assert.rejects(() => db.attachments.put(id, 'x', 42), { name: 'ArgumentError', message: /bytes/ });
    await assert.rejects(() => db.attachments.put(id, 'x', bytesOf('x'), { type: '' }), {
      name: 'ArgumentError',
      message: /type/,
    });
    await assert.rejects(() => db.attachments.put('absent', 'x', bytesOf('x')), { code: 'ALX_ERR_NOT_FOUND' });
    // A sealed record takes no attachment: its bytes would lie in the clear, outside the record's key.
    const sealed = await db.insert({ secret: 'kept' }, { encrypted: true });
    const held = (await db[DB].blobs.list()).length;
    await assert.rejects(() => db.attachments.put(sealed, 'y', bytesOf('never stored')), {
      code: 'ALX_ERR_ENCRYPTED',
      sid: sealed,
    });
    assert.strictEqual((await db[DB].blobs.list()).length, held, 'nothing stored for it');
    assert.throws(() => attachments({ compression: 'lz' }), { name: 'ArgumentError', message: /compression/ });
    // An engine without a blobs store cannot carry attachments.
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
    await assert.rejects(
      () => syncom.createDatabase({ engine: without, path: 'x', logger: false, plugins: [attachments()] }),
      { name: 'ArgumentError', message: /blobs store/ },
    );
  });

  it('should refuse with ATTACHMENT_INVALID, never as a path, a register a peer wrote with a digest that is none: every engine refuses a blob key that is no digest and a blob past 64 MiB', async (t2) => {
    // The files engine over a backend that counts what reaches it: a traversal in a register never does.
    const fsi = memory();
    const seen = [];
    const spy = {
      read(dir, name) {
        seen.push(['read', dir, name]);
        return fsi.read(dir, name);
      },
      write: (dir, name, content, options) => fsi.write(dir, name, content, options),
      exists(dir, name) {
        seen.push(['exists', dir, name]);
        return fsi.exists(dir, name);
      },
      remove(dir, name) {
        seen.push(['remove', dir, name]);
        return fsi.remove(dir, name);
      },
      list: (dir) => fsi.list(dir),
      create: (dir, name, content) => fsi.create(dir, name, content),
    };
    const warnings = [];
    const db = await syncom.createDatabase({
      engine: syncom.filesEngine(spy),
      path: 'peered',
      logger: { warn: (e) => warnings.push(e), error: () => {}, info: () => {}, debug: () => {} },
      defer: 0,
      plugins: [attachments()],
    });
    t2.after(() => db.close().catch(() => {}));
    const id = await db.insert({ title: 'a record a peer wrote registers on' });
    const good = await db.attachments.put(id, 'ok.txt', bytesOf('fine'));
    const bad = {
      traversal: { digest: '../../../../etc/hosts', type: 'text/plain', length: 112 },
      keys: { digest: 'keys/private.pem', type: 'text/plain', length: 1 },
      upper: { digest: 'A'.repeat(64), type: 'x', length: 1 },
      notype: { digest: good.digest, type: '', length: 1 },
      negative: { digest: good.digest, type: 'x', length: -1 },
      unsafe: { digest: good.digest, type: 'x', length: Number.MAX_SAFE_INTEGER + 2 },
      float: { digest: good.digest, type: 'x', length: 1.5 },
      encoding: { digest: good.digest, type: 'x', length: 1, encoding: 'lz' },
      text: 'not a register',
    };
    await db.transact(async (tx) => {
      for (const [name, entry] of Object.entries(bad)) await tx.update(id, { [`${FIELD}/${name}`]: entry });
    });
    seen.length = 0;
    for (const name of Object.keys(bad)) {
      await assert.rejects(
        () => db.attachments.get(id, name),
        (error) => {
          assert.strictEqual(error.code, 'ALX_ERR_ATTACHMENT_INVALID', name);
          assert.strictEqual(error.sid, id);
          assert.strictEqual(error.attachment, name);
          assert.strictEqual(
            error.name,
            'SyncomError',
            'the attachment rides as `attachment`, never as the error’s name',
          );
          return true;
        },
      );
      await assert.rejects(() => db.attachments.has(id, name), { code: 'ALX_ERR_ATTACHMENT_INVALID' });
    }
    const touched = seen.filter(([, dir]) => dir.endsWith('/blobs'));
    assert.deepStrictEqual(touched, [], 'no register that is none reached the blobs directory');
    // list() leaves them out and warns once per register; the good one stands.
    assert.deepStrictEqual(
      (await db.attachments.list(id)).map((a) => a.name),
      ['ok.txt'],
    );
    await db.attachments.list(id);
    const invalid = warnings.filter((w) => w.event === 'attachments.register.invalid');
    assert.strictEqual(invalid.length, Object.keys(bad).length, 'once each');
    assert.ok(invalid.every((w) => w.sid === id && typeof w.name === 'string'));
    assert.deepStrictEqual([...(await db.attachments.get(id, 'ok.txt')).bytes], [...bytesOf('fine')]);
    // A register may name more bytes than a whole read holds: it is a register all the same — listed, its bytes
    // asked after — and a whole read of it is refused by the length it says, before the store is asked.
    await db.update(id, { [`${FIELD}/large`]: { digest: good.digest, type: 'x', length: MAX_BLOB_BYTES + 1 } });
    assert.deepStrictEqual(
      (await db.attachments.list(id)).map((a) => a.name),
      ['large', 'ok.txt'],
    );
    assert.strictEqual(await db.attachments.has(id, 'large'), true);
    await assert.rejects(() => db.attachments.get(id, 'large'), {
      name: 'DataError',
      code: 'ALX_ERR_BLOB_TOO_LARGE',
      details: { length: MAX_BLOB_BYTES + 1, max: MAX_BLOB_BYTES },
    });
    await db.attachments.remove(id, 'large');
    // Every engine's store refuses a key that is no digest before the medium sees it (the engine suites hold each);
    // here the files engine over the spy: a traversal reaches no read, no exists.
    const store = db[DB].blobs;
    seen.length = 0;
    for (const key of ['../../../../etc/hosts', 'A'.repeat(64), 'x']) {
      await assert.rejects(() => store.get(key), { name: 'ArgumentError', message: /digest/ });
      await assert.rejects(() => store.has(key), { name: 'ArgumentError', message: /digest/ });
      await assert.rejects(() => store.remove(key), { name: 'ArgumentError', message: /digest/ });
    }
    assert.deepStrictEqual(
      seen.filter(([, dir]) => dir.endsWith('/blobs')),
      [],
    );
    // The one cap: a put past 64 MiB is ALX_ERR_BLOB_TOO_LARGE before the bytes are hashed or stored.
    await assert.rejects(() => db.attachments.put(id, 'big.bin', new Uint8Array(MAX_BLOB_BYTES + 1)), {
      name: 'DataError',
      code: 'ALX_ERR_BLOB_TOO_LARGE',
    });
    assert.strictEqual((await store.list()).length, 1);
    // A register that is null is none; `sync.fetchBlob` refuses what is no digest the same way.
    await db.transact(async (tx) => tx.update(id, { [`${FIELD}/none`]: null }));
    assert.strictEqual(await db.attachments.get(id, 'none'), null);
    await assert.rejects(() => db.sync.fetchBlob('../../etc/hosts'), { name: 'ArgumentError', message: /digest/ });
  });

  it('should hold the bytes to what the register says: a blob shorter or longer than length, or one that inflates past it, is BLOB_MISMATCH and is never inflated whole; a fetched blob is kept once, and a store that refuses it is a warning', async (t2) => {
    // Plain: the register's length is checked against the stored bytes.
    const plain = await createStorage(t2, 'M');
    const id = await plain.insert({ title: 'mismatched' });
    const entry = await plain.attachments.put(id, 'ok.txt', bytesOf('twelve bytes'));
    assert.strictEqual(entry.length, 12);
    await plain.transact(async (tx) => {
      await tx.update(id, { [`${FIELD}/short`]: { ...entry, length: 3 } });
      await tx.update(id, { [`${FIELD}/long`]: { ...entry, length: 400 } });
    });
    for (const name of ['short', 'long']) {
      await assert.rejects(
        () => plain.attachments.get(id, name),
        (error) => {
          assert.strictEqual(error.code, 'ALX_ERR_BLOB_MISMATCH');
          assert.strictEqual(error.reason, 'length');
          assert.strictEqual(error.sid, id);
          assert.strictEqual(error.attachment, name);
          assert.strictEqual(error.digest, entry.digest);
          return true;
        },
      );
    }
    assert.strictEqual((await plain.attachments.get(id, 'ok.txt')).length, 12);
    // Compressed: a register that says fewer bytes than the blob inflates to stops the inflating there — a few KiB of
    // gzip naming a few GiB is never inflated whole; one that says more is a length mismatch after the inflating.
    const zipped = await createStorage(t2, 'MZ', { plugins: [attachments({ compression: 'gzip' })] });
    const zid = await zipped.insert({ title: 'zipped' });
    const big = new Uint8Array(4 * 1024 * 1024);
    const zentry = await zipped.attachments.put(zid, 'zeros.bin', big);
    const stored = await zipped[DB].blobs.get(zentry.digest);
    assert.ok(stored.length < 16 * 1024, `${stored.length} bytes of gzip name 4 MiB`);
    await zipped.transact(async (tx) => {
      await tx.update(zid, { [`${FIELD}/bomb`]: { ...zentry, length: 1024 } });
      await tx.update(zid, { [`${FIELD}/more`]: { ...zentry, length: big.length + 1 } });
    });
    const before = process.memoryUsage().heapUsed;
    await assert.rejects(() => zipped.attachments.get(zid, 'bomb'), {
      code: 'ALX_ERR_BLOB_MISMATCH',
      reason: 'inflated',
    });
    assert.ok(process.memoryUsage().heapUsed - before < 2 * 1024 * 1024, 'stopped at the register’s length');
    await assert.rejects(() => zipped.attachments.get(zid, 'more'), {
      code: 'ALX_ERR_BLOB_MISMATCH',
      reason: 'length',
    });
    assert.strictEqual((await zipped.attachments.get(zid, 'zeros.bin')).bytes.length, big.length);
    // Fetched once: the dialer's fetchBytes keeps the bytes, the plugin does not put them again; a store that refuses
    // them is a warning, the bytes answered all the same.
    const inner = syncom.memoryEngine();
    const puts = [];
    let refuse = false;
    const counting = Object.freeze({
      name: 'counting',
      capabilities: inner.capabilities,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        const blobs = {
          ...db.blobs,
          put: async (digest, bytes) => {
            puts.push(digest);
            if (refuse) throw Object.assign(new Error('no room for a blob'), { code: 'ENOSPC' });
            return db.blobs.put(digest, bytes);
          },
        };
        return Object.freeze({ ...db, blobs });
      },
      remove: (path) => inner.remove(path),
    });
    const warnings = [];
    const mesh = await createMesh(t2, ['A', 'B'], [['B', 'A']], async (t3, name, options = {}) => {
      const db = await syncom.createDatabase({
        engine: name === 'B' ? counting : engine,
        path: `${t3.name}/${name}`,
        logger:
          name === 'B' ? { warn: (e) => warnings.push(e), error: () => {}, info: () => {}, debug: () => {} } : false,
        defer: 0,
        plugins: [attachments()],
        ...options,
      });
      t3.after(() => db.close().catch(() => {}));
      return db;
    });
    const a = mesh.get('A');
    const b = mesh.get('B');
    const rid = await a.insert({ title: 'remote' });
    const first = await a.attachments.put(rid, 'one.bin', new Uint8Array(3000).fill(1));
    const second = await a.attachments.put(rid, 'two.bin', new Uint8Array(3000).fill(2));
    await settle([a, b]);
    assert.strictEqual((await b.attachments.get(rid, 'one.bin')).bytes.length, 3000);
    assert.deepStrictEqual(puts, [first.digest], 'kept once, by fetchBytes');
    assert.strictEqual(await b.attachments.has(rid, 'one.bin'), true);
    refuse = true;
    const got = await b.attachments.get(rid, 'two.bin');
    assert.strictEqual(got.bytes.length, 3000);
    assert.deepStrictEqual(puts, [first.digest, second.digest]);
    assert.ok(warnings.some((w) => w.event === 'sync.blob.keep.failed' && w.digest === second.digest));
    assert.strictEqual(await b.attachments.has(rid, 'two.bin'), false, 'fetched again next time');
  });

  it('should store the compressed bytes under compression, the digest theirs, the register saying so; get inflates', async (t2) => {
    const db = await createStorage(t2, 'Z', { plugins: [attachments({ compression: 'gzip' })] });
    const id = await db.insert({ title: 'zipped' });
    const text = 'the same line again and again '.repeat(200);
    const entry = await db.attachments.put(id, 'long.txt', bytesOf(text), { type: 'text/plain' });
    assert.strictEqual(entry.encoding, 'gzip');
    assert.strictEqual(entry.length, text.length);
    const stored = await db[DB].blobs.get(entry.digest);
    assert.ok(stored.length < text.length / 4, `compressed: ${stored.length} of ${text.length}`);
    assert.strictEqual(await hashBytes(stored), entry.digest);
    const got = await db.attachments.get(id, 'long.txt');
    assert.strictEqual(new TextDecoder().decode(got.bytes), text);
    assert.strictEqual(got.encoding, 'gzip');
    assert.deepStrictEqual((await db.attachments.list(id))[0].encoding, 'gzip');
  });

  it('should replicate the name and fetch the bytes from a peer on demand, checked by digest and kept; none holding them is BLOB_NOT_FOUND; a host that serves no blobs is skipped', async (t2) => {
    const mesh = await createMesh(
      t2,
      ['A', 'B', 'C'],
      [
        ['B', 'A'],
        ['C', 'B'],
      ],
      createStorage,
    );
    const [a, b, c] = ['A', 'B', 'C'].map((name) => mesh.get(name));
    const id = await a.insert({ title: 'shared file' });
    const entry = await a.attachments.put(id, 'photo.bin', new Uint8Array(5000).fill(3), { type: 'image/x-test' });
    await settle([a, b, c]);
    // The register reached B and C; the bytes did not.
    assert.deepStrictEqual((await b.get(id))[FIELD], { 'photo.bin': entry });
    assert.strictEqual(await b.attachments.has(id, 'photo.bin'), false);
    await assert.rejects(() => b.attachments.get(id, 'photo.bin', { fetch: false }), {
      code: 'ALX_ERR_BLOB_NOT_FOUND',
    });
    // C dials B alone, and B holds no bytes yet: nobody has them for C.
    await assert.rejects(
      () => c.attachments.get(id, 'photo.bin'),
      (error) => {
        assert.strictEqual(error.code, 'ALX_ERR_BLOB_NOT_FOUND');
        assert.strictEqual(error.sid, id);
        assert.strictEqual(error.digest, entry.digest);
        return true;
      },
    );
    // B asks A, checks the digest, keeps the bytes; then C gets them from B.
    const got = await b.attachments.get(id, 'photo.bin');
    assert.strictEqual(got.bytes.length, 5000);
    assert.strictEqual(got.type, 'image/x-test');
    assert.strictEqual(await b.attachments.has(id, 'photo.bin'), true);
    assert.strictEqual((await c.attachments.get(id, 'photo.bin')).bytes.length, 5000);
    assert.strictEqual(await c.attachments.has(id, 'photo.bin'), true);
    // A host that serves no blobs refuses the call (403 NOT_SERVED); a digest that is none, 400; one it lacks, 404.
    const { MemoryLink } = require('./utils/memory-link.js');
    const closed = new MemoryLink(a.sync.unit({ access: 'public', scopes: '*', allow: { blob: false } }));
    await closed.call('syncom/hello', { node: 'probe-1', version: 1 });
    await assert.rejects(() => closed.call('syncom/blob', { digest: entry.digest }), refusalOf(403, 'NOT_SERVED'));
    const open = new MemoryLink(a.sync.unit({ access: 'public', scopes: '*' }));
    await open.call('syncom/hello', { node: 'probe-2', version: 1 });
    await assert.rejects(() => open.call('syncom/blob', { digest: 'xyz' }), refusalOf(400, 'BAD_DIGEST'));
    await assert.rejects(() => open.call('syncom/blob', { digest: 'f'.repeat(64) }), refusalOf(404, 'BLOB_NOT_FOUND'));
    // By default a blob is served to a peer that names the record holding it (allow.blob 'named'): the digest
    // alone is 404 there, and serves under allow.blob 'any'.
    await assert.rejects(() => open.call('syncom/blob', { digest: entry.digest }), refusalOf(404, 'BLOB_NOT_FOUND'));
    const answer = await open.call('syncom/blob', { digest: entry.digest, sid: id, name: 'photo.bin' });
    assert.strictEqual(answer.digest, entry.digest);
    assert.strictEqual(answer.size, 5000);
    const any = new MemoryLink(a.sync.unit({ access: 'public', scopes: '*', allow: { blob: 'any' } }));
    await any.call('syncom/hello', { node: 'probe-3', version: 1 });
    assert.strictEqual((await any.call('syncom/blob', { digest: entry.digest })).size, 5000);
    // A peer answering the wrong bytes under the digest is not believed. A blob is never written over: what a
    // digest holds is taken away before other bytes are laid under it.
    await a[DB].blobs.remove(entry.digest);
    await a[DB].blobs.put(entry.digest, new Uint8Array([1, 2, 3]));
    const warnings = [];
    const quiet = await createStorage(t2, 'D', {
      sync: { connect: mesh.connect, autoStart: false },
      logger: { warn: (e) => warnings.push(e), error: () => {}, info: () => {}, debug: () => {} },
    });
    await quiet.sync.addNode({ url: 'mem://A' });
    await quiet.sync.start();
    await waitUntil(() => quiet.sync.peers()[0]?.subscribed);
    await waitUntil(() => quiet.hasRecord(id));
    await assert.rejects(() => quiet.attachments.get(id, 'photo.bin'), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
    assert.ok(warnings.some((w) => w.event === 'sync.blob.mismatch'));
    // fetchBlob checks its argument; a node that dials nobody has nobody to ask.
    await assert.rejects(() => quiet.sync.fetchBlob('nope'), { name: 'ArgumentError' });
    const alone = await createStorage(t2, 'E');
    const lone = await alone.insert({ title: 'alone' });
    await alone.transact(async (tx) =>
      tx.update(lone, { [`${FIELD}/f`]: { digest: 'a'.repeat(64), type: 'x', length: 1 } }),
    );
    await assert.rejects(() => alone.attachments.get(lone, 'f'), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
  });

  it('should let a dialer upload the bytes of the registers it pushed (syncom/blobPut): A — H — B and A — H1 — H2 — B read what A attached; bytes the dialer lacks wait until they land; a refused upload is reported, never fatal', async (t2) => {
    // A and B both dial the hub H: the bytes go up with A's push, and B reads them from H.
    const hub = await createMesh(
      t2,
      ['H', 'A', 'B'],
      [
        ['A', 'H'],
        ['B', 'H'],
      ],
      createStorage,
    );
    const [h, a, b] = ['H', 'A', 'B'].map((name) => hub.get(name));
    await a.sync.awaitInitialReplication();
    await b.sync.awaitInitialReplication();
    const id = await a.insert({ title: 'with a file' });
    await a.attachments.put(id, 'notes.txt', bytesOf('from A'), { type: 'text/plain' });
    await settle([h, a, b]);
    assert.strictEqual(await h.attachments.has(id, 'notes.txt'), true, 'the hub holds the bytes');
    assert.strictEqual(await b.attachments.has(id, 'notes.txt'), false, 'down on a read, not ahead of it');
    assert.strictEqual(new TextDecoder().decode((await b.attachments.get(id, 'notes.txt')).bytes), 'from A');
    // Two hubs: A2 dials H1, H1 dials H2, B2 dials H2. H1 relays the register before A2's bytes reach it; once
    // they land there, H1 uploads them to H2.
    const chain = await createMesh(
      t2,
      ['H1', 'H2', 'A2', 'B2'],
      [
        ['A2', 'H1'],
        ['H1', 'H2'],
        ['B2', 'H2'],
      ],
      createStorage,
    );
    const [h1, h2, a2, b2] = ['H1', 'H2', 'A2', 'B2'].map((name) => chain.get(name));
    await a2.sync.awaitInitialReplication();
    await h1.sync.awaitInitialReplication();
    await b2.sync.awaitInitialReplication();
    const far = await a2.insert({ title: 'two hubs away' });
    await a2.attachments.put(far, 'far.bin', new Uint8Array(3000).fill(7), { type: 'application/octet-stream' });
    await settle([h1, h2, a2, b2]);
    await waitUntil(() => h2.attachments.has(far, 'far.bin'));
    const got = await b2.attachments.get(far, 'far.bin');
    assert.strictEqual(got.bytes.length, 3000);
    // A relay that never fetched the bytes has nothing to upload: it waits, and uploads once they land (here a read
    // on the relay fetches them from its host).
    const relay = await createMesh(
      t2,
      ['R0', 'R1', 'R2'],
      [
        ['R1', 'R0'],
        ['R1', 'R2'],
      ],
      createStorage,
    );
    const [r0, r1, r2] = ['R0', 'R1', 'R2'].map((name) => relay.get(name));
    await r1.sync.awaitInitialReplication();
    const kept = await r0.insert({ title: 'on the first host' });
    await r0.attachments.put(kept, 'kept.txt', bytesOf('on R0'), { type: 'text/plain' });
    await settle([r0, r1, r2]);
    assert.strictEqual(await r2.attachments.has(kept, 'kept.txt'), false, 'R1 held no bytes to upload');
    await r1.attachments.get(kept, 'kept.txt');
    await waitUntil(() => r2.attachments.has(kept, 'kept.txt'));
    // A host whose limit refuses the bytes: the push stands, the upload is reported (ALX_ERR_BLOB_UPLOAD_FAILED).
    const strict = await createMesh(t2, ['S', 'C'], [['C', 'S']], createStorage, {
      unit: { access: 'public', scopes: '*', limits: { bytesPerBlob: 10 } },
    });
    const [s, c] = ['S', 'C'].map((name) => strict.get(name));
    const errors = [];
    c.sync.on('error', (error) => errors.push(error));
    await c.sync.awaitInitialReplication();
    const big = await c.insert({ title: 'too big for S' });
    const bigEntry = await c.attachments.put(big, 'big.bin', new Uint8Array(100).fill(1), { type: 'x/y' });
    await settle([s, c]);
    assert.deepStrictEqual((await s.get(big))[FIELD], { 'big.bin': bigEntry }, 'the push stands');
    assert.strictEqual(await s.attachments.has(big, 'big.bin'), false);
    const [failed] = errors.filter((error) => error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED');
    assert.strictEqual(failed.digest, bigEntry.digest);
    assert.strictEqual(failed.sid, big);
    assert.strictEqual(failed.attachment, 'big.bin');
    assert.strictEqual(failed.cause.code, 413);
    assert.strictEqual(failed.retry, false, 'a refusal is final');
  });

  // What a node still has to upload, as the `uploads` namespace holds it (src/sync/blobs/uploads.js: a key an
  // entry): by node, each `[digest, sid, name]`, in the order noted.
  const queued = async (db) => {
    const keys = await db[DB].kv.list('uploads');
    const rows = [];
    for (const key of keys) rows.push({ key, ...JSON.parse(await db[DB].kv.get('uploads', key)) });
    rows.sort((a, b) => a.at - b.at);
    const nodes = {};
    for (const row of rows) (nodes[row.url] ??= []).push([row.key.slice(0, 64), row.sid, row.name]);
    return { v: 1, nodes };
  };

  it('should keep what waits to go up across a restart: a dialer closed before its bytes went up uploads them at the next hello, with no new write', async (t2) => {
    const { MemoryLink } = require('./utils/memory-link.js');
    const host = await createStorage(t2, 'H');
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    // A text link that takes no message past 4 KiB: the push lands, and the bytes — base64 in one call — take the
    // link down with them.
    let dial = null;
    const open = (hazards) =>
      createStorage(t2, 'A', {
        sync: { connect: () => (dial = new MemoryLink(unit, hazards)), autoStart: false },
      });
    const first = await open({ maxMessage: 4 * 1024 });
    const failures = [];
    first.sync.on('error', (error) => failures.push(error));
    await first.sync.addNode({ url: 'mem://H' });
    await first.sync.start();
    await first.sync.awaitInitialReplication();
    const id = await first.insert({ title: 'cut off' });
    const bytes = new Uint8Array(20_000).fill(5);
    const entry = await first.attachments.put(id, 'cut.bin', bytes, { type: 'x/y' });
    await waitUntil(() => failures.some((error) => error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED'));
    const [failed] = failures.filter((error) => error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED');
    assert.strictEqual(failed.retry, true, 'a transport that failed: tried again');
    assert.strictEqual(dial.down, true);
    assert.deepStrictEqual((await host.get(id))[FIELD], { 'cut.bin': entry }, 'the push landed');
    assert.strictEqual(await host.attachments.has(id, 'cut.bin'), false, 'the bytes did not');
    // The process ends here: what waits is on disk, by node, the record and the name with the digest.
    await first.close();
    const again = await open({});
    assert.deepStrictEqual(await queued(again), { v: 1, nodes: { 'mem://H': [[entry.digest, id, 'cut.bin']] } });
    // Nothing is written: the hello alone takes the upload up again, behind its (empty) push.
    await again.sync.start();
    await waitUntil(() => host.attachments.has(id, 'cut.bin'));
    same((await host.attachments.get(id, 'cut.bin', { fetch: false })).bytes, bytes);
    assert.strictEqual(dial.calls.includes('syncom/push'), false, 'no page was pushed for it');
    assert.deepStrictEqual(
      dial.calls.filter((method) => method === 'syncom/blobPut'),
      ['syncom/blobPut', 'syncom/blobPut'],
      'a probe, then the bytes',
    );
    // Gone from the queue with the upload, and from the disk: a third open asks nothing.
    await waitUntil(async () => (await queued(again)).nodes['mem://H'] === undefined);
    await again.close();
    const third = await open({});
    await third.sync.start();
    await third.sync.awaitInitialReplication();
    assert.strictEqual(dial.calls.includes('syncom/blobPut'), false);
  });

  it('should not ask again after a restart for an upload refused for good; one whose record names it no more is refused once (404) and gone; the queue keeps every entry, the oldest first, and a node removed takes its entries', async (t2) => {
    const { MemoryLink } = require('./utils/memory-link.js');
    const strict = await createStorage(t2, 'S');
    const unit = strict.sync.unit({ access: 'public', scopes: '*', limits: { bytesPerBlob: 10 } });
    let dial = null;
    const open = () =>
      createStorage(t2, 'C', { sync: { connect: () => (dial = new MemoryLink(unit)), autoStart: false } });
    const first = await open();
    const errors = [];
    first.sync.on('error', (error) => errors.push(error));
    await first.sync.addNode({ url: 'mem://S' });
    await first.sync.start();
    await first.sync.awaitInitialReplication();
    const big = await first.insert({ title: 'too big for S' });
    await first.attachments.put(big, 'big.bin', new Uint8Array(100).fill(1), { type: 'x/y' });
    await waitUntil(() => errors.some((error) => error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED'));
    assert.strictEqual(errors.find((error) => error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED').retry, false);
    await first.sync.awaitInSync();
    await first.close();
    const again = await open();
    assert.deepStrictEqual(await queued(again), { v: 1, nodes: {} }, 'refused for good: nothing waits');
    const told = [];
    again.sync.on('error', (error) => told.push(error));
    await again.sync.start();
    await again.sync.awaitInitialReplication();
    assert.strictEqual(dial.calls.includes('syncom/blobPut'), false, 'never asked again');
    assert.deepStrictEqual(told, []);
    // An entry whose record names the digest no more: it waited for bytes this node lacked, the name was taken
    // off the record, and the bytes came. The host's one answer for every miss (404) is final too — told once,
    // gone from the disk, nothing loops.
    const late = bytesOf('late');
    const lateDigest = await hashBytes(late);
    await again.update(big, { [`${FIELD}/late.bin`]: { digest: lateDigest, type: 'x/y', length: late.length } });
    await again.sync.awaitInSync();
    await again.unset(big, [`${FIELD}/late.bin`]);
    await again.sync.awaitInSync();
    await again[DB].blobs.put(lateDigest, late);
    await again.close();
    const unnamed = await open();
    assert.deepStrictEqual(await queued(unnamed), { v: 1, nodes: { 'mem://S': [[lateDigest, big, 'late.bin']] } });
    unnamed.sync.on('error', (error) => told.push(error));
    await unnamed.sync.start();
    await unnamed.sync.awaitInitialReplication();
    await waitUntil(() => told.length > 0);
    await unnamed.sync.awaitInSync();
    assert.strictEqual(told.length, 1);
    assert.deepStrictEqual(
      [told[0].code, told[0].cause.code, told[0].cause.details?.check, told[0].retry, told[0].attachment],
      ['ALX_ERR_BLOB_UPLOAD_FAILED', 404, 'NOT_NAMED', false, 'late.bin'],
    );
    assert.deepStrictEqual(
      dial.calls.filter((method) => method === 'syncom/blobPut'),
      ['syncom/blobPut'],
      'one probe, never the bytes',
    );
    await waitUntil(async () => (await queued(unnamed)).nodes['mem://S'] === undefined);
    await unnamed.close();
    // No bound: 1500 registers whose bytes this node lacks (written by hand, as a relay holds them) all wait — in
    // memory and on disk, the oldest first — and nothing is asked of the host for them. (Past 1024 the oldest was
    // let go without a word once, and its bytes never went up.)
    const digestOf = (n) => n.toString(16).padStart(64, '0');
    const relay = await open();
    await relay.sync.start();
    await relay.sync.awaitInitialReplication();
    assert.strictEqual(dial.calls.includes('syncom/blobPut'), false, 'nor after another restart');
    const many = await relay.insert({ title: 'many' });
    const delta = {};
    for (let i = 0; i < 1500; i++) delta[`${FIELD}/f${i}`] = { digest: digestOf(i), type: 'x/y', length: 1 };
    await relay.update(many, delta);
    await relay.sync.awaitInSync();
    await waitUntil(async () => (await queued(relay))?.nodes['mem://S']?.length === 1500);
    const kept = (await queued(relay)).nodes['mem://S'];
    assert.deepStrictEqual(kept[0], [digestOf(0), many, 'f0'], 'the oldest is kept, and is the first');
    assert.deepStrictEqual(kept[1499], [digestOf(1499), many, 'f1499']);
    assert.strictEqual(dial.calls.includes('syncom/blobPut'), false, 'bytes this node lacks are not offered');
    await relay.close();
    const third = await open();
    await third.sync.start();
    await third.sync.awaitInitialReplication();
    const reread = (await queued(third)).nodes['mem://S'];
    assert.deepStrictEqual([reread.length, reread[0][2], reread[1499][2]], [1500, 'f0', 'f1499'], 'across a restart');
    assert.strictEqual(dial.calls.includes('syncom/blobPut'), false);
    // The bytes of one of them come by another way (a local put of the same bytes): named again, it is looked
    // at again and goes up.
    const landed = new Uint8Array([7, 7, 7]);
    const digest = await hashBytes(landed);
    await third.update(many, { [`${FIELD}/late`]: { digest, type: 'x/y', length: 3 } });
    await third.sync.awaitInSync();
    assert.strictEqual(await strict[DB].blobs.has(digest), false, 'named, not held: it waits');
    await third[DB].blobs.put(digest, landed);
    await third.update(many, { [`${FIELD}/again`]: { digest, type: 'x/y', length: 3 } });
    await waitUntil(() => strict[DB].blobs.has(digest));
    // A node removed takes what waited for it.
    await third.sync.removeNode('mem://S');
    await waitUntil(async () => (await queued(third)).nodes['mem://S'] === undefined);
  });

  it('should send up every attachment made offline, however many, at one small write of the queue an entry', async (t2) => {
    const { MemoryLink } = require('./utils/memory-link.js');
    const host = await createStorage(t2, 'H');
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    // An engine that counts what the queue writes: the `uploads` namespace, a key an entry.
    const plain = syncom.memoryEngine();
    const written = { puts: 0, removes: 0, bytes: 0, largest: 0 };
    const counting = Object.freeze({
      name: 'counting',
      capabilities: plain.capabilities,
      open: async (path, options) => {
        const db = await plain.open(path, options);
        const put = (ns, key, value, hints) => {
          if (ns === 'uploads') {
            written.puts++;
            written.bytes += value.length;
            written.largest = Math.max(written.largest, value.length);
          }
          return db.kv.put(ns, key, value, hints);
        };
        const remove = (ns, key) => {
          if (ns === 'uploads') written.removes++;
          return db.kv.remove(ns, key);
        };
        return Object.freeze({ ...db, kv: { ...db.kv, put, remove } });
      },
      remove: (path) => plain.remove(path),
    });
    const told = [];
    const dialer = await createStorage(t2, 'D', {
      engine: counting,
      sync: { connect: () => new MemoryLink(unit), autoStart: false },
    });
    dialer.sync.on('error', (error) => told.push(error.code));
    await dialer.sync.addNode({ url: 'mem://H' });
    // Three thousand attachments made before the node ever dialed: past 1024 the oldest was let go without a word
    // once — 1976 of these never reached the host, with nothing pending and nothing said.
    const COUNT = 3000;
    const id = await dialer.insert({ title: 'made offline' });
    const delta = {};
    for (let i = 0; i < COUNT; i++) {
      const bytes = bytesOf(`attachment ${i}`);
      const digest = await hashBytes(bytes);
      await dialer[DB].blobs.put(digest, bytes);
      delta[`${FIELD}/f${i}`] = { digest, type: 'text/plain', length: bytes.length };
    }
    await dialer.update(id, delta);
    await dialer.sync.start();
    await waitUntil(async () => (await host[DB].blobs.list()).length === COUNT, { timeout: 60_000 });
    await waitUntil(async () => (await dialer[DB].kv.list('uploads')).length === 0, { timeout: 60_000 });
    assert.deepStrictEqual(told, []);
    assert.strictEqual(await host.attachments.has(id, 'f0'), true, 'the oldest among them');
    // One write an entry when it is noted and one removal when it went — never the whole queue again: the bytes
    // written grow with the entries, where one file of them all cost 53.6 MiB for a thousand.
    assert.deepStrictEqual([written.puts, written.removes], [COUNT, COUNT]);
    assert.ok(written.largest < 300, `${written.largest} bytes an entry`);
    assert.ok(written.bytes < COUNT * 300, `${written.bytes} bytes for ${COUNT} entries`);
  });

  it('should say so of an entry of the queue that does not read and pass it, taking up the ones that do; a write that fails is logged and fails neither the push nor the upload', async (t2) => {
    const { MemoryLink } = require('./utils/memory-link.js');
    const { hashText } = require('../src/crypto/digest.js');
    const host = await createStorage(t2, 'H');
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const warnings = [];
    const logger = { warn: (event) => warnings.push(event), error: () => {}, info: () => {}, debug: () => {} };
    let dial = null;
    const sync = { connect: () => (dial = new MemoryLink(unit)), autoStart: false };
    const first = await createStorage(t2, 'A', { sync, logger });
    await first.sync.addNode({ url: 'mem://H' });
    await first.sync.start();
    await first.sync.awaitInitialReplication();
    // A register pushed by hand: the host names bytes this node holds and never offered.
    const bytes = bytesOf('kept on disk');
    const digest = await hashBytes(bytes);
    const id = await first.insert({ title: 'by hand' });
    await first.update(id, { [`${FIELD}/f`]: { digest, type: 'text/plain', length: bytes.length } });
    await first.sync.awaitInSync();
    await first[DB].blobs.put(digest, bytes);
    await first.close();
    // The namespace as a hand or another build could leave it: one entry that is one, the rest none — a text that
    // does not read, another version, a row with a field that is none, a row under another node's key, a node that
    // is registered no more.
    const raw = await engine.open(`${t2.name}/A`, { logger });
    const keyOf = (url, of) => `${of}.${hashText(url).slice(0, 20).toLowerCase()}`;
    const row = (url, fields = {}) => JSON.stringify({ v: 1, url, sid: id, name: 'f', at: 1, ...fields });
    const stray = 'b'.repeat(64);
    await raw.kv.put('uploads', keyOf('mem://H', digest), row('mem://H'));
    await raw.kv.put('uploads', keyOf('mem://H', 'c'.repeat(64)), '{nope');
    await raw.kv.put('uploads', keyOf('mem://H', 'd'.repeat(64)), row('mem://H', { v: 2 }));
    await raw.kv.put('uploads', keyOf('mem://H', 'e'.repeat(64)), row('mem://H', { sid: 7 }));
    await raw.kv.put('uploads', keyOf('mem://H', 'f'.repeat(64)), row('mem://H', { at: 0 }));
    await raw.kv.put('uploads', keyOf('mem://elsewhere', stray), row('mem://H'));
    await raw.kv.put('uploads', keyOf('mem://gone', stray), row('mem://gone'));
    await raw.close();
    warnings.length = 0;
    const second = await createStorage(t2, 'A', { sync, logger });
    await second.sync.start();
    await waitUntil(() => host[DB].blobs.has(digest));
    assert.deepStrictEqual(
      dial.calls.filter((method) => method === 'syncom/blobPut'),
      ['syncom/blobPut', 'syncom/blobPut'],
      'the one entry that is one went up',
    );
    // Said, each by its key: what does not parse, and a row that is none. Another version is another build's.
    const unreadable = warnings.filter((event) => event.event === 'sync.uploads.unreadable').map((event) => event.key);
    assert.deepStrictEqual(
      unreadable.sort(),
      [
        keyOf('mem://H', 'c'.repeat(64)),
        keyOf('mem://H', 'e'.repeat(64)),
        keyOf('mem://H', 'f'.repeat(64)),
        keyOf('mem://elsewhere', stray),
      ].sort(),
    );
    // What went up is gone from the disk, and so is the entry of a node that is registered no more; what did not
    // read is left where it is.
    await waitUntil(async () => (await second[DB].kv.list('uploads')).length === 5);
    assert.strictEqual(await second[DB].kv.has('uploads', keyOf('mem://H', digest)), false);
    assert.strictEqual(await second[DB].kv.has('uploads', keyOf('mem://gone', stray)), false);
    await second.close();
    // A medium that refuses the file: logged, and the push and the upload go on without it.
    const plain = syncom.memoryEngine();
    const refusing = Object.freeze({
      name: 'no-uploads',
      capabilities: plain.capabilities,
      open: async (path, options) => {
        const db = await plain.open(path, options);
        const put = (ns, key, value, hints) =>
          ns === 'uploads' ? Promise.reject(new Error('disk full')) : db.kv.put(ns, key, value, hints);
        return Object.freeze({ ...db, kv: { ...db.kv, put } });
      },
      remove: (path) => plain.remove(path),
    });
    warnings.length = 0;
    const poor = await createStorage(t2, 'P', { engine: refusing, sync, logger });
    await poor.sync.addNode({ url: 'mem://H' });
    await poor.sync.start();
    await poor.sync.awaitInitialReplication();
    const other = await poor.insert({ title: 'on a full disk' });
    await poor.attachments.put(other, 'g', bytesOf('goes up all the same'), { type: 'text/plain' });
    await waitUntil(() => host.attachments.has(other, 'g'));
    await poor.sync.stop();
    assert.ok(warnings.some((event) => event.event === 'sync.uploads.failed' && event.err.message === 'disk full'));
  });

  it('should let a follower hub over a shared engine take the bytes: A dials the follower, B the writer, and B reads what A attached; not yet until the writer landed the register, then asked again at the feed’s lull; the writer sends them on', async (t2) => {
    const { MemoryLink } = require('./utils/memory-link.js');
    const { createMemorySharedLog } = require('./utils/shared-log.js');
    const log = createMemorySharedLog();
    // U is a host the writer dials. W and F are one database over one engine — the writer and a follower beside
    // it — sharing a log; a load balancer hands a fresh client to W (a follower serves no snapshot), then to F.
    const u = await createStorage(t2, 'U');
    const upstream = u.sync.unit({ access: 'public', scopes: '*' });
    const w = await createStorage(t2, 'HUB', {
      sync: { sharedLog: log, connect: () => new MemoryLink(upstream), autoStart: false },
    });
    await w.sync.addNode({ url: 'mem://U' });
    await w.sync.start();
    await w.sync.awaitInitialReplication();
    const warnings = [];
    const logger = { warn: (event) => warnings.push(event), error: () => {}, info: () => {}, debug: () => {} };
    const f = await createStorage(t2, 'HUB', { readOnly: true, logger, sync: { sharedLog: log } });
    assert.strictEqual(f.readOnly, true);
    const units = new Map([
      ['W', w.sync.unit({ access: 'public', scopes: '*' })],
      ['F', f.sync.unit({ access: 'public', scopes: '*' })],
    ]);
    units.set('LB', units.get('W'));
    let dial = null;
    const connect = (node) => (dial = new MemoryLink(units.get(node.url.slice('mem://'.length))));
    const a = await createStorage(t2, 'A', { sync: { connect, autoStart: false } });
    const b = await createStorage(t2, 'B', { sync: { connect, autoStart: false } });
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    await a.sync.addNode({ url: 'mem://LB' });
    await b.sync.addNode({ url: 'mem://W' });
    await a.sync.start();
    await b.sync.start();
    await a.sync.awaitInitialReplication();
    await b.sync.awaitInitialReplication();
    await a.sync.stop();
    units.set('LB', units.get('F'));
    await a.sync.start();
    await waitUntil(() => a.sync.peers()[0]?.subscribed && f.sync.hosted().length === 1);
    const link = dial;

    // A attaches through the follower: the register is forwarded to the writer, the bytes follow it into the
    // engine's store once the follower hears the record.
    const id = await a.insert({ title: 'through a follower' });
    const bytes = new Uint8Array(3000).fill(9);
    const entry = await a.attachments.put(id, 'photo.bin', bytes, { type: 'image/x-test' });
    await waitUntil(() => f[DB].blobs.has(entry.digest));
    assert.strictEqual(await w.attachments.has(id, 'photo.bin'), true, 'one store: the writer reads them');
    assert.deepStrictEqual((await w.get(id))[FIELD], { 'photo.bin': entry });
    assert.deepStrictEqual(errors, [], 'not yet is no failure: nothing was reported');
    assert.ok(f.sync.shared().forwarded >= 2, 'the pages went through the inbox');
    // B, who dials the writer, reads them.
    await untilAttached(b, id, 'photo.bin');
    assert.strictEqual(await b.attachments.has(id, 'photo.bin'), false);
    same((await b.attachments.get(id, 'photo.bin')).bytes, bytes);
    // The writer relayed the register to the host it dials before the bytes were in its store: told by the
    // follower (the inbox), it sends them on.
    await waitUntil(() => u.attachments.has(id, 'photo.bin'));
    // The follower wrote them where the writer holds the record that names them: a sweep takes nothing.
    assert.deepStrictEqual(await w.attachments.sweep(), { blobs: 1, marked: 1, removed: 0, pending: 0, sessions: 0 });
    assert.strictEqual(await f[DB].blobs.has(entry.digest), true);

    // The writer's consumer stopped: a page the follower forwarded stays in the inbox, the record names nothing
    // yet, and the follower says so — "not yet" (425), to the node that pushed the register and to no other.
    await w.sync.stop();
    const { packOps } = require('../src/sync/wire.js');
    const { toBase64 } = require('../src/crypto/pem.js');
    const probe = new MemoryLink(units.get('F'));
    await probe.call('syncom/hello', { node: 'probe', version: 1 });
    const other = new MemoryLink(units.get('F'));
    await other.call('syncom/hello', { node: 'other', version: 1 });
    const held = bytesOf('held');
    const lapsed = bytesOf('lapsed');
    const register = async (value) => ({ digest: await hashBytes(value), type: 'text/plain', length: value.length });
    const [r1, r2] = [await register(held), await register(lapsed)];
    const op = (seq, record, data) => ({
      origin: 'probe',
      seq,
      ts: Date.now() + seq,
      type: 'write',
      sid: record,
      data,
    });
    const pushed = await probe.call('syncom/push', {
      ops: packOps([op(1, 'p1', { [`${FIELD}/f`]: r1 }), op(2, 'p2', { [`${FIELD}/f`]: r2 })]),
    });
    assert.strictEqual(pushed.forwarded, true);
    const named = { digest: r1.digest, sid: 'p1', name: 'f', size: held.length };
    const notYet = refusalOf(425, 'NOT_YET');
    await assert.rejects(probe.call('syncom/blobPut', named), notYet);
    await assert.rejects(probe.call('syncom/blobPut', { ...named, base64: toBase64(held) }), notYet);
    assert.strictEqual(
      await w[DB].blobs.has(r1.digest),
      false,
      'no byte ahead of the record: nothing a sweep could take',
    );
    // Every other miss is the one 404, which tells nothing: another node, another name, another digest.
    const unnamed = refusalOf(404, 'NOT_NAMED');
    await assert.rejects(other.call('syncom/blobPut', named), unnamed);
    await assert.rejects(probe.call('syncom/blobPut', { ...named, name: 'g' }), unnamed);
    await assert.rejects(probe.call('syncom/blobPut', { ...named, digest: r2.digest }), unnamed);
    // Never forever: past FORWARD_TTL (30 s) a register the writer did not land is not named, for good.
    const now = Date.now;
    Date.now = () => now() + 31_000;
    try {
      await assert.rejects(probe.call('syncom/blobPut', { digest: r2.digest, sid: 'p2', name: 'f', size: 1 }), unnamed);
      // The next page the follower forwards (an op that names nothing) lets go of every node whose registers lapsed.
      const inc = { origin: 'other', seq: 1, ts: now(), type: 'inc', sid: 'p1', key: 'n', value: 1 };
      assert.strictEqual((await other.call('syncom/push', { ops: packOps([inc]) })).forwarded, true);
    } finally {
      Date.now = now;
    }
    await assert.rejects(probe.call('syncom/blobPut', { digest: r2.digest, sid: 'p2', name: 'f', size: 1 }), unnamed);
    await assert.rejects(probe.call('syncom/blobPut', named), unnamed);
    // And bounded: of 1030 registers one node pushed in a page, the follower remembers the newest 1024 — and what it
    // let go it FORGOT, never refused. A dialer's queue has no bound, so it asks for the six too: "not named" is
    // final there, and the bytes of a register the writer was about to land would never go up. Every miss of that
    // node is "not yet" for as long as what was forgotten may be on its way; another node's is the one 404 still.
    const bulk = new MemoryLink(units.get('F'));
    await bulk.call('syncom/hello', { node: 'bulk', version: 1 });
    const digestOf = (n) => n.toString(16).padStart(64, '0');
    const many = {};
    for (let i = 0; i < 1030; i++) many[`${FIELD}/f${i}`] = { digest: digestOf(i), type: 'x/y', length: 1 };
    await bulk.call('syncom/push', { ops: packOps([{ ...op(1, 'p3', many), origin: 'bulk' }]) });
    const one = (n) => bulk.call('syncom/blobPut', { digest: digestOf(n), sid: 'p3', name: `f${n}`, size: 1 });
    await assert.rejects(one(5), notYet, 'forgotten, not refused');
    await assert.rejects(one(6), notYet);
    await assert.rejects(one(1029), notYet);
    await assert.rejects(
      other.call('syncom/blobPut', { digest: digestOf(5), sid: 'p3', name: 'f5', size: 1 }),
      unnamed,
    );
    Date.now = () => now() + 31_000;
    try {
      await assert.rejects(one(5), unnamed, 'past its time, a register the writer did not land is not named');
    } finally {
      Date.now = now;
    }
    // A, behind the same follower: its upload waits without a word, and goes up once the writer is back — at the
    // lull of the feed after its own ops passed, with no new write.
    const calls = (method) => link.calls.filter((called) => called === method).length;
    const asked = calls('syncom/blobPut');
    const second = await a.attachments.put(id, 'later.bin', bytesOf('later'), { type: 'text/plain' });
    await waitUntil(() => calls('syncom/blobPut') > asked);
    await a.sync.awaitInSync();
    assert.strictEqual(await f[DB].blobs.has(second.digest), false);
    assert.deepStrictEqual(errors, []);
    const pushes = calls('syncom/push');
    await w.sync.start();
    await waitUntil(() => f[DB].blobs.has(second.digest));
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(calls('syncom/push'), pushes, 'no page was pushed for it');
    // The register the probe pushed has landed: the same door takes its bytes now, checked as a writer checks them.
    await waitUntil(() => f.hasRecord('p1'));
    assert.deepStrictEqual(await probe.call('syncom/blobPut', named), {
      digest: r1.digest,
      have: false,
      stream: false,
    });
    await assert.rejects(
      probe.call('syncom/blobPut', { ...named, base64: toBase64(bytesOf('forged')) }),
      refusalOf(400, 'BLOB_MISMATCH'),
    );
    // The inbox down for one append: the bytes are kept all the same, and what the writer was not told is logged.
    // An inbox entry that names no digest is passed.
    await log.append('syncom.inbox', JSON.stringify({ v: 1, node: 'x', landed: ['no digest', 7] }), {
      headers: { by: 'a hand' },
    });
    // Down for every try (three): said. Down for one alone, the writer is told at the second — a hiccup of the log
    // is no bytes left untold.
    log.fail('syncom.inbox', 3);
    assert.deepStrictEqual(await probe.call('syncom/blobPut', { ...named, base64: toBase64(held) }), {
      digest: r1.digest,
      have: true,
    });
    await waitUntil(() => warnings.some((event) => event.event === 'shared.landed.failed'));
    assert.strictEqual(warnings.find((event) => event.event === 'shared.landed.failed').digest, r1.digest);
    same((await w.attachments.get('p1', 'f', { fetch: false })).bytes, held);
    assert.strictEqual((await w.attachments.sweep()).removed, 0);
    // A follower's database refuses a put of its own all the same: the door is the host's, not the wrapper's.
    await assert.rejects(f[DB].blobs.put(r2.digest, lapsed), { code: 'ALX_ERR_READ_ONLY' });
  });

  it('should take with syncom/blobPut the bytes a live record in the peer’s scopes names, checked against the digest and the limits; a probe without bytes answers whether the host holds them', async (t2) => {
    const scope = (id, data) => data.$type ?? '*';
    const host = await createStorage(t2, 'H', { sync: { scope } });
    const { MemoryLink } = require('./utils/memory-link.js');
    const { toBase64 } = require('../src/crypto/pem.js');
    const bytes = bytesOf('the bytes');
    const digest = await hashBytes(bytes);
    const register = { digest, type: 'text/plain', length: bytes.length };
    const id = await host.insert({ $type: 'A', [`${FIELD}/f`]: register });
    const open = async (scopes, options = {}) => {
      const link = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*', ...options }));
      await link.call('syncom/hello', { node: `peer-${scopes.join('-')}`, version: 1, scopes, scoped: true });
      return (args) => link.call('syncom/blobPut', args);
    };
    const put = await open(['A']);
    // A probe: not held — and this link carries no stream, so the bytes would come as base64.
    const size = bytes.length;
    assert.deepStrictEqual(await put({ digest, sid: id, name: 'f', size }), { digest, have: false, stream: false });
    await assert.rejects(put({ digest: 'xyz', sid: id, name: 'f', size }), refusalOf(400, 'BAD_DIGEST'));
    await assert.rejects(put({ digest, sid: id, name: 'f', base64: 7 }), refusalOf(400, 'BAD_BLOB'));
    // A probe says the size of what would come where the dialer's store tells one without the bytes, so a host
    // refuses by it before a byte crosses. One that says none is a probe all the same — a store that keeps a blob
    // whole would read it whole to say — and one that says what is no size is no probe.
    assert.deepStrictEqual(await put({ digest, sid: id, name: 'f' }), { digest, have: false, stream: false });
    for (const none of [-1, 1.5, '9', null]) {
      await assert.rejects(put({ digest, sid: id, name: 'f', size: none }), refusalOf(400, 'BAD_BLOB'));
    }
    await assert.rejects(
      put({ digest, sid: id, name: 'f', size, base64: toBase64(bytes).slice(0, 4), stream: 's1' }),
      refusalOf(400, 'BAD_BLOB'),
    );
    // The digest under another name, another digest, no record: one answer, nothing told.
    await assert.rejects(put({ digest, sid: id, name: 'g', base64: toBase64(bytes) }), refusalOf(404, 'NOT_NAMED'));
    const other = await hashBytes(bytesOf('other'));
    await assert.rejects(
      put({ digest: other, sid: id, name: 'f', base64: toBase64(bytesOf('other')) }),
      refusalOf(404, 'NOT_NAMED'),
    );
    await assert.rejects(put({ digest, name: 'f', base64: toBase64(bytes) }), refusalOf(404, 'NOT_NAMED'));
    // A record outside the peer's scopes is none.
    const outsider = await open(['B']);
    await assert.rejects(
      outsider({ digest, sid: id, name: 'f', base64: toBase64(bytes) }),
      refusalOf(404, 'NOT_NAMED'),
    );
    // Bytes that are not the digest.
    await assert.rejects(
      put({ digest, sid: id, name: 'f', base64: toBase64(bytesOf('forged!!!')) }),
      refusalOf(400, 'BLOB_MISMATCH'),
    );
    // Past the unit's limit.
    const small = await open(['A'], { limits: { bytesPerBlob: 4 } });
    await assert.rejects(
      small({ digest, sid: id, name: 'f', base64: toBase64(bytes) }),
      refusalOf(413, 'BYTES_PER_BLOB'),
    );
    // By the size a probe says, before any byte: the unit's own limit, and without one 64 MiB.
    await assert.rejects(small({ digest, sid: id, name: 'f', size: 5 }), refusalOf(413, 'BYTES_PER_BLOB'));
    assert.deepStrictEqual(await small({ digest, sid: id, name: 'f', size: 4 }), {
      digest,
      have: false,
      stream: false,
    });
    await assert.rejects(
      put({ digest, sid: id, name: 'f', size: MAX_BLOB_BYTES + 1 }),
      refusalOf(413, 'BLOB_TOO_LARGE'),
    );
    assert.deepStrictEqual(await put({ digest, sid: id, name: 'f', size: MAX_BLOB_BYTES }), {
      digest,
      have: false,
      stream: false,
    });
    assert.throws(() => host.sync.unit({ limits: { bytesPerBlob: 0 } }), { name: 'ArgumentError' });
    // A unit that takes no pushes takes no bytes.
    const mirror = await open(['A'], { allow: { push: false } });
    await assert.rejects(mirror({ digest, sid: id, name: 'f', base64: toBase64(bytes) }), refusalOf(403, 'READ_ONLY'));
    assert.strictEqual(await host[DB].blobs.has(digest), false, 'nothing refused was kept');
    // Taken: kept, and a probe after says so.
    assert.deepStrictEqual(await put({ digest, sid: id, name: 'f', base64: toBase64(bytes) }), { digest, have: true });
    same(await host[DB].blobs.get(digest), bytes);
    assert.deepStrictEqual(await put({ digest, sid: id, name: 'f', size }), { digest, have: true });
    // Before hello there is no peer to take bytes from.
    const stranger = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*' }));
    await assert.rejects(stranger.call('syncom/blobPut', { digest, sid: id, name: 'f' }), { code: 428 });
    // A host over an engine without a blobs store keeps none.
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
    const bare = await syncom.createDatabase({ engine: without, path: 'bare', logger: false });
    t2.after(() => bare.close().catch(() => {}));
    const none = new MemoryLink(bare.sync.unit({ access: 'public', scopes: '*' }));
    await none.call('syncom/hello', { node: 'peer', version: 1 });
    await assert.rejects(none.call('syncom/blobPut', { digest, sid: id, name: 'f' }), refusalOf(403, 'NOT_SERVED'));
  });

  it('should carry the bytes as a stream where the link carries one: a blob larger than one message goes up and comes down in pieces through two hubs; a link down mid-way is tried again', async (t2) => {
    // Every link a binary transport that takes no message past 256 KiB: the blob as base64 in a call, or as one
    // chunk of a stream, would take the link down.
    const link = { streams: true, maxMessage: 256 * 1024 };
    const mesh = await createMesh(
      t2,
      ['H1', 'H2', 'A', 'B'],
      [
        ['A', 'H1'],
        ['H1', 'H2'],
        ['B', 'H2'],
      ],
      createStorage,
      { link },
    );
    const [h1, h2, a, b] = ['H1', 'H2', 'A', 'B'].map((name) => mesh.get(name));
    const errors = [];
    for (const node of [a, h1, b]) node.sync.on('error', (error) => errors.push(error));
    await a.sync.awaitInitialReplication();
    await h1.sync.awaitInitialReplication();
    await b.sync.awaitInitialReplication();
    // 17 pieces of 64 KiB, the last a short one: writeAll waits for the link's drain on the way.
    const bytes = new Uint8Array(1024 * 1024 + 7);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) % 251;
    const id = await a.insert({ title: 'a film' });
    const entry = await a.attachments.put(id, 'film.bin', bytes, { type: 'video/mp4' });
    await a.attachments.put(id, 'empty.bin', new Uint8Array(0), { type: 'application/octet-stream' });
    await settle([h1, h2, a, b]);
    await waitUntil(() => h2.attachments.has(id, 'film.bin'));
    await waitUntil(() => h2.attachments.has(id, 'empty.bin'));
    const got = await b.attachments.get(id, 'film.bin');
    assert.strictEqual(got.bytes.length, bytes.length);
    assert.strictEqual(await hashBytes(got.bytes), entry.digest);
    assert.strictEqual(
      (await b.attachments.get(id, 'empty.bin')).bytes.length,
      0,
      'an empty blob is a stream of no bytes',
    );
    assert.deepStrictEqual(errors, []);
    for (const dialed of mesh.links.values()) assert.strictEqual(dialed.down, false, 'no message was too big');

    // A link that goes down with the bytes on their way (not one piece fits its messages): the upload is reported
    // as a transport's failure, and tried again once the link is back.
    const { MemoryLink } = require('./utils/memory-link.js');
    const hazards = { streams: true, maxMessage: 8 * 1024 };
    const s = await createStorage(t2, 'S');
    const unit = s.sync.unit({ access: 'public', scopes: '*' });
    let dial = null;
    const c = await createStorage(t2, 'C', {
      sync: { connect: () => (dial = new MemoryLink(unit, hazards)), autoStart: false },
    });
    const failures = [];
    c.sync.on('error', (error) => failures.push(error));
    await c.sync.addNode({ url: 'mem://S' });
    await c.sync.start();
    await c.sync.awaitInitialReplication();
    const big = await c.insert({ title: 'cut off' });
    const cut = await c.attachments.put(big, 'cut.bin', bytes.subarray(0, 100_000), { type: 'x/y' });
    await waitUntil(() => failures.some((error) => error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED'));
    const [failed] = failures.filter((error) => error.code === 'ALX_ERR_BLOB_UPLOAD_FAILED');
    assert.strictEqual(failed.digest, cut.digest);
    assert.strictEqual(failed.cause.code, 503);
    assert.strictEqual(failed.retry, true, 'a transport that failed is tried again');
    assert.strictEqual(dial.down, true);
    assert.strictEqual(await s.attachments.has(big, 'cut.bin'), false);
    hazards.maxMessage = undefined;
    await dial.reconnect();
    await waitUntil(() => s.attachments.has(big, 'cut.bin'));
    assert.strictEqual(await hashBytes((await s.attachments.get(big, 'cut.bin')).bytes), cut.digest);

    // What a host answers for a streamed blob is held to the size it says: more, less or none is no blob.
    const t1 = await createStorage(t2, 'T');
    const served = t1.sync.unit({ access: 'public', scopes: '*' });
    let answer = (page) => page;
    const tampering = () => {
      const tampered = new MemoryLink(served, { streams: true });
      const call = tampered.call.bind(tampered);
      tampered.call = async (method, args) => {
        const page = await call(method, args);
        return method === 'syncom/blob' ? answer(page) : page;
      };
      return tampered;
    };
    const reader = await createStorage(t2, 'R', { sync: { connect: tampering, autoStart: false } });
    await reader.sync.addNode({ url: 'mem://T' });
    await reader.sync.start();
    await reader.sync.awaitInitialReplication();
    const held = await t1.insert({ title: 'held' });
    const kept = await t1.attachments.put(held, 'kept.bin', bytes.subarray(0, 70_000), { type: 'x/y' });
    await settle([t1, reader]);
    const named = { sid: held, name: 'kept.bin' };
    for (const size of [kept.length + 1, kept.length - 1, 'many', -1]) {
      answer = (page) => ({ ...page, size });
      // A size that is none is no answer; a size that is not the stream's is bytes that are not what was said.
      const isSize = Number.isSafeInteger(size) && size >= 0;
      for (const fetch of ['fetchBytes', 'fetchBlob']) {
        await assert.rejects(reader.sync[fetch](kept.digest, named), (error) => {
          assert.strictEqual(error.code, 'ALX_ERR_BLOB_NOT_FOUND');
          // Neither is a blob nobody holds: the one peer asked failed, and the error says how.
          assert.strictEqual(
            error.cause.code,
            isSize ? 'ALX_ERR_BLOB_MISMATCH' : 'ALX_ERR_BAD_PAGE',
            `${fetch} ${size}`,
          );
          assert.deepStrictEqual([error.asked, error.failed, error.busy], [1, 1, 0], `${fetch} ${size}`);
          return true;
        });
      }
      assert.strictEqual(await reader[DB].blobs.has(kept.digest), false, 'nothing of it was kept');
    }
    answer = (page) => page;
    assert.strictEqual((await reader.sync.fetchBytes(kept.digest, named)).length, 70_000);
    assert.deepStrictEqual(await reader.sync.fetchBlob(kept.digest, named), { size: 70_000, via: 'mem://T' });
  });

  it('should read the pieces of syncom/blobPut over a stream to the size announced and no further; a stream missing, short, long, forged, unnamed or past the limit is refused and let go, its writer told', async (t2) => {
    const scope = (id, data) => data.$type ?? '*';
    const host = await createStorage(t2, 'H', { sync: { scope } });
    const { MemoryLink } = require('./utils/memory-link.js');
    const bytes = bytesOf('the bytes');
    const digest = await hashBytes(bytes);
    const register = { digest, type: 'text/plain', length: bytes.length };
    const id = await host.insert({ $type: 'A', [`${FIELD}/f`]: register });
    const open = async (scopes, options = {}, hazards = { streams: true }) => {
      const link = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*', ...options }), hazards);
      await link.call('syncom/hello', { node: `peer-${scopes.join('-')}`, version: 1, scopes, scoped: true });
      return link;
    };
    // A stream announced, the call that names it, then the chunks — as the dialer does it.
    const send = (link, args, chunks, { end = true } = {}) => {
      const stream = link.createStream('syncom/blobPut', args.size);
      const taking = link.call('syncom/blobPut', { ...args, stream: stream.id });
      for (const chunk of chunks) stream.write(chunk);
      if (end) stream.end();
      return Object.assign(taking, { stream });
    };
    const peer = await open(['A']);
    const size = bytes.length;
    const named = { digest, sid: id, name: 'f' };
    assert.deepStrictEqual(
      await peer.call('syncom/blobPut', { ...named, size }),
      { digest, have: false, stream: true },
      'a probe',
    );
    const bad = refusalOf(400, 'BAD_BLOB');
    // No such stream; a size that is none; the bytes both ways at once.
    await assert.rejects(peer.call('syncom/blobPut', { ...named, stream: 'nope', size }), bad);
    await assert.rejects(send(peer, { ...named, size: -1 }, []), bad);
    await assert.rejects(send(peer, { ...named, size: 1.5 }, [bytes]), bad);
    await assert.rejects(send(peer, { ...named, size, base64: 'AA==' }, [bytes]), bad);
    // Fewer bytes than announced, then more: never waited for, never read past.
    await assert.rejects(send(peer, { ...named, size: size + 1 }, [bytes]), bad);
    await assert.rejects(send(peer, { ...named, size: size - 1 }, [bytes]), bad);
    // The size right, the bytes not the digest; a stream of no bytes is a stream too, and no digest of these.
    const mismatch = refusalOf(400, 'BLOB_MISMATCH');
    await assert.rejects(send(peer, { ...named, size }, [bytesOf('forged!!!')]), mismatch);
    await assert.rejects(send(peer, { ...named, size: 0 }, []), mismatch);
    // No record of the peer's names it: refused before a byte is read, and the writer is told to stop (wrpc).
    const unnamed = send(peer, { ...named, name: 'g', size }, [], { end: false });
    await assert.rejects(unnamed, refusalOf(404, 'NOT_NAMED'));
    assert.strictEqual(unnamed.stream.closed, true, 'the host let go of the stream');
    assert.strictEqual(unnamed.stream.error.code, 499);
    assert.strictEqual(unnamed.stream.write(bytes), false, 'nothing more is taken');
    const outsider = await open(['B']);
    await assert.rejects(send(outsider, { ...named, size }, [bytes]), refusalOf(404, 'NOT_NAMED'));
    // Past the unit's limit by the size announced.
    const small = await open(['A'], { limits: { bytesPerBlob: 4 } });
    await assert.rejects(send(small, { ...named, size }, [bytes]), refusalOf(413, 'BYTES_PER_BLOB'));
    // A link that carries no stream cannot name one.
    const text = await open(['A'], {}, {});
    await assert.rejects(text.call('syncom/blobPut', { ...named, stream: 's1', size }), bad);
    assert.strictEqual(await host[DB].blobs.has(digest), false, 'nothing refused was kept');
    // Taken, in two pieces.
    const pieces = [bytes.subarray(0, 4), bytes.subarray(4)];
    assert.deepStrictEqual(await send(peer, { ...named, size }, pieces), { digest, have: true });
    same(await host[DB].blobs.get(digest), bytes);
    // Held already, and small: taken again — the same bytes under the same digest — with no ask of the store first
    // (the probe before it was that ask).
    assert.deepStrictEqual(await send(peer, { ...named, size }, pieces), { digest, have: true });
    // Held already, and LARGE: answered before a byte is read, the stream let go of — a transfer worth not making.
    const large = new Uint8Array(4 * 1024 * 1024 + 1).fill(7);
    const largeDigest = await hashBytes(large);
    await host.update(id, { [`${FIELD}/big`]: { digest: largeDigest, type: 'x/y', length: large.length } });
    const big = { digest: largeDigest, sid: id, name: 'big', size: large.length };
    assert.deepStrictEqual(await send(peer, big, [large]), { digest: largeDigest, have: true });
    const again = send(peer, big, [], { end: false });
    assert.deepStrictEqual(await again, { digest: largeDigest, have: true });
    assert.strictEqual(again.stream.closed, true, 'the host let go of the stream');
  });

  it('should make sweep() remove the blobs no live record and no tag names, keeping the rest and a put in flight; dryRun counts; a follower cannot sweep', async (t2) => {
    // A gate inside the queue: a write held open holds a put between its blob and its register.
    let gate = null;
    const infos = [];
    const db = await syncom.createDatabase({
      engine,
      path: 'swept',
      logger: { info: (e) => infos.push(e), warn: () => {}, error: () => {}, debug: () => {} },
      defer: 0,
      plugins: [attachments()],
      hooks: { beforeWrite: async () => void (gate === null || (await gate)) },
    });
    t2.after(() => db.close().catch(() => {}));
    const store = db[DB].blobs;
    const digestOf = (text) => hashBytes(bytesOf(text));
    const kept = await db.insert({ title: 'keeps its file' });
    await db.attachments.put(kept, 'a.txt', bytesOf('named by a live record'));
    const unnamed = await db.insert({ title: 'drops its file' });
    await db.attachments.put(unnamed, 'b.txt', bytesOf('named by nobody once removed'));
    await db.attachments.remove(unnamed, 'b.txt');
    const deleted = await db.insert({ title: 'is deleted' });
    await db.attachments.put(deleted, 'c.txt', bytesOf('named by a tombstone'));
    await db.delete(deleted);
    const tagged = await db.insert({ title: 'tagged, then changed' });
    await db.attachments.put(tagged, 'd.txt', bytesOf('named by a tag’s copy alone'));
    await db.tag('v1');
    await db.attachments.remove(tagged, 'd.txt');
    await store.put(await digestOf('named by nothing at all'), bytesOf('named by nothing at all'));
    assert.strictEqual((await store.list()).length, 5);
    // A dry run counts: with the tags, the tag's copy keeps d.txt; without, it goes too.
    const dry = await db.attachments.sweep({ dryRun: true });
    assert.deepStrictEqual(dry, { blobs: 5, marked: 2, removed: 3, pending: 0, sessions: 0 });
    assert.strictEqual((await store.list()).length, 5, 'a dry run removes nothing');
    assert.deepStrictEqual(await db.attachments.sweep({ dryRun: true, tags: false }), {
      blobs: 5,
      marked: 1,
      removed: 4,
      pending: 0,
      sessions: 0,
    });
    // A put in flight — its blob stored, its register held in the queue — is kept by the sweep that runs meanwhile.
    const heldId = await db.insert({ title: 'held' });
    let open = null;
    gate = new Promise((resolve) => {
      open = resolve;
    });
    const held = db.attachments.put(heldId, 'e.txt', bytesOf('in flight'));
    try {
      await waitUntil(async () => store.has(await digestOf('in flight')));
      const during = await db.attachments.sweep();
      assert.strictEqual(during.pending, 1);
      assert.strictEqual(during.removed, 3, 'b, c and the stray — not d (the tag), not e (in flight)');
      assert.strictEqual(await store.has(await digestOf('in flight')), true);
      assert.strictEqual(await store.has(await digestOf('named by a tag’s copy alone')), true);
      assert.strictEqual(await store.has(await digestOf('named by nobody once removed')), false);
      assert.strictEqual(await store.has(await digestOf('named by a tombstone')), false);
      assert.strictEqual(await store.has(await digestOf('named by nothing at all')), false);
    } finally {
      open();
      gate = null;
    }
    await held;
    assert.deepStrictEqual(await db.attachments.sweep(), { blobs: 3, marked: 3, removed: 0, pending: 0, sessions: 0 });
    assert.deepStrictEqual(
      [...(await db.attachments.get(kept, 'a.txt')).bytes],
      [...bytesOf('named by a live record')],
    );
    assert.strictEqual(
      (await db.at('v1').get(tagged))[FIELD]?.['d.txt']?.length,
      bytesOf('named by a tag’s copy alone').length,
      'the tag still reads the register whose bytes the sweep kept',
    );
    const line = infos.find((e) => e.event === 'attachments.sweep');
    assert.ok(line !== undefined && typeof line.ms === 'number' && line.removed === 3);
    // A follower cannot sweep (ALX_ERR_READ_ONLY); a closed database neither.
    const follower = await syncom.createDatabase({
      engine,
      path: 'swept',
      logger: false,
      readOnly: true,
      plugins: [attachments()],
    });
    t2.after(() => follower.close().catch(() => {}));
    await assert.rejects(() => follower.attachments.sweep(), { code: 'ALX_ERR_READ_ONLY' });
    const closing = await createStorage(t2, 'closing');
    const sweep = closing.attachments;
    await closing.close();
    await assert.rejects(() => sweep.sweep(), { code: 'ALX_ERR_CLOSED' });
  });

  it('should remove a sweep’s blobs a batch at a time where the store removes many at once, and store anew the bytes of a put that begins under the batch', async (t2) => {
    // A store whose keyspace removes many at once, each call noted and held at a gate.
    const inner = memoryBlobs();
    const batches = [];
    const gate = { open: null, reached: null };
    gate.opened = new Promise((resolve) => void (gate.open = resolve));
    gate.waiting = new Promise((resolve) => void (gate.reached = resolve));
    const store = {
      name: 'batching',
      remove: (path) => inner.remove(path),
      async open(path) {
        const blobs = await inner.open(path);
        const removeMany = async (digests) => {
          batches.push([...digests]);
          gate.reached();
          await gate.opened;
          for (const digest of digests) await blobs.remove(digest);
        };
        // (Its single removal is never asked: a store that has the batch is swept by it.)
        const remove = async () => assert.fail('a blob removed alone');
        return { ...blobs, removeMany, remove };
      },
    };
    const db = await syncom.createDatabase({
      engine: blobsEngine(syncom.memoryEngine(), store),
      path: 'batched',
      logger: false,
      defer: 0,
      plugins: [attachments()],
    });
    t2.after(() => db.close().catch(() => {}));
    const id = await db.insert({ title: 'kept' });
    const kept = await db.attachments.put(id, 'kept.txt', bytesOf('named by a record'));
    // Five blobs no record names, as the store lists them.
    const loose = [];
    for (const text of ['one', 'two', 'three', 'four', 'five']) {
      loose.push(await hashBytes(bytesOf(text)));
      await db[DB].blobs.put(loose.at(-1), bytesOf(text));
    }
    loose.sort();
    const sweeping = db.attachments.sweep();
    await gate.waiting;
    // The batch is on its way. A put of bytes it is removing begins now: it waits for the batch, and stores them.
    let isPut = false;
    const putting = db.attachments.put(id, 'back.txt', bytesOf('two')).then((entry) => {
      isPut = true;
      return entry;
    });
    await new Promise((resolve) => void setTimeout(resolve, 20));
    assert.strictEqual(isPut, false, 'not while its bytes are being removed');
    gate.open();
    const swept = await sweeping;
    const back = await putting;
    assert.deepStrictEqual(batches, [loose], 'one ask of the store for the five');
    assert.deepStrictEqual([swept.blobs, swept.removed], [6, 5]);
    assert.deepStrictEqual((await db[DB].blobs.list()).sort(), [kept.digest, back.digest].sort());
    assert.deepStrictEqual([...(await db.attachments.get(id, 'back.txt')).bytes], [...bytesOf('two')]);
    // A dry run counts the same way, and asks the store to remove nothing.
    await db[DB].blobs.put(loose[0], bytesOf('again'));
    batches.length = 0;
    assert.strictEqual((await db.attachments.sweep({ dryRun: true })).removed, 1);
    assert.deepStrictEqual(batches, []);
  });

  it('should say a sweep that failed halfway — what it had taken, and why — and every blob a sweep removes', async (t2) => {
    // The memory engine, whose store fails to remove one blob of a test's choosing.
    let failing = null;
    const inner = syncom.memoryEngine();
    const breaking = {
      name: inner.name,
      capabilities: inner.capabilities,
      open: async (path, options) => {
        const opened = await inner.open(path, options);
        const remove = async (digest) => {
          if (digest === failing) throw Object.assign(new Error('the store is down'), { code: 'EIO' });
          return opened.blobs.remove(digest);
        };
        return { ...opened, blobs: { ...opened.blobs, remove } };
      },
      remove: (path) => inner.remove(path),
    };
    const lines = [];
    const said = (level) => (event) => void lines.push([level, event]);
    const logger = { debug: said('debug'), info: said('info'), warn: said('warn'), error: said('error') };
    const db = await syncom.createDatabase({
      engine: breaking,
      path: 'falls',
      logger,
      defer: 0,
      plugins: [attachments()],
    });
    t2.after(() => db.close().catch(() => {}));
    // Three blobs no record names, in the order the store lists them.
    const digests = [];
    for (const text of ['one', 'two', 'three']) {
      digests.push(await hashBytes(bytesOf(text)));
      await db[DB].blobs.put(digests.at(-1), bytesOf(text));
    }
    digests.sort();
    const of = (name) => lines.filter(([, event]) => event.event === name);
    failing = digests[1];
    lines.length = 0;
    await assert.rejects(db.attachments.sweep(), { code: 'EIO' });
    // One blob was gone by then, and the sweep said so — which, how many, and what stopped it — where it had
    // removed blobs and said nothing.
    assert.deepStrictEqual(
      of('attachments.sweep.removed').map(([level, event]) => [level, event.digest]),
      [['debug', digests[0]]],
    );
    assert.deepStrictEqual(
      of('attachments.sweep.failed').map(([level, event]) => [level, event.removed, event.unpublished, event.err.code]),
      [['warn', 1, 0, 'EIO']],
    );
    assert.deepStrictEqual(of('attachments.sweep'), [], 'no word that it ran');
    assert.deepStrictEqual(await db[DB].blobs.list(), [digests[1], digests[2]]);
    // The store holds again: the rest goes, each blob said.
    failing = null;
    lines.length = 0;
    assert.deepStrictEqual(await db.attachments.sweep(), { blobs: 2, marked: 0, removed: 2, pending: 0, sessions: 0 });
    assert.deepStrictEqual(
      of('attachments.sweep.removed').map(([, event]) => event.digest),
      [digests[1], digests[2]],
    );
    assert.deepStrictEqual([of('attachments.sweep').length, of('attachments.sweep.failed').length], [1, 0]);
    // A dry run removes nothing, and says of no blob that it did.
    await db[DB].blobs.put(digests[0], bytesOf('one'));
    lines.length = 0;
    assert.strictEqual((await db.attachments.sweep({ dryRun: true })).removed, 1);
    assert.deepStrictEqual(of('attachments.sweep.removed'), []);
  });

  it('should take nothing while tags.json does not read: the blobs its tags alone name are nobody’s to judge, unless they are left out by name', async (t2) => {
    const files = memory();
    const engineOf = () => filesEngine(files);
    const lines = [];
    const said = (level) => (event) => void lines.push([level, event]);
    const logger = { debug: said('debug'), info: said('info'), warn: said('warn'), error: said('error') };
    const of = (name) => lines.filter(([, event]) => event.event === name);
    const start = async () => {
      const db = await syncom.createDatabase({
        engine: engineOf(),
        path: 'torn-tags',
        logger,
        defer: 0,
        plugins: [attachments()],
      });
      t2.after(() => db.close().catch(() => {}));
      return db;
    };
    let db = await start();
    const sid = await db.insert({ title: 'tagged, then changed' });
    const { digest } = await db.attachments.put(sid, 'a.txt', bytesOf('named by a tag’s copy alone'));
    await db.tag('v1');
    await db.attachments.remove(sid, 'a.txt');
    assert.strictEqual((await db.attachments.sweep()).removed, 0, 'the tag names it');
    await db.close();
    const tags = await files.read('torn-tags', 'tags.json');
    await files.write('torn-tags', 'tags.json', tags.slice(0, 20));
    db = await start();
    lines.length = 0;
    // It took the blob once: no tag was read, so none named it — with the file kept aside to be repaired by hand.
    await assert.rejects(db.attachments.sweep(), { code: 'ALX_ERR_CORRUPT', file: 'tags.json' });
    await assert.rejects(db.attachments.sweep({ dryRun: true }), { code: 'ALX_ERR_CORRUPT', file: 'tags.json' });
    assert.strictEqual(await db[DB].blobs.has(digest), true);
    assert.deepStrictEqual(
      of('attachments.sweep.failed').map(([level, event]) => [level, event.removed, event.err.code]),
      [
        ['warn', 0, 'ALX_ERR_CORRUPT'],
        ['warn', 0, 'ALX_ERR_CORRUPT'],
      ],
    );
    await db.close();
    // Repaired, the tag names it again; and who does without the tags says so.
    await files.write('torn-tags', 'tags.json', tags);
    db = await start();
    assert.strictEqual((await db.attachments.sweep()).removed, 0);
    await db.close();
    // A copy of the tag that does not read names nothing, and nobody reads the record there again: said, passed.
    await files.write('torn-tags/tags/v1/data', `${sid}.json`, '{torn');
    db = await start();
    lines.length = 0;
    assert.strictEqual((await db.attachments.sweep({ dryRun: true })).removed, 1);
    assert.deepStrictEqual(
      of('attachments.sweep.unread').map(([level, event]) => [level, event.tag, event.sid]),
      [['warn', 'v1', sid]],
    );
    await files.write('torn-tags', 'tags.json', '{torn');
    assert.strictEqual((await db.attachments.sweep({ tags: false })).removed, 1);
  });

  it('should keep the blob of a put that lands while a sweep runs: as the records are read, as the store is listed, as a blob of its digest is removed; a blob stored once the sweep began is no candidate', async (t2) => {
    // The memory engine with three places a test may step in: the read of tags.json (the sweep reads it once every
    // live record is marked), the store's list and the store's remove — each hook runs before the store's own call.
    const hooks = { tags: null, list: null, remove: null };
    const inner = syncom.memoryEngine();
    const hooked = {
      name: inner.name,
      capabilities: inner.capabilities,
      open: async (path, options) => {
        const opened = await inner.open(path, options);
        const kv = {
          ...opened.kv,
          get: async (ns, key) => {
            if (key === 'tags.json' && hooks.tags !== null) await hooks.tags();
            return opened.kv.get(ns, key);
          },
        };
        const blobs = {
          ...opened.blobs,
          list: async () => {
            if (hooks.list !== null) await hooks.list();
            return opened.blobs.list();
          },
          remove: async (digest) => {
            if (hooks.remove !== null) await hooks.remove(digest);
            return opened.blobs.remove(digest);
          },
        };
        return { ...opened, kv, blobs };
      },
      remove: (path) => inner.remove(path),
    };
    const db = await syncom.createDatabase({
      engine: hooked,
      path: 'racing',
      logger: false,
      defer: 0,
      plugins: [attachments()],
    });
    t2.after(() => db.close().catch(() => {}));
    const store = db[DB].blobs;
    const id = await db.insert({ title: 'read by the sweep before the put' });
    await db.attachments.put(id, 'a.txt', bytesOf('there from the start'));
    // 1. A put that begins and lands once the sweep has read its record — of bytes the store held unnamed, so the
    //    sweep listed them: no mark of the scan names the digest, and the put is in flight no more when its blob is
    //    reached.
    const early = bytesOf('unnamed as the sweep began, named while the records were read');
    await store.put(await hashBytes(early), early);
    let scanned = null;
    hooks.tags = async () => {
      hooks.tags = null;
      scanned = await db.attachments.put(id, 'b.txt', early);
    };
    assert.strictEqual((await db.attachments.sweep()).removed, 0);
    assert.ok(scanned !== null, 'the put ran inside the sweep');
    assert.strictEqual(await store.has(scanned.digest), true);
    same((await db.attachments.get(id, 'b.txt')).bytes, early);
    // 2. The same as the store is listed.
    let listed = null;
    hooks.list = async () => {
      hooks.list = null;
      listed = await db.attachments.put(id, 'c.txt', bytesOf('landed while the store was listed'));
    };
    assert.strictEqual((await db.attachments.sweep()).removed, 0);
    assert.ok(listed !== null);
    assert.strictEqual(await store.has(listed.digest), true);
    same((await db.attachments.get(id, 'c.txt')).bytes, bytesOf('landed while the store was listed'));
    // 3. Bytes the store held unnamed, named again while the sweep removes that very blob: the put waits for the
    //    removal and stores them anew.
    const stray = bytesOf('unnamed, then named again');
    const strayDigest = await hashBytes(stray);
    await store.put(strayDigest, stray);
    let renamed = null;
    hooks.remove = async (digest) => {
      if (digest !== strayDigest) return;
      hooks.remove = null;
      renamed = db.attachments.put(id, 'd.txt', stray);
      await waitUntil(() => db.attachments.stats().pending > 0);
    };
    const swept = await db.attachments.sweep();
    assert.strictEqual(swept.removed, 1, 'the stray went: nothing named it when the sweep looked');
    assert.ok(renamed !== null);
    assert.strictEqual((await renamed).digest, strayDigest);
    assert.strictEqual(await store.has(strayDigest), true, 'and came back with the put that named it');
    same((await db.attachments.get(id, 'd.txt')).bytes, stray);
    // 4. Another instance's put — a follower of /shared stores the blob itself and forwards the register, so no put
    //    of this instance marks it: stored once the sweep had listed the store, the blob is no candidate, though
    //    its register lands on a record the sweep read already.
    let forwarded = null;
    hooks.tags = async () => {
      hooks.tags = null;
      // `store()` with the store named: what a follower does through its raw handle of the engine.
      forwarded = await db.attachments.store('e.txt', bytesOf('stored by another instance'), { blobs: store });
      await db.update(id, { [forwarded.field]: forwarded.entry });
    };
    assert.strictEqual((await db.attachments.sweep()).removed, 0);
    assert.ok(forwarded !== null);
    assert.strictEqual(await store.has(forwarded.entry.digest), true);
    same((await db.attachments.get(id, 'e.txt')).bytes, bytesOf('stored by another instance'));
    assert.deepStrictEqual(await db.attachments.sweep(), { blobs: 5, marked: 5, removed: 0, pending: 0, sessions: 0 });
  });

  it('should seal the bytes at rest at the blob’s place and read them back whole; copyEngine carries the blobs', async (t2) => {
    const inner = syncom.memoryEngine();
    // A cipher of a test's: a text marked with its place, and bytes — a blob's key — behind 28 bytes of the SHA-256
    // of the place, as long as the shipped cipher makes them (an iv and a tag).
    const markOf = async (name) => Buffer.from(await hashBytes(bytesOf(name)), 'hex').subarray(0, 28);
    const cipher = {
      seal: async (name, text) => `sealed:${name}:${text}`,
      open: async (name, text) => {
        const prefix = `sealed:${name}:`;
        if (!text.startsWith(prefix)) throw new Error('not sealed here');
        return text.slice(prefix.length);
      },
      sealBytes: async (name, bytes) => new Uint8Array(Buffer.concat([await markOf(name), bytes])),
      openBytes: async (name, stored) => {
        if (!(await markOf(name)).equals(Buffer.from(stored.subarray(0, 28)))) throw new Error('not sealed here');
        return stored.slice(28);
      },
    };
    // A cipher of text alone seals no blob: refused when the engine is wrapped.
    assert.throws(() => atRestEngine(inner, { seal: cipher.seal, open: cipher.open }), {
      name: 'ArgumentError',
      message: /sealBytes/,
    });
    const sealed = atRestEngine(inner, cipher);
    const db = await syncom.createDatabase({
      engine: sealed,
      path: 'rest',
      logger: false,
      defer: 0,
      plugins: [attachments()],
    });
    t2.after(() => db.close().catch(() => {}));
    const id = await db.insert({ title: 'sealed' });
    const entry = await db.attachments.put(id, 'secret.txt', bytesOf('top secret'));
    same((await db.attachments.get(id, 'secret.txt')).bytes, bytesOf('top secret'));
    // What the inner engine holds is the blob sealed under a key of its own — a segment and its tag — and that key
    // after it, sealed by the cipher at the blob's place and its length at rest.
    const raw = await (await inner.open('rest')).blobs.get(entry.digest);
    assert.strictEqual(raw.length, 10 + 16 + 60);
    assert.ok(!Buffer.from(raw).includes('top secret'));
    assert.ok(Buffer.from(raw.subarray(26, 54)).equals(await markOf(`4:rest/blobs/${entry.digest}#86`)));
    // A copy to another engine carries the blobs as they are stored.
    await db.close();
    const target = syncom.memoryEngine();
    const counts = await copyEngine(sealed, target, { path: 'rest' });
    assert.strictEqual(counts.blobs, 1);
    // Through the sealed engine's contract the copy reads the bytes open, and the plain target keeps them so.
    same(await (await target.open('rest')).blobs.get(entry.digest), bytesOf('top secret'));
  });
});
