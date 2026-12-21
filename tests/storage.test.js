'use strict';

// Files land at once here (`defer: 0`): what these tests read of the disk is the engine's, not the window's — the window has tests of its own (storage.defer, storage.group).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { directoryExists } = require('../src/utils.js');
const syncom = require('../src/all/all.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const mockSchema = {
  entities: {
    Post: { fields: { title: 'string', content: 'string', author: 'Author' } },
    Author: { fields: { name: 'string', email: 'string' } },
    Comment: { fields: { text: 'string', post: 'Post', author: 'Author' } },
  },
};

describe('Storage module', () => {
  it('should construct and initialize a Storage', async () => {
    const tempDir = await createTemp();
    try {
      const storage = await syncom.createDatabase({ defer: 0, path: tempDir });

      assert.ok(storage instanceof syncom.Database);
      assert.strictEqual(await directoryExists(tempDir), true);
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should round-trip data through Storage saveData and loadData without encryption', async () => {
    const tempDir = await createTemp();
    try {
      const storage = await syncom.createDatabase({ defer: 0, path: tempDir });

      const testData = { message: 'Hello, Storage!', number: 123 };
      await storage.saveData('test-1', testData);

      const loadedData = await storage.loadData('test-1');
      assert.deepStrictEqual(loadedData, testData);
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should round-trip data through Storage saveData and loadData with encryption', async () => {
    const tempDir = await createTemp();
    try {
      const storage = await syncom.createDatabase({ defer: 0, path: tempDir });

      const testData = { secret: 'encrypted data', value: 456 };
      await storage.saveData('test-2', testData, { encrypted: true });

      const loadedData = await storage.loadData('test-2');
      assert.deepStrictEqual(loadedData, testData);
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should return null from Storage loadData for non-existent data', async () => {
    const tempDir = await createTemp();
    try {
      const storage = await syncom.createDatabase({ defer: 0, path: tempDir });

      const result = await storage.loadData('nonexistent');
      assert.strictEqual(result, null);
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should check a record and the chain with the Storage validate method', async () => {
    const tempDir = await createTemp();
    try {
      const storage = await syncom.createDatabase({ defer: 0, path: tempDir });

      const testData = { message: 'Test validation' };
      await storage.saveData('test-3', testData);

      const filePath = path.join(tempDir, 'data', 'test-3.json');
      const raw = await fs.readFile(filePath, { encoding: 'utf8' });
      const entry = JSON.parse(raw);

      const isValid = await storage.validate('test-3', entry.data, entry.block);
      assert.strictEqual(isValid, true);

      const isInvalid = await storage.validate('test-3', { modified: 'data' }, entry.block);
      assert.strictEqual(isInvalid, false);

      const chainOk = await storage.validate({ last: 2 });
      assert.strictEqual(await storage.validate(), true);
      assert.strictEqual(await storage.validate({}), true);
      assert.strictEqual(chainOk, true);
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should throw from Storage loadData if tampered', async () => {
    const tempDir = await createTemp();
    try {
      const storage = await syncom.createDatabase({ defer: 0, path: tempDir });
      await storage.saveData('tampered', { ok: true });

      const filePath = path.join(tempDir, 'data', 'tampered.json');
      const entry = JSON.parse(await fs.readFile(filePath, 'utf8'));
      entry.data = { ok: false };
      await fs.writeFile(filePath, JSON.stringify(entry), 'utf8');
      await storage.close();

      // Quiet: the reopen's log replay notices the damage and warns.
      const storage2 = await syncom.createDatabase({ defer: 0, path: tempDir, logger: false });
      await assert.rejects(() => storage2.loadData('tampered'), /invalid/);
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should insert, set and swap in Storage, and report update errors', async () => {
    const tempDir = await createTemp();
    try {
      const storage = await syncom.createDatabase({ defer: 0, path: tempDir });

      const id = await storage.insert({ n: 1 });
      assert.strictEqual(typeof id, 'string');
      assert.deepStrictEqual(await storage.get(id), { n: 1 });

      await storage.set(id, { n: 2, v: 0 });
      assert.deepStrictEqual(await storage.get(id), { n: 2, v: 0 });

      const swapped = await storage.swap(id, { v: 1 }, { n: 2 });
      assert.strictEqual(swapped, true);
      assert.deepStrictEqual(await storage.get(id), { n: 2, v: 1 });

      const notSwapped = await storage.swap(id, { v: 9 }, { n: 999 });
      assert.strictEqual(notSwapped, false);

      await assert.rejects(() => storage.update('missing-id', { x: 1 }), {
        code: 'ALX_ERR_NOT_FOUND',
        message: /not found/,
      });
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should create collections for a Storage with schema', async () => {
    const tempDir = await createTemp();
    try {
      const options = { path: tempDir, schema: mockSchema };
      const storage = await syncom.createDatabase(options);

      assert.strictEqual(storage.schema, mockSchema);
      assert.ok(storage.Post instanceof syncom.Database.Collection);
      assert.ok(storage.Author instanceof syncom.Database.Collection);
      assert.ok(storage.Comment instanceof syncom.Database.Collection);
      assert.strictEqual(storage.Post.name, 'Post');
      assert.strictEqual(storage.Author.name, 'Author');
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should create collections for a Storage with Map-based schema entities', async () => {
    const tempDir = await createTemp();
    try {
      const mapSchema = {
        entities: new Map([
          ['User', { fields: { name: 'string', email: 'string' } }],
          ['Article', { fields: { title: 'string', body: 'string' } }],
        ]),
      };
      const options = { path: tempDir, schema: mapSchema };
      const storage = await syncom.createDatabase(options);

      assert.ok(storage.User instanceof syncom.Database.Collection);
      assert.ok(storage.Article instanceof syncom.Database.Collection);
      assert.strictEqual(storage.User.name, 'User');
      assert.strictEqual(storage.Article.name, 'Article');

      const userData = { name: 'Test', email: 'a@b.com' };
      const user = await storage.User.insert(userData);
      assert.ok(user.sid);
      assert.strictEqual(user.name, 'Test');
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should have no collections for a Storage without schema', async () => {
    const tempDir = await createTemp();
    try {
      const storage = await syncom.createDatabase({ defer: 0, path: tempDir });

      assert.strictEqual(storage.schema, null);
      assert.strictEqual(storage.Post, undefined);
      assert.strictEqual(storage.Author, undefined);
    } finally {
      await cleanupTemp(tempDir);
    }
  });
});

describe('Collection module', () => {
  it('should return a Record from Collection insert', async () => {
    const tempDir = await createTemp();
    try {
      const options = { path: tempDir, schema: mockSchema };
      const storage = await syncom.createDatabase(options);

      const authorData = { name: 'John', email: 'john@example.com' };
      const authorRecord = await storage.Author.insert(authorData);

      assert.ok(authorRecord instanceof syncom.Database.Document);
      assert.ok(authorRecord.sid);
      assert.strictEqual(authorRecord.name, 'John');
      assert.strictEqual(authorRecord.email, 'john@example.com');
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should add $type to data on Collection insert', async () => {
    const tempDir = await createTemp();
    try {
      const options = { path: tempDir, schema: mockSchema };
      const storage = await syncom.createDatabase(options);

      const postData = { title: 'Hello', content: 'World' };
      const postRecord = await storage.Post.insert(postData);

      const rawData = await storage.get(postRecord.sid);
      assert.strictEqual(rawData.$type, 'Post');
      assert.strictEqual(rawData.title, 'Hello');
      assert.strictEqual(rawData.content, 'World');
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should retrieve data with Collection get', async () => {
    const tempDir = await createTemp();
    try {
      const options = { path: tempDir, schema: mockSchema };
      const storage = await syncom.createDatabase(options);

      const authorRecord = await storage.Author.insert({
        name: 'Jane',
        email: 'jane@example.com',
      });

      const data = await storage.Author.get(authorRecord.sid);
      assert.strictEqual(data.name, 'Jane');
      assert.strictEqual(data.email, 'jane@example.com');
      assert.strictEqual(data.$type, 'Author');
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should modify data with Collection update', async () => {
    const tempDir = await createTemp();
    try {
      const options = { path: tempDir, schema: mockSchema };
      const storage = await syncom.createDatabase(options);

      const postRecord = await storage.Post.insert({
        title: 'Original',
        content: 'Content',
      });

      await storage.Post.update(postRecord.sid, { title: 'Updated' });

      const data = await storage.Post.get(postRecord.sid);
      assert.strictEqual(data.title, 'Updated');
      assert.strictEqual(data.content, 'Content');
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should remove data with Collection delete', async () => {
    const tempDir = await createTemp();
    try {
      const options = { path: tempDir, schema: mockSchema };
      const storage = await syncom.createDatabase(options);

      const commentRecord = await storage.Comment.insert({
        text: 'Nice post!',
      });
      const id = commentRecord.sid;

      const existsBefore = await storage.has(id);
      assert.strictEqual(existsBefore, true);

      await storage.Comment.delete(id);

      const existsAfter = await storage.has(id);
      assert.strictEqual(existsAfter, false);
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should return a Record instance from Collection record', async () => {
    const tempDir = await createTemp();
    try {
      const options = { path: tempDir, schema: mockSchema };
      const storage = await syncom.createDatabase(options);

      const authorRecord = await storage.Author.insert({
        name: 'Bob',
        email: 'bob@example.com',
      });
      const id = authorRecord.sid;

      const record = await storage.Author.document(id);
      assert.ok(record instanceof syncom.Database.Document);
      assert.strictEqual(record.sid, id);
      assert.strictEqual(record.name, 'Bob');
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should keep multiple collections working independently', async () => {
    const tempDir = await createTemp();
    try {
      const options = { path: tempDir, schema: mockSchema };
      const storage = await syncom.createDatabase(options);

      const author = await storage.Author.insert({
        name: 'Alice',
        email: 'alice@example.com',
      });

      const post = await storage.Post.insert({
        title: 'My Post',
        content: 'Post content',
        author: author.sid,
      });

      const comment = await storage.Comment.insert({
        text: 'Great post!',
        post: post.sid,
        author: author.sid,
      });

      const authorData = await storage.Author.get(author.sid);
      const postData = await storage.Post.get(post.sid);
      const commentData = await storage.Comment.get(comment.sid);

      assert.strictEqual(authorData.$type, 'Author');
      assert.strictEqual(postData.$type, 'Post');
      assert.strictEqual(commentData.$type, 'Comment');
      assert.strictEqual(postData.author, author.sid);
      assert.strictEqual(commentData.post, post.sid);
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should persist mutations on Record save', async () => {
    const tempDir = await createTemp();
    try {
      const options = { path: tempDir, schema: mockSchema };
      const storage = await syncom.createDatabase(options);

      const post = await storage.Post.insert({
        title: 'Draft',
        content: 'Body',
      });
      post.title = 'Published';
      await post.save();

      const loaded = await storage.Post.get(post.sid);
      assert.strictEqual(loaded.title, 'Published');
    } finally {
      await cleanupTemp(tempDir);
    }
  });
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('Storage id generation', () => {
  it('should return unique UUIDs from Database.generateId', () => {
    const id = syncom.Database.generateSid();
    assert.match(id, UUID);
    assert.notStrictEqual(id, syncom.Database.generateSid());
  });

  it('should use a custom getSid once per insert', async () => {
    const tempDir = await createTemp();
    try {
      let calls = 0;
      const getSid = () => `custom-${++calls}`;
      const storage = await syncom.createDatabase({ defer: 0, path: tempDir, getSid });

      assert.strictEqual(await storage.insert({ a: 1 }), 'custom-1');
      assert.strictEqual(await storage.insert({ a: 2 }), 'custom-2');
      assert.strictEqual(calls, 2);
      assert.deepStrictEqual(await storage.get('custom-1'), { a: 1 });
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should take a custom getSid that is async', async () => {
    const tempDir = await createTemp();
    try {
      const getSid = async () => 'async-id';
      const storage = await syncom.createDatabase({ defer: 0, path: tempDir, getSid });

      const id = await storage.insert({ a: 1 });
      assert.strictEqual(id, 'async-id');
      assert.deepStrictEqual(await storage.get(id), { a: 1 });
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should reach Collection insert with a custom getSid', async () => {
    const tempDir = await createTemp();
    try {
      let calls = 0;
      const getSid = () => `rec_${++calls}`;
      const options = { path: tempDir, schema: mockSchema, getSid };
      const storage = await syncom.createDatabase(options);

      const author = await storage.Author.insert({ name: 'John' });
      assert.strictEqual(author.sid, 'rec_1');

      const data = await storage.get(author.sid);
      assert.strictEqual(data.$type, 'Author');
      assert.strictEqual(data.name, 'John');
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should refuse a non-function getSid at open', async () => {
    const tempDir = await createTemp();
    try {
      await assert.rejects(async () => syncom.createDatabase({ defer: 0, path: tempDir, getSid: 'nope' }), {
        name: 'ArgumentError',
        message: 'createDatabase({ getSid }): getSid must be a function',
      });
      const storage = await syncom.createDatabase({ defer: 0, path: tempDir });
      assert.match(await storage.insert({ a: 1 }), UUID);
    } finally {
      await cleanupTemp(tempDir);
    }
  });

  it('should keep non-UUID ids through the whole record lifecycle', async () => {
    const tempDir = await createTemp();
    try {
      let calls = 0;
      const getSid = () => `01ARZ3NDEKTSV4RRFFQ69G5FA${calls++}`;
      const storage = await syncom.createDatabase({ defer: 0, path: tempDir, getSid });

      const id = await storage.insert({ title: 'Draft', hits: 0 });
      assert.deepStrictEqual(await storage.get(id), { title: 'Draft', hits: 0 });
      assert.strictEqual(await storage.has(id), true);

      await storage.update(id, { hits: 1 });
      assert.strictEqual(await storage.swap(id, { hits: 2 }, { hits: 1 }), true);

      const record = await storage.document(id);
      assert.strictEqual(record.sid, id);
      assert.strictEqual(await storage.validate(), true);

      await storage.delete(id);
      assert.strictEqual(await storage.has(id), false);
    } finally {
      await cleanupTemp(tempDir);
    }
  });
});

describe('Storage: records, integrity and options', () => {
  it('should never let a Record field named like a method shadow it', async (t) => {
    const tempDir = await createTemp();
    t.after(() => cleanupTemp(tempDir));
    const warnings = [];
    const logger = { warn: (entry) => warnings.push(entry), debug() {}, info() {}, error() {} };
    const storage = await syncom.createDatabase({ defer: 0, path: tempDir, logger });
    t.after(() => storage.close());
    const id = await storage.insert({ save: 'no', delete: 1, data: 'd', on: 'x', title: 'ok' });
    const record = await storage.document(id);
    assert.strictEqual(typeof record.save, 'function');
    assert.strictEqual(typeof record.delete, 'function');
    assert.strictEqual(typeof record.on, 'function');
    assert.strictEqual(record.title, 'ok');
    assert.deepStrictEqual(await record.data(), { save: 'no', delete: 1, data: 'd', on: 'x', title: 'ok' });
    record.title = 'changed';
    await record.save();
    assert.deepStrictEqual(await storage.get(id), { save: 'no', delete: 1, data: 'd', on: 'x', title: 'changed' });
    const shadowed = warnings.filter((entry) => entry.event === 'record.shadowed').map((entry) => entry.key);
    assert.deepStrictEqual(shadowed.sort(), ['data', 'delete', 'on', 'save'], 'reported once per field');
  });

  it('should check in validate(id, data, block) that the block is the one it is filed under', async (t) => {
    const tempDir = await createTemp();
    t.after(() => cleanupTemp(tempDir));
    const storage = await syncom.createDatabase({ defer: 0, path: tempDir, logger: false });
    t.after(() => storage.close());
    const id = await storage.insert({ n: 1 });
    const stored = JSON.parse(await storage.fsi.read(`${tempDir}/data`, `${id}.json`));
    assert.strictEqual(await storage.validate(id, stored.data, stored.block), true);
    // A block file planted under another name, with the right hash inside it.
    const block = JSON.parse(await storage.fsi.read(`${tempDir}/blockchain`, `${stored.block}.json`));
    const planted = 'f'.repeat(64);
    await storage.fsi.write(`${tempDir}/blockchain`, `${planted}.json`, JSON.stringify(block));
    assert.strictEqual(await storage.validate(id, stored.data, planted), false);
  });

  it('should write the private key owner-only where the backend has permissions', async (t) => {
    const fsp = require('node:fs/promises');
    const nodePath = require('node:path');
    const tempDir = await createTemp();
    t.after(() => cleanupTemp(tempDir));
    const storage = await syncom.createDatabase({ defer: 0, path: tempDir, logger: false });
    await storage.close();
    const { mode } = await fsp.stat(nodePath.join(tempDir, 'keys', 'private.pem'));
    if (process.platform !== 'win32') assert.strictEqual(mode & 0o777, 0o600);
    const open = await fsp.stat(nodePath.join(tempDir, 'keys', 'public.pem'));
    assert.notStrictEqual(open.mode & 0o777, 0o600, 'the public half keeps the default');
  });

  it('should copy what crosses the boundary', async (t) => {
    const tempDir = await createTemp();
    t.after(() => cleanupTemp(tempDir));
    const storage = await syncom.createDatabase({ defer: 0, path: tempDir, logger: false });
    t.after(() => storage.close());
    const input = { title: 'a', tags: ['x'], nested: { n: 1 } };
    const id = await storage.insert(input);
    input.tags.push('y');
    input.nested.n = 2;
    input.title = 'b';
    assert.deepStrictEqual(await storage.get(id), { title: 'a', tags: ['x'], nested: { n: 1 } }, 'set() took a copy');
    const out = await storage.get(id);
    out.tags.push('z');
    out.nested.n = 3;
    assert.deepStrictEqual(await storage.get(id), { title: 'a', tags: ['x'], nested: { n: 1 } }, 'get() handed a copy');
    assert.deepStrictEqual(storage.log.since(undefined)[0].op.data, { title: 'a', tags: ['x'], nested: { n: 1 } });
    const delta = { nested: { n: 5 } };
    await storage.update(id, delta);
    delta.nested.n = 6;
    assert.deepStrictEqual((await storage.get(id)).nested, { n: 5 });
    // A cursor's rows are copies too; the cache is the raw object.
    const typed = await syncom.createDatabase({
      defer: 0,
      path: `${tempDir}-typed`,
      logger: false,
      schema: { entities: { Post: {} } },
    });
    t.after(() => typed.close());
    t.after(() => cleanupTemp(`${tempDir}-typed`));
    const post = await typed.Post.insert({ tags: ['a'] });
    const [row] = await typed.Post.select({}).fetch();
    row.tags.push('b');
    assert.deepStrictEqual((await typed.get(post.sid)).tags, ['a']);
    assert.deepStrictEqual(typed.getCachedData(post.sid).tags, ['a']);
  });

  it('should compare a swap inside the queue: two swaps on one expectation cannot both pass', async (t) => {
    const tempDir = await createTemp();
    t.after(() => cleanupTemp(tempDir));
    const storage = await syncom.createDatabase({ defer: 0, path: tempDir, logger: false });
    t.after(() => storage.close());
    const id = await storage.insert({ hits: 1 });
    const results = await Promise.all([
      storage.swap(id, { hits: 2, by: 'a' }, { hits: 1 }),
      storage.swap(id, { hits: 2, by: 'b' }, { hits: 1 }),
      storage.swap(id, { hits: 2, by: 'c' }, { hits: 1 }),
    ]);
    assert.deepStrictEqual(results.filter(Boolean).length, 1, 'exactly one won');
    const winner = results.indexOf(true);
    assert.deepStrictEqual(await storage.get(id), { hits: 2, by: 'abc'[winner] });
    await assert.rejects(() => storage.swap('missing', { a: 1 }, { a: 0 }), {
      code: 'ALX_ERR_NOT_FOUND',
      message: /not found/,
    });
    await assert.rejects(() => storage.swap(id, 'x', { a: 0 }), INVALID_ARGUMENT);
    await assert.rejects(() => storage.swap(id, { a: 1 }, null), INVALID_ARGUMENT);
    assert.strictEqual(storage.log.length, 2, 'the losing swaps wrote nothing');
  });

  it('should keep no chain under chain: false, write less, and say so when asked to validate', async (t) => {
    const fsp = require('node:fs/promises');
    const nodePath = require('node:path');
    const tempDir = await createTemp();
    t.after(() => cleanupTemp(tempDir));
    const storage = await syncom.createDatabase({ defer: 0, path: tempDir, logger: false, chain: false });
    const id = await storage.insert({ n: 1 });
    await storage.update(id, { n: 2 });
    await storage.inc(id, 'hits', 3);
    await storage.saveData('sealed', { secret: true }, { encrypted: true });
    await storage.applyRemote([{ origin: 'peer', seq: 1, ts: Date.now(), type: 'write', sid: 'r', data: { p: 1 } }]);
    assert.deepStrictEqual(await storage.get(id), { n: 2, hits: 3 });
    assert.deepStrictEqual(await storage.get('sealed'), { secret: true });
    assert.deepStrictEqual(await storage.get('r'), { p: 1 });
    await assert.rejects(() => storage.validate(), { code: 'ALX_ERR_NO_CHAIN' });
    await assert.rejects(() => storage.validate(id, { n: 2 }, 'x'), { code: 'ALX_ERR_NO_CHAIN' });
    await assert.rejects(() => fsp.stat(nodePath.join(tempDir, 'blockchain')), /ENOENT/);
    const stored = JSON.parse(await fsp.readFile(nodePath.join(tempDir, 'data', `${id}.json`), 'utf8'));
    assert.strictEqual(stored.block, null);
    await storage.close();
    // A cold read trusts the file: there is no block to check against.
    const again = await syncom.createDatabase({ defer: 0, path: tempDir, logger: false, chain: false });
    t.after(() => again.close());
    assert.deepStrictEqual(await again.get(id), { n: 2, hits: 3 });
    assert.deepStrictEqual((await again.snapshot()).records.map((r) => r.sid).sort(), [id, 'r'].sort());
    assert.throws(
      () => syncom.createDatabase({ defer: 0, path: `${tempDir}-bad`, logger: false, chain: 'no' }),
      TypeError,
    );
    assert.throws(() => syncom.createDatabase(`${tempDir}-bad`), TypeError, 'a path alone is not options');
    assert.throws(() => syncom.createDatabase(null), INVALID_ARGUMENT);
  });

  it('should say of a step of its close that it takes long, which, and close once it is done', async (t) => {
    const tempDir = await createTemp();
    t.after(() => cleanupTemp(tempDir));
    const records = [];
    const logger = { debug() {}, info() {}, warn: (record) => records.push(record), error() {} };
    const storage = await syncom.createDatabase({ defer: 0, path: tempDir, logger });
    const { SOURCE } = require('../src/symbols.js');
    const hung = Promise.withResolvers();
    storage[SOURCE].closing(() => hung.promise);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const closing = storage.close();
    await Promise.resolve();
    t.mock.timers.tick(5000);
    t.mock.timers.reset();
    const slow = records.filter((record) => record.event === 'close.step.slow');
    assert.deepStrictEqual([slow.length, slow[0]?.step], [1, 'a block of the database']);
    hung.resolve();
    await closing;
    assert.strictEqual(storage.stats().closed, true);
  });

  it('should keep a full cache at its bound by one walk of the oldest, passing what is pinned once, the newest kept', async (t) => {
    const tempDir = await createTemp();
    t.after(() => cleanupTemp(tempDir));
    const storage = await syncom.createDatabase({ defer: 0, path: tempDir, logger: false, cache: { max: 50 } });
    t.after(() => storage.close());
    // Ten Records the application holds: their entries pinned, at the front of the walk, passed over and kept.
    const pinned = [];
    for (let i = 0; i < 10; i++) pinned.push(await storage.document(await storage.insert({ pinned: i })));
    let last = null;
    for (let i = 0; i < 2000; i++) {
      last = await storage.insert({ n: i });
      assert.ok(storage.stats().cache.size <= 50, `${storage.stats().cache.size} entries after ${i}`);
    }
    assert.notStrictEqual(storage.getCachedData(last), null, 'the newest stays');
    for (const record of pinned) assert.notStrictEqual(storage.getCachedData(record.sid), null, 'a pinned one stays');
  });

  it('should let go of the cache entry of a Record the application dropped', async (t) => {
    // gc through the flag set at run time, as tests/storage.transact.test.js does: no script of the repository
    // passes --expose-gc, and a skip on its absence ran this test in no gate from 2026-10-23 to review №12.
    require('node:v8').setFlagsFromString('--expose-gc');
    const gc = require('node:vm').runInNewContext('gc');
    const tempDir = await createTemp();
    t.after(() => cleanupTemp(tempDir));
    const storage = await syncom.createDatabase({ defer: 0, path: tempDir, logger: false, cache: { max: 2 } });
    t.after(() => storage.close());
    let dropped = await storage.document(await storage.insert({ n: 1 }));
    const droppedId = dropped.sid;
    const kept = await storage.document(await storage.insert({ n: 2 }));
    dropped = null;
    gc();
    await new Promise((resolve) => setTimeout(resolve, 20));
    gc();
    for (let i = 0; i < 5; i++) await storage.insert({ i });
    assert.strictEqual(storage.getCachedData(kept.sid)?.n, 2, 'a held Record pins its entry');
    assert.strictEqual(storage.getCachedData(droppedId), null, 'a dropped one does not');
    assert.strictEqual(storage.hasRecord(droppedId), true, 'the record itself is still there, in the catalog');
  });

  it('should hand the same live Record instance while held, and a new one after delete', async (t) => {
    const tempDir = await createTemp();
    t.after(() => cleanupTemp(tempDir));
    const storage = await syncom.createDatabase({ defer: 0, path: tempDir, logger: false });
    t.after(() => storage.close());
    const id = await storage.insert({ n: 1 });
    const a = await storage.document(id);
    const b = await storage.document(id);
    assert.strictEqual(a, b);
    await storage.delete(id);
    await storage.set(id, { n: 2 });
    const c = await storage.document(id);
    assert.notStrictEqual(a, c);
    assert.strictEqual(c.n, 2);
  });

  it('should enforce maxListeners, a hundred by default and tunable, on the storage and its sync manager', async (t) => {
    const tempDir = await createTemp();
    t.after(() => cleanupTemp(tempDir));
    const storage = await syncom.createDatabase({ defer: 0, path: tempDir, logger: false });
    t.after(() => storage.close());
    // The sync manager's own `change` listener counts against no cap: the application's hundred are its own.
    for (let i = 0; i < 100; i++) storage.on('change', () => i);
    assert.throws(() => storage.on('change', () => 101), {
      name: 'ArgumentError',
      message: /MaxListenersExceededWarning/,
    });
    const tight = await syncom.createDatabase({
      defer: 0,
      path: `${tempDir}-tight`,
      logger: false,
      lock: false,
      maxListeners: 2,
    });
    t.after(() => tight.close());
    t.after(() => cleanupTemp(`${tempDir}-tight`));
    tight.on('change', () => 1);
    tight.on('change', () => 2);
    assert.throws(() => tight.on('change', () => 3), /MaxListenersExceededWarning/);
    tight.sync.on('peer', () => 1);
    tight.sync.on('peer', () => 2);
    assert.throws(() => tight.sync.on('peer', () => 3), /MaxListenersExceededWarning/);
    assert.throws(
      () => syncom.createDatabase({ defer: 0, path: tempDir, logger: false, lock: false, maxListeners: 0 }),
      TypeError,
    );
  });

  it('should answer in a collection for its own records only', async (t) => {
    const dir = await createTemp();
    t.after(() => cleanupTemp(dir));
    const storage = await syncom.createDatabase({
      defer: 0,
      path: dir,
      logger: false,
      schema: { entities: { Todo: {}, Note: {} } },
    });
    t.after(() => storage.close().catch(() => {}));
    const note = await storage.Note.insert({ text: 'mine' });
    const bare = await storage.insert({ loose: true });
    assert.strictEqual(await storage.Todo.get(note.sid), null, 'a Note is not a Todo');
    assert.strictEqual(await storage.Todo.get(bare), null, 'nor is a record of no collection');
    assert.deepStrictEqual(await storage.Note.get(note.sid), { text: 'mine', $type: 'Note' });
    assert.strictEqual(await storage.Todo.get('absent'), null);
    for (const call of [
      () => storage.Todo.update(note.sid, { text: 'theirs' }),
      () => storage.Todo.delete(note.sid),
      () => storage.Todo.document(note.sid),
    ]) {
      await assert.rejects(call, (error) => {
        assert.ok(error instanceof syncom.SyncomError);
        assert.strictEqual(error.code, 'ALX_ERR_NOT_FOUND');
        assert.strictEqual(error.sid, note.sid);
        assert.strictEqual(error.entity, 'Todo');
        return true;
      });
    }
    assert.deepStrictEqual(await storage.get(note.sid), { text: 'mine', $type: 'Note' }, 'untouched');
    await storage.Note.update(note.sid, { text: 'edited' });
    assert.strictEqual((await storage.Note.document(note.sid)).text, 'edited');
    await storage.Note.delete(note.sid);
    assert.strictEqual(await storage.Note.get(note.sid), null);
  });

  it('should refuse at open an entity name the storage answers to', async (t) => {
    for (const name of ['get', 'set', 'close', 'log', 'sync', 'path', 'on', 'constructor', '__proto__']) {
      const dir = await createTemp();
      t.after(() => cleanupTemp(dir));
      const entities = Object.create(null);
      entities[name] = {};
      await assert.rejects(
        async () => syncom.createDatabase({ defer: 0, path: dir, logger: false, schema: { entities } }),
        (error) => error instanceof TypeError && error.message.includes(`'${name}'`),
        name,
      );
      // Refused before anything was opened: the directory is free.
      const storage = await syncom.createDatabase({ defer: 0, path: dir, logger: false });
      await storage.close();
    }
  });
});
