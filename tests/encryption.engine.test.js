'use strict';

// `atRest(engine, options)`: the engine contract over an engine whose every
// value is ciphertext — the records, their pieces, the copies, the kv texts,
// the log's entries and index — read back with the key and refused without it.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const { createDatabase, memoryEngine, filesEngine } = require('../src/all/all.js');
const { memory } = require('../src/memory/memory.js');
const { idbEngine } = require('../src/idb/idb.js');
const { atRest } = require('../src/encryption/encryption.js');
const { runEngineTests, stored } = require('./suites/engine.js');

const KEY = Uint8Array.from({ length: 32 }, (_, i) => i * 7 + 1);
const OTHER = new Uint8Array(32).fill(9);
const PREFIX = 'enc1:';

let n = 0;
const vroot = async () => `/sealed-${++n}`;

describe('an engine encrypted at rest', () => {
  describe('the contract over the engine in memory', () => {
    runEngineTests({ create: () => atRest(memoryEngine(), { key: KEY }), root: vroot });
  });
  describe('the contract over the engine in IndexedDB', () => {
    const fresh = () => atRest(idbEngine({ indexedDB: new IDBFactory(), IDBKeyRange, channel: null }), { key: KEY });
    runEngineTests({ create: fresh, root: vroot });
  });

  it('should report the engine’s names and capabilities, without indexes, and wrap the files engine at its backend', () => {
    const inner = memoryEngine();
    const engine = atRest(inner, { key: KEY });
    assert.strictEqual(engine.name, 'at-rest:memory');
    assert.strictEqual(engine.capabilities.atomicBatch, inner.capabilities.atomicBatch);
    assert.strictEqual(engine.capabilities.exclusiveCreate, true);
    assert.strictEqual(engine.capabilities.indexes, false);
    assert.strictEqual(inner.capabilities.uniques, true);
    assert.strictEqual(engine.capabilities.uniques, false, 'a value reserved would lie in the clear');
    assert.throws(() => atRest(filesEngine(memory()), { key: KEY }), {
      name: 'ArgumentError',
      message: /filesEngine\(atRest/,
    });
    assert.throws(() => atRest(inner), { name: 'ArgumentError', message: /key|password/ });
  });

  it('should let a database over atRest(engine) read nothing from the plain engine and the plain engine nothing of it: every value is enc1', async () => {
    const inner = memoryEngine();
    const options = { path: 'vault', logger: false, defer: 0, lock: false };
    const db = await createDatabase({ ...options, engine: atRest(inner, { key: KEY }) });
    const id = await db.insert({ title: 'Secret', $type: 'Note' });
    await db.push(id, 'body', 's'.repeat(3000));
    await db.tag('v1');
    await db.update(id, { title: 'Still secret' });
    await db.flush();
    assert.strictEqual(await db.validate(), true, 'the chain lives in sealed kv values');
    await db.close();
    // Inside: ciphertext everywhere, the keys in the clear.
    const plain = await inner.open('vault');
    const sealed = (text) => typeof text === 'string' && text.startsWith(PREFIX) && !text.includes('ecret');
    assert.ok(sealed(await plain.kv.get('', 'node.json')), 'node.json');
    assert.ok(sealed(await plain.kv.get('index', 'catalog.json')), 'the catalog');
    // The record: one member, its text sealed — what the plain engine reads is the ciphertext and its own `_id`.
    const held = await plain.records.get(id);
    assert.deepStrictEqual(Object.keys(held).sort(), ['_id', 'sealed'], 'nothing of the record but its sealed text');
    assert.ok(sealed(held.sealed), 'the record');
    assert.ok(Number.isSafeInteger(held._id), 'the _id the medium’s own, in the clear');
    assert.ok(sealed(JSON.parse(await plain.records.raw(id)).sealed));
    assert.deepStrictEqual(await plain.records.sids(), [id], 'the sid in the clear');
    assert.ok(sealed(await plain.copies.get('v1', id)), 'the tag’s copy');
    const loaded = await plain.log.load();
    assert.ok(loaded.entries.length > 0);
    for (const entry of loaded.entries) {
      assert.strictEqual(typeof entry.seq, 'number', 'the seq in the clear');
      assert.ok(sealed(entry.e), 'the entry sealed');
      assert.strictEqual(entry.op, undefined);
    }
    assert.strictEqual(typeof loaded.index.floor, 'number', 'the floor in the clear');
    assert.ok(sealed(loaded.index.e), 'the index sealed');
    for (const key of await plain.kv.list('blockchain')) {
      assert.ok(sealed(await plain.kv.get('blockchain', key)), key);
    }
    // The key reads it all back, through another wrapper over the same engine.
    const again = await createDatabase({ ...options, engine: atRest(inner, { key: KEY }) });
    assert.strictEqual(again.nodeId, db.nodeId);
    assert.strictEqual((await again.get(id)).title, 'Still secret');
    assert.strictEqual((await again.get(id)).body.length, 3000);
    assert.deepStrictEqual((await again.at('v1').get(id)).title, 'Secret');
    assert.strictEqual(await again.validate(), true);
    assert.deepStrictEqual(await again.list(), [id], 'the catalog, rebuilt from sealed records');
    await again.purge(id);
    await again.close();
    // Another key opens nothing; the plain engine opens nothing of it either.
    await assert.rejects(() => createDatabase({ ...options, engine: atRest(inner, { key: OTHER }) }), {
      code: 'ALX_ERR_DECRYPT_FAILED',
      reason: 'key',
    });
    // The plain engine opens nothing of it: the first file it reads (the keys, node.json) is no file of its own.
    await assert.rejects(() => createDatabase({ ...options, engine: inner }));
    // And a plain database is refused by the wrapper as not encrypted.
    const open = await createDatabase({ ...options, path: 'open', engine: inner });
    await open.insert({ a: 1 });
    await open.close();
    await assert.rejects(() => createDatabase({ ...options, path: 'open', engine: atRest(inner, { key: KEY }) }), {
      code: 'ALX_ERR_DECRYPT_FAILED',
      reason: 'plain',
    });
  });

  it('should keep a blob at rest as sealed bytes bound to its place: no base64, the size the format’s, the digest still a name', async () => {
    const inner = memoryEngine();
    const sealed = await atRest(inner, { key: KEY }).open('/blobs', { logger: null });
    const plain = await inner.open('/blobs');
    const digest = 'a'.repeat(64);
    const bytes = new Uint8Array(1000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i & 255;
    await sealed.blobs.put(digest, bytes);
    const raw = await plain.blobs.get(digest);
    assert.strictEqual(raw.length, 1000 + 16 + 60, 'a segment and its tag, the blob’s key sealed — nothing of base64');
    assert.notStrictEqual(new TextDecoder().decode(raw.subarray(0, 5)), PREFIX);
    let high = 0;
    for (let i = 0; i < raw.length; i++) if (raw[i] > 127) high++;
    assert.ok(high > 0, 'bytes, not text');
    assert.deepStrictEqual([...(await sealed.blobs.get(digest))], [...bytes]);
    assert.deepStrictEqual(await sealed.blobs.list(), [digest], 'the digest a name, in the clear');
    assert.strictEqual(await sealed.blobs.has(digest), true);
    // The place binds it: the same bytes under another digest, or in another database, do not open; another key
    // opens nothing; a blob never sealed is not the key's either.
    await plain.blobs.put('b'.repeat(64), raw);
    await assert.rejects(() => sealed.blobs.get('b'.repeat(64)), { code: 'ALX_ERR_DECRYPT_FAILED', reason: 'key' });
    await (await inner.open('/elsewhere')).blobs.put(digest, raw);
    const elsewhere = await atRest(inner, { key: KEY }).open('/elsewhere', { logger: null });
    await assert.rejects(() => elsewhere.blobs.get(digest), { code: 'ALX_ERR_DECRYPT_FAILED', reason: 'key' });
    const other = await atRest(inner, { key: OTHER }).open('/blobs', { logger: null });
    await assert.rejects(() => other.blobs.get(digest), { code: 'ALX_ERR_DECRYPT_FAILED', reason: 'key' });
    await plain.blobs.put('c'.repeat(64), new Uint8Array([1, 2, 3]));
    await assert.rejects(() => sealed.blobs.get('c'.repeat(64)), { code: 'ALX_ERR_DECRYPT_FAILED', reason: 'key' });
    await plain.blobs.put('d'.repeat(64), new Uint8Array(0));
    await assert.rejects(() => sealed.blobs.get('d'.repeat(64)), { code: 'ALX_ERR_DECRYPT_FAILED', reason: 'key' });
    await sealed.blobs.remove(digest);
    assert.strictEqual(await plain.blobs.has(digest), false);
  });

  it('should not open a ciphertext moved to the same place in another database', async () => {
    const inner = memoryEngine();
    const engine = atRest(inner, { key: KEY });
    const base = { engine, logger: false, defer: 0, lock: false };
    const a = await createDatabase({ ...base, path: 'tenant-a' });
    const id = await a.insert({ owner: 'a', balance: 100 });
    await a.close();
    const b = await createDatabase({ ...base, path: 'tenant-b' });
    await b.insert({ owner: 'b' });
    await b.close();
    // The record's ciphertext of tenant-a over the same sid in tenant-b: bound to its database, it does not open there.
    const rawA = await inner.open('tenant-a');
    const rawB = await inner.open('tenant-b');
    await rawB.write({ records: [{ sid: id, text: await rawA.records.raw(id) }] });
    const wrappedB = await engine.open('tenant-b');
    await assert.rejects(wrappedB.records.get(id), { code: 'ALX_ERR_DECRYPT_FAILED' });
    const wrappedA = await engine.open('tenant-a');
    assert.deepStrictEqual((await wrappedA.records.get(id)).data, { owner: 'a', balance: 100 });
    await wrappedA.close();
    await wrappedB.close();
    await rawA.close();
    await rawB.close();
  });

  it('should rewrite the sealed entries on a scrub and replay the unsealed tail on a reopen', async () => {
    const inner = memoryEngine();
    const engine = atRest(inner, { key: KEY });
    const options = {
      path: 'log',
      engine,
      logger: false,
      defer: 0,
      lock: false,
      sync: { log: { rollAfter: 2 }, retention: { ops: 6 } },
    };
    const db = await createDatabase(options);
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await db.insert({ n: i, secret: `s${i}` }));
    await db.flush();
    assert.ok(db.stats().log.floor > 1, 'compacted');
    await db.purge(ids[11]);
    const { floor, next, length } = db.stats().log;
    await db.close();
    const plain = await inner.open('log');
    for (const entry of (await plain.log.load()).entries) {
      assert.ok(typeof entry.e === 'string' && entry.e.startsWith('enc1:'), 'the medium holds ciphertext');
    }
    // The copies the wrapper sealed were swapped at the scrub: decrypted, the purged payload is gone.
    const opened = await engine.open('log');
    const text = JSON.stringify((await opened.log.load()).entries);
    assert.ok(text.includes('"s10"') && !text.includes('"s11"'), 'the purged payload is gone once decrypted');
    await opened.close();
    const again = await createDatabase(options);
    const reopened = again.stats().log;
    assert.deepStrictEqual([reopened.floor, reopened.next, reopened.length], [floor, next, length]);
    assert.deepStrictEqual(await again.get(ids[10]), { n: 10, secret: 's10' });
    assert.strictEqual(await again.get(ids[11]), null);
    await again.close();
  });

  it('should hand a record’s _id through both ways, the medium’s own and never sealed', async () => {
    const inner = memoryEngine();
    const db = await atRest(inner, { key: KEY }).open('/ids');
    const raw = await inner.open('/ids');
    const written = await db.write({ records: [{ sid: 'a', stored: stored({ n: 1 }) }] });
    const id = written.assigned.get('a');
    assert.strictEqual((await raw.records.get('a'))._id, id, 'what the medium assigned is the answer');
    assert.strictEqual((await db.records.get('a'))._id, id);
    assert.strictEqual((await db.records.getMany(['a'])).get('a')._id, id);
    assert.deepStrictEqual(JSON.parse(await db.records.raw('a')), stored({ n: 1 }), 'raw() the text, no _id in it');
    // A row's _id is handed on as it came; an update keeps the medium's.
    const again = await db.write({ records: [{ sid: 'a', stored: stored({ n: 2 }), _id: id }] });
    assert.strictEqual(again.assigned.size, 0);
    assert.strictEqual((await db.records.get('a'))._id, id);
    assert.deepStrictEqual((await db.records.get('a')).data, { n: 2 });
    // A plain record in the medium, under the wrapper: the cipher refuses it as it refuses any text it did not seal.
    await raw.write({ records: [{ sid: 'p', stored: stored({ secret: 'plain' }) }] });
    await assert.rejects(() => db.records.get('p'), { code: 'ALX_ERR_DECRYPT_FAILED' });
  });

  it('should land nothing of a write set that the engine refuses, sealed or not', async () => {
    const inner = memoryEngine();
    const engine = atRest(inner, { key: KEY });
    const db = await engine.open('/p');
    const stop = { records: [{ sid: 'a', stored: stored({ n: 1 }) }], kv: { put: [['', 'x', 'y', undefined]] } };
    await db.write(stop);
    assert.deepStrictEqual((await db.records.get('a')).data, { n: 1 });
    assert.strictEqual(await db.kv.get('', 'x'), 'y');
    const raw = await inner.open('/p');
    assert.ok((await raw.kv.get('', 'x')).startsWith(PREFIX));
  });

  it('should keep no reservation of a unique key: no store, and a set that carries one refused, nothing of it landed', async () => {
    const inner = memoryEngine();
    const db = await atRest(inner, { key: KEY }).open('/u');
    assert.strictEqual(db.uniques, undefined);
    await assert.rejects(
      () =>
        db.write({
          records: [{ sid: 'a', stored: stored({ email: 'a@x' }) }],
          uniques: { put: [['Task', 'email', '"a@x"', 'a']] },
        }),
      { name: 'ArgumentError', message: /unique/ },
    );
    const raw = await inner.open('/u');
    assert.strictEqual(await raw.records.get('a'), null);
    assert.strictEqual(await raw.uniques.get('Task', 'email', '"a@x"'), null);
  });
});
