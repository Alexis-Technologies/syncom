'use strict';

// Encryption as blocks: the sealing of records needs `@alexify/syncom/encryption`
// registered (ALX_ERR_PLUGIN_MISSING otherwise), and `atRest()` wraps a backend so
// that every file a storage writes through it is ciphertext under one key.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../index.js');
const { encryption, atRest } = require('../src/encryption/encryption.js');
const { runFsiTests } = require('./suites/fsi.js');
const { memory } = require('../src/memory/memory.js');

const KEY = Uint8Array.from({ length: 32 }, (_, i) => i * 7 + 1);
const OTHER = new Uint8Array(32).fill(9);

describe('encryption as blocks', () => {
  it('should open a sealed envelope only with a 12-byte IV and a 16-byte tag, as Web Crypto does', async () => {
    const { generateKeys, encrypt, decrypt } = require('../src/encryption/rsa.js');
    const { publicKey, privateKey } = await generateKeys();
    const sealed = encrypt({ secret: 'x' }, publicKey);
    assert.deepStrictEqual(decrypt(sealed, privateKey), { secret: 'x' });
    const envelope = JSON.parse(sealed);
    const shortTag = { ...envelope, tag: Buffer.from(envelope.tag, 'base64').subarray(0, 4).toString('base64') };
    assert.throws(() => decrypt(JSON.stringify(shortTag), privateKey), { code: 'ALX_ERR_BAD_ENVELOPE' });
    const longIv = { ...envelope, iv: Buffer.alloc(16).toString('base64') };
    assert.throws(() => decrypt(JSON.stringify(longIv), privateKey), { code: 'ALX_ERR_BAD_ENVELOPE' });
  });

  it('should refuse an encrypted write without the plugin with PLUGIN_MISSING, at open() and per call', async (t2) => {
    const fsi = memory();
    await assert.rejects(() => core.createDatabase({ path: 'asked', fsi, logger: false, encrypted: true }), {
      name: 'DataError',
      code: 'ALX_ERR_PLUGIN_MISSING',
      message:
        "createDatabase({ encrypted: true }) needs the encryption plugin: createDatabase({ plugins: [encryption] }) from '@alexify/syncom/encryption'",
    });
    const plain = await core.createDatabase({ path: 'plain', fsi, logger: false });
    t2.after(() => plain.close().catch(() => {}));
    await assert.rejects(() => plain.insert({ a: 1 }, { encrypted: true }), {
      name: 'DataError',
      code: 'ALX_ERR_PLUGIN_MISSING',
    });
    assert.deepStrictEqual(await plain.list(), []);
    assert.strictEqual(await fsi.exists('plain/keys', 'public.pem'), false, 'no RSA pair without the plugin');
    // With it: sealed for this node's pair, outside the log, as before.
    const sealed = await core.createDatabase({
      path: 'sealed',
      fsi,
      logger: false,
      plugins: [encryption],
      encrypted: true,
    });
    t2.after(() => sealed.close().catch(() => {}));
    const ops = [];
    sealed.on('change', (op) => ops.push(op));
    const id = await sealed.insert({ secret: 'x' });
    const file = JSON.parse(await fsi.read('sealed/data', `${id}.json`));
    assert.strictEqual(file.encrypted, true);
    assert.ok(!JSON.stringify(file).includes('secret'));
    assert.deepStrictEqual(await sealed.get(id), { secret: 'x' });
    assert.deepStrictEqual(ops, []);
    assert.strictEqual(await fsi.exists('sealed/keys', 'public.pem'), true);
  });

  it('should make every file through the atRest wrapper enc1: ciphertext, nothing plain in the backend, and read it back with the key', async () => {
    const raw = memory();
    // A file is one ciphertext: the wrapper has no append, even over a backend that does, so the
    // log writes a sealed file per group rather than a journal of plain lines.
    assert.strictEqual(typeof raw.append, 'function');
    assert.strictEqual(atRest(raw, { key: KEY }).append, undefined);
    const storage = await core.createDatabase({ path: 's', fsi: atRest(raw, { key: KEY }), logger: false });
    const id = await storage.insert({ title: 'Secret' });
    await storage.close();
    const files = raw.dump();
    assert.ok(Object.keys(files).length >= 3, 'node.json, the log, the record');
    for (const [name, content] of Object.entries(files)) {
      assert.ok(content.startsWith('enc1:'), name);
      assert.ok(!content.includes('Secret') && !content.includes(storage.nodeId), name);
    }
    const again = await core.createDatabase({ path: 's', fsi: atRest(raw, { key: KEY }), logger: false });
    assert.deepStrictEqual(await again.get(id), { title: 'Secret' });
    assert.strictEqual(again.nodeId, storage.nodeId);
    await again.close();
    // The wrong key does not open the directory: its first file is refused.
    const error = await core
      .createDatabase({ path: 's', fsi: atRest(raw, { key: OTHER }), logger: false })
      .catch((e) => e);
    assert.ok(error.code === 'ALX_ERR_DECRYPT_FAILED' || error.cause?.code === 'ALX_ERR_DECRYPT_FAILED', error.message);
    // Derived from a password: the same salt gives the same key.
    const pw = { password: 'correct horse', salt: 'a salt the app keeps', iterations: 1000 };
    const derived = await core.createDatabase({ path: 'p', fsi: atRest(raw, pw), logger: false });
    const other = await derived.insert({ n: 1 });
    await derived.close();
    const reopened = await core.createDatabase({ path: 'p', fsi: atRest(raw, pw), logger: false });
    assert.deepStrictEqual(await reopened.get(other), { n: 1 });
    await reopened.close();
  });

  it('should reject the wrong key, a plain file and a torn one with DECRYPT_FAILED, each with its reason', async () => {
    const raw = memory();
    const mine = atRest(raw, { key: KEY });
    const theirs = atRest(raw, { key: OTHER });
    await mine.write('d', 'f.json', '{"a":1}');
    await mine.write('d', 'g.json', '{"a":1}');
    assert.strictEqual(await mine.read('d', 'f.json'), '{"a":1}');
    assert.notStrictEqual(await raw.read('d', 'f.json'), await raw.read('d', 'g.json'), 'a fresh iv every write');
    await assert.rejects(() => theirs.read('d', 'f.json'), {
      name: 'SyncomError',
      code: 'ALX_ERR_DECRYPT_FAILED',
      reason: 'key',
      path: 'd/f.json',
      message: 'd/f.json: cannot be decrypted (the wrong key, or a torn file)',
    });
    await raw.write('d', 'plain.json', '{}');
    await assert.rejects(() => mine.read('d', 'plain.json'), {
      code: 'ALX_ERR_DECRYPT_FAILED',
      reason: 'plain',
      message: 'd/plain.json: not encrypted',
    });
    await raw.write('d', 'torn.json', 'enc1:###');
    await assert.rejects(() => mine.read('d', 'torn.json'), { code: 'ALX_ERR_DECRYPT_FAILED', reason: 'torn' });
    await raw.write('d', 'short.json', `enc1:${btoa('abc')}`);
    await assert.rejects(() => mine.read('d', 'short.json'), { code: 'ALX_ERR_DECRYPT_FAILED', reason: 'key' });
    // exists, remove and list pass through; create seals like write.
    assert.strictEqual(await mine.exists('d', 'plain.json'), true);
    await mine.remove('d', 'plain.json');
    assert.strictEqual(await raw.exists('d', 'plain.json'), false);
    assert.deepStrictEqual((await mine.list('d')).sort(), ['f.json', 'g.json', 'short.json', 'torn.json']);
    await mine.create('d', 'made.json', '1');
    assert.ok((await raw.read('d', 'made.json')).startsWith('enc1:'));
    assert.strictEqual(await mine.read('d', 'made.json'), '1');
    await assert.rejects(() => mine.create('d', 'made.json', '2'), { code: 'EEXIST' });
  });

  it('should bind a ciphertext to its file name, so one copied over another does not decrypt', async () => {
    const raw = memory();
    const mine = atRest(raw, { key: KEY });
    await mine.write('data', 'alice.json', '{"balance":10}');
    await mine.write('data', 'bob.json', '{"balance":99}');
    await raw.write('data', 'alice.json', await raw.read('data', 'bob.json'));
    await assert.rejects(() => mine.read('data', 'alice.json'), { code: 'ALX_ERR_DECRYPT_FAILED', reason: 'key' });
    assert.strictEqual(await mine.read('data', 'bob.json'), '{"balance":99}');
    // The directory is not bound: a store moved elsewhere opens.
    await raw.write('elsewhere', 'bob.json', await raw.read('data', 'bob.json'));
    assert.strictEqual(await mine.read('elsewhere', 'bob.json'), '{"balance":99}');
    // A ciphertext bound to no name is not this wrapper's.
    const subtle = globalThis.crypto.subtle;
    const key = await subtle.importKey('raw', KEY, 'AES-GCM', false, ['encrypt']);
    const iv = new Uint8Array(12);
    const body = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode('old')));
    const bytes = new Uint8Array(12 + body.length);
    bytes.set(body, 12);
    await raw.write('data', 'old.json', `enc1:${Buffer.from(bytes).toString('base64')}`);
    await assert.rejects(() => mine.read('data', 'old.json'), { code: 'ALX_ERR_DECRYPT_FAILED', reason: 'key' });
  });

  it('should check the options when the wrapper is made', () => {
    const raw = memory();
    assert.throws(() => atRest({}, { key: KEY }), { message: 'atRest(): adapter has no read()' });
    assert.throws(() => atRest(raw), {
      name: 'ArgumentError',
      message: 'atRest(): give a key (32 bytes) or a password with a salt',
    });
    assert.throws(() => atRest(raw, null), { name: 'ArgumentError', message: 'atRest() takes an options object' });
    assert.throws(() => atRest(raw, { key: new Uint8Array(16) }), { message: /32 bytes/ });
    assert.throws(() => atRest(raw, { key: 'secret' }), { message: /32 bytes/ });
    assert.throws(() => atRest(raw, { password: '' }), { message: /a key \(32 bytes\) or a password/ });
    assert.throws(() => atRest(raw, { password: 'pw' }), { message: /salt of 8 characters or more/ });
    assert.throws(() => atRest(raw, { password: 'pw', salt: 'short' }), { message: /salt of 8 characters or more/ });
    assert.throws(() => atRest(raw, { password: 'pw', salt: 'long enough', iterations: 10 }), {
      message: /1000 or more/,
    });
    assert.doesNotThrow(() => atRest(raw, { key: KEY }));
  });

  // The backend contract holds through the wrapper.
  let n = 0;
  runFsiTests(atRest(memory(), { key: KEY }), {
    getRoot: async () => `enc-${n++}`,
    joinPath: (root, ...parts) => [root, ...parts].join('/'),
  });
});
