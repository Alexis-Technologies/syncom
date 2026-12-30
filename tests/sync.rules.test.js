'use strict';

// The host's rules and the dialer's: a write a host refuses (`authorizeWrite`)
// is scrubbed, relayed as a no-op and reverted by the pusher; an op a dialer
// withholds (`beforeSend`) goes as its header; a peer proves it holds the key
// that is its id (`prove`); a host takes scopes back (`revoke`) and the peer
// forgets what it held of them; a thin client queries a host (`query`,
// `count`) in its scopes; `forget(sid)` is a record gone here with no op.

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { packOps } = require('../src/sync/wire.js');
const { CURSOR } = require('../src/symbols.js');
const { createMesh, settle, waitUntil } = require('./utils/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { greetedOn } = require('./utils/greeted.js');
const { createSigner } = require('./utils/signed.js');
const { attachments } = require('../src/attachments/attachments.js');
const { refusalOf, isRefusal } = require('./utils/refusal.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const scope = (id, data) => data.$type ?? '*';

describe('Rules on the host and on the dialer', () => {
  let engine = null;
  before(() => {
    engine = syncom.memoryEngine();
  });
  const createStorage = async (t2, name, options = {}) => {
    const storage = await syncom.createDatabase({
      engine,
      path: `${t2.name}/${name}`,
      logger: false,
      defer: 0,
      ...options,
    });
    t2.after(() => storage.close().catch(() => {}));
    return storage;
  };

  it('should log an op authorizeWrite refused as a scrub, relay it as a no-op to the nodes behind the host, and undo it at the pusher (WRITE_REFUSED)', async (t2) => {
    let admin = null;
    const authorizeWrite = ({ op, peer, current, after }) => {
      // Only the admin deletes; nobody writes a `locked` field; a new record needs a title.
      if (op.type === 'delete' && peer?.node !== admin) return false;
      if (after !== null && after.locked === true && current?.locked !== true) return false;
      if (current === null && after !== null && after.title === undefined) return false;
      return true;
    };
    const mesh = await createMesh(
      t2,
      ['H', 'A', 'B'],
      [
        ['A', 'H'],
        ['B', 'H'],
      ],
      createStorage,
      {
        unit: { access: 'public', scopes: '*', authorizeWrite },
      },
    );
    const [h, a, b] = ['H', 'A', 'B'].map((name) => mesh.get(name));
    admin = b.nodeId;
    await a.sync.awaitInitialReplication();
    await b.sync.awaitInitialReplication();
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    const refusedAtHost = [];
    h.sync.on('refused', (event) => refusedAtHost.push(event));
    const id = await a.insert({ title: 'kept', n: 1 });
    await settle([h, a, b]);
    assert.deepStrictEqual(await b.get(id), { title: 'kept', n: 1 });

    // A delete by a node that may not: refused at the host, B never sees it, A gets its record back.
    await a.delete(id);
    await waitUntil(() => errors.some((error) => error.code === 'ALX_ERR_WRITE_REFUSED'));
    await settle([h, a, b]);
    assert.deepStrictEqual(await h.get(id), { title: 'kept', n: 1 }, 'the host kept the record');
    assert.deepStrictEqual(await b.get(id), { title: 'kept', n: 1 }, 'nothing of the delete reached B');
    assert.deepStrictEqual(await a.get(id), { title: 'kept', n: 1 }, 'A was set back to what the host holds');
    const [refusal] = errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED');
    assert.strictEqual(refusal.origin, a.nodeId);
    assert.strictEqual(refusal.sid, id);
    assert.strictEqual(refusal.own, true);
    assert.deepStrictEqual(refusal.current, { title: 'kept', n: 1 });
    assert.deepStrictEqual(refusedAtHost, [{ node: a.nodeId, reason: 'rule', count: 1 }]);
    // The host logged the refused op as a scrub leaves it — skipped, no payload — and relayed it so: no gap.
    const held = h.log.entriesOf(id).filter((entry) => entry.op.type === 'delete' && entry.op.origin === a.nodeId);
    assert.strictEqual(held.length, 1);
    assert.strictEqual(held[0].skipped, true);
    assert.strictEqual(held[0].scrubbed, true);
    assert.strictEqual(held[0].op.scrubbed, true);
    assert.deepStrictEqual(a.vector, h.vector, 'no gap: every stream read to its end on both sides');
    assert.deepStrictEqual(b.vector, h.vector);
    // The admin deletes: allowed everywhere.
    await b.delete(id);
    await settle([h, a, b]);
    assert.strictEqual(await a.get(id), null);

    // A refused insert: the host holds nothing, so the pusher deletes its own copy.
    const titleless = await a.insert({ n: 2 });
    await waitUntil(() => errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED').length >= 2);
    await settle([h, a, b]);
    assert.strictEqual(await a.get(titleless), null, 'reverted: forgotten here, no op (the host holds nothing)');
    assert.strictEqual(
      a.log.entriesOf(titleless).every((entry) => entry.skipped === true),
      true,
    );
    assert.strictEqual(await h.get(titleless), null);
    assert.strictEqual(await b.get(titleless), null);
    // A field the rule forbids on a record that stands: the host and B keep the record as it was, A is set back.
    const other = await a.insert({ title: 'other' });
    await settle([h, a, b]);
    await a.update(other, { locked: true, n: 3 });
    await waitUntil(() => errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED').length >= 3);
    await settle([h, a, b]);
    assert.deepStrictEqual(await a.get(other), { title: 'other' });
    assert.deepStrictEqual(await b.get(other), { title: 'other' });
    assert.strictEqual(
      errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED').length,
      3,
      'a revert is never reverted again',
    );
  });

  it('should undo the refused op and nothing else: what the host accepted since stands', async (t2) => {
    // Nobody writes `locked`.
    const authorizeWrite = ({ op }) => !(op.type === 'set' && Object.hasOwn(op.data ?? {}, 'locked'));
    const mesh = await createMesh(
      t2,
      ['H', 'A', 'B'],
      [
        ['A', 'H'],
        ['B', 'H'],
      ],
      createStorage,
      {
        unit: { access: 'public', scopes: '*', authorizeWrite },
      },
    );
    const [h, a, b] = ['H', 'A', 'B'].map((name) => mesh.get(name));
    await a.sync.awaitInitialReplication();
    await b.sync.awaitInitialReplication();
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    const id = await a.insert({ title: 'kept', n: 1 });
    await settle([h, a, b]);
    // Two writes in one page: the first refused (locked, n), the second accepted (title). The revert brings
    // `locked` and `n` back to the host's and leaves `title` as the host accepted it.
    await Promise.all([a.update(id, { locked: true, n: 3 }), a.update(id, { title: 'renamed' })]);
    await waitUntil(() => errors.some((error) => error.code === 'ALX_ERR_WRITE_REFUSED'));
    await settle([h, a, b]);
    const [refusal] = errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED');
    assert.deepStrictEqual(refusal.touched, ['locked', 'n']);
    assert.deepStrictEqual(await h.get(id), { title: 'renamed', n: 1 });
    assert.deepStrictEqual(await a.get(id), { title: 'renamed', n: 1 }, 'the title the host accepted stands');
    assert.deepStrictEqual(await b.get(id), { title: 'renamed', n: 1 });
    // A field the op touched that the host never had goes; one it did not touch that B wrote meanwhile stays.
    await b.update(id, { by: 'B' });
    await settle([h, a, b]);
    await Promise.all([a.update(id, { locked: true }), a.update(id, { n: 2 })]);
    await waitUntil(() => errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED').length >= 2);
    await settle([h, a, b]);
    assert.deepStrictEqual(await a.get(id), { title: 'renamed', n: 2, by: 'B' });
    assert.deepStrictEqual(await h.get(id), { title: 'renamed', n: 2, by: 'B' });
    assert.strictEqual(
      errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED').length,
      2,
      'no revert of a revert',
    );
  });

  it('should undo a refused write of a whole field to the paths the host holds under it, on every node, and keep a path written under it since', async (t2) => {
    // Nobody writes `profile` or `profile/address` whole — their parts are written apart — and nobody writes under
    // `locked`.
    const isRefused = (field) => field === 'profile' || field === 'profile/address' || field.startsWith('locked/');
    const authorizeWrite = ({ op }) => !(op.type === 'set' && Object.keys(op.data ?? {}).some(isRefused));
    const mesh = await createMesh(
      t2,
      ['H', 'A', 'B'],
      [
        ['A', 'H'],
        ['B', 'H'],
      ],
      createStorage,
      { unit: { access: 'public', scopes: '*', authorizeWrite } },
    );
    const [h, a, b] = ['H', 'A', 'B'].map((name) => mesh.get(name));
    await a.sync.awaitInitialReplication();
    await b.sync.awaitInitialReplication();
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    const refusals = () => errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED');
    const id = await a.insert({ name: 'Ada' });
    await a.update(id, { 'profile/city': 'Kyiv', 'profile/zip': '01001', 'profile/address/street': 'Khreshchatyk' });
    await settle([h, a, b]);
    const held = { name: 'Ada', profile: { city: 'Kyiv', zip: '01001', address: { street: 'Khreshchatyk' } } };
    assert.deepStrictEqual(await h.get(id), held);
    // The whole field, written over the paths the host holds apart, is refused: the revert brings back every one of
    // them, two levels deep, on the host itself as on the pusher and the node behind the host.
    await a.update(id, { profile: { city: 'Lviv' } });
    await waitUntil(() => refusals().length === 1);
    await settle([h, a, b]);
    assert.deepStrictEqual(refusals()[0].touched, ['profile']);
    assert.deepStrictEqual(await h.get(id), held);
    assert.deepStrictEqual(await a.get(id), held);
    assert.deepStrictEqual(await b.get(id), held);
    // No op says so: an unset of the field and the paths made again above it would be applied at the host too.
    assert.strictEqual(a.log.entriesOf(id).at(-1).op.withheld, true);
    // A field that is a path itself, written whole over the paths under it: the same, a level down.
    await a.update(id, { 'profile/address': { street: 'Sadova' } });
    await waitUntil(() => refusals().length === 2);
    await settle([h, a, b]);
    assert.deepStrictEqual(refusals()[1].touched, ['profile/address']);
    assert.deepStrictEqual(await h.get(id), held);
    assert.deepStrictEqual(await a.get(id), held);
    // The paths are kept apart still: a part written later lands alone, the others stand.
    await b.update(id, { 'profile/zip': '02000' });
    await settle([h, a, b]);
    assert.deepStrictEqual((await a.get(id)).profile, { ...held.profile, zip: '02000' });
    // Paths written under the field after the refused op, and taken by the host, stay on every node: a new one, and
    // one the host held otherwise.
    await Promise.all([
      a.update(id, { profile: { city: 'Odesa' } }),
      a.update(id, { 'profile/note': 'hi', 'profile/zip': '03000' }),
    ]);
    await waitUntil(() => refusals().length === 3);
    await settle([h, a, b]);
    const kept = { name: 'Ada', profile: { ...held.profile, zip: '03000', note: 'hi' } };
    assert.deepStrictEqual(await h.get(id), kept);
    assert.deepStrictEqual(await a.get(id), kept);
    assert.deepStrictEqual(await b.get(id), kept);
    // A path refused under a whole register the host holds, and one the host never had, are as they were: the path
    // alone goes, the register stands.
    const locked = await b.insert({ name: 'Grace', locked: { at: 1 } });
    await settle([h, a, b]);
    await a.update(locked, { 'locked/at': 2 });
    await a.update(locked, { 'locked/new': 3 });
    await waitUntil(() => refusals().length === 5);
    await settle([h, a, b]);
    assert.deepStrictEqual(
      refusals()
        .slice(3)
        .map((refusal) => refusal.touched),
      [['locked/at'], ['locked/new']],
    );
    assert.deepStrictEqual(await h.get(locked), { name: 'Grace', locked: { at: 1 } });
    assert.deepStrictEqual(await a.get(locked), { name: 'Grace', locked: { at: 1 } });
    assert.strictEqual(refusals().length, 5, 'nothing was made that could be refused again');
  });

  it('should undo a refused write of _attachments whole to the entries the host holds, and of a whole field to the counters and sets under it, each of its kind', async (t2) => {
    const plugins = [attachments()];
    const authorizeWrite = ({ op }) =>
      !(op.type === 'set' && (Object.hasOwn(op.data ?? {}, '_attachments') || Object.hasOwn(op.data ?? {}, 'stats')));
    const mesh = await createMesh(t2, ['H', 'A'], [['A', 'H']], createStorage, {
      unit: { access: 'public', scopes: '*', authorizeWrite },
      nodes: { H: { plugins }, A: { plugins } },
    });
    const [h, a] = ['H', 'A'].map((name) => mesh.get(name));
    await a.sync.awaitInitialReplication();
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    const refusals = () => errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED');
    const id = await a.insert({ title: 'with files' });
    const first = await a.attachments.put(id, 'a.txt', 'hello');
    const second = await a.attachments.put(id, 'b.txt', 'world');
    await a.sync.awaitInSync();
    await settle([h, a]);
    // Every entry at once, as one register: refused, and every entry the host holds is the host's and the pusher's.
    await a.update(id, { _attachments: { 'c.txt': { digest: 'c'.repeat(64), type: 'text/plain', length: 1 } } });
    await waitUntil(() => refusals().length === 1);
    await settle([h, a]);
    assert.deepStrictEqual((await h.get(id))._attachments, { 'a.txt': first, 'b.txt': second });
    assert.deepStrictEqual((await a.get(id))._attachments, { 'a.txt': first, 'b.txt': second });
    assert.deepStrictEqual(
      [await h.attachments.list(id), await a.attachments.list(id)].map((list) => list.map((entry) => entry.name)),
      [
        ['a.txt', 'b.txt'],
        ['a.txt', 'b.txt'],
      ],
    );
    assert.strictEqual(new TextDecoder().decode((await h.attachments.get(id, 'b.txt')).bytes), 'world');
    // A counter and a set under a field written whole: made again as what they are, so they go on as such.
    await a.inc(id, 'stats/hits', 5);
    await a.add(id, 'stats/tags', ['x']);
    await settle([h, a]);
    await a.update(id, { stats: { hits: 1 } });
    await waitUntil(() => refusals().length === 2);
    await settle([h, a]);
    assert.deepStrictEqual((await h.get(id)).stats, { hits: 5, tags: ['x'] });
    assert.deepStrictEqual((await a.get(id)).stats, { hits: 5, tags: ['x'] });
    await a.inc(id, 'stats/hits', 2);
    await a.add(id, 'stats/tags', ['y']);
    await settle([h, a]);
    assert.deepStrictEqual((await h.get(id)).stats, { hits: 7, tags: ['x', 'y'] });
    assert.deepStrictEqual((await a.get(id)).stats, { hits: 7, tags: ['x', 'y'] });
    assert.strictEqual(refusals().length, 2);
  });

  it('should count once what was written under a refused field since, the field as the host holds it', async (t2) => {
    // Nobody writes `stats` or `card` whole.
    const authorizeWrite = ({ op }) =>
      op.type !== 'set' || !(Object.hasOwn(op.data ?? {}, 'stats') || Object.hasOwn(op.data ?? {}, 'card'));
    const mesh = await createMesh(t2, ['H', 'A'], [['A', 'H']], createStorage, {
      unit: { access: 'public', scopes: '*', authorizeWrite },
    });
    const [h, a] = ['H', 'A'].map((name) => mesh.get(name));
    await a.sync.awaitInitialReplication();
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    const refusals = () => errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED');
    const id = await h.insert({ stats: { since: 2020 }, card: { color: 'red' } });
    await settle([h, a]);
    // `stats` written whole as the host holds it already, a counter under it counted since: it counts once.
    await Promise.all([a.update(id, { stats: { since: 2020 } }), a.inc(id, 'stats/hits', 1)]);
    await waitUntil(() => refusals().length === 1);
    await settle([h, a]);
    assert.deepStrictEqual((await h.get(id)).stats, { since: 2020, hits: 1 });
    assert.deepStrictEqual((await a.get(id)).stats, { since: 2020, hits: 1 });
    // `card` written whole and a path written under it since: the register is the host's, the path stands.
    await Promise.all([a.update(id, { card: { color: 'blue' } }), a.update(id, { 'card/size': 'L' })]);
    await waitUntil(() => refusals().length === 2);
    await settle([h, a]);
    assert.deepStrictEqual((await h.get(id)).card, { color: 'red', size: 'L' });
    assert.deepStrictEqual((await a.get(id)).card, { color: 'red', size: 'L' });
    assert.strictEqual(refusals().length, 2);
  });

  it('should name the fields a refused migration removed and wrote: those are undone and nothing else', async (t2) => {
    // The host is of the older version and takes no migration of its records.
    const authorizeWrite = ({ op }) => op.type !== 'version';
    const rename = { 2: { Task: { up: ({ title, ...rest }) => ({ ...rest, name: title }) } } };
    const mesh = await createMesh(t2, ['H', 'A'], [['A', 'H']], createStorage, {
      unit: { access: 'public', scopes: '*', authorizeWrite },
      nodes: {
        H: { schema: { entities: { Task: {} } } },
        A: { schema: { version: 2, entities: { Task: {} }, migrations: rename } },
      },
    });
    const [h, a] = ['H', 'A'].map((name) => mesh.get(name));
    await a.sync.awaitInitialReplication();
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    const { sid: id } = await h.Task.insert({ title: 'old', n: 1 });
    await settle([h, a]);
    // A's first write to the record migrates it first: a `version` op (title out, name in), then the update.
    await a.Task.update(id, { n: 2 });
    await waitUntil(() => errors.some((error) => error.code === 'ALX_ERR_WRITE_REFUSED'));
    await settle([h, a]);
    const [refusal] = errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED');
    assert.deepStrictEqual(refusal.touched, ['title', 'name'], 'what the migration removed, then what it wrote');
    // The update the host accepted stands on both; the host never took the rename.
    assert.deepStrictEqual(await h.get(id), { title: 'old', n: 2, $type: 'Task' });
    assert.strictEqual((await a.get(id)).n, 2);
    assert.strictEqual(
      errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED').length,
      1,
      'no revert of a revert',
    );
  });

  it('should undo a refused op on a counter, a set or a text with no op of its own', async (t2) => {
    let admin = null;
    // Only the admin counts hits, tags or writes the body.
    const authorizeWrite = ({ op, peer }) =>
      peer?.node === admin || !((op.type === 'inc' || op.type === 'add' || op.type === 'splice') && op.key !== 'free');
    const mesh = await createMesh(
      t2,
      ['H', 'A', 'B'],
      [
        ['A', 'H'],
        ['B', 'H'],
      ],
      createStorage,
      {
        unit: { access: 'public', scopes: '*', authorizeWrite },
      },
    );
    const [h, a, b] = ['H', 'A', 'B'].map((name) => mesh.get(name));
    admin = b.nodeId;
    await a.sync.awaitInitialReplication();
    await b.sync.awaitInitialReplication();
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    const failed = [];
    a.on('log', () => {});
    const id = await b.insert({ title: 'counted' });
    await b.inc(id, 'hits', 5);
    await b.add(id, 'tags', ['x']);
    await b.updateText(id, 'body', 'hello');
    await settle([h, a, b]);
    assert.deepStrictEqual(await a.get(id), { title: 'counted', hits: 5, tags: ['x'], body: 'hello' });
    // A's inc, add and splice: each refused, each taken out of the record, so A reads as the host again.
    await a.inc(id, 'hits', 1);
    await a.add(id, 'tags', ['y']);
    await a.updateText(id, 'body', 'hello!');
    await waitUntil(() => errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED').length >= 3, {
      timeout: 5000,
    });
    await settle([h, a, b]);
    assert.deepStrictEqual(await a.get(id), { title: 'counted', hits: 5, tags: ['x'], body: 'hello' });
    assert.deepStrictEqual(await h.get(id), { title: 'counted', hits: 5, tags: ['x'], body: 'hello' });
    const mine = a.log.entriesOf(id).filter((entry) => entry.op.origin === a.nodeId);
    assert.deepStrictEqual(
      mine.map(({ op, skipped }) => [op.type, op.withheld, skipped]),
      [
        ['inc', true, true],
        ['add', true, true],
        ['splice', true, true],
      ],
      'the refused ops, their headers alone, and no other',
    );
    assert.strictEqual(failed.length, 0);
    // A field the host never had: the counter A made is unset again.
    await a.inc(id, 'views', 1);
    await waitUntil(() => errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED').length >= 4, {
      timeout: 5000,
    });
    await settle([h, a, b]);
    assert.deepStrictEqual(await a.get(id), { title: 'counted', hits: 5, tags: ['x'], body: 'hello' });
  });

  it('should undo a refused change of a field’s kind to the kind the host holds: a register again, a counter, a set — and what the host’s kind makes next lands', async (t2) => {
    let admin = null;
    // Only the admin writes this record at all.
    const authorizeWrite = ({ peer }) => peer?.node === admin;
    const edges = [
      ['A', 'H'],
      ['B', 'H'],
    ];
    // A's logger: an undo that fails is a warning there (`sync.undo.failed`).
    const failed = [];
    const warn = (entry) => entry.event === 'sync.undo.failed' && failed.push(entry.err.message);
    const logger = { warn, error: () => {}, info: () => {}, debug: () => {} };
    const mesh = await createMesh(t2, ['H', 'A', 'B'], edges, createStorage, {
      unit: { access: 'public', scopes: '*', authorizeWrite },
      nodes: { A: { logger } },
    });
    const [h, a, b] = ['H', 'A', 'B'].map((name) => mesh.get(name));
    admin = b.nodeId;
    await a.sync.awaitInitialReplication();
    await b.sync.awaitInitialReplication();
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    // What a field is: its kind by the meta — a reading does not tell a counter's 5 from a 5 — and its reading.
    const fieldOf = async (storage, id, field) => {
      const { meta, data } = (await storage.snapshot()).records.find((record) => record.sid === id);
      let kind = Object.hasOwn(data, field) ? 'register' : 'absent';
      if (meta.counters[field] !== undefined) kind = 'counter';
      else if (meta.sets[field] !== undefined) kind = 'set';
      return [kind, storage.getCachedData(id)[field]];
    };
    // At the host: two registers (a number, a string), a counter and a set.
    const id = await b.insert({ title: 't', n: 5, label: 'five' });
    await b.inc(id, 'hits', 5);
    await b.add(id, 'tags', ['x']);
    await settle([h, a, b]);
    const held = { title: 't', n: 5, label: 'five', hits: 5, tags: ['x'] };
    assert.deepStrictEqual(await a.get(id), held);
    // A changes the kind of each, every op refused: the registers become counters, the counter a register, and
    // the set is unset.
    await a.unset(id, ['n', 'label', 'hits', 'tags']);
    await a.inc(id, 'n', 1);
    await a.inc(id, 'label', 1);
    await a.update(id, { hits: 'many' });
    await waitUntil(() => errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED').length >= 4, {
      timeout: 5000,
    });
    await settle([h, a, b]);
    // A reads as the host again, and each field is the kind the host holds it as: a register over the counter A
    // made of it — one that read as a number too (it was left a counter that read 5) and one that could not
    // (its revert threw: a counter moved by the difference to a string) — a counter over A's register (it was a
    // register 5, which a later inc of the host's never reached), a set where A had unset it (it was a register
    // `['x']`).
    assert.deepStrictEqual(await h.get(id), held);
    assert.deepStrictEqual(await a.get(id), held);
    assert.deepStrictEqual(failed, [], 'no revert failed');
    assert.deepStrictEqual(await fieldOf(a, id, 'n'), ['register', 5]);
    assert.deepStrictEqual(await fieldOf(a, id, 'label'), ['register', 'five']);
    assert.deepStrictEqual(await fieldOf(a, id, 'hits'), ['counter', 5]);
    assert.deepStrictEqual(await fieldOf(a, id, 'tags'), ['set', ['x']]);
    // So what the admin does next, by each field's kind, lands on A as it lands on the host.
    await sleep(5);
    await b.update(id, { n: 6, label: 'six' });
    await b.inc(id, 'hits', 1);
    await b.add(id, 'tags', ['y']);
    await settle([h, a, b]);
    const next = { title: 't', n: 6, label: 'six', hits: 6, tags: ['x', 'y'] };
    assert.deepStrictEqual(await h.get(id), next);
    assert.deepStrictEqual(await a.get(id), next);
  });

  it('should undo a refused op under a rule that would refuse any op that says so, telling of it once', async (t2) => {
    // Nobody but the admin writes `n` at all.
    let admin = null;
    const authorizeWrite = ({ op, peer }) =>
      peer?.node === admin || !(op.type === 'set' && Object.hasOwn(op.data ?? {}, 'n'));
    const mesh = await createMesh(
      t2,
      ['H', 'A', 'B'],
      [
        ['A', 'H'],
        ['B', 'H'],
      ],
      createStorage,
      {
        unit: { access: 'public', scopes: '*', authorizeWrite },
      },
    );
    const [h, a, b] = ['H', 'A', 'B'].map((name) => mesh.get(name));
    admin = b.nodeId;
    await a.sync.awaitInitialReplication();
    await b.sync.awaitInitialReplication();
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    const id = await b.insert({ title: 't', n: 1 });
    await settle([h, a, b]);
    await a.update(id, { n: 2 });
    const refusals = () => errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED');
    await waitUntil(() => refusals().length > 0);
    await settle([h, a, b]);
    await sleep(50);
    assert.strictEqual(refusals().length, 1);
    assert.deepStrictEqual([refusals()[0].undone, refusals()[0].op.data], [true, { n: 2 }]);
    for (const db of [h, a, b]) assert.deepStrictEqual(await db.get(id), { title: 't', n: 1 });
  });

  it('should log an op on a sealed record skipped under authorizeWrite, the rule not asked, nothing thrown', async (t2) => {
    const asked = [];
    const authorizeWrite = ({ op }) => {
      asked.push(op.sid);
      return true;
    };
    const mesh = await createMesh(t2, ['H', 'A'], [['A', 'H']], createStorage, {
      unit: { access: 'public', scopes: '*', authorizeWrite },
    });
    const [h, a] = ['H', 'A'].map((name) => mesh.get(name));
    await a.sync.awaitInitialReplication();
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    h.sync.on('error', (error) => errors.push(error));
    // The host holds a sealed record; a peer writes the same sid (it never saw the record: sealed records do not
    // replicate). The op is logged skipped at the host, the rule is never asked of it, the push lands.
    const sealed = await h.insert({ secret: 'host only' }, { encrypted: true });
    await a.set(sealed, { title: 'from A' });
    const plain = await a.insert({ title: 'plain' });
    await settle([h, a]);
    assert.deepStrictEqual(await h.get(sealed), { secret: 'host only' }, 'the sealed record stands');
    assert.deepStrictEqual(await h.get(plain), { title: 'plain' }, 'the page landed');
    assert.ok(asked.includes(plain));
    assert.ok(!asked.includes(sealed), 'the rule was not asked of the sealed record');
    const held = h.log.entriesOf(sealed).filter((entry) => entry.op.origin === a.nodeId);
    assert.strictEqual(held.length, 1);
    assert.strictEqual(held[0].skipped, true);
    assert.strictEqual(errors.length, 0);
  });

  it('should fail the page when authorizeWrite throws; a refusal of a relayed op is named with the record as the page leaves it', async (t2) => {
    const host = await createStorage(t2, 'H');
    const unit = host.sync.unit({
      access: 'public',
      scopes: '*',
      authorizeWrite: ({ op }) => {
        if (op.sid === 'boom') throw new Error('rule broke');
        return op.sid !== 'no';
      },
    });
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'peer', version: 1 });
    const op = (seq, id) => ({ origin: 'other', seq, ts: Date.now() + seq, type: 'write', sid: id, data: { n: seq } });
    await assert.rejects(() => link.call('syncom/push', { ops: packOps([op(1, 'boom')]) }), { code: 500 });
    const answer = await link.call('syncom/push', { ops: packOps([op(1, 'yes'), op(2, 'no'), op(3, 'also')]) });
    assert.strictEqual(answer.applied, 3, 'the refused op is accepted (logged, skipped): the stream moves on');
    assert.strictEqual(answer.skipped, 1);
    assert.deepStrictEqual(answer.refused, [
      { stream: 'other', origin: 'other', seq: 2, scope: null, sid: 'no', reason: 'rule' },
    ]);
    assert.deepStrictEqual(answer.records, [{ sid: 'no', data: null, meta: null, seen: { other: 2 } }]);
    assert.deepStrictEqual(answer.vector, { other: 3 });
    assert.deepStrictEqual(await host.get('yes'), { n: 1 });
    assert.strictEqual(await host.get('no'), null);
    assert.deepStrictEqual(await host.get('also'), { n: 3 });
    assert.throws(() => host.sync.unit({ authorizeWrite: 'no' }), { name: 'ArgumentError' });
  });

  it('should log a write the host refuses as out of scope as a withheld scrub: the pusher’s later ops of the stream land, nodes behind the host take a no-op, the pusher is told without the record (WRITE_REFUSED, reason scope)', async (t2) => {
    const board = (id, data) => data.board ?? '*';
    const mesh = await createMesh(
      t2,
      ['H', 'C', 'B'],
      [
        ['C', 'H'],
        ['B', 'H'],
      ],
      createStorage,
      { sync: { scope: board }, scopes: { C: ['Other'] } },
    );
    const [h, c, b] = ['H', 'C', 'B'].map((name) => mesh.get(name));
    const errors = [];
    c.sync.on('error', (error) => errors.push(error));
    const refusedAtHost = [];
    h.sync.on('refused', (event) => refusedAtHost.push(event));
    await c.sync.awaitInitialReplication();
    await b.sync.awaitInitialReplication();
    const x = await h.insert({ board: 'Other', title: 'shared' });
    await waitUntil(() => c.hasRecord(x) && b.hasRecord(x));
    // C goes offline; the host moves X out of C's scope while C edits it, then C writes a record in its scope.
    await c.sync.enableNode('mem://H', false);
    await h.update(x, { board: 'Doc' });
    await c.update(x, { title: 'edited offline' });
    const y = await c.insert({ board: 'Other', title: 'new, plainly in scope' });
    await c.sync.enableNode('mem://H', true);
    const key = `${c.nodeId}@Other`;
    // C's scope alone reaches C, so the three vectors never match whole: the stream is what is compared.
    await waitUntil(() => h.vector[key] === c.vector[key] && b.vector[key] === c.vector[key]);
    assert.deepStrictEqual(await h.get(x), { board: 'Doc', title: 'shared' }, 'the refused edit never landed');
    assert.deepStrictEqual(await h.get(y), { board: 'Other', title: 'new, plainly in scope' });
    assert.deepStrictEqual(await b.get(x), { board: 'Doc', title: 'shared' }, 'B took a no-op');
    assert.deepStrictEqual(await b.get(y), { board: 'Other', title: 'new, plainly in scope' });
    assert.strictEqual(h.vector[key], 2, 'no gap: the stream read to its end at the host, past the refusal');
    const [held] = h.log.entriesOf(x).filter((entry) => entry.op.origin === c.nodeId);
    assert.strictEqual(held.skipped, true);
    assert.strictEqual(held.op.withheld, true);
    assert.strictEqual(held.op.data, undefined, 'the payload went nowhere');
    assert.deepStrictEqual(refusedAtHost, [{ node: c.nodeId, reason: 'scope', count: 1 }]);
    // The pusher is told, with no record: what the host holds of it is outside the grant, so nothing is reverted.
    const [refusal] = errors.filter((error) => error.code === 'ALX_ERR_WRITE_REFUSED');
    assert.strictEqual(refusal.reason, 'scope');
    assert.strictEqual(refusal.sid, x);
    assert.strictEqual(refusal.own, true);
    assert.strictEqual(refusal.current, null);
    assert.deepStrictEqual(await c.get(x), { board: 'Other', title: 'edited offline' }, 'not reverted, not forgotten');
    await c.sync.awaitInSync();
    assert.strictEqual(c.sync.peers()[0].caughtUp, true);
  });

  it('should purge nothing behind the dialer with a purge refused by authorizeWrite, or withheld by beforeSend: a withheld scrub applies nowhere, a purge included', async (t2) => {
    const authorizeWrite = ({ op }) => op.type !== 'purge';
    const mesh = await createMesh(
      t2,
      ['H', 'A', 'B'],
      [
        ['A', 'H'],
        ['B', 'H'],
      ],
      createStorage,
      { unit: { access: 'public', scopes: '*', authorizeWrite } },
    );
    const [h, a, b] = ['H', 'A', 'B'].map((name) => mesh.get(name));
    const errors = [];
    a.sync.on('error', (error) => errors.push(error));
    await a.sync.awaitInitialReplication();
    await b.sync.awaitInitialReplication();
    const id = await h.insert({ title: 'keep me' });
    await settle([h, a, b]);
    await a.purge(id);
    await waitUntil(() => errors.some((error) => error.code === 'ALX_ERR_WRITE_REFUSED'));
    await settle([h, a, b]);
    assert.deepStrictEqual(await h.get(id), { title: 'keep me' }, 'the host refused it');
    assert.deepStrictEqual(await b.get(id), { title: 'keep me' }, 'B, behind the host, keeps the record');
    const [held] = h.log.entriesOf(id).filter((entry) => entry.op.type === 'purge');
    assert.strictEqual(held.skipped, true);
    assert.strictEqual(held.op.withheld, true);
    const [relayed] = b.log.entriesOf(id).filter((entry) => entry.op.type === 'purge');
    assert.strictEqual(relayed.skipped, true, 'B logged it as the no-op it is');
    assert.strictEqual(relayed.op.withheld, true);
    assert.deepStrictEqual(b.vector, h.vector, 'no gap');
    // A purge the dialer's beforeSend says no to: the host and the nodes behind it keep the record too.
    const keeper = await createMesh(
      t2,
      ['H2', 'A2', 'B2'],
      [
        ['A2', 'H2'],
        ['B2', 'H2'],
      ],
      createStorage,
      { nodes: { A2: { sync: { hooks: { beforeSend: ({ op }) => op.type !== 'purge' } } } } },
    );
    const [h2, a2, b2] = ['H2', 'A2', 'B2'].map((name) => keeper.get(name));
    await a2.sync.awaitInitialReplication();
    await b2.sync.awaitInitialReplication();
    const kept = await h2.insert({ title: 'mine to purge, here only' });
    await settle([h2, a2, b2]);
    await a2.purge(kept);
    await settle([h2, a2, b2]);
    assert.strictEqual(await a2.get(kept), null, 'purged on the dialer');
    assert.deepStrictEqual(await h2.get(kept), { title: 'mine to purge, here only' });
    assert.deepStrictEqual(await b2.get(kept), { title: 'mine to purge, here only' });
    assert.deepStrictEqual(h2.vector, a2.vector, 'no gap');
  });

  it('should send an op the dialer withholds in beforeSend as its header — a no-op at the host, no gap in the stream, the payload kept in the dialer’s log', async (t2) => {
    const mesh = await createMesh(t2, ['H', 'A'], [['A', 'H']], createStorage, {
      nodes: {
        A: { sync: { hooks: { beforeSend: ({ op, peer }) => !(op.data?.secret === true && peer.node !== null) } } },
      },
    });
    const [h, a] = ['H', 'A'].map((name) => mesh.get(name));
    await a.sync.awaitInitialReplication();
    const open = await a.insert({ n: 1 });
    const secret = await a.insert({ n: 2, secret: true });
    const after = await a.insert({ n: 3 });
    await settle([h, a]);
    assert.deepStrictEqual(await h.get(open), { n: 1 });
    assert.strictEqual(await h.get(secret), null, 'the withheld op landed nothing');
    assert.deepStrictEqual(await h.get(after), { n: 3 }, 'the stream went on past it');
    assert.deepStrictEqual(a.vector, h.vector, 'no gap');
    const entries = h.log.entriesOf(secret);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].scrubbed, true);
    assert.strictEqual(entries[0].skipped, true);
    assert.strictEqual(entries[0].op.data, undefined);
    assert.strictEqual(entries[0].op.scrubbed, true);
    assert.deepStrictEqual(a.log.entriesOf(secret)[0].op.data, { n: 2, secret: true }, 'the dialer’s log is whole');
    assert.deepStrictEqual(await a.get(secret), { n: 2, secret: true });
    // The host relays the header on: a node behind it sees no gap either.
    const b = await createStorage(t2, 'B', { sync: { connect: mesh.connect } });
    await b.sync.addNode({ url: 'mem://H' });
    await waitUntil(() => b.hasRecord(after));
    assert.strictEqual(await b.get(secret), null);
    assert.deepStrictEqual(await b.get(after), { n: 3 });
    assert.deepStrictEqual(b.vector, h.vector);
  });

  it('should hand a challenge under prove at a require host and refuse push, snapshot and changes until it is signed under the peer’s key (UNPROVEN), a wrong signature is BAD_PROOF; the dialer proves on its own', async (t2) => {
    const host = await createStorage(t2, 'H', { sync: { signatures: 'require' } });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const peer = await createSigner();
    const link = new MemoryLink(unit);
    const hello = await link.call('syncom/hello', { node: peer.id, version: 1 });
    assert.match(hello.challenge, /^[A-Za-z0-9_-]{43}$/);
    const op = await peer.sign({ seq: 1, ts: Date.now(), type: 'write', sid: 'p1', data: { n: 1 } });
    const unproven = (error) => isRefusal(error, 403, 'UNPROVEN');
    await assert.rejects(() => link.call('syncom/push', { ops: packOps([op]) }), unproven);
    await assert.rejects(() => link.call('syncom/snapshot', { cursor: null }), unproven);
    const failures = [];
    link.subscribe('syncom/changes', {}, { onError: (error) => failures.push(error) });
    await waitUntil(() => failures.length === 1);
    assert.ok(unproven(failures[0]));
    // A signature over another message, or under another key, proves nothing.
    const wrong = peer.signMessage(JSON.stringify([1, 'prove', 'other', host.nodeId, peer.id]));
    await assert.rejects(
      () => link.call('syncom/prove', { sig: wrong }),
      (error) => isRefusal(error, 403, 'BAD_PROOF'),
    );
    await assert.rejects(
      () => link.call('syncom/prove', {}),
      (error) => isRefusal(error, 400, 'BAD_PROOF'),
    );
    const other = await createSigner();
    const stranger = other.signMessage(JSON.stringify([1, 'prove', hello.challenge, host.nodeId, peer.id]));
    await assert.rejects(
      () => link.call('syncom/prove', { sig: stranger }),
      (error) => isRefusal(error, 403, 'BAD_PROOF'),
    );
    const sig = peer.signMessage(JSON.stringify([1, 'prove', hello.challenge, host.nodeId, peer.id]));
    assert.deepStrictEqual(await link.call('syncom/prove', { sig }), { proven: true });
    assert.strictEqual((await link.call('syncom/push', { ops: packOps([op]) })).applied, 1);
    assert.deepStrictEqual(await host.get('p1'), { n: 1 });
    // A second hello is a new challenge: proven again, or refused again.
    await link.call('syncom/hello', { node: peer.id, version: 1 });
    await assert.rejects(() => link.call('syncom/snapshot', { cursor: null }), unproven);

    // The dialing side proves by itself: two signing nodes under 'require' converge.
    const mesh = await createMesh(t2, ['S', 'C'], [['C', 'S']], createStorage, {
      sync: { signatures: 'require' },
    });
    const [s, c] = ['S', 'C'].map((name) => mesh.get(name));
    const id = await c.insert({ n: 2 });
    await settle([s, c]);
    assert.deepStrictEqual(await s.get(id), { n: 2 });
    // `prove: true` on a verify host asks the same; without the signing plugin it cannot be asked.
    const verifying = await createStorage(t2, 'V');
    const asking = new MemoryLink(verifying.sync.unit({ access: 'public', scopes: '*', prove: true }));
    const greeted = await asking.call('syncom/hello', { node: peer.id, version: 1 });
    assert.match(greeted.challenge, /^[A-Za-z0-9_-]{43}$/);
    assert.throws(() => verifying.sync.unit({ prove: 'yes' }), { name: 'ArgumentError' });
    // The lean core with the sync and host plugins alone: no key to prove.
    const { createDatabase: lean } = require('../src/index.js');
    const { sync: syncPlugin } = require('../src/sync/sync.js');
    const { host: hostPlugin } = require('../src/host/host.js');
    const unsigned = await lean({ engine, path: `${t2.name}/U`, logger: false, plugins: [syncPlugin, hostPlugin] });
    t2.after(() => unsigned.close().catch(() => {}));
    assert.throws(() => unsigned.sync.unit({ prove: true }), { name: 'ArgumentError', message: /signing plugin/ });
    assert.strictEqual(typeof unsigned.sync.unit({}).hello, 'object', 'off by default without require');
  });

  it('should send nothing to a host that asks for proof before the proof: a push that comes meanwhile waits for it', async (t2) => {
    const host = await createStorage(t2, 'H');
    const unit = host.sync.unit({ access: 'public', scopes: '*', prove: true });
    // The proof is held at the host until the dialer has written; every push says whether it came after the proof.
    let release = null;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    let isProven = false;
    const pushed = [];
    const gated = {
      ...unit,
      prove: {
        ...unit.prove,
        handler: async (context, args) => {
          await held;
          const answer = await unit.prove.handler(context, args);
          isProven = true;
          return answer;
        },
      },
      push: {
        ...unit.push,
        handler: (context, args) => {
          pushed.push(isProven);
          return unit.push.handler(context, args);
        },
      },
    };
    let link = null;
    const dialer = await createStorage(t2, 'D', {
      sync: { connect: () => (link = new MemoryLink(gated)), autoStart: false },
    });
    const errors = [];
    dialer.sync.on('error', (error) => errors.push(`${error.code} ${error.reason ?? ''}`));
    await dialer.sync.addNode({ url: 'mem://H' });
    await dialer.sync.start();
    await waitUntil(() => link?.calls.includes('syncom/prove'));
    // Greeted, not proven: an op lands, and its push is due at once.
    const id = await dialer.insert({ n: 1 });
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(pushed, [], 'nothing pushed before the proof');
    release();
    await waitUntil(() => host.hasRecord(id));
    assert.ok(pushed.length > 0 && pushed.every(Boolean), `every push after the proof: ${JSON.stringify(pushed)}`);
    assert.deepStrictEqual(errors, []);
  });

  it('should take scopes back with revoke on the host — the peer is told (REVOKED), its grant and its registry entry narrow, what it held of them is forgotten, the next hello says revoked', async (t2) => {
    const mesh = await createMesh(t2, ['H', 'C'], [['C', 'H']], createStorage, {
      sync: { scope },
      scopes: { C: ['A', 'B'] },
    });
    const [h, c] = ['H', 'C'].map((name) => mesh.get(name));
    await c.sync.awaitInitialReplication();
    const a1 = await h.insert({ $type: 'A', n: 1 });
    const b1 = await h.insert({ $type: 'B', n: 1 });
    const mine = await c.insert({ $type: 'B', n: 2 });
    await settle([h, c]);
    assert.deepStrictEqual(await c.get(b1), { $type: 'B', n: 1 });
    assert.deepStrictEqual(await h.get(mine), { $type: 'B', n: 2 });
    const errors = [];
    c.sync.on('error', (error) => errors.push(error));
    const revokes = [];
    h.sync.on('revoke', (event) => revokes.push(event));
    await assert.rejects(() => h.sync.revoke('', ['B']), { name: 'ArgumentError' });
    await assert.rejects(() => h.sync.revoke(c.nodeId, []), { name: 'ArgumentError' });
    await assert.rejects(() => h.sync.revoke(c.nodeId, [7]), { name: 'ArgumentError' });
    await assert.rejects(() => h.sync.revoke(c.nodeId, ['@B']), { name: 'ArgumentError' });
    await h.sync.revoke(c.nodeId, ['B']);
    assert.deepStrictEqual(revokes, [{ node: c.nodeId, scopes: ['B'] }]);
    await waitUntil(() => errors.some((error) => error.code === 'ALX_ERR_REVOKED'));
    const [revoked] = errors.filter((error) => error.code === 'ALX_ERR_REVOKED');
    assert.deepStrictEqual(revoked.scopes, ['B']);
    assert.strictEqual(revoked.node, h.nodeId);
    const [entry] = c.sync.listNodes();
    assert.deepStrictEqual([entry.scopes, entry.granted], [['A', 'B'], ['A']], 'it asks for both, and lives by one');
    await waitUntil(() => !c.hasRecord(b1) && !c.hasRecord(mine));
    assert.strictEqual(await c.get(b1), null, 'forgotten here');
    assert.strictEqual(await c.get(mine), null, 'its own too');
    assert.deepStrictEqual(await c.get(a1), { $type: 'A', n: 1 }, 'the other scope stays');
    assert.deepStrictEqual(await h.get(mine), { $type: 'B', n: 2 }, 'no op reached the host: it keeps the record');
    // The feed is open again under the new grant: A ops come, B ops do not.
    await waitUntil(() => c.sync.peers()[0].subscribed);
    const a2 = await h.insert({ $type: 'A', n: 2 });
    const b2 = await h.insert({ $type: 'B', n: 2 });
    await waitUntil(() => c.hasRecord(a2));
    await sleep(30);
    assert.strictEqual(c.hasRecord(b2), false);
    // A hello after the fact says what was taken back, and grants less: the registry stays narrow.
    await c.sync.enableNode('mem://H', false);
    await c.sync.addNode({ url: 'mem://H2' }).catch(() => {});
    await c.sync.removeNode('mem://H2').catch(() => {});
    await c.sync.enableNode('mem://H', true);
    await c.sync.awaitInitialReplication();
    assert.deepStrictEqual(c.sync.listNodes()[0].granted, ['A']);
    const probe = new MemoryLink(mesh.units.get('H'));
    const hello = await probe.call('syncom/hello', { node: c.nodeId, version: 1, scopes: ['A', 'B'], scoped: true });
    assert.deepStrictEqual(hello.revoked, ['B']);
    assert.strictEqual(
      h.sync.hosted().some((feed) => feed.node === c.nodeId && feed.scopes?.includes('B')),
      false,
    );
    // A peer with an `onRevoke` hook decides itself: nothing is forgotten without its say.
    const keeping = [];
    const k = await createStorage(t2, 'K', {
      sync: { connect: mesh.connect, scope, hooks: { onRevoke: (event) => void keeping.push(event) } },
    });
    await k.sync.addNode({ url: 'mem://H', scopes: ['A', 'B'] });
    await k.sync.awaitInitialReplication();
    assert.deepStrictEqual(await k.get(b1), { $type: 'B', n: 1 });
    h.sync.revoke(k.nodeId, ['B']);
    await waitUntil(() => keeping.length === 1);
    assert.deepStrictEqual(keeping[0], { url: 'mem://H', node: h.nodeId, scopes: ['B'], durable: true });
    await sleep(30);
    assert.deepStrictEqual(await k.get(b1), { $type: 'B', n: 1 }, 'kept: the hook said nothing of forgetting');
    assert.deepStrictEqual(k.sync.listNodes()[0].granted, ['A']);
  });

  it('should keep the global records at the peer on a revoke of the last scope — its feed and its bootstrap ask for no scope, never a scoped record', async (t2) => {
    const mesh = await createMesh(
      t2,
      ['H', 'C', 'E'],
      [
        ['C', 'H'],
        ['E', 'H'],
      ],
      createStorage,
      {
        sync: { scope },
        scopes: { C: ['A'], E: [] },
      },
    );
    const [h, c, e] = ['H', 'C', 'E'].map((name) => mesh.get(name));
    const errors = [];
    c.sync.on('error', (error) => errors.push(error));
    await c.sync.awaitInitialReplication();
    const a1 = await h.insert({ $type: 'A', n: 1 });
    const g1 = await h.insert({ n: 'global 1' });
    await waitUntil(() => c.hasRecord(a1) && c.hasRecord(g1));
    h.sync.revoke(c.nodeId, ['A']);
    await waitUntil(() => errors.some((error) => error.code === 'ALX_ERR_REVOKED'));
    await waitUntil(() => !c.hasRecord(a1));
    assert.deepStrictEqual(c.sync.listNodes()[0].granted, [], 'it is left with none');
    // The feed opens again under the grant of no scope: the global records still come, the revoked never.
    await waitUntil(() => c.sync.peers()[0].subscribed);
    const a2 = await h.insert({ $type: 'A', n: 2 });
    const g2 = await h.insert({ n: 'global 2' });
    await waitUntil(() => c.hasRecord(g2));
    await sleep(30);
    assert.strictEqual(c.hasRecord(a2), false, 'a revoked scope never comes back');
    assert.strictEqual(c.sync.peers()[0].terminal, false, 'the peer is not refused for good');
    assert.deepStrictEqual(
      errors.filter((error) => error.code !== 'ALX_ERR_REVOKED'),
      [],
      'no refusal after the revoke',
    );
    // A node granted no scope from the start bootstraps the global records and nothing scoped.
    // What was written since comes by its feed: the replication it began with was over long before.
    await e.sync.awaitInitialReplication();
    await waitUntil(() => e.hasRecord(g1) && e.hasRecord(g2));
    assert.strictEqual(e.hasRecord(a1) || e.hasRecord(a2), false);
    // On the wire: no scope asked is the grant; a named scope none of which is granted is still 403.
    const probe = new MemoryLink(mesh.units.get('H'));
    await probe.call('syncom/hello', { node: 'empty', version: 1, scopes: [], scoped: true });
    const asked = await probe.call('syncom/snapshot', { scopes: [] });
    const omitted = await probe.call('syncom/snapshot', {});
    const ids = (page) => page.records.map((record) => record.sid).sort();
    assert.deepStrictEqual(ids(asked), ids(omitted));
    assert.deepStrictEqual(ids(asked), [g1, g2].sort());
    await assert.rejects(probe.call('syncom/snapshot', { scopes: ['A'] }), refusalOf(403, 'SCOPES'));
    // An empty list asks for no scope whatever the grant: the global records alone, never the grant's scopes.
    const scoped = new MemoryLink(mesh.units.get('H'));
    await scoped.call('syncom/hello', { node: 'scoped', version: 1, scopes: ['A'], scoped: true });
    assert.deepStrictEqual(ids(await scoped.call('syncom/snapshot', { scopes: [] })), [g1, g2].sort());
    assert.deepStrictEqual(ids(await scoped.call('syncom/snapshot', {})), [a1, a2, g1, g2].sort());
    const all = new MemoryLink(mesh.units.get('H'));
    await all.call('syncom/hello', { node: 'all', version: 1, scopes: ['*'], scoped: true });
    assert.deepStrictEqual(ids(await all.call('syncom/snapshot', { scopes: [] })), [g1, g2].sort());
    assert.deepStrictEqual(ids(await all.call('syncom/snapshot', {})), [a1, a2, g1, g2].sort());
  });

  it('should let a thin client read a host’s records in its scopes with query and count, capped by rowsPerQuery; off by default', async (t2) => {
    const schema = { entities: { Task: { index: ['status', 'priority'] } } };
    const host = await createStorage(t2, 'H', { schema, sync: { scope } });
    for (let i = 1; i <= 6; i++) {
      await host.insert({ $type: 'Task', status: i % 2 ? 'open' : 'done', priority: i, tenant: i <= 3 ? 'A' : 'B' });
    }
    const off = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*' }));
    await off.call('syncom/hello', { node: 'thin', version: 1, direction: 'pull' });
    assert.strictEqual(off.call.length, 2);
    await assert.rejects(
      () => off.call('syncom/query', { entity: 'Task' }),
      (error) => error.code === 404,
    );
    const unit = host.sync.unit({ access: 'public', scopes: '*', query: true, limits: { rowsPerQuery: 4 } });
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'thin', version: 1, direction: 'pull' });
    const { rows } = await link.call('syncom/query', {
      entity: 'Task',
      query: { status: 'open' },
      order: [{ field: 'priority', desc: true }],
      limit: 2,
    });
    assert.deepStrictEqual(
      rows.map((row) => row.priority),
      [5, 3],
    );
    assert.ok(typeof rows[0].sid === 'string');
    const page = await link.call('syncom/query', { entity: 'Task', order: ['priority'], limit: 2, offset: 2 });
    assert.deepStrictEqual(
      page.rows.map((row) => row.priority),
      [3, 4],
    );
    const capped = await link.call('syncom/query', { entity: 'Task', order: ['priority'], limit: 100 });
    assert.strictEqual(capped.rows.length, 4, 'rowsPerQuery caps the window');
    assert.deepStrictEqual(await link.call('syncom/count', { entity: 'Task', query: { status: 'done' } }), {
      count: 3,
      capped: false,
    });
    assert.deepStrictEqual(await link.call('syncom/count', { entity: 'Task' }), { count: 6, capped: false });
    // A scoped peer reads its scope's rows alone — by the host's scope function over the row.
    const scoped = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*', query: true }));
    await scoped.call('syncom/hello', { node: 'tenant', version: 1, scopes: ['Task'], scoped: true });
    assert.strictEqual((await scoped.call('syncom/query', { entity: 'Task' })).rows.length, 6);
    const elsewhere = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*', query: true }));
    await elsewhere.call('syncom/hello', { node: 'other', version: 1, scopes: ['Other'], scoped: true });
    assert.deepStrictEqual(await elsewhere.call('syncom/query', { entity: 'Task' }), { rows: [], capped: false });
    assert.deepStrictEqual(await elsewhere.call('syncom/count', { entity: 'Task' }), { count: 0, capped: false });
    // Refusals by code: no entity, a query that is no object, an order that is no field.
    const bad = (error) => isRefusal(error, 400, 'BAD_QUERY');
    await assert.rejects(() => link.call('syncom/query', {}), bad);
    await assert.rejects(() => link.call('syncom/query', { entity: 'Task', query: 7 }), bad);
    await assert.rejects(() => link.call('syncom/query', { entity: 'Task', order: [7] }), bad);
    assert.throws(() => host.sync.unit({ query: 'yes' }), { name: 'ArgumentError' });
    assert.throws(() => host.sync.unit({ limits: { rowsPerQuery: 0 } }), { name: 'ArgumentError' });
    // Without the query plugin the host answers QUERY_DISABLED… through the same door: the unit has no procedures.
    assert.strictEqual(host.sync.unit({ access: 'public', scopes: '*' }).query, undefined);
  });

  it('should hand no sealed record to a peer through query and count: a collection with sealed records answers the plain ones alone, its count too', async (t2) => {
    const schema = { entities: { Note: { index: ['tag'] } } };
    const host = await createStorage(t2, 'HS', { schema, sync: {} });
    await host.insert({ $type: 'Note', tag: 'a', secret: 'plain' });
    const sealed = await host.insert({ $type: 'Note', tag: 'b', secret: 'SEALED' }, { encrypted: true });
    assert.strictEqual((await host.get(sealed)).secret, 'SEALED', 'the key holder reads it');
    assert.strictEqual(await host.Note.count({}), 2, 'the facade counts it');
    const link = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*', query: true }));
    await link.call('syncom/hello', { node: 'thin', version: 1, direction: 'pull' });
    const { rows } = await link.call('syncom/query', { entity: 'Note' });
    assert.deepStrictEqual(
      rows.map((row) => row.secret),
      ['plain'],
    );
    const ordered = await link.call('syncom/query', { entity: 'Note', order: ['tag'], limit: 10 });
    assert.deepStrictEqual(
      ordered.rows.map((row) => row.tag),
      ['a'],
    );
    assert.deepStrictEqual(await link.call('syncom/count', { entity: 'Note' }), { count: 1, capped: false });
    // No oracle: a query by the sealed record's field counts nothing.
    assert.deepStrictEqual(await link.call('syncom/count', { entity: 'Note', query: { secret: 'SEALED' } }), {
      count: 0,
      capped: false,
    });
    assert.deepStrictEqual(await link.call('syncom/query', { entity: 'Note', query: { tag: 'b' } }), {
      rows: [],
      capped: false,
    });
    // A scoped peer the same.
    const scoped = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*', query: true }));
    await scoped.call('syncom/hello', { node: 'tenant', version: 1, scopes: ['Note'], scoped: true });
    assert.strictEqual((await scoped.call('syncom/query', { entity: 'Note' })).rows.length, 1);
    assert.deepStrictEqual(await scoped.call('syncom/count', { entity: 'Note' }), { count: 1, capped: false });
  });

  it('should refuse a $regex on the remote path (400 BAD_QUERY, reason REGEX) unless the unit allows it; a nested quantifier is refused under safe', async (t2) => {
    const host = await createStorage(t2, 'HR', { schema: { entities: { Task: { index: ['status'] } } }, sync: {} });
    await host.insert({ $type: 'Task', status: 'open', title: 'alpha' });
    await host.insert({ $type: 'Task', status: 'open', title: 'beta' });
    const linkTo = async (options) => {
      const link = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*', ...options }));
      await link.call('syncom/hello', { node: 'thin', version: 1 });
      return link;
    };
    const regex = (error) => isRefusal(error, 400, 'REGEX');
    // Off by default: a $regex anywhere in the query — the top level, under $or, under $not, under $elemMatch.
    const off = await linkTo({ query: true });
    await assert.rejects(() => off.call('syncom/query', { entity: 'Task', query: { title: { $regex: '^a' } } }), regex);
    await assert.rejects(
      () => off.call('syncom/query', { entity: 'Task', query: { $or: [{ status: 'x' }, { title: { $regex: 'a' } }] } }),
      regex,
    );
    await assert.rejects(
      () => off.call('syncom/count', { entity: 'Task', query: { title: { $not: { $regex: 'a', $options: 'i' } } } }),
      regex,
    );
    assert.deepStrictEqual(await off.call('syncom/count', { entity: 'Task', query: { status: 'open' } }), {
      count: 2,
      capped: false,
    });
    // Allowed: any pattern runs.
    const any = await linkTo({ query: { regex: true } });
    const { rows } = await any.call('syncom/query', { entity: 'Task', query: { title: { $regex: '^(a+)+$' } } });
    assert.strictEqual(rows.length, 0);
    assert.strictEqual(
      (await any.call('syncom/query', { entity: 'Task', query: { title: { $regex: '^al' } } })).rows.length,
      1,
    );
    // Safe: a plain pattern runs, a nested quantifier, a backreference, a lookaround is refused.
    const safe = await linkTo({ query: { regex: 'safe' } });
    assert.strictEqual(
      (await safe.call('syncom/query', { entity: 'Task', query: { title: { $regex: '^al.*a$' } } })).rows.length,
      1,
    );
    await assert.rejects(
      () => safe.call('syncom/query', { entity: 'Task', query: { title: { $regex: '^(a+)+$' } } }),
      regex,
    );
    await assert.rejects(
      () => safe.call('syncom/count', { entity: 'Task', query: { title: { $regex: '(a)\\1' } } }),
      regex,
    );
    await assert.rejects(
      () => safe.call('syncom/count', { entity: 'Task', query: { title: { $regex: 'a(?=b)' } } }),
      regex,
    );
    assert.throws(() => host.sync.unit({ query: { regex: 'maybe' } }), { name: 'ArgumentError' });
    assert.throws(() => host.sync.unit({ query: { nope: true } }), { name: 'ArgumentError' });
    assert.throws(() => host.sync.unit({ query: 'yes' }), { name: 'ArgumentError' });
  });

  it('should run a safe $regex from the wire over the first thousand characters of a value, the application’s own over all of it', async (t2) => {
    const host = await createStorage(t2, 'HP', { schema: { entities: { Doc: {} } }, sync: {} });
    const long = `${'x'.repeat(2000)}needle`;
    await host.insert({ $type: 'Doc', body: long });
    await host.insert({ $type: 'Doc', body: 'a needle near the start' });
    const link = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*', query: { regex: 'safe' } }));
    await link.call('syncom/hello', { node: 'thin', version: 1 });
    const wire = await link.call('syncom/query', {
      entity: 'Doc',
      query: { body: { $regex: 'needle', $options: 'i' } },
    });
    assert.deepStrictEqual(
      wire.rows.map((row) => row.body),
      ['a needle near the start'],
      'past the thousandth character a peer’s pattern reads nothing',
    );
    // The application's own query reads the whole value, and a cached result of one is never the other's.
    const local = await host.Doc.select({ body: { $regex: 'needle' } }).fetch();
    assert.strictEqual(local.length, 2);
    const again = await link.call('syncom/count', { entity: 'Doc', query: { body: { $regex: 'needle' } } });
    assert.deepStrictEqual(again, { count: 1, capped: false });
    // A malformed pattern or flag is the peer's mistake: 400, never a throw on the host.
    await assert.rejects(
      () => link.call('syncom/query', { entity: 'Doc', query: { body: { $regex: 'a', $options: 'q' } } }),
      (error) => error.code === 400,
    );
    const { MATCHED_PREFIX } = require('../src/query/safe-regex.js');
    assert.strictEqual(MATCHED_PREFIX, 1000);
  });

  it('should walk the cursor of a scoped query until the window is full or the read budget is spent: a tenant past the first rows reads its rows; capped says when the budget ended it', async (t2) => {
    const schema = { entities: { Task: { index: ['n'] } } };
    const tenantOf = (id, data) => data.tenant ?? '*';
    const host = await createStorage(t2, 'HT', { schema, sync: { scope: tenantOf } });
    // Six hundred rows of B, then five of A: the first rows of the entity are another tenant's.
    for (let i = 1; i <= 600; i++) await host.insert({ $type: 'Task', tenant: 'B', n: i });
    for (let i = 601; i <= 605; i++) await host.insert({ $type: 'Task', tenant: 'A', n: i });
    // A budget that reaches them: the walk goes past the first six hundred and answers A's five, a page of them
    // too; the budget bounds the rows READ, the window what goes out.
    const link = new MemoryLink(
      host.sync.unit({ access: 'public', scopes: '*', query: true, limits: { rowsPerQuery: 1000 } }),
    );
    await link.call('syncom/hello', { node: 'tenant-a', version: 1, scopes: ['A'], scoped: true });
    const all = await link.call('syncom/query', { entity: 'Task', order: ['n'], limit: 10 });
    assert.deepStrictEqual(
      all.rows.map((row) => row.n),
      [601, 602, 603, 604, 605],
      'the walk went past the first six hundred',
    );
    assert.strictEqual(all.capped, false, 'the cursor ran out before the budget did');
    const page = await link.call('syncom/query', { entity: 'Task', order: ['n'], limit: 2, offset: 2 });
    assert.deepStrictEqual(
      page.rows.map((row) => row.n),
      [603, 604],
    );
    assert.deepStrictEqual(await link.call('syncom/count', { entity: 'Task' }), { count: 5, capped: false });
    // The default budget (500) ends the walk before A's rows (read in the index's order): nothing comes, and
    // capped says so — never a silent zero.
    const tight = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*', query: true }));
    await tight.call('syncom/hello', { node: 'tenant-a2', version: 1, scopes: ['A'], scoped: true });
    const cut = await tight.call('syncom/query', { entity: 'Task', order: ['n'], limit: 10 });
    assert.deepStrictEqual(cut, { rows: [], capped: true });
    assert.deepStrictEqual(await tight.call('syncom/count', { entity: 'Task', order: ['n'] }), {
      count: 0,
      capped: true,
    });
    // A tenant whose rows come first: the walk stops once the window is full, never capped; a count reads to the
    // budget and says it was cut.
    const b = new MemoryLink(
      host.sync.unit({ access: 'public', scopes: '*', query: true, limits: { rowsPerQuery: 300 } }),
    );
    await b.call('syncom/hello', { node: 'tenant-b', version: 1, scopes: ['B'], scoped: true });
    const firstB = await b.call('syncom/query', { entity: 'Task', order: ['n'], limit: 3 });
    assert.deepStrictEqual(
      firstB.rows.map((row) => row.n),
      [1, 2, 3],
    );
    assert.strictEqual(firstB.capped, false);
    assert.deepStrictEqual(await b.call('syncom/count', { entity: 'Task', order: ['n'] }), {
      count: 300,
      capped: true,
    });
  });

  it('should let go of a session when its client’s socket closes: connections gone leave no session to tell', async (t2) => {
    const host = await createStorage(t2, 'HS2', { sync: {} });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const links = [];
    for (let i = 0; i < 5; i++) {
      const link = new MemoryLink(unit);
      await link.call('syncom/hello', { node: 'c', version: 1, scopes: ['A'], scoped: true });
      links.push(link);
    }
    assert.deepStrictEqual(host.sync.sessions(), [{ node: 'c', connections: 5 }]);
    for (let i = 0; i < 4; i++) links[i].disconnect();
    assert.deepStrictEqual(
      host.sync.sessions(),
      [{ node: 'c', connections: 1 }],
      'four sockets gone, four sessions gone',
    );
    // A reconnect is the socket's new client greeted again: one session, not two.
    links[4].disconnect();
    assert.deepStrictEqual(host.sync.sessions(), []);
    await links[4].reconnect();
    await links[4].call('syncom/hello', { node: 'c', version: 1, scopes: ['A'], scoped: true });
    assert.deepStrictEqual(host.sync.sessions(), [{ node: 'c', connections: 1 }]);
    // A closed link the same.
    links[4].close();
    assert.deepStrictEqual(host.sync.sessions(), [], 'nothing to tell: a revoke reaches no ghost');
    host.sync.revoke('c', ['A']);
    assert.deepStrictEqual(host.sync.sessions(), []);
  });

  it('should say of a read that failed what was asked wrong, and nothing of its own: a medium’s words stay in its log', async (t2) => {
    const lines = [];
    const logger = { debug() {}, info() {}, warn() {}, error: (line) => lines.push([line.event, line.err.message]) };
    const host = await createStorage(t2, 'HS4', { logger, schema: { entities: { Task: {} } }, sync: {} });
    const link = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*', query: true }));
    await link.call('syncom/hello', { node: 'thin', version: 1 });
    await assert.rejects(() => link.call('syncom/query', { entity: 'Task', query: { n: { $near: 1 } } }), {
      code: 400,
      message: /unknown operator \$near/,
    });
    const words = "ENOENT: no such file or directory, open '/srv/app/data/r.json'";
    const failing = () => Promise.reject(Object.assign(new Error(words), { code: 'ENOENT' }));
    Object.defineProperty(host, CURSOR, { value: () => ({ limit: () => ({ fetch: failing }), count: failing }) });
    for (const procedure of ['query', 'count']) {
      await assert.rejects(
        () => link.call(`syncom/${procedure}`, { entity: 'Task' }),
        (error) => isRefusal(error, 500, 'READ_FAILED') && !error.message.includes('/srv'),
      );
    }
    assert.deepStrictEqual(lines, Array(2).fill(['sync.read.failed', words]));
  });

  it('should leave nothing on the client from a hello carried by a read: the next changes or push is 428 HELLO_FIRST, so every live session is one revoke reaches', async (t2) => {
    const host = await createStorage(t2, 'HS3', { schema: { entities: { Task: {} } }, sync: {} });
    await host.insert({ $type: 'Task', n: 1 });
    const link = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*', query: true }));
    const hello = { node: 'thin', version: 1 };
    const { rows } = await link.call('syncom/query', { hello, entity: 'Task' });
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(greetedOn(link), undefined, 'nothing left on the client');
    assert.deepStrictEqual(host.sync.sessions(), [], 'no session for a read');
    const first = (error) => isRefusal(error, 428, 'HELLO_FIRST');
    await assert.rejects(
      () =>
        link.call('syncom/push', {
          ops: packOps([{ origin: 'thin', seq: 1, ts: 1, type: 'write', sid: 'x', data: {} }]),
        }),
      first,
    );
    await assert.rejects(() => link.call('syncom/count', { entity: 'Task' }), first, 'a read without its hello');
    assert.deepStrictEqual(await link.call('syncom/count', { hello, entity: 'Task' }), { count: 1, capped: false });
    assert.strictEqual(greetedOn(link), undefined);
    // A hello said on the socket: a session, which a revoke reaches.
    await link.call('syncom/hello', hello);
    assert.deepStrictEqual(host.sync.sessions(), [{ node: 'thin', connections: 1 }]);
  });

  it('should join an unproven hello to no room under prove and hand it no presence; its presence update is refused (unproven)', async (t2) => {
    // A verifying host asking for the proof (`prove: true`): the presence under test is unsigned, as it may be there.
    const host = await createStorage(t2, 'HP', { sync: {} });
    const unit = host.sync.unit({ access: 'public', scopes: '*', prove: true });
    const refused = [];
    host.sync.on('refused', (event) => refused.push(event.reason));
    const peer = await createSigner();
    const link = new MemoryLink(unit);
    const hello = await link.call('syncom/hello', { node: peer.id, version: 1, scopes: ['A'], scoped: true });
    assert.strictEqual(link.client.rooms.size, 0, 'no room before the proof');
    link.send('syncom/presence', { p: 1, scope: 'A', s: [[peer.id, 1, Date.now(), { name: 'early' }]] });
    await waitUntil(() => refused.length >= 1);
    assert.deepStrictEqual(refused, ['PRESENCE_UNPROVEN']);
    // Proven: the rooms joined, the update taken.
    const sig = peer.signMessage(JSON.stringify([1, 'prove', hello.challenge, host.nodeId, peer.id]));
    assert.deepStrictEqual(await link.call('syncom/prove', { sig }), { proven: true });
    assert.deepStrictEqual([...link.client.rooms], ['syncom:A']);
    link.send('syncom/presence', { p: 1, scope: 'A', s: [[peer.id, 2, Date.now(), { name: 'late' }]] });
    await sleep(30);
    assert.strictEqual(refused.length, 1, 'nothing refused after the proof');
    // A hello again is a new challenge: the rooms left to the proof again.
    const other = new MemoryLink(unit);
    await other.call('syncom/hello', { node: peer.id, version: 1, scopes: ['A'], scoped: true });
    assert.strictEqual(other.client.rooms.size, 0);
  });

  it('should serve a blob to a peer that names a record in its scopes holding the digest; a digest alone, a record out of scope, a sealed one or one forgotten is BLOB_NOT_FOUND; allow.blob any serves by digest', async (t2) => {
    const { DB } = require('../src/symbols.js');
    const { hashBytes } = require('../src/crypto/digest.js');
    const { FIELD } = require('../src/attachments/attachments.js');
    const { FIELD: ATTACHMENTS_FIELD } = require('../src/blobs/register.js');
    assert.strictEqual(FIELD, ATTACHMENTS_FIELD, 'one field name on both sides');
    const host = await createStorage(t2, 'HB', { sync: { scope } });
    const bytes = new Uint8Array(64).fill(7);
    const digest = await hashBytes(bytes);
    await host[DB].blobs.put(digest, bytes);
    const register = { digest, type: 'application/octet-stream', length: 64 };
    const inA = await host.insert({ $type: 'A', [`${FIELD}/f`]: register });
    const inB = await host.insert({ $type: 'B', [`${FIELD}/f`]: register });
    const sealed = await host.insert({ $type: 'A', [`${FIELD}/f`]: register }, { encrypted: true });
    const link = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*' }));
    await link.call('syncom/hello', { node: 'tenant-a', version: 1, scopes: ['A'], scoped: true });
    const notFound = (error) => isRefusal(error, 404, 'BLOB_NOT_FOUND');
    const served = await link.call('syncom/blob', { digest, sid: inA, name: 'f' });
    assert.strictEqual(served.size, 64);
    await assert.rejects(() => link.call('syncom/blob', { digest }), notFound, 'a digest alone');
    await assert.rejects(() => link.call('syncom/blob', { digest, sid: inB, name: 'f' }), notFound, 'out of scope');
    await assert.rejects(() => link.call('syncom/blob', { digest, sid: sealed, name: 'f' }), notFound, 'sealed');
    await assert.rejects(() => link.call('syncom/blob', { digest, sid: inA, name: 'g' }), notFound, 'another name');
    await assert.rejects(() => link.call('syncom/blob', { digest, sid: 'nope', name: 'f' }), notFound, 'no record');
    await assert.rejects(
      () => link.call('syncom/blob', { digest: 'e'.repeat(64), sid: inA, name: 'f' }),
      notFound,
      'another digest than the record names',
    );
    await host.forget(inA);
    await assert.rejects(() => link.call('syncom/blob', { digest, sid: inA, name: 'f' }), notFound, 'forgotten');
    // A grant of everything reads B's; `any` serves by digest alone; off refuses by code.
    const all = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*' }));
    await all.call('syncom/hello', { node: 'all', version: 1, scoped: true });
    assert.strictEqual((await all.call('syncom/blob', { digest, sid: inB, name: 'f' })).size, 64);
    await assert.rejects(() => all.call('syncom/blob', { digest }), notFound);
    const any = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*', allow: { blob: 'any' } }));
    await any.call('syncom/hello', { node: 'trusted', version: 1, scoped: true });
    assert.strictEqual((await any.call('syncom/blob', { digest })).size, 64);
    assert.throws(() => host.sync.unit({ allow: { blob: 'nope' } }), { name: 'ArgumentError' });
    // The dialer names the record for the host: fetchBlob(digest, { sid, name }) through a mesh.
    const mesh = await createMesh(t2, ['H2', 'C'], [['C', 'H2']], createStorage, { sync: { scope } });
    const [h2, c] = ['H2', 'C'].map((name) => mesh.get(name));
    await h2[DB].blobs.put(digest, bytes);
    const named = await h2.insert({ $type: 'A', [`${FIELD}/f`]: register });
    await settle([h2, c]);
    const fetched = await c.sync.fetchBlob(digest, { sid: named, name: 'f' });
    assert.deepStrictEqual(fetched, { size: 64, via: 'mem://H2' });
    assert.strictEqual((await c.sync.fetchBytes(digest, { sid: named, name: 'f' })).length, 64);
    await assert.rejects(() => c.sync.fetchBlob(digest), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
    await assert.rejects(() => c.sync.fetchBlob(digest, { sid: named }), { name: 'ArgumentError' });
  });

  it('should scrub an op flagged scrubbed that still carries a payload before it is logged or relayed', async (t2) => {
    const host = await createStorage(t2, 'HX', { sync: {} });
    const link = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*' }));
    await link.call('syncom/hello', { node: 'probe', version: 1 });
    const op = {
      origin: 'probe',
      seq: 1,
      ts: Date.now(),
      type: 'write',
      sid: 'x',
      data: { secret: 1 },
      scrubbed: true,
    };
    const answer = await link.call('syncom/push', { ops: packOps([op]) });
    assert.strictEqual(answer.skipped, 1);
    assert.strictEqual(host.hasRecord('x'), false);
    const [held] = host.log.entriesOf('x');
    assert.strictEqual(held.skipped, true);
    assert.strictEqual(held.scrubbed, true);
    assert.strictEqual(held.op.data, undefined, 'the payload went with the flag');
    assert.strictEqual(held.op.scrubbed, true);
    // Relayed as a header: a peer behind the host reads no payload either.
    const probe = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*' }));
    await probe.call('syncom/hello', { node: 'behind', version: 1 });
    const pages = [];
    probe.subscribe('syncom/changes', {}, { lastEventId: host.log.formatId(0), onData: (value) => pages.push(value) });
    await waitUntil(() => pages.some((page) => page.ops?.length > 0));
    const [row] = pages.find((page) => page.ops?.length > 0).ops;
    assert.strictEqual(row[6], null, 'no payload on the wire');
    assert.strictEqual(row[19], 1, 'flagged scrubbed (slot 20)');
  });

  it('should run beforeSend on a hosted feed’s page too: the peer gets the header, the host’s log keeps the payload', async (t2) => {
    const beforeSend = ({ op }) => op.data?.secret !== true;
    const mesh = await createMesh(t2, ['H', 'C'], [['C', 'H']], createStorage, {
      nodes: { H: { sync: { hooks: { beforeSend } } } },
    });
    const [h, c] = ['H', 'C'].map((name) => mesh.get(name));
    await c.sync.awaitInitialReplication();
    const secret = await h.insert({ secret: true, n: 1 });
    const plain = await h.insert({ n: 2 });
    await settle([h, c]);
    assert.deepStrictEqual(await c.get(plain), { n: 2 });
    assert.strictEqual(c.hasRecord(secret), false, 'the header alone reached the peer');
    const [held] = c.log.entriesOf(secret);
    assert.strictEqual(held.skipped, true);
    assert.strictEqual(held.scrubbed, true);
    assert.deepStrictEqual(await h.get(secret), { secret: true, n: 1 }, 'the host keeps the payload');
    assert.deepStrictEqual(c.vector, h.vector, 'no gap');
    // Over a shared log the feed is the topic's: the same rule on its pages.
    const { createMemorySharedLog } = require('./utils/shared-log.js');
    const shared = createMemorySharedLog();
    const hub = await createStorage(t2, 'HS', { sync: { sharedLog: shared, hooks: { beforeSend } } });
    const unit = hub.sync.unit({ access: 'public', scopes: '*' });
    const client = await createStorage(t2, 'CS', { sync: { connect: () => new MemoryLink(unit) } });
    await client.sync.addNode({ url: 'mem://HS' });
    await client.sync.awaitInitialReplication();
    const hidden = await hub.insert({ secret: true, n: 3 });
    const shown = await hub.insert({ n: 4 });
    await waitUntil(() => client.hasRecord(shown), { timeout: 5000 });
    assert.strictEqual(client.hasRecord(hidden), false);
    assert.strictEqual(client.log.entriesOf(hidden)[0]?.scrubbed, true);
  });

  it('should put no cap on rows when limits.rowsPerQuery is Infinity', async (t2) => {
    const schema = { entities: { Task: { index: ['n'] } } };
    const tenantOf = (id, data) => data.tenant ?? '*';
    const host = await createStorage(t2, 'HI', { schema, sync: { scope: tenantOf } });
    for (let i = 1; i <= 700; i++) await host.insert({ $type: 'Task', tenant: i <= 650 ? 'B' : 'A', n: i });
    const unit = host.sync.unit({ access: 'public', scopes: '*', query: true, limits: { rowsPerQuery: Infinity } });
    const every = new MemoryLink(unit);
    await every.call('syncom/hello', { node: 'all', version: 1, scoped: true });
    const all = await every.call('syncom/query', { entity: 'Task' });
    assert.strictEqual(all.rows.length, 700, 'no cap on the rows answered');
    assert.strictEqual(all.capped, false);
    assert.strictEqual((await every.call('syncom/query', { entity: 'Task', limit: 7 })).rows.length, 7);
    assert.deepStrictEqual(await every.call('syncom/count', { entity: 'Task' }), { count: 700, capped: false });
    const a = new MemoryLink(unit);
    await a.call('syncom/hello', { node: 'tenant-a', version: 1, scopes: ['A'], scoped: true });
    assert.strictEqual(
      (await a.call('syncom/query', { entity: 'Task' })).rows.length,
      50,
      'no budget on the rows read',
    );
    assert.deepStrictEqual(await a.call('syncom/count', { entity: 'Task' }), { count: 50, capped: false });
  });

  it('should take the deferred slot with the record in forget(id) under defer, a later flush bringing nothing back; the scrub runs inside the queue', async (t2) => {
    // The default window (16 ms), not the tests' defer: 0 — a write stops at the append, its file waits for the flush.
    const db = await createStorage(t2, 'FD', { defer: 16 });
    const id = await db.insert({ n: 1 });
    await db.update(id, { n: 2 });
    assert.ok(db.stats().deferred >= 1, 'the record waits in the window');
    await db.forget(id);
    assert.strictEqual(db.hasRecord(id), false);
    assert.strictEqual(await db.get(id), null);
    // The window flushed: nothing of the record came back.
    await sleep(60);
    await db.flush();
    assert.strictEqual(db.hasRecord(id), false, 'the flush laid nothing back');
    assert.strictEqual(await db.get(id), null);
    const entries = db.log.entriesOf(id);
    assert.strictEqual(entries.length, 2);
    assert.ok(entries.every((entry) => entry.scrubbed === true && entry.skipped === true));
    // A write between the remove and the scrub cannot slip in: the scrub runs in the same turn of the queue, so a
    // record made again right after reads as made — never flagged skipped by the scrub of the one before.
    const again = await createStorage(t2, 'FQ', { defer: 16 });
    const r = await again.insert({ n: 1 });
    await Promise.all([again.forget(r), again.set(r, { n: 9 })]);
    await again.flush();
    assert.deepStrictEqual(await again.get(r), { n: 9 });
    const live = again.log.entriesOf(r).filter((entry) => entry.skipped !== true);
    assert.strictEqual(live.length, 1, 'the write after the forget stands in the log');
    // A reopen: the forgotten stays forgotten, the remade is there.
    await db.close();
    const reopened = await createStorage(t2, 'FD', { defer: 16 });
    assert.strictEqual(reopened.hasRecord(id), false);
  });

  it('should make the record gone here with no op in forget(id) — a replay brings nothing back, a peer is untouched, a later op of a peer makes it again', async (t2) => {
    const mesh = await createMesh(t2, ['H', 'C'], [['C', 'H']], createStorage);
    const [h, c] = ['H', 'C'].map((name) => mesh.get(name));
    await c.sync.awaitInitialReplication();
    const id = await c.insert({ n: 1 });
    await c.update(id, { n: 2 });
    await settle([h, c]);
    const logged = c.log.length;
    await c.forget(id);
    assert.strictEqual(await c.get(id), null);
    assert.strictEqual(c.hasRecord(id), false);
    assert.strictEqual(c.log.length, logged, 'no op');
    const entries = c.log.entriesOf(id);
    assert.strictEqual(entries.length, 2);
    assert.ok(
      entries.every((entry) => entry.scrubbed === true && entry.skipped === true && entry.op.data === undefined),
    );
    await sleep(30);
    assert.deepStrictEqual(await h.get(id), { n: 2 }, 'the host keeps it: nothing was sent');
    assert.deepStrictEqual(c.vector, h.vector);
    await assert.rejects(() => c.forget('bad id!'), { code: 'ALX_ERR_INVALID_SID' });
    await c.forget(id);
    // A reopen replays the unsealed tail: the forgotten record stays forgotten.
    await c.close();
    const again = await createStorage(t2, 'C', { sync: { connect: mesh.connect, autoStart: false } });
    assert.strictEqual(await again.get(id), null);
    assert.strictEqual(again.hasRecord(id), false);
    // A later op from the host makes the record again, from that op on.
    await again.sync.start();
    await again.sync.awaitInitialReplication();
    await h.update(id, { n: 3 });
    await waitUntil(() => again.hasRecord(id));
    assert.deepStrictEqual(await again.get(id), { n: 3 });
  });
});
