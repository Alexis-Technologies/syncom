'use strict';

// A database's name and the writers of a process (the rules are the header of tests/database-name.test.js), as one
// function a file calls: over the Node halves there, over the browser halves in tests/database-name.browser.test.js —
// every module here is required after the caller primed its halves.

const { describe, it } = require('node:test');

const assert = require('node:assert/strict');
const syncom = require('../../src/all/all.js');
const lean = require('../../src/database.js');
const { memory } = require('../../src/memory/memory.js');
const { filesEngine } = require('../../src/fs/fs.js');
const { memoryEngine } = require('../../src/memory/engine.js');
const { createTelemetry } = require('../../src/telemetry/telemetry.js');
const { branch } = require('../../src/branch/branch.js');
const { waitUntil } = require('../utils/mesh.js');

// `browser`: the halves under test are the browser's — the lock is a Web Lock, which is no lease and tells no beat.
const runDatabaseNameTests = ({ browser = false } = {}) => {
  const open = (options) => syncom.createDatabase({ logger: false, ...options });

  describe('the name of a database', () => {
    it('should stand for its path where it is not given, and the path for it', async () => {
      const fsi = memory();
      const byPath = await open({ path: 'board', fsi });
      assert.deepStrictEqual([byPath.path, byPath.name, byPath.stats().name], ['board', 'board', 'board']);
      await byPath.close();
      const byName = await open({ name: 'inbox', fsi });
      assert.deepStrictEqual([byName.path, byName.name], ['inbox', 'inbox']);
      await byName.close();
      const both = await open({ path: 'data/2026', name: 'archive', fsi });
      assert.deepStrictEqual([both.path, both.name], ['data/2026', 'archive']);
      await both.close();
      const bare = await lean.createDatabase({
        path: 'lean',
        name: 'the lean core',
        engine: filesEngine(fsi),
        logger: false,
      });
      assert.strictEqual(bare.name, 'the lean core');
      await bare.close();
    });

    it('should refuse a name that is no name, and a closeDuplicates that is no boolean', () => {
      for (const name of ['', 'x'.repeat(129), 'a\nb', 'tab\there', 'del\u007f', 7]) {
        assert.throws(() => open({ path: 'p', name, fsi: memory() }), { name: 'ArgumentError' }, JSON.stringify(name));
      }
      assert.throws(() => open({ path: 'p', closeDuplicates: 'yes', fsi: memory() }), {
        name: 'ArgumentError',
        message: 'createDatabase({ closeDuplicates }): closeDuplicates must be a boolean',
      });
    });

    it('should keep the name with the database: taken by an open that names none, refused for one that names another', async () => {
      const engine = memoryEngine();
      const first = await open({ path: 'p', name: 'board', engine });
      assert.deepStrictEqual(JSON.parse(await (await engine.open('p')).kv.get('', 'name.json')), { name: 'board' });
      await first.close();
      const unnamed = await open({ path: 'p', engine });
      assert.strictEqual(unnamed.name, 'board', 'the name it was first opened with');
      await unnamed.close();
      await assert.rejects(() => open({ path: 'p', name: 'other', engine }), {
        name: 'DataError',
        code: 'ALX_ERR_NAME_MISMATCH',
        details: { name: 'other', stored: 'board', path: 'p' },
      });
      const same = await open({ path: 'p', name: 'board', engine });
      const follower = await open({ path: 'p', engine, readOnly: true });
      assert.strictEqual(follower.name, 'board', "a follower reads its writer's name");
      await follower.close();
      await same.close();
      // A follower of a database that keeps no name yet writes none.
      const fresh = await open({ path: 'fresh', engine, readOnly: true }).catch(() => null);
      if (fresh !== null) await fresh.close();
      assert.strictEqual(await (await engine.open('fresh')).kv.get('', 'name.json'), null);
    });

    it('should say its name in every log record, every lease event and the messages of its errors', async () => {
      const records = [];
      const capture = (level) => (record) => records.push([level, record]);
      const logger = { debug: capture('debug'), info: capture('info'), warn: capture('warn'), error: capture('error') };
      const engine = memoryEngine();
      const db = await syncom.createDatabase({ path: 'p', name: 'board', engine, logger, lock: { staleAfter: 90 } });
      const leases = [];
      db.on('lease', (event) => leases.push(event));
      await db.insert({ n: 1 });
      // The lease's first beat is waited for, not slept for (a third of the lease on: 30 ms, or more on a busy machine).
      if (!browser) await waitUntil(() => leases.length > 0);
      assert.ok(records.length > 0);
      assert.ok(
        records.every(([, record]) => typeof record !== 'object' || record.db === 'board'),
        'every record names the database',
      );
      if (browser) assert.deepStrictEqual(leases, [], 'a Web Lock is no lease: nothing to tell');
      else assert.deepStrictEqual(leases[0], { state: 'renewed', path: 'p', name: 'board' });
      await db.close();
      const follower = await open({ path: 'p', engine, readOnly: true });
      await assert.rejects(() => follower.insert({ n: 2 }), {
        code: 'ALX_ERR_READ_ONLY',
        message: /^Database 'board' at p /,
      });
      await follower.close();
    });

    it('should put the name on every span and metric as syncom.db', () => {
      const points = [];
      const instrument = {
        add: (value, attributes) => points.push(attributes),
        record: (v, attributes) => points.push(attributes),
      };
      const meter = { createCounter: () => instrument, createHistogram: () => instrument };
      const spans = [];
      const tracer = {
        startSpan: (name, options) => {
          spans.push(options.attributes);
          return { setAttribute() {}, setStatus() {}, recordException() {}, end() {} };
        },
      };
      const otel = createTelemetry({ meter, tracer }, { name: 'board' });
      otel.recordCommit('write', 'applied', 1);
      otel.recordCommit('write', 'applied', 2);
      otel.withSpan('syncom.commit', { 'syncom.op.type': 'set' }, (handle) => otel.endSpan(handle, {}));
      assert.ok(points.length > 0);
      assert.ok(points.every((attributes) => attributes['syncom.db'] === 'board'));
      assert.strictEqual(spans[0]['syncom.db'], 'board');
      assert.strictEqual(spans[0]['syncom.op.type'], 'set');
      // Without a name, nothing is added.
      const plain = [];
      const bare = createTelemetry({
        meter: { createCounter: () => ({ add: (v, a) => plain.push(a) }), createHistogram: () => ({ record() {} }) },
      });
      bare.recordCommit('write', 'applied', 1);
      assert.ok(plain.every((attributes) => attributes === undefined || !('syncom.db' in attributes)));
    });

    it('should name a branch after the database it forked from, unless it is named', async () => {
      const engine = memoryEngine();
      const parent = await open({ path: 'main', name: 'board', engine });
      await parent.insert({ n: 1 });
      const fork = await branch(parent, { path: 'drafts', engine, logger: false });
      assert.strictEqual(fork.name, 'board:drafts');
      const named = await branch(parent, { path: 'drafts-2', name: 'spike', engine, logger: false });
      assert.strictEqual(named.name, 'spike');
      await named.close();
      await fork.close();
      await parent.close();
    });
  });

  describe('the writers of a process', () => {
    // An engine that counts its opens: a duplicate refused before one.
    const counting = () => {
      const inner = memoryEngine();
      const engine = { ...inner, opens: 0 };
      engine.open = (path, options) => {
        engine.opens++;
        return inner.open(path, options);
      };
      engine.remove = (path) => inner.remove(path);
      return engine;
    };

    it('should refuse a second writer at once, before its engine opens, and take the path again once closed', async () => {
      const engine = counting();
      const first = await open({ path: 'p', engine });
      assert.strictEqual(engine.opens, 1);
      await assert.rejects(() => open({ path: 'p', engine }), {
        code: 'ALX_ERR_LOCKED',
        path: 'p',
        message: 'Database at p is open in this process already',
      });
      assert.strictEqual(engine.opens, 1, 'refused before the engine was asked');
      // Another engine is another medium: its database is another one, held by its own lock — where the lock is
      // kept in the medium. A Web Lock holds the path for the whole origin, whatever the medium (the twin says so).
      if (!browser) {
        const elsewhere = await open({ path: 'p', engine: memoryEngine() });
        await elsewhere.close();
      }
      await first.close();
      const again = await open({ path: 'p', engine });
      await again.close();
    });

    it("should wait for the writer under lock: 'wait', and leave a follower and lock: false out", async () => {
      const engine = memoryEngine();
      const first = await open({ path: 'p', engine });
      const follower = await open({ path: 'p', engine, readOnly: true });
      const unlocked = await open({ path: 'p', engine, lock: false });
      let isOpen = false;
      const waiting = open({ path: 'p', engine, lock: { mode: 'wait', poll: 10, timeout: 5000 } }).then((db) => {
        isOpen = true;
        return db;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(isOpen, false, 'still held');
      await first.close();
      const second = await waiting;
      await second.close();
      await unlocked.close();
      await follower.close();
    });

    it('should judge an open of the same database still on its way only once it is done: closed, or refused', async () => {
      const inner = memoryEngine();
      // The first open stops inside its own open — after its lock, before its log — until let go: at its read of its name.
      const held = { gate: null, reached: null };
      const slow = {
        ...inner,
        open: async (at, options) => {
          const db = await inner.open(at, options);
          const get = async (ns, key) => {
            if (held.gate !== null && key === 'name.json') {
              held.reached.resolve();
              await held.gate.promise;
            }
            return db.kv.get(ns, key);
          };
          return { ...db, kv: { ...db.kv, get } };
        },
      };
      for (const [path, asked] of [
        ['dup-close', { closeDuplicates: true }],
        ['dup-fail', {}],
      ]) {
        held.gate = Promise.withResolvers();
        held.reached = Promise.withResolvers();
        const opening = open({ path, engine: slow });
        await held.reached.promise;
        const second = open({ path, engine: slow, ...asked });
        const gate = held.gate;
        held.gate = null;
        gate.resolve();
        const first = await opening;
        if (asked.closeDuplicates) {
          const next = await second;
          assert.strictEqual(first.stats().closed, true, 'the one before it closed, once it had opened');
          await next.close();
        } else {
          await assert.rejects(second, { code: 'ALX_ERR_LOCKED' });
          assert.strictEqual(first.stats().closed, false);
          await first.close();
        }
      }
    });

    it('should close the writer before it with closeDuplicates, and keep the path its own', async () => {
      const engine = memoryEngine();
      const first = await open({ path: 'p', engine });
      await first.insert({ n: 1 });
      const second = await open({ path: 'p', engine, closeDuplicates: true });
      assert.strictEqual(first.stats().closed, true, 'the instance before it was closed');
      assert.strictEqual((await second.list()).length, 1, 'what it wrote is there');
      await assert.rejects(() => open({ path: 'p', engine }), { code: 'ALX_ERR_LOCKED' }, 'held by the second now');
      await second.close();
      await first.close();
      const third = await open({ path: 'p', engine });
      await third.close();
    });
  });
};

module.exports = { runDatabaseNameTests };
