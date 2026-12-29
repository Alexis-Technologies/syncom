'use strict';

// What an operation over a whole database says of itself: a copy between engines, a database moved or dropped, a
// branch forked, merged and dropped, the records of a schema version migrated. One line each, once it is done, with
// what it did; a line for one that fell halfway, whose work so far stays; and what went wrong as it cleaned up behind
// itself, which nobody's promise rejects with. (A dump's lines are in tests/dump.test.js.)

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, dropDatabase, memoryEngine, filesEngine } = require('../src/all/all.js');
const { memory } = require('../src/memory/memory.js');
const { copyEngine } = require('../src/engines/engines.js');
const { atRest, rotateAtRest } = require('../src/encryption/encryption.js');
const { branch, merge, drop } = require('../src/branch/branch.js');

// A logger that keeps its lines: `of(event)` answers them with the level, the time taken checked and left out, and
// `events()` what was said of an operation, in order.
const listening = () => {
  const lines = [];
  const keep = (level) => (line) => void lines.push({ level, ...line });
  const of = (event) => {
    const found = [];
    for (const { ms, db, ...line } of lines) {
      if (line.event !== event) continue;
      assert.ok(ms === undefined || (Number.isInteger(ms) && ms >= 0));
      assert.ok(db === undefined || typeof db === 'string');
      found.push(line);
    }
    return found;
  };
  const events = () => lines.map(({ level, event }) => `${level} ${event}`);
  return {
    of,
    events,
    lines,
    logger: { debug: keep('debug'), info: keep('info'), warn: keep('warn'), error: keep('error') },
  };
};
const openAt = async (t, path, options = {}) => {
  const db = await createDatabase({ path, engine: memoryEngine(), defer: 0, logger: false, ...options });
  t.after(() => db.close().catch(() => {}));
  return db;
};
// A closed database of `count` records at `app`, over the files engine of a backend in memory.
const closed = async (count = 3, options = {}) => {
  const fsi = memory();
  const db = await createDatabase({ path: 'app', engine: filesEngine(fsi), defer: 0, logger: false, ...options });
  for (let i = 0; i < count; i++) await db.set(`k${i}`, { n: i });
  const { nodeId } = db;
  await db.close();
  return { fsi, nodeId };
};

describe('What a copy of a database says', () => {
  it('should say a copy that is done in one line: where from, where to, what was copied', async () => {
    const { fsi } = await closed(3);
    const heard = listening();
    const target = memoryEngine();
    const copied = await copyEngine(filesEngine(fsi), target, {
      path: 'app',
      targetPath: 'next',
      logger: heard.logger,
    });
    const where = { path: 'app', targetPath: 'next', from: 'files', to: 'memory' };
    assert.deepStrictEqual(heard.of('engines.copy'), [{ level: 'info', event: 'engines.copy', ...where, ...copied }]);
    assert.deepStrictEqual(heard.events(), ['info engines.copy']);
  });

  it('should say what a copy could not read of its source: the tags whose copies stay behind, the records carried as text', async () => {
    const { fsi } = await closed(3);
    await fsi.write('app', 'tags.json', '{torn');
    await fsi.write('app/data', 'k1.json', '{"data":');
    const heard = listening();
    const copied = await copyEngine(filesEngine(fsi), memoryEngine(), { path: 'app', logger: heard.logger });
    assert.strictEqual(copied.records, 3);
    const [{ err, ...tags }, records] = heard.of('engines.copy.unread');
    const line = { level: 'warn', event: 'engines.copy.unread', path: 'app' };
    assert.deepStrictEqual(tags, { ...line, what: 'tags' });
    assert.ok(err instanceof SyntaxError);
    assert.deepStrictEqual(records, { ...line, what: 'record', count: 1, sids: ['k1'] });
  });

  it('should say that it took away a copy cut short before it, and what failed as it cleaned up behind one that failed', async () => {
    const { fsi } = await closed(3);
    const inner = memoryEngine();
    const cut = await inner.open('app', { logger: null });
    await cut.kv.put('', 'copy.json', '{"from":"app"}', { atomic: true });
    await cut.close();
    const trouble = { write: null, remove: null };
    const target = {
      ...inner,
      open: async (path, options) => {
        const db = await inner.open(path, options);
        const write = async (set) => {
          if (trouble.write !== null && set.records !== undefined) throw trouble.write;
          return db.write(set);
        };
        return { ...db, write };
      },
      remove: async (path) => {
        if (trouble.remove !== null) throw trouble.remove;
        return inner.remove(path);
      },
    };
    const heard = listening();
    const { logger } = heard;
    await copyEngine(filesEngine(fsi), target, { path: 'app', logger });
    assert.deepStrictEqual(heard.of('engines.copy.swept'), [
      { level: 'info', event: 'engines.copy.swept', path: 'app' },
    ]);
    // The copy fails, and so does taking away what it wrote: the caller hears the first, the log the second.
    trouble.write = new Error('the disk is full');
    trouble.remove = new Error('the disk is away');
    const failing = copyEngine(filesEngine(fsi), target, { path: 'app', targetPath: 'next', logger });
    await assert.rejects(failing, /the disk is full/);
    const step = { step: 'what was written', err: trouble.remove };
    assert.deepStrictEqual(heard.of('engines.copy.cleanup.failed'), [
      { level: 'warn', event: 'engines.copy.cleanup.failed', path: 'app', targetPath: 'next', ...step },
    ]);
    assert.strictEqual(heard.of('engines.copy').length, 1, 'the one that is done');
  });

  it('should say where a database went whose key was rotated', async () => {
    const [from, to] = [1, 2].map((byte) => ({ key: new Uint8Array(32).fill(byte) }));
    const fsi = memory();
    const db = await createDatabase({ path: 'app', engine: filesEngine(atRest(fsi, from)), logger: false, defer: 0 });
    await db.close();
    const heard = listening();
    const { logger } = heard;
    await rotateAtRest({ fsi, filesEngine }, { path: 'app', from, to, into: { path: 'next' }, logger });
    assert.deepStrictEqual(heard.events(), ['info engines.copy', 'info database.moved']);
    const moved = { path: 'app', to: { path: 'next', engine: 'files' } };
    assert.deepStrictEqual(heard.of('database.moved'), [{ level: 'info', event: 'database.moved', ...moved }]);
  });
});

describe('What the drop of a database says', () => {
  it('should be said once, whoever drops it, and never where there was nothing to drop', async (t) => {
    const { fsi } = await closed(1);
    const heard = listening();
    const { logger } = heard;
    const said = { level: 'info', event: 'database.drop' };
    await assert.rejects(dropDatabase('stray', { fsi: strayed(), logger }), /no database at/);
    await dropDatabase('nothing', { fsi: memory(), logger });
    assert.deepStrictEqual(heard.events(), []);
    await dropDatabase('app', { fsi, logger });
    assert.deepStrictEqual(heard.of('database.drop'), [{ ...said, path: 'app' }]);
    // Open, and closed already: `drop()` says it itself.
    for (const isClosed of [false, true]) {
      heard.lines.length = 0;
      const db = await openAt(t, 'own', { logger });
      if (isClosed) await db.close();
      await db.drop();
      assert.deepStrictEqual(heard.of('database.drop'), [{ ...said, path: 'own' }]);
    }
  });
});
// A backend that holds files, and no database.
const strayed = () => {
  const fsi = memory();
  void fsi.write('stray', 'notes.json', '{}');
  return fsi;
};

describe('What a branch says', () => {
  it('should say a fork, a merge and a drop in a line each: what went over, and which way', async (t) => {
    const main = listening();
    const draft = listening();
    const parent = await openAt(t, 'main', { logger: main.logger });
    for (let i = 0; i < 3; i++) await parent.set(`k${i}`, { n: i });
    const child = await branch(parent, { path: 'draft', logger: draft.logger, defer: 0 });
    const none = { blobs: 0, missing: 0 };
    assert.deepStrictEqual(main.of('branch.fork'), [
      { level: 'info', event: 'branch.fork', path: 'draft', node: child.nodeId, tag: null, records: 3, ...none },
    ]);
    await child.set('k9', { n: 9 });
    const result = await merge(child, { into: parent });
    // On the side that took it.
    const line = { level: 'info', event: 'branch.merge', from: child.nodeId, records: 0, ...none };
    assert.deepStrictEqual(main.of('branch.merge'), [{ ...line, ops: result.ops, pages: 1, joined: false }]);
    assert.ok(result.ops >= 1);
    await drop(child);
    assert.deepStrictEqual(draft.of('branch.drop'), [{ level: 'info', event: 'branch.drop', path: 'draft' }]);
    assert.deepStrictEqual(draft.of('branch.merge'), []);
  });

  it('should say how far a merge that failed had come, and a fork whose rollback failed', async (t) => {
    const main = listening();
    const engine = memoryEngine();
    const parent = await openAt(t, 'main', { engine, logger: main.logger });
    await parent.set('k0', { n: 0 });
    const child = await branch(parent, { path: 'draft', logger: false, defer: 0 });
    for (let i = 0; i < 700; i++) await child.set(`c${i}`, { n: i });
    const { applyRemote } = parent;
    let pages = 0;
    parent.applyRemote = (...args) =>
      ++pages > 1 ? Promise.reject(new Error('the disk is full')) : applyRemote.apply(parent, args);
    await assert.rejects(merge(child, { into: parent }), /the disk is full/);
    delete parent.applyRemote;
    const [{ err, ops, ...rest }] = main.of('branch.merge.failed');
    assert.strictEqual(err.message, 'the disk is full');
    assert.ok(ops > 0 && ops < 700, `${ops}`);
    const line = { level: 'warn', event: 'branch.merge.failed', from: child.nodeId };
    assert.deepStrictEqual(rest, { ...line, records: 0, pages: 1, joined: false, blobs: 0 });
    // A fork that fails is taken away again; where that fails too, its files stay, and this is the word on whose.
    const { snapshot } = parent;
    const { remove } = engine;
    parent.snapshot = () => Promise.reject(new Error('a record does not read'));
    const away = new Error('the disk is away');
    const stuck = { ...engine, remove: (path) => (path === 'half' ? Promise.reject(away) : remove(path)) };
    await assert.rejects(branch(parent, { path: 'half', engine: stuck, logger: false }), /a record does not read/);
    parent.snapshot = snapshot;
    assert.deepStrictEqual(main.of('branch.sweep.failed'), [
      { level: 'warn', event: 'branch.sweep.failed', path: 'half', err: away },
    ]);
  });
});

describe('What migrate() says', () => {
  const versions = (version, up) => ({
    version,
    entities: { Task: {} },
    ...(version > 1 ? { migrations: { 2: { Task: { up } } } } : {}),
  });
  const olderThan = async (count) => {
    const engine = memoryEngine();
    const db = await createDatabase({ path: 'app', engine, logger: false, defer: 0, schema: versions(1) });
    for (let i = 0; i < count; i++) await db.set(`t${i}`, { $type: 'Task', name: `task ${i}` });
    await db.close();
    return engine;
  };

  it('should say how many records were migrated, once, and nothing where none had to be', async (t) => {
    const engine = await olderThan(3);
    const heard = listening();
    const up = ({ name, ...rest }) => ({ ...rest, title: name });
    const db = await openAt(t, 'app', { engine, logger: heard.logger, schema: versions(2, up) });
    const result = await db.migrate();
    assert.strictEqual(result.migrated, 3);
    assert.deepStrictEqual(heard.of('schema.migrated'), [
      { level: 'info', event: 'schema.migrated', version: 2, ...result },
    ]);
    await db.migrate();
    assert.strictEqual(heard.of('schema.migrated').length, 1);
  });

  it('should say how many were migrated by the time it failed: they stay so', async (t) => {
    const engine = await olderThan(3);
    const heard = listening();
    const up = ({ name, ...rest }) => ({ ...rest, title: name });
    let commits = 0;
    const hooks = {
      beforeWrite: () => {
        if (++commits > 2) throw new Error('not now');
      },
    };
    const db = await openAt(t, 'app', { engine, logger: heard.logger, hooks, schema: versions(2, up) });
    await assert.rejects(db.migrate(), { code: 'ALX_ERR_HOOK_FAILED' });
    const [{ level, version, migrated, err }] = heard.of('schema.migrate.failed');
    assert.deepStrictEqual([level, version, migrated, err.code], ['warn', 2, 2, 'ALX_ERR_HOOK_FAILED']);
    // Refused before it moved one: the caller hears it, nobody else.
    await assert.rejects(db.migrate(), { code: 'ALX_ERR_HOOK_FAILED' });
    assert.strictEqual(heard.of('schema.migrate.failed').length, 1);
  });
});
