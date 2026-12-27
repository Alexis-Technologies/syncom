'use strict';

// Files land at once here (`defer: 0`): what these tests read of the disk is the engine's, not the window's — the window has tests of its own (storage.defer, storage.group).

// The replication half of Storage: ops, counters, tombstones, the change
// event, applying a peer's ops, snapshots, and what survives a reopen.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const syncom = require('../src/all/all.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { openGroups } = require('./utils/groups.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const openTemp = async (t, options = {}) => {
  const dir = await createTemp();
  t.after(() => cleanupTemp(dir));
  const storage = await syncom.createDatabase({ defer: 0, path: dir, logger: false, ...options });
  return { dir, storage };
};

const remoteOp = (origin, seq, type, id, extra = {}) => ({
  origin,
  seq,
  ts: Date.now() + seq,
  type,
  sid: id,
  ...extra,
});

describe('Storage replication model', () => {
  it('should make every local write an op with this node as origin', async (t2) => {
    const { storage } = await openTemp(t2);
    const ops = [];
    storage.on('change', (op, via) => ops.push({ op, via }));

    const id = await storage.insert({ title: 'Draft', hits: 0 });
    await storage.update(id, { title: 'Final' });
    await storage.swap(id, { hits: 1 }, { hits: 0 });
    await storage.delete(id);

    assert.deepStrictEqual(
      ops.map(({ op }) => [op.type, op.seq]),
      [
        ['write', 1],
        ['set', 2],
        ['set', 3],
        ['delete', 4],
      ],
    );
    assert.ok(ops.every(({ op, via }) => op.origin === storage.nodeId && op.sid === id && via === null));
    assert.deepStrictEqual(ops[1].op.data, { title: 'Final' });
    assert.deepStrictEqual(storage.vector, { [storage.nodeId]: 4 });
    assert.strictEqual(storage.log.length, 4);
    // Every op is signed under the node's key; a payload carries a salted digest.
    const { verifyOp } = require('../src/signing/sign.js');
    for (const { op } of ops) {
      assert.match(op.sig, /^[A-Za-z0-9_-]{86}$/, op.type);
      assert.strictEqual(await verifyOp(op, 'require'), 'ok', op.type);
      assert.strictEqual('digest' in op, op.type !== 'delete', op.type);
      assert.strictEqual('nonce' in op, op.type !== 'delete', op.type);
    }
    assert.deepStrictEqual(
      storage.log.since(undefined).map((entry) => entry.op.sig),
      ops.map(({ op }) => op.sig),
      'the log holds the signed ops',
    );
  });

  it('should sign every op this node mints: a snapshot’s merges, the advance, a validated write', async (t2) => {
    const { verifyOp } = require('../src/signing/sign.js');
    const { storage: a } = await openTemp(t2);
    const id = await a.insert({ n: 1 });
    await a.inc(id, 'hits', 2);
    const Post = (data) => ({ ...data, status: data.status ?? 'draft' });
    const { storage: b } = await openTemp(t2, { schema: { entities: { Post: { schema: Post } } } });
    const ops = [];
    b.on('change', (op) => ops.push(op));
    await b.mergeSnapshot((await a.snapshot()).records, { via: 'L', from: a.nodeId });
    await b.adoptVector(a.vector, { from: a.nodeId });
    // The validator's default is in the op the peers receive, and so under the digest.
    await b.Post.insert({ title: 'x' });
    assert.deepStrictEqual(
      ops.map((op) => [op.type, op.origin === b.nodeId, op.from ?? null]),
      [
        ['merge', true, a.nodeId],
        ['advance', true, a.nodeId],
        ['write', true, null],
      ],
    );
    assert.deepStrictEqual(ops[2].data, { title: 'x', status: 'draft', $type: 'Post' });
    for (const op of ops) {
      assert.strictEqual(await verifyOp(op, 'require'), 'ok', op.type);
      assert.ok(op.digest && op.nonce, `${op.type} carries a payload`);
    }
    assert.ok(b.log.since(undefined).every((entry) => typeof entry.op.sig === 'string'));
  });

  it('should refuse an inc past a counter’s range here and from a peer, and read the same after a reopen', async (t2) => {
    const { dir, storage } = await openTemp(t2);
    const id = await storage.insert({ title: 'doc' });
    await storage.inc(id, 'n', Number.MAX_SAFE_INTEGER - 1);
    const seq = storage.log.lastSeq;
    await assert.rejects(() => storage.inc(id, 'n', 2), {
      code: 'ALX_ERR_FIELD_KIND',
      field: 'n',
      kind: 'bound',
      detail: 'counter',
      max: Number.MAX_SAFE_INTEGER,
    });
    assert.strictEqual(storage.log.lastSeq, seq, 'nothing logged');
    // A peer's sum past the range: refused as a bound, logged as a no-op, the field as it was.
    const errors = [];
    storage.on('error', (error) => errors.push(error));
    await storage.applyRemote([remoteOp('peer', 1, 'inc', id, { key: 'n', value: 1e308 })]);
    assert.deepStrictEqual(
      errors.map((error) => [error.code, error.rejected?.[0]?.detail]),
      [['ALX_ERR_OP_REFUSED', 'counter']],
    );
    await storage.inc(id, 'n', 1);
    assert.strictEqual((await storage.get(id)).n, Number.MAX_SAFE_INTEGER);
    await storage.close();
    const again = await syncom.createDatabase({ defer: 0, path: dir, logger: false });
    t2.after(() => again.close());
    assert.strictEqual((await again.get(id)).n, Number.MAX_SAFE_INTEGER, 'a reopen reads the same');
  });

  it('should keep inc a counter, and a field a register or a counter, never both', async (t2) => {
    const { storage } = await openTemp(t2);
    const id = await storage.insert({ name: 'Ada' });
    await storage.inc(id, 'hits', 2);
    await storage.inc(id, 'hits', 3);
    await storage.inc(id, 'hits');
    assert.deepStrictEqual(await storage.get(id), { name: 'Ada', hits: 6 });

    await assert.rejects(() => storage.update(id, { hits: 1 }), /counter; use inc\(\)/);
    await assert.rejects(() => storage.inc(id, 'name', 1), /register; use update\(\)/);
    await assert.rejects(() => storage.inc(id, 'hits', 'x'), INVALID_ARGUMENT);
    await assert.rejects(() => storage.inc(id, 7), INVALID_ARGUMENT);

    const record = await storage.document(id);
    await record.inc('hits', -1);
    assert.strictEqual(record.hits, 5);
    // A whole-record write resets the counter along with everything else.
    await storage.set(id, { name: 'Ada' });
    assert.deepStrictEqual(await storage.get(id), { name: 'Ada' });
  });

  it('should keep an observed-remove set with add and remove, a field one kind only', async (t2) => {
    const { storage } = await openTemp(t2);
    const ops = [];
    storage.on('change', (op) => ops.push(op));
    const id = await storage.insert({ name: 'Ada' });
    await storage.add(id, 'tags', ['bug', 'ui']);
    await storage.add(id, 'tags', ['api', 'bug']);
    assert.deepStrictEqual(await storage.get(id), { name: 'Ada', tags: ['api', 'bug', 'ui'] }, 'sorted by text');
    await storage.remove(id, 'tags', ['bug', 'nope']);
    assert.deepStrictEqual(await storage.get(id), { name: 'Ada', tags: ['api', 'ui'] });
    // The remove op carries the tags this node observed — the newest add
    // per origin — not the elements alone.
    const remove = ops.at(-1);
    assert.strictEqual(remove.type, 'remove');
    assert.deepStrictEqual(remove.value, [['bug', { [storage.nodeId]: ops[2].ts }]]);
    assert.deepStrictEqual(
      ops.map((op) => op.type),
      ['write', 'add', 'add', 'remove'],
    );
    // Removing what was never added changes nothing: no op.
    await storage.remove(id, 'tags', ['nope']);
    await storage.remove(id, 'other', ['x']);
    assert.strictEqual(ops.length, 4);
    // The kind rule, with a hint at the right call.
    await assert.rejects(() => storage.update(id, { tags: [] }), /set; use add\(\) or remove\(\)/);
    await assert.rejects(() => storage.inc(id, 'tags'), /set; use add\(\) or remove\(\)/);
    await assert.rejects(() => storage.add(id, 'name', ['x']), /register; use update\(\)/);
    await storage.inc(id, 'hits');
    await assert.rejects(() => storage.remove(id, 'hits', ['x']), /counter; use inc\(\)/);
    // Arguments.
    await assert.rejects(() => storage.add(id, 7, ['x']), INVALID_ARGUMENT);
    await assert.rejects(() => storage.add(id, 'tags', 'x'), INVALID_ARGUMENT);
    await assert.rejects(() => storage.add(id, 'tags', []), INVALID_ARGUMENT);
    await assert.rejects(() => storage.add(id, 'tags', [undefined]), INVALID_ARGUMENT);
    await assert.rejects(() => storage.remove(id, 'tags', [() => 1]), INVALID_ARGUMENT);
    // Through a live Record, which follows along.
    const record = await storage.document(id);
    await record.add('tags', ['docs']);
    assert.deepStrictEqual(record.tags, ['api', 'docs', 'ui']);
    await record.remove('tags', ['ui']);
    assert.deepStrictEqual(record.tags, ['api', 'docs']);
    // The caller's array is copied, not kept.
    const mine = ['mine'];
    await storage.add(id, 'tags', mine);
    mine.push('later');
    assert.deepStrictEqual((await storage.get(id)).tags, ['api', 'docs', 'mine']);
    // A whole-record write resets the set along with everything else; the
    // field is free to be a register after that.
    await storage.set(id, { name: 'Ada' });
    assert.deepStrictEqual(await storage.get(id), { name: 'Ada' });
    await storage.update(id, { tags: ['plain'] });
    assert.deepStrictEqual(await storage.get(id), { name: 'Ada', tags: ['plain'] });
    // An add creates the field, and the record, when absent.
    await storage.add('fresh', 'tags', ['x']);
    assert.deepStrictEqual(await storage.get('fresh'), { tags: ['x'] });
    assert.strictEqual(await storage.validate(), true);
  });

  it('should keep a list or a text with splice and push, a field one kind only', async (t2) => {
    const { storage } = await openTemp(t2);
    const ops = [];
    storage.on('change', (op) => ops.push(op));
    const id = await storage.insert({ name: 'Ada' });
    await storage.splice(id, 'body', 0, 0, 'helo');
    await storage.splice(id, 'body', 3, 0, 'l');
    await storage.push(id, 'body', ' world');
    assert.deepStrictEqual(await storage.get(id), { name: 'Ada', body: 'hello world' });
    await storage.splice(id, 'body', 5, 6);
    assert.deepStrictEqual(await storage.get(id), { name: 'Ada', body: 'hello' });
    // What travels: a run anchored at the head, one anchored inside it, an
    // extension of this node's own run, and a cut naming its ranges — what is
    // the op's own origin's named without it: a run by its stamp, an element
    // `ts:offset`.
    assert.deepStrictEqual(
      ops.map((op) => op.type),
      ['write', 'splice', 'splice', 'splice', 'splice'],
    );
    const [, first, inside, appended, cut] = ops;
    const run = first.ts;
    assert.deepStrictEqual(first.value, { at: '^', content: 'helo' });
    assert.deepStrictEqual(inside.value, { at: `<${first.ts}:3`, content: 'l' });
    assert.deepStrictEqual(appended.value, { run, from: 4, content: ' world' });
    assert.deepStrictEqual(cut.value, { cut: [[run, 4, 6]], content: '' });
    assert.strictEqual(cut.key, 'body');
    // A list holds JSON values; a call that only cuts takes the field's kind.
    await storage.push(id, 'items', [{ n: 1 }, 'two']);
    await storage.splice(id, 'items', 1, 1, [2, 3]);
    assert.deepStrictEqual((await storage.get(id)).items, [{ n: 1 }, 2, 3]);
    await storage.splice(id, 'items', 0, 1);
    assert.deepStrictEqual((await storage.get(id)).items, [2, 3]);
    assert.deepStrictEqual(ops.at(-1).value.content, []);
    // Out of range is a coded error, decided inside the queue.
    await assert.rejects(() => storage.splice(id, 'body', 6, 0, 'x'), {
      name: 'SyncomError',
      code: 'ALX_ERR_OUT_OF_RANGE',
      field: 'body',
      index: 6,
      count: 0,
      length: 5,
    });
    await assert.rejects(() => storage.splice(id, 'body', 4, 2), {
      code: 'ALX_ERR_OUT_OF_RANGE',
      index: 4,
      count: 2,
      length: 5,
    });
    await assert.rejects(() => storage.splice(id, 'nope', 0, 1), { code: 'ALX_ERR_OUT_OF_RANGE', length: 0 });
    // The kind rule, with a hint at the right call.
    await assert.rejects(
      () => storage.update(id, { body: 'plain' }),
      /text; use splice\(\), push\(\), updateText\(\) or mark\(\)/,
    );
    await assert.rejects(() => storage.inc(id, 'items'), /list; use splice\(\), push\(\), setAt\(\) or move\(\)/);
    await assert.rejects(() => storage.add(id, 'body', ['x']), /text; use splice\(\)/);
    await assert.rejects(() => storage.splice(id, 'name', 0, 0, 'x'), /register; use update\(\)/);
    await assert.rejects(() => storage.push(id, 'items', 'text'), /list; use splice\(\), push/);
    await storage.inc(id, 'hits');
    await assert.rejects(() => storage.push(id, 'hits', 'x'), /counter; use inc\(\)/);
    await storage.add(id, 'tags', ['t']);
    await assert.rejects(() => storage.splice(id, 'tags', 0, 0, ['x']), /set; use add\(\) or remove\(\)/);
    // Arguments.
    await assert.rejects(() => storage.splice(id, 7, 0, 0, 'x'), INVALID_ARGUMENT);
    await assert.rejects(() => storage.splice(id, 'body', -1, 0, 'x'), INVALID_ARGUMENT);
    await assert.rejects(() => storage.splice(id, 'body', 0, -1, 'x'), INVALID_ARGUMENT);
    await assert.rejects(() => storage.splice(id, 'body', 0, 0, 5), INVALID_ARGUMENT);
    await assert.rejects(() => storage.splice(id, 'body', 0, 0), INVALID_ARGUMENT);
    await assert.rejects(() => storage.splice(id, 'body', 0, 0, ''), INVALID_ARGUMENT);
    await assert.rejects(() => storage.push(id, 'items', [undefined]), INVALID_ARGUMENT);
    await assert.rejects(() => storage.push(id, 'items', [() => 1]), INVALID_ARGUMENT);
    // Through a live Record, which follows along.
    const record = await storage.document(id);
    await record.splice('body', 0, 1, 'H');
    assert.strictEqual(record.body, 'Hello');
    await record.push('items', [4]);
    assert.deepStrictEqual(record.items, [2, 3, 4]);
    // The caller's array is copied, not kept.
    const mine = [{ x: 1 }];
    await storage.push(id, 'items', mine);
    mine[0].x = 2;
    mine.push('later');
    assert.deepStrictEqual((await storage.get(id)).items, [2, 3, 4, { x: 1 }]);
    // A whole-record write resets the text along with everything else; the
    // field is free to be a register after that.
    await storage.set(id, { name: 'Ada' });
    assert.deepStrictEqual(await storage.get(id), { name: 'Ada' });
    await storage.update(id, { body: 'plain' });
    assert.deepStrictEqual(await storage.get(id), { name: 'Ada', body: 'plain' });
    // A splice creates the field, and the record, when absent.
    await storage.splice('fresh', 'body', 0, 0, 'x');
    assert.deepStrictEqual(await storage.get('fresh'), { body: 'x' });
    assert.strictEqual(await storage.validate(), true);
  });

  it('should diff the field inside the queue in updateText and send one splice per hunk', async (t2) => {
    const { storage } = await openTemp(t2);
    const ops = [];
    storage.on('change', (op) => ops.push(op));
    const id = await storage.insert({ title: 'note' });
    assert.strictEqual(await storage.updateText(id, 'body', 'the quick brown fox'), 1, 'one op creates the field');
    assert.strictEqual(await storage.updateText(id, 'body', 'the slow brown dog'), 3, 'one op per hunk');
    assert.strictEqual((await storage.get(id)).body, 'the slow brown dog');
    assert.deepStrictEqual(
      ops.slice(1).map((op) => [op.type, op.key]),
      Array(4).fill(['splice', 'body']),
    );
    assert.strictEqual(await storage.updateText(id, 'body', 'the slow brown dog'), 0, 'nothing to do, no op');
    assert.strictEqual(ops.length, 5);
    assert.strictEqual(await storage.updateText(id, 'body', ''), 1, 'emptied, the field stays a text');
    assert.strictEqual((await storage.get(id)).body, '');
    // Another kind under the field is refused for it; arguments.
    await assert.rejects(() => storage.updateText(id, 'title', 'x'), /register; use update\(\)/);
    await storage.push(id, 'items', [1]);
    await assert.rejects(() => storage.updateText(id, 'items', 'x'), /list; use splice\(\), push/);
    await assert.rejects(() => storage.updateText(id, 7, 'x'), INVALID_ARGUMENT);
    await assert.rejects(() => storage.updateText(id, 'body', 5), INVALID_ARGUMENT);
    await assert.rejects(() => storage.updateText('bad id!', 'body', 'x'), { code: 'ALX_ERR_INVALID_SID' });
    // Through a live Record; a reset frees the field as for any kind.
    const record = await storage.document(id);
    assert.strictEqual(await record.updateText('body', 'hello'), 1);
    assert.strictEqual(record.body, 'hello');
    await storage.set(id, { title: 'note' });
    assert.strictEqual(await storage.updateText(id, 'body', 'again'), 1);
    assert.deepStrictEqual(await storage.get(id), { title: 'note', body: 'again' });
    assert.strictEqual(await storage.validate(), true);
  });

  it('should grow styles with mark, unmark and spans as their expand rule says, and stack them when many', async (t2) => {
    const { storage } = await openTemp(t2);
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'hello world');
    const bold = await storage.mark(id, 'body', 0, 5, 'bold', true);
    assert.match(bold, /^\d+:/);
    assert.deepStrictEqual(await storage.spans(id, 'body'), [
      { type: 'text', text: 'hello', marks: { bold: true } },
      { type: 'text', text: ' world', marks: {} },
    ]);
    await storage.splice(id, 'body', 5, 0, '!'); // at the end of the range: bold
    await storage.splice(id, 'body', 0, 0, '>'); // before it: not
    assert.deepStrictEqual(await storage.spans(id, 'body'), [
      { type: 'text', text: '>', marks: {} },
      { type: 'text', text: 'hello!', marks: { bold: true } },
      { type: 'text', text: ' world', marks: {} },
    ]);
    await storage.mark(id, 'body', 8, 13, 'link', 'https://x', { expand: 'none' });
    await storage.splice(id, 'body', 13, 0, '?');
    await storage.unmark(id, 'body', 0, 7, 'bold');
    assert.deepStrictEqual(await storage.spans(id, 'body'), [
      { type: 'text', text: '>hello! ', marks: {} },
      { type: 'text', text: 'world', marks: { link: 'https://x' } },
      { type: 'text', text: '?', marks: {} },
    ]);
    const c1 = await storage.mark(id, 'body', 0, 3, 'comment', { by: 'ada' }, { many: true });
    const c2 = await storage.mark(id, 'body', 2, 5, 'comment', { by: 'bob' }, { many: true });
    assert.deepStrictEqual((await storage.spans(id, 'body')).slice(0, 3), [
      { type: 'text', text: '>h', marks: { comment: [{ id: c1, value: { by: 'ada' } }] } },
      {
        type: 'text',
        text: 'e',
        marks: {
          comment: [
            { id: c1, value: { by: 'ada' } },
            { id: c2, value: { by: 'bob' } },
          ],
        },
      },
      { type: 'text', text: 'll', marks: { comment: [{ id: c2, value: { by: 'bob' } }] } },
    ]);
    await storage.unmarkById(id, 'body', c1);
    assert.deepStrictEqual((await storage.spans(id, 'body')).slice(0, 2), [
      { type: 'text', text: '>h', marks: {} },
      { type: 'text', text: 'ell', marks: { comment: [{ id: c2, value: { by: 'bob' } }] } },
    ]);
    assert.strictEqual((await storage.get(id)).body, '>hello! world?', 'the field reads as the plain string');
    // Errors and arguments; spans of what is not a text.
    await assert.rejects(() => storage.mark(id, 'body', 0, 99, 'bold', true), {
      code: 'ALX_ERR_OUT_OF_RANGE',
      index: 0,
      count: 99,
    });
    await assert.rejects(() => storage.mark(id, 'body', 3, 2, 'bold', true), INVALID_ARGUMENT);
    await assert.rejects(() => storage.mark(id, 'body', 0, 1, 'bold', true, { expand: 'sideways' }), INVALID_ARGUMENT);
    await assert.rejects(() => storage.mark(id, 'body', 0, 1, '', true), INVALID_ARGUMENT);
    await assert.rejects(() => storage.mark(id, 'body', 0, 1, 'bold', undefined), INVALID_ARGUMENT);
    await assert.rejects(() => storage.unmarkById(id, 'body', 'not a mark id'), INVALID_ARGUMENT);
    await assert.rejects(() => storage.unmark(id, 'body', 'not a range'), INVALID_ARGUMENT);
    await storage.push(id, 'items', [1]);
    await assert.rejects(() => storage.mark(id, 'items', 0, 1, 'bold', true), /list; use splice\(\), push/);
    await storage.update(id, { title: 'plain' });
    await assert.rejects(() => storage.mark(id, 'title', 0, 1, 'bold', true), /register; use update\(\)/);
    assert.strictEqual(await storage.spans(id, 'items'), null);
    assert.strictEqual(await storage.spans(id, 'title'), null);
    assert.strictEqual(await storage.spans('absent', 'body'), null);
    // Through a live Record.
    const record = await storage.document(id);
    const em = await record.mark('body', 0, 1, 'em', true);
    assert.deepStrictEqual((await record.spans('body'))[0], { type: 'text', text: '>', marks: { em: true } });
    await record.unmarkById('body', em);
    assert.deepStrictEqual((await record.spans('body'))[0].marks, {});
    assert.strictEqual(await storage.validate(), true);
  });

  it('should mix a plain mark and a stacking mark of one name in stamp order, never throwing', async (t2) => {
    const { storage } = await openTemp(t2);
    const id = await storage.insert({ title: 'doc' });
    await storage.updateText(id, 'body', 'hello world');
    await storage.mark(id, 'body', 0, 5, 'note', ['plain']);
    const c1 = await storage.mark(id, 'body', 0, 5, 'note', 'first', { many: true });
    const c2 = await storage.mark(id, 'body', 3, 8, 'note', 'second', { many: true });
    const stack = (...ids) => ids.map(([mid, value]) => ({ id: mid, value }));
    assert.deepStrictEqual(await storage.spans(id, 'body'), [
      { type: 'text', text: 'hel', marks: { note: stack([c1, 'first']) } },
      { type: 'text', text: 'lo', marks: { note: stack([c1, 'first'], [c2, 'second']) } },
      { type: 'text', text: ' wo', marks: { note: stack([c2, 'second']) } },
      { type: 'text', text: 'rld', marks: {} },
    ]);
    // A plain mark newer than the stack takes its place; the plain value is never pushed into.
    await storage.mark(id, 'body', 0, 3, 'note', ['again']);
    assert.deepStrictEqual((await storage.spans(id, 'body'))[0], {
      type: 'text',
      text: 'hel',
      marks: { note: ['again'] },
    });
    await storage.unmarkById(id, 'body', c1);
    assert.deepStrictEqual((await storage.spans(id, 'body')).slice(0, 2), [
      { type: 'text', text: 'hel', marks: { note: ['again'] } },
      { type: 'text', text: 'lo wo', marks: { note: stack([c2, 'second']) } },
    ]);
  });

  it('should keep embeds and blocks as a slot with its marker, told apart by spans, by block, set and joined; a slot enters with its marker alone', async (t2) => {
    const { storage } = await openTemp(t2);
    const E = '\uFFFC';
    const events = [];
    storage.on('commit', (event) => events.push(event));
    const id = await storage.insert({ title: 'doc' });
    await storage.updateText(id, 'body', 'hello world');
    await storage.splitBlock(id, 'body', 0, { type: 'heading', attrs: { level: 1 } });
    await storage.splitBlock(id, 'body', 6, { type: 'paragraph', parents: ['blockquote'] });
    await storage.insertEmbed(id, 'body', 3, { type: 'image', attrs: { src: 'a.png' } });
    await storage.mark(id, 'body', 1, 5, 'bold', true);
    const heading = { type: 'heading', parents: [], attrs: { level: 1 }, isEmbed: false };
    const paragraph = { type: 'paragraph', parents: ['blockquote'], attrs: {}, isEmbed: false };
    const image = { type: 'image', parents: [], attrs: { src: 'a.png' }, isEmbed: true };
    assert.strictEqual((await storage.get(id)).body, `${E}he${E}llo${E} world`, 'the slots read as the character');
    assert.deepStrictEqual(await storage.spans(id, 'body'), [
      { type: 'block', value: heading },
      { type: 'text', text: 'he', marks: { bold: true } },
      { type: 'embed', value: image, marks: { bold: true } },
      { type: 'text', text: 'l', marks: { bold: true } },
      { type: 'text', text: 'lo', marks: {} },
      { type: 'block', value: paragraph },
      { type: 'text', text: ' world', marks: {} },
    ]);
    assert.deepStrictEqual(await storage.blocks(id, 'body'), [
      {
        index: 0,
        type: 'heading',
        parents: [],
        attrs: { level: 1 },
        spans: [
          { type: 'text', text: 'he', marks: { bold: true } },
          { type: 'embed', value: image, marks: { bold: true } },
          { type: 'text', text: 'l', marks: { bold: true } },
          { type: 'text', text: 'lo', marks: {} },
        ],
      },
      {
        index: 7,
        type: 'paragraph',
        parents: ['blockquote'],
        attrs: {},
        spans: [{ type: 'text', text: ' world', marks: {} }],
      },
    ]);
    assert.deepStrictEqual(await storage.block(id, 'body', 0), heading);
    assert.deepStrictEqual(await storage.block(id, 'body', 3), image);
    assert.strictEqual(await storage.block(id, 'body', 1), null, 'a character is no marker');
    assert.strictEqual(await storage.block(id, 'body', 99), null);
    assert.strictEqual(await storage.block(id, 'title', 0), null);
    assert.strictEqual(await storage.blocks(id, 'title'), null);
    // The ops: a splice carrying its marker, an assign for a change.
    const types = events.map((event) => event.op.type);
    assert.deepStrictEqual(types.slice(2, 5), ['splice', 'splice', 'splice']);
    assert.deepStrictEqual(events[2].op.value.vals, [[0, heading]]);
    assert.deepStrictEqual(events[4].embeds, {
      before: {
        body: [
          [0, heading],
          [6, paragraph],
        ],
      },
      after: {
        body: [
          [0, heading],
          [3, image],
          [7, paragraph],
        ],
      },
    });
    assert.strictEqual(events[1].embeds, undefined, 'no slot, no embeds on the event');
    // A marker changed: last writer wins; through setAt on a text too; null is a slot without one.
    await storage.updateBlock(id, 'body', 7, { type: 'paragraph' });
    assert.deepStrictEqual(await storage.block(id, 'body', 7), { ...paragraph, parents: [] });
    assert.strictEqual(events.at(-1).op.type, 'assign');
    await storage.setAt(id, 'body', 3, { type: 'image', attrs: { src: 'b.png' }, isEmbed: true });
    assert.deepStrictEqual((await storage.block(id, 'body', 3)).attrs, { src: 'b.png' });
    await storage.setAt(id, 'body', 3, null);
    assert.strictEqual(await storage.block(id, 'body', 3), null);
    assert.deepStrictEqual((await storage.spans(id, 'body'))[2], {
      type: 'embed',
      value: null,
      marks: { bold: true },
    });
    // Joined: the block's text joins the one before; a plain character is no marker to join or set.
    await storage.joinBlock(id, 'body', 7);
    assert.strictEqual((await storage.get(id)).body, `${E}he${E}llo world`);
    await assert.rejects(() => storage.joinBlock(id, 'body', 1), {
      code: 'ALX_ERR_NOT_FOUND',
      sid: id,
      field: 'body',
      index: 1,
    });
    await assert.rejects(() => storage.updateBlock(id, 'body', 1, { type: 'p' }), { code: 'ALX_ERR_NOT_FOUND' });
    await assert.rejects(() => storage.setAt(id, 'body', 1, { type: 'p' }), { code: 'ALX_ERR_NOT_FOUND' });
    await assert.rejects(() => storage.joinBlock(id, 'body', 99), { code: 'ALX_ERR_OUT_OF_RANGE' });
    await assert.rejects(() => storage.splitBlock(id, 'body', 99, { type: 'p' }), { code: 'ALX_ERR_OUT_OF_RANGE' });
    await assert.rejects(() => storage.insertEmbed(id, 'title', 0, { type: 'p' }), { code: 'ALX_ERR_FIELD_KIND' });
    // A slot enters with its marker alone: not through splice, push or updateText — which keeps the ones it keeps.
    await assert.rejects(() => storage.splice(id, 'body', 0, 0, E), /insertEmbed\(\) or splitBlock\(\)/);
    await assert.rejects(() => storage.push(id, 'body', `x${E}`), INVALID_ARGUMENT);
    await assert.rejects(() => storage.updateText(id, 'body', `${E}${E}hello`), INVALID_ARGUMENT);
    const body = (await storage.get(id)).body;
    await storage.updateText(id, 'body', body.replace('world', 'there'));
    assert.strictEqual((await storage.get(id)).body, `${E}he${E}llo there`);
    assert.deepStrictEqual(await storage.block(id, 'body', 0), heading);
    await storage.splice(id, 'body', 3, 1);
    assert.strictEqual((await storage.get(id)).body, `${E}hello there`, 'a cut takes a slot like a character');
    // Arguments.
    for (const bad of [
      null,
      'p',
      { type: '' },
      { type: 'p', parents: [1] },
      { type: 'p', attrs: [] },
      { type: 'p', isEmbed: 1 },
    ]) {
      await assert.rejects(() => storage.splitBlock(id, 'body', 0, bad), TypeError, JSON.stringify(bad));
    }
    await assert.rejects(() => storage.joinBlock(id, 'body', -1), INVALID_ARGUMENT);
    await assert.rejects(() => storage.updateBlock(id, 7, 0, { type: 'p' }), INVALID_ARGUMENT);
    await assert.rejects(() => storage.block(id, 'body', 1.5), INVALID_ARGUMENT);
    // Compacted and restored, the markers stay with the slots; a hand-made slot without a marker reads as an embed of none.
    await storage.splitBlock(id, 'body', 6, { type: 'paragraph' });
    const spans = await storage.spans(id, 'body');
    const { versions } = await storage.history(id);
    assert.ok((await storage.compact(id)) >= 2);
    assert.deepStrictEqual(await storage.spans(id, 'body'), spans);
    const at = versions[1].eventId;
    const back = await storage.diff(id, undefined, at);
    assert.ok(
      back.some((patch) => patch.action === 'splice' && patch.count === 1),
      JSON.stringify(back),
    );
    await storage.restore(id, at);
    assert.strictEqual((await storage.get(id)).body, `${E}hello there`);
    // A stamp above the clock, which ran ahead of the wall under the ops above.
    const ts = Date.now() + 5000;
    await storage.applyRemote([remoteOp('peer', 1, 'splice', id, { key: 'body', value: { at: '^', content: E }, ts })]);
    assert.ok((await storage.spans(id, 'body')).some((span) => span.type === 'embed' && span.value === null));
    // Through a live Record.
    const record = await storage.document(id);
    await record.splitBlock('body', 0, { type: 'title' });
    assert.deepStrictEqual((await record.block('body', 0)).type, 'title');
    assert.strictEqual((await record.blocks('body')).length, 2, 'the bare slot is an embed inside the heading block');
    await record.updateBlock('body', 0, { type: 'h1' });
    await record.insertEmbed('body', 1, { type: 'img' });
    await record.joinBlock('body', 0);
    assert.deepStrictEqual((await record.block('body', 0)).type, 'img');
    assert.strictEqual(await storage.validate(), true);
  });

  it('should name with a cursor a place that survives the edits around it', async (t2) => {
    const { storage } = await openTemp(t2);
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'hello world');
    const before = await storage.cursor(id, 'body', 6);
    const after = await storage.cursor(id, 'body', 6, { side: 'after' });
    assert.match(before, /^</);
    assert.match(after, /^>/);
    assert.strictEqual(await storage.index(id, 'body', before), 6);
    assert.strictEqual(await storage.index(id, 'body', after), 6);
    await storage.splice(id, 'body', 0, 0, '>> ');
    assert.strictEqual(await storage.index(id, 'body', before), 9, 'text before it moves it');
    assert.strictEqual(await storage.index(id, 'body', after), 9);
    await storage.splice(id, 'body', 9, 0, 'X');
    assert.strictEqual(await storage.index(id, 'body', before), 10, 'typed at the cursor: before keeps to its element');
    assert.strictEqual(await storage.index(id, 'body', after), 9, 'after keeps to the one before');
    await storage.splice(id, 'body', 10, 5);
    assert.strictEqual((await storage.get(id)).body, '>> hello X');
    assert.strictEqual(await storage.index(id, 'body', before), 10, 'into a deleted element: the next visible');
    assert.strictEqual(await storage.cursor(id, 'body', 0, { side: 'after' }), '^');
    assert.strictEqual(await storage.cursor(id, 'body', 10), '$');
    assert.strictEqual(await storage.index(id, 'body', '^'), 0);
    assert.strictEqual(await storage.index(id, 'body', '$'), 10);
    assert.strictEqual(await storage.cursor(id, 'body', 11), null);
    // A list cursor anchors the slot, not the element.
    await storage.push(id, 'items', ['a', 'b', 'c']);
    const atB = await storage.cursor(id, 'items', 1);
    await storage.move(id, 'items', 2, 0);
    assert.strictEqual(await storage.index(id, 'items', atB), 2);
    // A reset loses the place; not a sequence is null; a bad cursor is a TypeError.
    await storage.set(id, { n: 1 });
    assert.strictEqual(await storage.index(id, 'body', before), null);
    assert.strictEqual(await storage.cursor(id, 'body', 0), null);
    assert.strictEqual(await storage.cursor(id, 'n', 0), null);
    await assert.rejects(() => storage.index(id, 'body', 'nope'), INVALID_ARGUMENT);
    await assert.rejects(() => storage.cursor(id, 'body', 0, { side: 'left' }), INVALID_ARGUMENT);
    const record = await storage.document(id);
    await record.updateText('body', 'ab');
    const c = await record.cursor('body', 1);
    assert.strictEqual(await record.index('body', c), 1);
  });

  it('should keep a movable tree with treeMove and treeRemove, and refuse a cycle inside the queue', async (t2) => {
    const { dir, storage } = await openTemp(t2);
    const ops = [];
    storage.on('change', (op) => ops.push(op));
    const id = await storage.insert({ name: 'outline' });
    await storage.treeMove(id, 'outline', 'root');
    await storage.treeMove(id, 'outline', 'b', 'root');
    await storage.treeMove(id, 'outline', 'a', 'root', { before: 'b' });
    await storage.treeMove(id, 'outline', 'c', 'root', { after: 'b' });
    await storage.treeMove(id, 'outline', 'c1', 'c');
    const leaf = (name) => ({ id: name, children: [] });
    assert.deepStrictEqual((await storage.get(id)).outline, [
      { id: 'root', children: [leaf('a'), leaf('b'), { id: 'c', children: [leaf('c1')] }] },
    ]);
    // What travels: the node, its parent and a fractional index between
    // the neighbours it was put among.
    assert.deepStrictEqual(
      ops.slice(1).map((op) => [op.type, op.key, op.value.node, op.value.parent]),
      [
        ['tree', 'outline', 'root', null],
        ['tree', 'outline', 'b', 'root'],
        ['tree', 'outline', 'a', 'root'],
        ['tree', 'outline', 'c', 'root'],
        ['tree', 'outline', 'c1', 'c'],
      ],
    );
    const [, , fiB, fiA, fiC] = ops.map((op) => op.value?.fi);
    assert.ok(fiA < fiB && fiB < fiC, `${fiA} < ${fiB} < ${fiC}`);
    // A subtree moves whole; a move to where the node is makes no op.
    await storage.treeMove(id, 'outline', 'c', 'a');
    assert.deepStrictEqual((await storage.get(id)).outline, [
      { id: 'root', children: [{ id: 'a', children: [{ id: 'c', children: [leaf('c1')] }] }, leaf('b')] },
    ]);
    const count = ops.length;
    await storage.treeMove(id, 'outline', 'c', 'a');
    await storage.treeMove(id, 'outline', 'b', 'root', { after: 'a' });
    await storage.treeMove(id, 'outline', 'root');
    assert.strictEqual(ops.length, count, 'already there');
    await storage.treeMove(id, 'outline', 'b', 'root', { before: 'a' });
    assert.deepStrictEqual(
      (await storage.get(id)).outline[0].children.map((n) => n.id),
      ['b', 'a'],
    );
    // A cycle, an unknown sibling: coded errors, decided inside the queue.
    await assert.rejects(() => storage.treeMove(id, 'outline', 'a', 'c1'), {
      name: 'SyncomError',
      code: 'ALX_ERR_CYCLE',
      sid: id,
      field: 'outline',
      node: 'a',
      parent: 'c1',
    });
    await assert.rejects(() => storage.treeMove(id, 'outline', 'a', 'root', { after: 'nope' }), {
      code: 'ALX_ERR_NOT_FOUND',
      sid: id,
      field: 'outline',
      node: 'nope',
    });
    await assert.rejects(() => storage.treeMove(id, 'outline', 'a', 'root', { before: 'c1' }), {
      code: 'ALX_ERR_NOT_FOUND',
    });
    // A removal takes the subtree; twice is nothing; a move brings it back whole.
    await storage.treeRemove(id, 'outline', 'a');
    assert.deepStrictEqual((await storage.get(id)).outline, [{ id: 'root', children: [leaf('b')] }]);
    assert.deepStrictEqual([ops.at(-1).value.node, ops.at(-1).value.parent], ['a', '$trash']);
    const removed = ops.length;
    await storage.treeRemove(id, 'outline', 'a');
    assert.strictEqual(ops.length, removed, 'already removed');
    await storage.treeMove(id, 'outline', 'a', 'root');
    assert.deepStrictEqual((await storage.get(id)).outline, [
      { id: 'root', children: [leaf('b'), { id: 'a', children: [{ id: 'c', children: [leaf('c1')] }] }] },
    ]);
    // The kind rule, with a hint at the right call.
    const hint = /tree; use treeMove\(\) or treeRemove\(\)/;
    await assert.rejects(() => storage.update(id, { outline: [] }), hint);
    await assert.rejects(() => storage.inc(id, 'outline'), hint);
    await assert.rejects(() => storage.add(id, 'outline', ['x']), hint);
    await assert.rejects(() => storage.push(id, 'outline', ['x']), hint);
    await assert.rejects(() => storage.setAt(id, 'outline', 0, 'x'), hint);
    await assert.rejects(() => storage.move(id, 'outline', 0, 1), hint);
    await assert.rejects(() => storage.mark(id, 'outline', 0, 0, 'b', true), hint);
    await assert.rejects(() => storage.treeMove(id, 'name', 'n'), /register; use update\(\)/);
    await storage.push(id, 'items', [1]);
    await assert.rejects(() => storage.treeMove(id, 'items', 'n'), /list; use splice\(\)/);
    await storage.inc(id, 'hits');
    await assert.rejects(() => storage.treeRemove(id, 'hits', 'n'), /counter; use inc\(\)/);
    // Arguments.
    await assert.rejects(() => storage.treeMove(id, 7, 'n'), INVALID_ARGUMENT);
    await assert.rejects(() => storage.treeMove(id, 'outline', ''), INVALID_ARGUMENT);
    await assert.rejects(() => storage.treeMove(id, 'outline', '$trash'), INVALID_ARGUMENT);
    await assert.rejects(() => storage.treeMove(id, 'outline', 'x'.repeat(129)), INVALID_ARGUMENT);
    await assert.rejects(() => storage.treeMove(id, 'outline', 'n', 5), INVALID_ARGUMENT);
    await assert.rejects(() => storage.treeMove(id, 'outline', 'n', 'n'), INVALID_ARGUMENT);
    await assert.rejects(
      () => storage.treeMove(id, 'outline', 'n', null, { after: 'a', before: 'b' }),
      INVALID_ARGUMENT,
    );
    await assert.rejects(() => storage.treeMove(id, 'outline', 'n', null, { after: 'n' }), INVALID_ARGUMENT);
    await assert.rejects(() => storage.treeMove(id, 'outline', 'n', null, { before: 5 }), INVALID_ARGUMENT);
    await assert.rejects(() => storage.treeRemove(id, 'outline', 'bad\u0001'), INVALID_ARGUMENT);
    // Through a live Record.
    const record = await storage.document(id);
    await record.treeMove('outline', 'd', 'root', { before: 'b' });
    assert.deepStrictEqual(
      record.outline[0].children.map((n) => n.id),
      ['d', 'b', 'a'],
    );
    await record.treeRemove('outline', 'd');
    assert.deepStrictEqual(
      record.outline[0].children.map((n) => n.id),
      ['b', 'a'],
    );
    // The tree survives a reopen, from the file and from the log alike.
    const outline = (await storage.get(id)).outline;
    await storage.close();
    const again = await syncom.createDatabase({ defer: 0, path: dir, logger: false });
    t2.after(() => again.close());
    assert.deepStrictEqual((await again.get(id)).outline, outline);
    assert.ok((await again.repair(id)).ops > 0);
    assert.deepStrictEqual((await again.get(id)).outline, outline, 'replayed from the log');
  });

  it('should keep an element’s name through setAt and move, a move naming where it shows', async (t2) => {
    const { storage } = await openTemp(t2);
    const ops = [];
    storage.on('change', (op) => ops.push(op));
    const id = await storage.insert({ name: 'list' });
    await storage.push(id, 'items', ['a', 'b', 'c']);
    await storage.setAt(id, 'items', 1, 'B');
    assert.deepStrictEqual((await storage.get(id)).items, ['a', 'B', 'c']);
    await storage.move(id, 'items', 0, 2);
    assert.deepStrictEqual((await storage.get(id)).items, ['B', 'c', 'a']);
    await storage.move(id, 'items', 2, 0);
    assert.deepStrictEqual((await storage.get(id)).items, ['a', 'B', 'c']);
    await storage.move(id, 'items', 1, 1);
    assert.deepStrictEqual(
      ops.map((op) => op.type),
      ['write', 'splice', 'assign', 'move', 'move'],
      'a move to the same place is nothing',
    );
    // This node's own elements and runs, named without its origin (`ts:offset`, a stamp).
    const run = ops[1].ts;
    assert.deepStrictEqual(ops[2].value, { elem: `${ops[1].ts}:1`, value: 'B' });
    assert.deepStrictEqual(ops[3].value, {
      elem: `${ops[1].ts}:0`,
      cut: [run, 0, 1],
      at: `>${ops[1].ts}:2`,
      value: 'a',
    });
    assert.strictEqual(ops[4].value.elem, ops[3].value.elem, 'the element keeps its name across moves');
    assert.deepStrictEqual(ops[4].value.cut, [ops[3].ts, 0, 1], 'the slot it showed at was its position run');
    // The value follows the element: set after a move, read at the new place.
    await storage.setAt(id, 'items', 0, 'A');
    assert.deepStrictEqual((await storage.get(id)).items, ['A', 'B', 'c']);
    // Out of range, the kind rule, arguments.
    await assert.rejects(() => storage.setAt(id, 'items', 3, 'x'), {
      code: 'ALX_ERR_OUT_OF_RANGE',
      index: 3,
      length: 3,
    });
    await assert.rejects(() => storage.move(id, 'items', 0, 3), { code: 'ALX_ERR_OUT_OF_RANGE', index: 3, length: 3 });
    await assert.rejects(() => storage.move(id, 'items', 5, 0), { code: 'ALX_ERR_OUT_OF_RANGE', index: 5, length: 3 });
    await storage.splice(id, 'body', 0, 0, 'text');
    // On a text, setAt lands on an embed slot alone: a character is ALX_ERR_NOT_FOUND, a move is of a list.
    await assert.rejects(() => storage.setAt(id, 'body', 0, 'x'), { code: 'ALX_ERR_NOT_FOUND', index: 0 });
    await assert.rejects(
      () => storage.move(id, 'body', 0, 1),
      /text; use splice\(\), push\(\), updateText\(\) or mark\(\)/,
    );
    await storage.move(id, 'name', 0, 0); // from === to is nothing, even on a register
    await assert.rejects(() => storage.move(id, 'name', 0, 1), /register; use update\(\)/);
    await assert.rejects(() => storage.setAt(id, 'name', 0, 'x'), /register; use update\(\)/);
    await assert.rejects(() => storage.setAt(id, 'nope', 0, 'x'), { code: 'ALX_ERR_OUT_OF_RANGE', length: 0 });
    await assert.rejects(() => storage.setAt(id, 7, 0, 'x'), INVALID_ARGUMENT);
    await assert.rejects(() => storage.setAt(id, 'items', -1, 'x'), INVALID_ARGUMENT);
    await assert.rejects(() => storage.setAt(id, 'items', 0, undefined), INVALID_ARGUMENT);
    await assert.rejects(() => storage.move(id, 'items', 'a', 0), INVALID_ARGUMENT);
    // Through a live Record.
    const record = await storage.document(id);
    await record.move('items', 2, 0);
    assert.deepStrictEqual(record.items, ['c', 'A', 'B']);
    await record.setAt('items', 0, 'C');
    assert.deepStrictEqual(record.items, ['C', 'A', 'B']);
    assert.strictEqual(await storage.validate(), true);
  });

  it('should land a peer’s set ops in any order, and let a write on a set field take it, as the register outranks the set', async (t2) => {
    const { storage } = await openTemp(t2);
    const errors = [];
    storage.on('error', (error) => errors.push(error));
    const t0 = Date.now();
    // The remove arrives before the add it observed: that add is dead on arrival.
    const tags = [['x', { p1: t0 + 1 }]];
    await storage.applyRemote([remoteOp('p2', 1, 'remove', 'r', { key: 'tags', value: tags, ts: t0 + 5 })]);
    assert.deepStrictEqual(await storage.get('r'), { tags: [] });
    await storage.applyRemote([remoteOp('p1', 1, 'add', 'r', { key: 'tags', value: ['x', 'y'], ts: t0 + 1 })]);
    assert.deepStrictEqual(await storage.get('r'), { tags: ['y'] });
    // A local write of another kind is refused before it is stamped.
    await assert.rejects(() => storage.update('r', { tags: [] }), { code: 'ALX_ERR_FIELD_KIND', kind: 'set' });
    // A peer's set on the field: the register outranks the set and takes the
    // field — here as on the peer, whatever the order.
    const result = await storage.applyRemote([remoteOp('p3', 1, 'set', 'r', { data: { tags: ['z'], note: 'n' } })]);
    assert.strictEqual(result.applied, 1);
    assert.deepStrictEqual(await storage.get('r'), { tags: ['z'], note: 'n' });
    assert.deepStrictEqual(errors, []);
    // The field is a register now: a local add is refused, an update lands.
    await assert.rejects(() => storage.add('r', 'tags', ['local']), { code: 'ALX_ERR_FIELD_KIND', kind: 'register' });
    await storage.update('r', { tags: ['local'] });
    assert.deepStrictEqual((await storage.get('r')).tags, ['local']);
  });

  it('should leave a tombstone on delete: hidden from get/has/list, kept on disk', async (t2) => {
    const { dir, storage } = await openTemp(t2);
    const keep = await storage.insert({ n: 1 });
    const gone = await storage.insert({ n: 2 });
    await storage.delete(gone);

    assert.strictEqual(await storage.get(gone), null);
    assert.strictEqual(await storage.has(gone), false);
    assert.strictEqual(storage.getCachedData(gone), null);
    assert.deepStrictEqual(await storage.list(), [keep].sort());
    const entry = JSON.parse(await fs.readFile(path.join(dir, 'data', `${gone}.json`), 'utf8'));
    assert.ok(entry.meta.deleted, 'the tombstone stamp is on disk');
    // A later write to the same id revives it.
    await storage.set(gone, { n: 3 });
    assert.deepStrictEqual(await storage.get(gone), { n: 3 });
    assert.strictEqual((await storage.list()).length, 2);
    // update() on a dead record is "not found" — and so is every field op (delete wins: only a whole-record
    // write brings a deleted record back), a plugin's kind included.
    await storage.delete(gone);
    await assert.rejects(() => storage.update(gone, { n: 4 }), { code: 'ALX_ERR_NOT_FOUND', message: /not found/ });
    await assert.rejects(() => storage.inc(gone, 'hits', 1), { code: 'ALX_ERR_NOT_FOUND', sid: gone });
    await assert.rejects(() => storage.add(gone, 'tags', ['a']), { code: 'ALX_ERR_NOT_FOUND' });
    await assert.rejects(() => storage.remove(gone, 'tags', ['a']), { code: 'ALX_ERR_NOT_FOUND' });
    await assert.rejects(() => storage.unset(gone, 'n'), { code: 'ALX_ERR_NOT_FOUND' });
    await assert.rejects(() => storage.push(gone, 'items', [1]), { code: 'ALX_ERR_NOT_FOUND' });
    await assert.rejects(() => storage.updateText(gone, 'body', 'hi'), { code: 'ALX_ERR_NOT_FOUND' });
    await assert.rejects(() => storage.treeMove(gone, 'outline', 'n1'), { code: 'ALX_ERR_NOT_FOUND' });
    await assert.rejects(() => storage.transact((tx) => tx.inc(gone, 'hits', 1)), { code: 'ALX_ERR_NOT_FOUND' });
    assert.strictEqual(await storage.get(gone), null);
    // An absent record is still made by its first field op.
    await storage.inc('fresh', 'hits', 1);
    assert.deepStrictEqual(await storage.get('fresh'), { hits: 1 });
  });

  it('should apply in order per origin in applyRemote, duplicates and gaps skipped', async (t2) => {
    const { storage } = await openTemp(t2);
    const changes = [];
    storage.on('change', (op, via) => changes.push({ op, via }));

    // The same op again is a duplicate: one made anew at its seq, with
    // another stamp, would be another op there (ALX_ERR_EQUIVOCATION).
    const written = remoteOp('peer', 1, 'write', 'r1', { data: { a: 1 } });
    const first = await storage.applyRemote([written], { via: 'L' });
    assert.deepStrictEqual(first, {
      applied: 1,
      skipped: 0,
      duplicates: 0,
      gaps: 0,
      malformed: 0,
      unsigned: 0,
      forged: 0,
      outOfScope: 0,
      equivocations: 0,
    });
    assert.deepStrictEqual(await storage.get('r1'), { a: 1 });
    assert.deepStrictEqual(changes[0].via, 'L');
    assert.strictEqual(changes[0].op.origin, 'peer');

    const again = await storage.applyRemote([
      written,
      remoteOp('peer', 3, 'set', 'r1', { data: { b: 1 } }),
      { origin: storage.nodeId, seq: 1, ts: 1, type: 'write', sid: 'x', data: {} },
      'garbage',
    ]);
    assert.deepStrictEqual(again, {
      applied: 0,
      skipped: 0,
      duplicates: 2,
      gaps: 1,
      malformed: 1,
      unsigned: 0,
      forged: 0,
      outOfScope: 0,
      equivocations: 0,
      gapped: { peer: { held: 1, offered: 3 } },
    });
    assert.deepStrictEqual(await storage.get('r1'), { a: 1 });

    const next = await storage.applyRemote([
      remoteOp('peer', 2, 'set', 'r1', { data: { b: 2 } }),
      remoteOp('peer', 3, 'inc', 'r1', { key: 'n', value: 4 }),
      remoteOp('peer', 4, 'delete', 'r1'),
    ]);
    assert.deepStrictEqual(next, {
      applied: 3,
      skipped: 0,
      duplicates: 0,
      gaps: 0,
      malformed: 0,
      unsigned: 0,
      forged: 0,
      outOfScope: 0,
      equivocations: 0,
    });
    assert.strictEqual(await storage.get('r1'), null);
    assert.deepStrictEqual(storage.vector, { peer: 4 });
    // Accepted-but-unchanged ops still advance the vector and are logged.
    const noop = await storage.applyRemote([remoteOp('peer', 5, 'set', 'r1', { data: { b: 0 }, ts: 1 })]);
    assert.strictEqual(noop.applied, 1);
    assert.strictEqual(storage.vector.peer, 5);
    assert.strictEqual(storage.log.length, 5);
    assert.strictEqual(await storage.validate(), true);
  });

  it('should surface a refused remote op as an error event, not a throw', async (t2) => {
    const { storage } = await openTemp(t2);
    const errors = [];
    storage.on('error', (error) => errors.push(error));
    const id = await storage.insert({ hits: 'text' });
    const result = await storage.applyRemote([remoteOp('peer', 1, 'inc', id, { key: 'hits', value: 1 })]);
    assert.strictEqual(result.applied, 1);
    assert.strictEqual(errors.length, 1);
    assert.deepStrictEqual(errors[0].rejected, [{ field: 'hits', reason: 'register' }]);
    assert.deepStrictEqual(await storage.get(id), { hits: 'text' });
  });

  it('should make a live Record follow remote changes and keep unsaved edits', async (t2) => {
    const { storage } = await openTemp(t2);
    const id = await storage.insert({ title: 'Draft', views: 0 });
    const record = await storage.document(id);
    const updates = [];
    record.on('update', (data, delta) => updates.push({ data: data === null ? null : { ...data }, delta }));

    record.title = 'Local edit'; // staged, not saved
    await storage.applyRemote([remoteOp('peer', 1, 'set', id, { data: { views: 7 } })]);
    assert.strictEqual(record.views, 7);
    assert.strictEqual(record.title, 'Local edit', 'the pending edit is laid back on top');
    assert.deepStrictEqual(updates.at(-1).delta, { views: 7 });

    await record.save();
    assert.deepStrictEqual(await storage.get(id), { title: 'Local edit', views: 7 });
    // The save itself does not echo an update to its own listeners.
    assert.strictEqual(updates.length, 2);

    await storage.applyRemote([remoteOp('peer', 2, 'delete', id)]);
    assert.strictEqual(updates.at(-1).data, null);
    assert.strictEqual(await record.data(), null);
  });

  it('should page every entry in snapshot, tombstones included, and join them in mergeSnapshot', async (t2) => {
    const { storage: a } = await openTemp(t2);
    const { storage: b } = await openTemp(t2);
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await a.insert({ i }));
    await a.inc(ids[0], 'hits', 3);
    await a.delete(ids[4]);
    await a.saveData('secret', { s: 1 }, { encrypted: true });

    const page1 = await a.snapshot({ limit: 3 });
    assert.strictEqual(page1.records.length, 3);
    assert.ok(page1.cursor);
    assert.strictEqual(page1.eventId, a.log.lastEventId);
    const page2 = await a.snapshot({ cursor: page1.cursor, limit: 3 });
    assert.strictEqual(page2.cursor, null);
    const records = [...page1.records, ...page2.records];
    assert.strictEqual(records.length, 5, 'the tombstone travels, the encrypted record does not');

    await b.mergeSnapshot(records);
    const replicated = (await a.list()).filter((id) => id !== 'secret').sort();
    assert.deepStrictEqual((await b.list()).sort(), replicated);
    assert.deepStrictEqual(await b.get(ids[0]), { i: 0, hits: 3 });
    assert.strictEqual(await b.get(ids[4]), null);
    // Joined state is in B's own log as merge ops — a peer of B can get it.
    assert.strictEqual(b.log.since(b.log.formatId(0)).filter((e) => e.op.type === 'merge').length, 5);
    // Merging the same snapshot again changes nothing.
    const before = b.log.length;
    await b.mergeSnapshot(records);
    assert.strictEqual(b.log.length, before);
    // Ops from A that were already folded in are harmless duplicates of state.
    const aOps = a.log.since(a.log.formatId(0)).map((e) => e.op);
    await b.applyRemote(aOps);
    assert.deepStrictEqual(await b.get(ids[0]), { i: 0, hits: 3 });
  });

  it('should carry scopes on ops and filter snapshots by them', async (t2) => {
    const { storage } = await openTemp(t2, { sync: { scope: (id, data) => data.$type ?? '*' } });
    const ops = [];
    storage.on('change', (op) => ops.push(op));
    const global = await storage.insert({ n: 1 });
    const doc = await storage.insert({ $type: 'Doc', n: 2 });
    assert.strictEqual(ops[0].scope, undefined);
    assert.strictEqual(ops[1].scope, 'Doc');
    const docs = await storage.snapshot({ scopes: ['Doc'] });
    assert.deepStrictEqual(docs.records.map((r) => r.sid).sort(), [global, doc].sort());
    const other = await storage.snapshot({ scopes: ['Other'] });
    assert.deepStrictEqual(
      other.records.map((r) => r.sid),
      [global],
    );
  });

  it('should count an inc in the record’s stream: after a move to another scope it still lands', async (t2) => {
    const { storage } = await openTemp(t2, { sync: { scope: (id, data) => data.room ?? '*' } });
    const id = await storage.insert({ room: 'a' });
    for (let i = 0; i < 5; i++) await storage.inc(id, 'hits', 1);
    await storage.update(id, { room: 'b' });
    const ops = [];
    storage.on('change', (op) => ops.push(op));
    await storage.inc(id, 'hits', 1);
    await storage.inc(id, 'hits', 1);
    assert.deepStrictEqual(
      ops.map((op) => [op.type, op.scope, op.seq]),
      [
        ['inc', 'b', 2],
        ['inc', 'b', 3],
      ],
    );
    assert.strictEqual((await storage.get(id)).hits, 7);
    const [record] = (await storage.snapshot()).records;
    assert.deepStrictEqual(Object.keys(record.meta.counters.hits).sort(), [
      `${storage.nodeId}@a`,
      `${storage.nodeId}@b`,
    ]);
    // Blame names the node, whichever stream it counted in.
    assert.strictEqual((await storage.lastEditorOf(id, 'hits')).origin, storage.nodeId);
    assert.deepStrictEqual(await storage.editorsOf(id), [storage.nodeId]);
  });

  it('should keep identity, seq and vector across a reopen, and replay what was logged but not written', async (t2) => {
    const dir = await createTemp();
    t2.after(() => cleanupTemp(dir));
    // A backend whose record writes fail on demand: the op is in the log, the
    // record is not — what a crash between the two leaves behind.
    const base = require('../src/fsi.js');
    let failing = null;
    const fsi = {
      ...base,
      write: async (dir2, name, content, options) => {
        if (failing !== null && dir2.endsWith('data') && name === `${failing}.json`) throw new Error('ENOSPC');
        return base.write(dir2, name, content, options);
      },
    };
    const first = await syncom.createDatabase({
      defer: 0,
      path: dir,
      logger: false,
      fsi,
      sync: { log: { rollAfter: 1 } },
    });
    const errors = [];
    first.on('error', (error) => errors.push(error));
    const id = await first.insert({ n: 1 });
    failing = 'lost';
    // Logged is committed: the write stands, held in memory, and says so.
    await first.set('lost', { p: 1 });
    assert.strictEqual(errors[0].code, 'ALX_ERR_UNPERSISTED');
    assert.match(errors[0].cause.message, /ENOSPC/);
    assert.deepStrictEqual(await first.get('lost'), { p: 1 });
    failing = null;
    await first.applyRemote([remoteOp('peer', 1, 'write', 'r', { data: { p: 1 } })]);
    const { nodeId } = first;
    assert.ok(
      first.log.tail().some((entry) => entry.op.sid === 'lost'),
      'a batch whose record write failed is never sealed, whatever lands after it',
    );
    await first.close();
    await assert.rejects(() => first.insert({ n: 2 }), /closed/);
    assert.strictEqual(await fsi.exists(path.join(dir, 'data'), 'lost.json'), false);

    const second = await syncom.createDatabase({ defer: 0, path: dir, logger: false, fsi });
    assert.strictEqual(second.nodeId, nodeId);
    assert.deepStrictEqual(second.vector, { [nodeId]: 2, peer: 1 });
    assert.deepStrictEqual(await second.get('lost'), { p: 1 }, 'replayed from the log');
    assert.deepStrictEqual(await second.get(id), { n: 1 });
    assert.deepStrictEqual(await second.get('r'), { p: 1 });
    const ops = [];
    second.on('change', (op) => ops.push(op));
    await second.insert({ n: 3 });
    assert.strictEqual(ops[0].seq, 3, 'the own seq continues, never repeats');
    assert.strictEqual(await second.validate(), true);
    await second.close();
    const third = await syncom.createDatabase({ defer: 0, path: dir, logger: false, fsi });
    assert.strictEqual(third.log.tail().length, 0, 'once every record is written, a clean close seals everything');
    await third.close();
  });

  it('should not stop a page at a record this node cannot read: its op is skipped and reported', async (t2) => {
    const dir = await createTemp();
    t2.after(() => cleanupTemp(dir));
    const first = await syncom.createDatabase({ defer: 0, path: dir, logger: false });
    const bad = await first.insert({ n: 1 });
    await first.close();
    await fs.writeFile(path.join(dir, 'data', `${bad}.json`), '{not json');
    const storage = await syncom.createDatabase({ defer: 0, path: dir, logger: false });
    t2.after(() => storage.close().catch(() => {}));
    const errors = [];
    storage.on('error', (error) => errors.push(error));
    const result = await storage.applyRemote([
      remoteOp('peer', 1, 'set', bad, { data: { n: 2 } }),
      remoteOp('peer', 2, 'write', 'fine', { data: { n: 3 } }),
    ]);
    assert.deepStrictEqual(result, {
      applied: 2,
      skipped: 1,
      duplicates: 0,
      gaps: 0,
      malformed: 0,
      unsigned: 0,
      forged: 0,
      outOfScope: 0,
      equivocations: 0,
    });
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].code, 'ALX_ERR_OP_UNREADABLE');
    assert.strictEqual(errors[0].op.sid, bad);
    assert.ok(errors[0].cause instanceof Error);
    assert.deepStrictEqual(await storage.get('fine'), { n: 3 });
    assert.strictEqual(storage.vector.peer, 2, 'the stream went on');
    const logged = storage.log.since(undefined).find((entry) => entry.op.origin === 'peer' && entry.op.sid === bad);
    assert.strictEqual(logged.skipped, true, 'logged and flagged, so a replay leaves it alone too');
    // The torn file is evidence, reported with a code, never a bare SyntaxError.
    await assert.rejects(() => storage.get(bad), { code: 'ALX_ERR_INTEGRITY', sid: bad });
  });

  it('should rank a local write above a snapshot joined from a peer whose clock is ahead', async (t2) => {
    const { storage } = await openTemp(t2);
    const ahead = Date.now() + 3_600_000;
    const meta = (clock, extra = {}) => ({ clock, base: null, deleted: null, counters: {}, ...extra });
    await storage.mergeSnapshot([
      { sid: 'reg', data: { title: 'remote' }, meta: meta({ title: [ahead, 'peer'] }) },
      { sid: 'reset', data: { n: 1 }, meta: meta({ n: [ahead, 'peer'] }, { base: [ahead, 'peer'] }) },
      { sid: 'gone', data: {}, meta: meta({}, { base: [ahead, 'peer'], deleted: [ahead, 'peer'] }) },
    ]);
    const ops = [];
    storage.on('change', (op) => ops.push(op));
    await storage.update('reg', { title: 'local' });
    assert.deepStrictEqual(await storage.get('reg'), { title: 'local' });
    assert.ok(ops.at(-1).ts > ahead, 'stamped above the joined clock');
    await storage.delete('reset');
    assert.strictEqual(await storage.get('reset'), null, 'a delete lands above a joined reset');
    await storage.set('gone', { hits: 1 });
    assert.deepStrictEqual(await storage.get('gone'), { hits: 1 }, 'a write lands above a joined tombstone');
    // Joining the same, now older, snapshot again is still a no-op.
    const before = ops.length;
    await storage.mergeSnapshot([{ sid: 'reg', data: { title: 'remote' }, meta: meta({ title: [ahead, 'peer'] }) }]);
    assert.strictEqual(ops.length, before);
    assert.deepStrictEqual(await storage.get('reg'), { title: 'local' });
  });

  it('should keep the clock across a reopen: a node never stamps below what it already holds', async (t2) => {
    const dir = await createTemp();
    t2.after(() => cleanupTemp(dir));
    const ahead = Date.now() + 3_600_000;
    // rollAfter 1 seals every append: the reopen has no tail to replay from.
    const options = { path: dir, logger: false, sync: { log: { rollAfter: 1 } } };
    const first = await syncom.createDatabase(options);
    await first.applyRemote([{ origin: 'peer', seq: 1, ts: ahead, type: 'write', sid: 'r', data: { n: 1 } }]);
    await first.close();

    const second = await syncom.createDatabase(options);
    assert.strictEqual(second.log.tail().length, 0, 'everything is sealed');
    assert.ok(second.log.latestTs >= ahead, 'the log remembers the newest stamp it holds');
    const ops = [];
    second.on('change', (op) => ops.push(op));
    await second.update('r', { n: 2 });
    assert.deepStrictEqual(await second.get('r'), { n: 2 }, 'an update to the peer-stamped record lands');
    assert.ok(ops[0].ts > ahead);
    // A write to an unrelated record is stamped above too: the node's own
    // stream never runs backwards across a reopen.
    await second.insert({ fresh: true });
    assert.ok(ops[1].ts > ops[0].ts);
  });

  it('should keep encrypted records local', async (t2) => {
    const { storage } = await openTemp(t2);
    const ops = [];
    storage.on('change', (op) => ops.push(op));
    await storage.saveData('s', { secret: 1 }, { encrypted: true });
    assert.strictEqual(ops.length, 0);
    assert.deepStrictEqual(await storage.get('s'), { secret: 1 });
    assert.strictEqual(await storage.has('s'), true);
    assert.deepStrictEqual(await storage.list(), ['s']);
    // Local writes work; they simply never become ops.
    await storage.update('s', { secret: 2 });
    assert.deepStrictEqual(await storage.get('s'), { secret: 2 });
    await assert.rejects(() => storage.inc('s', 'n', 1), /encrypted/);
    assert.strictEqual(ops.length, 0);
    const result = await storage.applyRemote([remoteOp('peer', 1, 'set', 's', { data: { secret: 3 } })]);
    assert.strictEqual(result.applied, 1);
    assert.deepStrictEqual(await storage.get('s'), { secret: 2 });
    assert.deepStrictEqual((await storage.snapshot()).records, []);
  });
});

describe('Storage: the seams telemetry shares', () => {
  it('should still log and answer a refused op with no error listener', async (t2) => {
    // Emitter throws on an unheard `error`; before the guard, that throw
    // failed the whole push and the peer offered the same page forever.
    const { storage } = await openTemp(t2);
    const id = await storage.insert({ hits: 'text' });
    const result = await storage.applyRemote([remoteOp('peer', 1, 'inc', id, { key: 'hits', value: 1 })]);
    assert.strictEqual(result.applied, 1);
    assert.strictEqual(storage.vector.peer, 1);
    assert.deepStrictEqual(await storage.get(id), { hits: 'text' });
  });

  it('should reach the op log with the storage logger', async (t2) => {
    const events = [];
    const logger = { warn: (entry) => events.push(entry), error: (entry) => events.push(entry) };
    const { dir, storage } = await openTemp(t2, { logger, sync: { log: { rollAfter: 1 } } });
    await storage.insert({ n: 1 });
    await storage.close();
    // One sealed segment on disk; corrupt it and reopen.
    const logDir = path.join(dir, 'log');
    const segment = (await fs.readdir(logDir)).find((name) => name.startsWith('seg-'));
    assert.ok(segment, 'a segment was sealed');
    await fs.writeFile(path.join(logDir, segment), '{not json');
    await syncom.createDatabase({ defer: 0, path: dir, logger });
    assert.strictEqual(
      events.some((entry) => entry.event === 'log.segment.unreadable'),
      true,
    );
  });
});

describe('Storage close', () => {
  it('should announce close once, not again for a second close()', async (t) => {
    const { storage } = await openTemp(t);
    const closed = [];
    storage.on('close', () => closed.push(true));
    await storage.close();
    await storage.close();
    assert.deepStrictEqual(closed, [true], 'once, and not again for a second close()');
  });
});

describe('Storage: contained events', () => {
  const collect = () => {
    const entries = [];
    return { entries, logger: { warn: (entry) => entries.push(entry), info() {}, debug() {}, error() {} } };
  };

  it('should not fail the write it observed when a change listener throws', async (t2) => {
    const { entries, logger } = collect();
    const { storage } = await openTemp(t2, { logger });
    const seen = [];
    storage.on('change', () => {
      throw new Error('listener boom');
    });
    storage.on('change', (op) => seen.push(op.type));
    const id = await storage.insert({ a: 1 });
    assert.deepStrictEqual(await storage.get(id), { a: 1 });
    assert.deepStrictEqual(seen, ['write']);
    const remote = await storage.applyRemote([remoteOp('peer', 1, 'write', 'r1', { data: { b: 1 } })]);
    assert.strictEqual(remote.applied, 1);
    await new Promise((resolve) => setImmediate(resolve));
    const logged = entries.filter((entry) => entry.event === 'listener.error');
    assert.strictEqual(logged.length, 2);
    assert.strictEqual(logged[0].name, 'change');
    assert.strictEqual(logged[0].err.message, 'listener boom');
  });

  it('should queue a change listener that writes back behind the write instead of deadlocking', async (t2) => {
    const { storage } = await openTemp(t2);
    const id = await storage.insert({ n: 0 });
    let echoed = null;
    storage.once('change', (op) => {
      echoed = storage.update(op.sid, { echoed: true });
    });
    await storage.update(id, { n: 1 });
    await echoed;
    assert.deepStrictEqual(await storage.get(id), { n: 1, echoed: true });
  });

  it('should not break the setter or the refresh when a record update listener throws', async (t2) => {
    const { entries, logger } = collect();
    const { storage } = await openTemp(t2, { logger });
    const id = await storage.insert({ title: 'a' });
    const record = await storage.document(id);
    const rejections = [];
    const onRejection = (reason) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    t2.after(() => process.off('unhandledRejection', onRejection));
    record.on('update', () => {
      throw new Error('update boom');
    });
    assert.doesNotThrow(() => {
      record.title = 'b';
    });
    await storage.applyRemote([remoteOp('peer', 1, 'set', id, { data: { views: 1 } })]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(record.views, 1);
    assert.deepStrictEqual(rejections, []);
    assert.strictEqual(entries.filter((entry) => entry.event === 'listener.error').length, 2);
  });
});

describe("Storage: what a peer's op must look like", () => {
  it('should count an op the engine cannot index by as malformed, never log it', async (t2) => {
    const { storage } = await openTemp(t2);
    const ok = remoteOp('peer', 1, 'write', 'r1', { data: { a: 1 } });
    const bad = [
      { ...ok, seq: 2, ts: 'zzz' },
      { ...ok, seq: 2, ts: 1.5 },
      { ...ok, seq: 2, ts: -1 },
      { ...ok, seq: 2, type: 'bogus' },
      { ...ok, seq: 2, type: 'constructor' },
      { ...ok, seq: 2, origin: 'peer@scope' },
      { ...ok, seq: 2, origin: '' },
      { ...ok, seq: 2, scope: 'a@b' },
      { ...ok, seq: 2, sid: '../evil' },
      { ...ok, seq: 2, sid: 'a/b' },
      { ...ok, seq: 2, v: 0 },
      { ...ok, seq: 0 },
      { ...ok, seq: 2.5 },
      { origin: 'peer', seq: 2, ts: Date.now(), type: 'advance', vector: 'no' },
      // A signature's fields must have their shape, whether or not they check.
      { ...ok, seq: 2, sig: 'short' },
      { ...ok, seq: 2, sig: 42 },
      { ...ok, seq: 2, sig: `${'S'.repeat(85)}=` },
      { ...ok, seq: 2, digest: 'd'.repeat(43) },
      { ...ok, seq: 2, digest: 'd'.repeat(42) },
      { ...ok, seq: 2, digest: 'f'.repeat(64) },
      { ...ok, seq: 2, nonce: 'short' },
      { ...ok, seq: 2, nonce: 'n'.repeat(65) },
      { ...ok, seq: 2, nonce: 'has space in it!' },
    ];
    const result = await storage.applyRemote([ok, ...bad]);
    assert.deepStrictEqual(result, {
      applied: 1,
      skipped: 0,
      duplicates: 0,
      gaps: 0,
      malformed: bad.length,
      unsigned: 0,
      forged: 0,
      outOfScope: 0,
      equivocations: 0,
    });
    assert.strictEqual(storage.log.length, 1, 'only the good op is in the log');
    assert.deepStrictEqual(storage.vector, { peer: 1 });
    assert.strictEqual(await storage.fsi.exists(storage.path, 'evil.json'), false, 'nothing left data/');
    // Nothing malformed moved the vector: the stream's next op is not a gap.
    const next = await storage.applyRemote([remoteOp('peer', 2, 'set', 'r1', { data: { b: 1 } })]);
    assert.strictEqual(next.applied, 1);
  });

  it('should refuse a stamp beyond maxSkew and never observe it into the clock', async (t2) => {
    const { storage } = await openTemp(t2, { sync: { maxSkew: 60_000 } });
    const errors = [];
    storage.on('error', (error) => errors.push(error));
    const id = await storage.insert({ f: 1 });
    const far = Date.now() + 3_600_000;
    const result = await storage.applyRemote([remoteOp('peer', 1, 'set', id, { data: { f: 2 }, ts: far })]);
    assert.deepStrictEqual(result, {
      applied: 0,
      skipped: 0,
      duplicates: 0,
      gaps: 0,
      malformed: 1,
      unsigned: 0,
      forged: 0,
      outOfScope: 0,
      equivocations: 0,
    });
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].code, 'ALX_ERR_SKEW');
    assert.strictEqual(errors[0].op.seq, 1);
    assert.deepStrictEqual(await storage.get(id), { f: 1 });
    const ops = [];
    storage.on('change', (op) => ops.push(op));
    await storage.update(id, { f: 3 });
    assert.deepStrictEqual(await storage.get(id), { f: 3 }, 'the local write is not frozen out');
    assert.ok(ops[0].ts < far, 'the clock did not follow the refused stamp');
    // Within the skew a peer ahead of us is observed, as before.
    const near = Date.now() + 30_000;
    await storage.applyRemote([remoteOp('peer', 1, 'set', id, { data: { f: 4 }, ts: near })]);
    assert.deepStrictEqual(await storage.get(id), { f: 4 });
    await storage.update(id, { f: 5 });
    assert.ok(ops.at(-1).ts > near);
    // A snapshot record stamped beyond the skew is left out the same way.
    const meta = { clock: { g: [far, 'peer'] }, base: null, deleted: null, counters: {} };
    const fine = { ...meta, clock: { g: [near, 'peer'] } };
    await storage.mergeSnapshot([
      { sid: 'skewed', data: { g: 1 }, meta },
      { sid: 'fine', data: { g: 1 }, meta: fine },
    ]);
    assert.strictEqual(await storage.get('skewed'), null);
    assert.deepStrictEqual(await storage.get('fine'), { g: 1 });
    // Infinity disables the check; anything but a positive number is refused at open.
    const { storage: loose } = await openTemp(t2, { sync: { maxSkew: Infinity } });
    assert.strictEqual(
      (await loose.applyRemote([remoteOp('peer', 1, 'write', 'r', { data: {}, ts: far })])).applied,
      1,
    );
    await assert.rejects(() => openTemp(t2, { sync: { maxSkew: '1h' } }), INVALID_ARGUMENT);
    await assert.rejects(() => openTemp(t2, { sync: { maxSkew: 0 } }), INVALID_ARGUMENT);
  });

  it('should never observe into the clock a stamp a record holds beyond maxSkew', async (t2) => {
    // A record that took a far stamp while the check was off — maxSkew
    // Infinity, or a node from before merge metas were checked — reopened
    // under the default: a write to it does not carry the clock along.
    const { dir, storage: loose } = await openTemp(t2, { sync: { maxSkew: Infinity } });
    const far = Date.now() + 10 * 365 * 86_400_000;
    const meta = { clock: { title: [far, 'm'] } };
    const poisoned = remoteOp('m', 1, 'merge', 'shared', { ts: Date.now(), data: { title: 'theirs' }, meta });
    assert.strictEqual((await loose.applyRemote([poisoned])).applied, 1);
    await loose.close();
    const warnings = [];
    const logger = { warn: (entry) => warnings.push(entry), info() {}, debug() {}, error() {} };
    const storage = await syncom.createDatabase({ defer: 0, path: dir, logger });
    t2.after(() => storage.close().catch(() => {}));
    const ops = [];
    storage.on('change', (op) => ops.push(op));
    // The held stamp wins the field until the wall clock reaches it: the
    // write is stale there, and says so once per record.
    await storage.update('shared', { title: 'mine' });
    await storage.update('shared', { title: 'mine again' });
    await storage.insert({ other: true });
    await storage.add('shared', 'tags', ['x']);
    const horizon = Date.now() + 86_400_000;
    assert.ok(ops.length >= 2);
    for (const op of ops) assert.ok(op.ts <= horizon, `${op.type} stamped ${op.ts - Date.now()} ms ahead`);
    const ignored = warnings.filter((entry) => entry.event === 'clock.skew.ignored');
    assert.strictEqual(ignored.length, 1);
    assert.deepStrictEqual([ignored[0].sid, ignored[0].ts], ['shared', far]);
    assert.deepStrictEqual(await storage.get('shared'), { title: 'theirs', tags: ['x'] });
  });

  it('should carry a code on error events', async (t2) => {
    const valid = (data) => !('secret' in data) && !(Array.isArray(data.tags) && data.tags.length > 1);
    const schema = { entities: { Post: { schema: valid } } };
    const { storage } = await openTemp(t2, { schema });
    const errors = [];
    storage.on('error', (error) => errors.push(error.code));
    const id = await storage.insert({ hits: 'text' });
    await storage.applyRemote([remoteOp('peer', 1, 'inc', id, { key: 'hits', value: 1 })]);
    await storage.applyRemote([remoteOp('peer', 2, 'write', 'p1', { data: { $type: 'Post', secret: 1 } })]);
    // A set op is validated against the record it leaves, like an inc.
    await storage.applyRemote([remoteOp('peer', 3, 'write', 'p2', { data: { $type: 'Post' } })]);
    await storage.applyRemote([remoteOp('peer', 4, 'add', 'p2', { key: 'tags', value: ['a', 'b'] })]);
    assert.deepStrictEqual(errors, ['ALX_ERR_OP_REFUSED', 'ALX_ERR_OP_INVALID', 'ALX_ERR_OP_INVALID']);
    assert.deepStrictEqual(await storage.get('p2'), { $type: 'Post' });
    await assert.rejects(() => storage.add('p2', 'tags', ['a', 'b']), { name: 'ValidationError' });
    await storage.add('p2', 'tags', ['a']);
    assert.deepStrictEqual(await storage.get('p2'), { $type: 'Post', tags: ['a'] });
  });

  it('should leave out a snapshot record with an invalid id or shape', async (t2) => {
    const { storage } = await openTemp(t2);
    const meta = { clock: { a: [1, 'peer'] }, base: null, deleted: null, counters: {} };
    await storage.mergeSnapshot([
      { sid: '../evil', data: { a: 1 }, meta },
      { sid: 'ok', data: { a: 1 }, meta },
      'garbage',
    ]);
    assert.deepStrictEqual(await storage.list(), ['ok']);
    assert.strictEqual(await storage.fsi.exists(storage.path, 'evil.json'), false);
  });

  it("should move the vector on an advance only when it is the feed host's own", async (t2) => {
    const { storage } = await openTemp(t2);
    const advance = (origin, seq, vector) => ({ origin, seq, ts: Date.now(), type: 'advance', vector });
    // Pushed by a peer (no adoptFrom): logged and passed on, nothing adopted.
    let result = await storage.applyRemote([advance('client', 1, JSON.parse('{"victim":1000000,"__proto__":5}'))]);
    assert.strictEqual(result.applied, 1);
    assert.deepStrictEqual(storage.vector, { 'client@~': 1 });
    // The victim's real first op is news, not a duplicate.
    result = await storage.applyRemote([remoteOp('victim', 1, 'write', 'v1', { data: { a: 1 } })]);
    assert.strictEqual(result.applied, 1);
    assert.deepStrictEqual(await storage.get('v1'), { a: 1 });
    // Read from a host's feed and authored by that host: adopted (safe integers, own keys).
    const claimed = JSON.parse('{"other":3,"bogus":1.5,"victim":1,"__proto__":7}');
    result = await storage.applyRemote([advance('host', 1, claimed)], { adoptFrom: 'host' });
    assert.strictEqual(result.applied, 1);
    const word = `${storage.nodeId}@~@host`;
    assert.deepStrictEqual(storage.vector, { 'client@~': 1, victim: 1, 'host@~': 1, [word]: 1, other: 3 });
    const [own] = storage.log.since().filter((entry) => entry.op.origin === storage.nodeId);
    assert.deepStrictEqual([own.op.type, own.op.from, own.op.vector], ['advance', 'host', { other: 3 }], 'said on');
    // Relayed through that host but authored by someone else: not adopted.
    result = await storage.applyRemote([advance('client', 2, { other: 9 })], { adoptFrom: 'host' });
    assert.strictEqual(result.applied, 1);
    assert.strictEqual(storage.vector.other, 3);
  });
});

describe('a snapshot page joined as one batch', () => {
  it('should make one log append and one block, and announce every record', async (t2) => {
    const { storage: a } = await openTemp(t2);
    const { storage: b } = await openTemp(t2);
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push(await a.insert({ i }));
    await a.delete(ids[5]);
    const { records } = await a.snapshot();
    assert.strictEqual(records.length, 6, 'tombstone included');
    const changes = [];
    b.on('change', (op, via) => changes.push([op.type, op.seq, via]));
    const hooks = [];
    await b.close();
    const { storage: c } = await openTemp(t2, {
      hooks: {
        beforeWrite: (ctx) => void hooks.push(['before', ctx.type, ctx.sid]),
        afterWrite: (ctx, op) => void hooks.push(['after', op.type, op.sid]),
      },
    });
    const seen = [];
    c.on('change', (op, via) => seen.push([op.type, op.seq, via]));
    await c.mergeSnapshot(records, { via: 'L', from: a.nodeId });
    assert.deepStrictEqual(
      seen,
      records.map((_, i) => ['merge', i + 1, 'L']),
      'merge ops of this node, one seq each, announced one by one',
    );
    assert.strictEqual(hooks.filter(([when]) => when === 'before').length, 6);
    assert.strictEqual(hooks.filter(([when]) => when === 'after').length, 6);
    assert.strictEqual(c.log.length, 6);
    assert.strictEqual(await openGroups(c.fsi, `${c.path}/log/open`), 1, 'one append for the page');
    const blocks = (await c.fsi.list(`${c.path}/blockchain`)).filter((n) => !n.startsWith('.'));
    assert.strictEqual(blocks.length, 2, 'the genesis block and one for the page');
    assert.deepStrictEqual((await c.list()).sort(), ids.slice(0, 5).sort());
    assert.strictEqual(await c.get(ids[5]), null, 'the tombstone travelled');
    assert.strictEqual(await c.validate(), true);
    assert.deepStrictEqual(c.vector, { [`${c.nodeId}@~@${a.nodeId}`]: 6 });
    // Again: nothing changes, nothing is appended.
    await c.mergeSnapshot(records, { via: 'L', from: a.nodeId });
    assert.strictEqual(c.log.length, 6);
  });

  it('should leave a record sealed here alone and land the rest of the page', async (t2) => {
    const { storage } = await openTemp(t2, { logger: { warn: () => {}, debug() {}, info() {}, error() {} } });
    await storage.saveData('sealed', { mine: true }, { encrypted: true });
    const meta = { clock: { a: [1, 'peer'] }, base: null, deleted: null, counters: {} };
    await storage.mergeSnapshot([
      { sid: 'sealed', data: { a: 1 }, meta },
      { sid: 'ok', data: { a: 1 }, meta },
    ]);
    assert.deepStrictEqual(await storage.get('sealed'), { mine: true });
    assert.deepStrictEqual(await storage.get('ok'), { a: 1 });
    assert.strictEqual(storage.log.length, 1);
  });

  it('should page a snapshot over the catalog: no listing, and a record this node cannot read is left out', async (t2) => {
    const dir = await createTemp();
    t2.after(() => cleanupTemp(dir));
    const first = await syncom.createDatabase({ defer: 0, path: dir, logger: false });
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push(await first.insert({ i }));
    await first.close();
    await fs.writeFile(path.join(dir, 'data', `${ids[1]}.json`), '{not json');
    const storage = await syncom.createDatabase({ defer: 0, path: dir, logger: false });
    t2.after(() => storage.close().catch(() => {}));
    const page = await storage.snapshot({ limit: 10 });
    assert.deepStrictEqual(
      page.records.map((r) => r.sid).sort(),
      [ids[0], ids[2], ids[3]].sort(),
      'the unreadable record is left out of the page, not a failure of it',
    );
    // Paging: the cursor is an id, the next page starts above it, and a page
    // that filled up hands back a cursor whether or not more follows.
    const paged = [];
    let cursor = null;
    let pages = 0;
    do {
      const next = await storage.snapshot({ cursor, limit: 1 });
      paged.push(...next.records.map((r) => r.sid));
      cursor = next.cursor;
      pages++;
    } while (cursor !== null);
    assert.deepStrictEqual(paged, [ids[0], ids[2], ids[3]].sort());
    assert.ok(pages >= 3 && pages <= 5, `${pages} pages`);
  });
});

describe('Storage: the bounds of the sequence and tree engines', () => {
  it('should bound a peer’s pending work by open({ sync: { pendingMax } }) and report a refusal with its count', async (t2) => {
    const { storage } = await openTemp(t2, { sync: { pendingMax: 2 } });
    const errors = [];
    storage.on('error', (error) => errors.push(error));
    const id = await storage.insert({ title: 'doc' });
    await storage.splice(id, 'body', 0, 0, 'ab');
    // The runs the cuts wait for are stamped after the record's insert: a
    // cut of a run below the reset watermark is moot and pruned at once.
    const soon = Date.now() + 1000;
    const waiting = (seq, origin) =>
      remoteOp('peer', seq, 'splice', id, {
        ts: soon + 1000 + seq,
        key: 'body',
        value: { cut: [[`${soon}:${origin}`, 0, 1]], content: '' },
      });
    const result = await storage.applyRemote([waiting(1, 'Z'), waiting(2, 'Y'), waiting(3, 'X')]);
    assert.strictEqual(result.applied, 3, 'a refused op is accepted into the log, like a kind clash');
    assert.deepStrictEqual(
      errors.map((error) => [error.code, error.rejected]),
      [['ALX_ERR_OP_REFUSED', [{ field: 'body', reason: 'bound', detail: 'pending', count: 2, max: 2 }]]],
    );
    assert.strictEqual((await storage.get(id)).body, 'ab');
    const bad = (pendingMax) =>
      syncom.createDatabase({ defer: 0, path: `${storage.path}-bad`, logger: false, sync: { pendingMax } });
    assert.throws(() => bad(0), INVALID_ARGUMENT);
    assert.throws(() => bad('many'), INVALID_ARGUMENT);
  });

  it('should refuse in treeMove a node that would read below MAX_DEPTH levels, and a place with no room between its neighbours', async (t2) => {
    const { MAX_DEPTH, MAX_FI } = require('../src/tree/moves.js');
    const { storage } = await openTemp(t2);
    const id = await storage.insert({});
    let parent = null;
    for (let i = 1; i <= MAX_DEPTH; i++) {
      await storage.treeMove(id, 'outline', `n${i}`, parent);
      parent = `n${i}`;
    }
    const deeper = { code: 'ALX_ERR_OUT_OF_RANGE', depth: MAX_DEPTH + 1, max: MAX_DEPTH };
    await assert.rejects(() => storage.treeMove(id, 'outline', 'deep', parent), deeper);
    // A subtree counts whole: two levels fit under the level before the last but one, not under the last but one.
    await storage.treeMove(id, 'outline', 'pair');
    await storage.treeMove(id, 'outline', 'child', 'pair');
    await assert.rejects(() => storage.treeMove(id, 'outline', 'pair', `n${MAX_DEPTH - 1}`), {
      code: 'ALX_ERR_OUT_OF_RANGE',
    });
    await storage.treeMove(id, 'outline', 'pair', `n${MAX_DEPTH - 2}`);
    // A peer's place with no room after it: the next local place would need an index longer than MAX_FI.
    const edge = { key: 'outline', value: { node: 'edge', parent: null, fi: `${'z'.repeat(MAX_FI - 1)}V` } };
    await storage.applyRemote([remoteOp('peer', 1, 'tree', id, edge)]);
    const noRoom = { code: 'ALX_ERR_OUT_OF_RANGE', reason: 'fi', max: MAX_FI };
    await assert.rejects(() => storage.treeMove(id, 'outline', 'next', null, { after: 'edge' }), noRoom);
    await storage.treeMove(id, 'outline', 'next', null, { before: 'edge' });
    const roots = (await storage.get(id)).outline.map((node) => node.id);
    assert.deepStrictEqual(roots.slice(-2), ['next', 'edge']);
  });

  it('should hold MAX_MOVES moves in a tree field: one more is bound here and from a peer, a snapshot past it is not taken', async (t2) => {
    const { MAX_MOVES } = require('../src/tree/moves.js');
    const { storage } = await openTemp(t2);
    const errors = [];
    storage.on('error', (error) => errors.push(error));
    const moves = {};
    for (let i = 0; i < MAX_MOVES; i++) moves[`m${i}`] = [[i + 1, 'peer', null, 'V']];
    const meta = (extra) => ({ clock: {}, base: null, deleted: null, counters: {}, ...extra });
    const block = (more = {}) => ({ k: 'tree', ts: MAX_MOVES + 1, moves: { ...moves, ...more } });
    await storage.mergeSnapshot([
      { sid: 'full', data: {}, meta: meta({ blocks: { outline: block() } }) },
      {
        sid: 'past',
        data: {},
        meta: meta({
          clock: { n: [1, 'peer'] },
          blocks: { outline: block({ x: [[MAX_MOVES + 1, 'peer', null, 'V']] }) },
        }),
      },
    ]);
    assert.strictEqual((await storage.get('full')).outline.length, MAX_MOVES);
    assert.strictEqual((await storage.get('past')).outline, undefined, 'a block past the bound is not taken');
    const seq = storage.log.lastSeq;
    const bound = { field: 'outline', kind: 'bound', detail: 'moves', count: MAX_MOVES + 1, max: MAX_MOVES };
    await assert.rejects(() => storage.treeMove('full', 'outline', 'x'), { code: 'ALX_ERR_FIELD_KIND', ...bound });
    assert.strictEqual(storage.log.lastSeq, seq, 'nothing logged');
    const value = { node: 'y', parent: null, fi: 'V' };
    await storage.applyRemote([remoteOp('peer', 1, 'tree', 'full', { key: 'outline', value })]);
    assert.deepStrictEqual(
      errors.map((error) => [error.code, error.rejected]),
      [
        [
          'ALX_ERR_OP_REFUSED',
          [{ field: 'outline', reason: 'bound', detail: 'moves', count: MAX_MOVES + 1, max: MAX_MOVES }],
        ],
      ],
    );
    assert.strictEqual((await storage.get('full')).outline.length, MAX_MOVES, 'the field as it was');
  });
});

describe('Storage: a sequence op on a field of another kind, refused before any index is read', () => {
  it('should refuse splice, setAt, move, mark and treeMove on the wrong kind as FIELD_KIND whatever the index', async (t2) => {
    const { storage } = await openTemp(t2);
    const id = await storage.insert({ title: 'doc', n: 1 });
    await storage.treeMove(id, 'outline', 'r');
    await storage.inc(id, 'hits', 1);
    for (const index of [0, 3]) {
      await assert.rejects(() => storage.splice(id, 'outline', index, 0, 'x'), {
        code: 'ALX_ERR_FIELD_KIND',
        kind: 'tree',
      });
    }
    await assert.rejects(() => storage.setAt(id, 'title', 7, 'x'), { code: 'ALX_ERR_FIELD_KIND', kind: 'register' });
    await assert.rejects(() => storage.move(id, 'hits', 5, 0), { code: 'ALX_ERR_FIELD_KIND', kind: 'counter' });
    await assert.rejects(() => storage.mark(id, 'title', 0, 99, 'bold', true), {
      code: 'ALX_ERR_FIELD_KIND',
      kind: 'register',
    });
    await assert.rejects(() => storage.treeMove(id, 'title', 'n'), { code: 'ALX_ERR_FIELD_KIND', kind: 'register' });
    await assert.rejects(() => storage.treeMove(id, 'n', 'x'), { code: 'ALX_ERR_FIELD_KIND', kind: 'register' });
    const outline = [{ id: 'r', children: [] }];
    assert.deepStrictEqual(await storage.get(id), { title: 'doc', n: 1, outline, hits: 1 });
  });

  it('should refuse an array spliced into a text, or a string into a list, as FIELD_KIND and leave the field whole', async (t2) => {
    const { storage } = await openTemp(t2);
    const id = await storage.insert({ title: 'doc' });
    await storage.push(id, 'body', 'Hello world');
    await storage.push(id, 'items', [1, 2]);
    const seq = storage.log.lastSeq;
    for (const call of [
      () => storage.push(id, 'body', [1]),
      () => storage.splice(id, 'body', 5, 0, ['!']),
      () => storage.splice(id, 'body', 0, 1, []),
    ]) {
      await assert.rejects(call, {
        code: 'ALX_ERR_FIELD_KIND',
        field: 'body',
        kind: 'text',
        message: /a string, not an array/,
      });
    }
    for (const call of [() => storage.push(id, 'items', 'x'), () => storage.splice(id, 'items', 0, 1, 'y')]) {
      await assert.rejects(call, {
        code: 'ALX_ERR_FIELD_KIND',
        field: 'items',
        kind: 'list',
        message: /an array, not a string/,
      });
    }
    assert.strictEqual(storage.log.lastSeq, seq, 'nothing was stamped or logged');
    assert.deepStrictEqual(await storage.get(id), { title: 'doc', body: 'Hello world', items: [1, 2] });
    await storage.splice(id, 'body', 0, 6);
    await storage.splice(id, 'items', 0, 1);
    assert.deepStrictEqual(await storage.get(id), { title: 'doc', body: 'world', items: [2] });
  });
});

describe('unset() over fields of any kind', () => {
  it('should remove fields through the storage, a collection, a Record and a patch; nothing it does not hold is an op', async (t2) => {
    const { storage } = await openTemp(t2, { schema: { entities: { Post: {} } } });
    const id = await storage.insert({ $type: 'Post', title: 'a', n: 1 });
    await storage.inc(id, 'hits', 2);
    await storage.add(id, 'tags', ['x']);
    await storage.push(id, 'body', 'hi');
    const commits = [];
    storage.on('commit', ({ op }) => commits.push(op.type));
    await storage.unset(id, 'n');
    assert.deepStrictEqual(await storage.get(id), { $type: 'Post', title: 'a', hits: 2, tags: ['x'], body: 'hi' });
    await storage.unset(id, ['hits', 'tags']);
    assert.deepStrictEqual(await storage.get(id), { $type: 'Post', title: 'a', body: 'hi' });
    await storage.Post.unset(id, 'body');
    const record = await storage.document(id);
    await record.unset(['title', 'nope']);
    assert.deepStrictEqual(await storage.get(id), { $type: 'Post' });
    await storage.unset(id, 'nope');
    assert.deepStrictEqual(commits, ['unset', 'unset', 'unset', 'unset'], 'an unset of nothing held is no op');
    assert.strictEqual(
      await storage.applyPatches(id, [
        { action: 'put', field: 'z', value: 1 },
        { action: 'unset', field: 'z' },
      ]),
      2,
    );
    assert.deepStrictEqual(await storage.get(id), { $type: 'Post' });
    await assert.rejects(() => storage.unset(id, []), INVALID_ARGUMENT);
    await assert.rejects(() => storage.unset(id, ['__proto__']), INVALID_ARGUMENT);
    await assert.rejects(() => storage.applyPatches(id, [{ action: 'unset', field: '' }]), INVALID_ARGUMENT);
  });
});

describe('surrogate pairs', () => {
  it('should never split a surrogate pair: splice, mark and cursor refuse an index inside it, updateText goes around it, a lone half is refused', async (t) => {
    const { storage } = await openTemp(t);
    const id = await storage.insert({});
    await storage.push(id, 'body', 'a😀b');
    const inside = { code: 'ALX_ERR_SURROGATE', sid: id, field: 'body', index: 2 };
    await assert.rejects(() => storage.splice(id, 'body', 2, 0, 'x'), inside);
    await assert.rejects(() => storage.splice(id, 'body', 0, 2), inside, 'a cut ending inside the pair');
    await assert.rejects(() => storage.mark(id, 'body', 0, 2, 'bold', true), inside);
    await assert.rejects(() => storage.unmark(id, 'body', 2, 3, 'bold'), inside);
    await assert.rejects(() => storage.cursor(id, 'body', 2), inside);
    await assert.rejects(() => storage.push(id, 'body', '\uD83D'), TypeError, 'a lone high half');
    await assert.rejects(() => storage.splice(id, 'body', 0, 0, '\uDE00x'), TypeError, 'a lone low half');
    await assert.rejects(
      () => storage.applyPatches(id, [{ action: 'splice', field: 'body', index: 0, count: 0, content: '\uD83D' }]),
      TypeError,
    );
    // Around the pair everything goes; the diff keeps it whole.
    await storage.splice(id, 'body', 1, 2, '😁');
    assert.deepStrictEqual(await storage.get(id), { body: 'a😁b' });
    await storage.updateText(id, 'body', 'a😂😁 b');
    assert.deepStrictEqual(await storage.get(id), { body: 'a😂😁 b' });
    await storage.updateText(id, 'body', 'ab');
    assert.deepStrictEqual(await storage.get(id), { body: 'ab' });
    assert.strictEqual(typeof (await storage.cursor(id, 'body', 1)), 'string');
  });
});

describe('paths: a field as a path of stable segments, read composed', () => {
  it('should merge the children of a prefix, reset them on a whole-object write, and compose them on a read', async (t2) => {
    const { storage } = await openTemp(t2, { schema: { entities: { User: { index: ['profile.city'] } } } });
    const id = await storage.insert({ $type: 'User', name: 'ada', profile: { zip: 1 } });
    await storage.update(id, { 'profile/city': 'Kyiv' });
    await storage.inc(id, 'stats/views', 2);
    await storage.add(id, 'profile/tags', ['x']);
    assert.deepStrictEqual(await storage.get(id), {
      $type: 'User',
      name: 'ada',
      profile: { zip: 1, city: 'Kyiv', tags: ['x'] },
      stats: { views: 2 },
    });
    assert.deepStrictEqual(storage.getCachedData(id)['profile/city'], 'Kyiv', 'raw: the paths apart');
    assert.deepStrictEqual(
      (await storage.User.select({ 'profile.city': 'Kyiv' }).fetch()).map((row) => row.sid),
      [id],
    );
    const record = await storage.document(id);
    assert.deepStrictEqual(record.profile, { zip: 1, city: 'Kyiv', tags: ['x'] });
    // The whole object written: the children below it go.
    await storage.update(id, { profile: { zip: 2 } });
    assert.deepStrictEqual((await storage.get(id)).profile, { zip: 2 });
    await storage.unset(id, 'stats');
    assert.deepStrictEqual(await storage.get(id), { $type: 'User', name: 'ada', profile: { zip: 2 } });
    // A prefix a counter holds refuses what is under it, before anything is stamped.
    await storage.inc(id, 'hits', 1);
    await assert.rejects(() => storage.update(id, { 'hits/today': 1 }), {
      code: 'ALX_ERR_FIELD_KIND',
      field: 'hits/today',
      kind: 'counter',
      prefix: 'hits',
    });
    await assert.rejects(() => storage.push(id, 'hits/log', 'x'), { code: 'ALX_ERR_FIELD_KIND', prefix: 'hits' });
    await assert.rejects(() => storage.update(id, { 'a//b': 1 }), INVALID_ARGUMENT);
    await assert.rejects(() => storage.inc(id, '__proto__/x', 1), INVALID_ARGUMENT);
    await assert.rejects(() => storage.applyPatches(id, [{ action: 'put', field: 'a/', value: 1 }]), INVALID_ARGUMENT);
  });

  it('should show a validator the paths composed, and keep the siblings on a set under a path', async (t2) => {
    // A Standard Schema that fills a default inside the object at `profile`.
    const schema = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: (data) => ({ value: { ...data, profile: { country: 'UA', ...data.profile } } }),
      },
    };
    const { storage } = await openTemp(t2, { schema: { entities: { User: { schema } } } });
    const id = await storage.insert({ $type: 'User', profile: { zip: 1 } });
    assert.deepStrictEqual((await storage.get(id)).profile, { country: 'UA', zip: 1 });
    await storage.update(id, { 'profile/city': 'Kyiv' });
    assert.deepStrictEqual((await storage.get(id)).profile, { country: 'UA', zip: 1, city: 'Kyiv' });
    const ops = storage.log.since(undefined).map((entry) => entry.op);
    assert.deepStrictEqual(ops.at(-1).data, { 'profile/city': 'Kyiv' }, 'the set carries the path alone');
  });

  it('should show a diff and an undo the paths as fields', async (t2) => {
    const { createUndo } = require('../src/undo/undo.js');
    const { storage } = await openTemp(t2);
    const id = await storage.insert({ profile: { zip: 1 } });
    const undo = createUndo(storage, { mergeInterval: 0 });
    await storage.update(id, { 'profile/city': 'Kyiv' });
    const v1 = await storage.tag('v1');
    await storage.update(id, { 'profile/city': 'Lviv', 'profile/geo/lat': 49 });
    assert.deepStrictEqual(await storage.diff(id, { tag: 'v1' }), [
      { action: 'put', field: 'profile/city', value: 'Lviv' },
      { action: 'put', field: 'profile/geo/lat', value: 49 },
    ]);
    await undo.undo();
    assert.deepStrictEqual((await storage.get(id)).profile, { zip: 1, city: 'Kyiv' });
    await undo.undo();
    assert.deepStrictEqual((await storage.get(id)).profile, { zip: 1 });
    assert.strictEqual(await storage.restore(id, v1.eventId), 1);
    assert.deepStrictEqual((await storage.get(id)).profile, { zip: 1, city: 'Kyiv' });
    undo.stop();
  });
});

describe('children of list elements and tree nodes: composed, reachable, named', () => {
  it('should carry fields on a list element, read inside it, and make a removed element’s unreachable', async (t2) => {
    const { storage } = await openTemp(t2);
    const id = await storage.insert({ title: 'doc' });
    await storage.push(id, 'items', [{ kind: 'note' }, 'plain']);
    const [first, second] = await storage.elements(id, 'items');
    assert.strictEqual(await storage.elementAt(id, 'items', 1), second);
    assert.strictEqual(await storage.elementAt(id, 'items', 2), null);
    await storage.push(id, `items/${first}/body`, 'hello');
    await storage.inc(id, `items/${first}/hits`, 2);
    await storage.update(id, { [`items/${second}/body`]: 'x' });
    assert.deepStrictEqual(await storage.get(id), {
      title: 'doc',
      items: [{ kind: 'note', body: 'hello', hits: 2 }, { body: 'x' }],
    });
    assert.deepStrictEqual(storage.getCachedData(id).items, [{ kind: 'note' }, 'plain'], 'raw: the list as it is');
    const record = await storage.document(id);
    assert.deepStrictEqual(record.items[0].body, 'hello');
    assert.strictEqual(await record.elementAt('items', 0), first);
    // A path under an element that is not there is refused before the stamp.
    await assert.rejects(() => storage.update(id, { 'items/9:9:Z/body': 'nope' }), {
      code: 'ALX_ERR_NOT_FOUND',
      sid: id,
      field: 'items',
      elem: '9:9:Z',
    });
    // A diff names the children as fields; a compaction keeps the reachable ones.
    const v1 = await storage.tag('v1');
    await storage.update(id, { [`items/${second}/body`]: 'y' });
    assert.deepStrictEqual(await storage.diff(id, { tag: 'v1' }), [
      { action: 'put', field: `items/${second}/body`, value: 'y' },
    ]);
    await storage.restore(id, v1.eventId);
    assert.strictEqual((await storage.get(id)).items[1].body, 'x');
    // The text inside the first element is a text: edited by position, not by a put.
    await assert.rejects(() => storage.update(id, { [`items/${first}/body`]: 'bye' }), {
      code: 'ALX_ERR_FIELD_KIND',
      kind: 'text',
    });
    // The second element removed: its field is unreachable — not read, dropped by compact.
    await storage.splice(id, 'items', 1, 1);
    assert.deepStrictEqual((await storage.get(id)).items, [{ kind: 'note', body: 'hello', hits: 2 }]);
    assert.ok(Object.hasOwn(storage.getCachedData(id), `items/${second}/body`), 'kept in the record until a rewrite');
    await storage.compact(id);
    assert.strictEqual(
      Object.hasOwn(storage.getCachedData(id), `items/${second}/body`),
      false,
      'gone with the rewrite',
    );
    assert.deepStrictEqual((await storage.get(id)).items, [{ kind: 'note', body: 'hello', hits: 2 }]);
    // The rewrite named the elements anew; the children followed them.
    const [renamed] = await storage.elements(id, 'items');
    assert.notStrictEqual(renamed, first);
    assert.deepStrictEqual(Object.keys(storage.getCachedData(id)).sort(), [
      'items',
      `items/${renamed}/body`,
      `items/${renamed}/hits`,
      'title',
    ]);
    // Under a text nothing hangs.
    await assert.rejects(() => storage.update(id, { [`items/${renamed}/body/1:0:A/x`]: 1 }), {
      code: 'ALX_ERR_FIELD_KIND',
      kind: 'text',
    });
  });

  it('should carry data on a tree node, read as its data', async (t2) => {
    const { storage } = await openTemp(t2);
    const id = await storage.insert({});
    await storage.treeMove(id, 'outline', 'r');
    await storage.treeMove(id, 'outline', 'a', 'r');
    await storage.update(id, { 'outline/a/title': 'Intro', 'outline/r/title': 'Root' });
    await storage.add(id, 'outline/a/tags', ['x']);
    assert.deepStrictEqual((await storage.get(id)).outline, [
      {
        id: 'r',
        children: [{ id: 'a', children: [], data: { title: 'Intro', tags: ['x'] } }],
        data: { title: 'Root' },
      },
    ]);
    await assert.rejects(() => storage.update(id, { 'outline/zz/title': 'nope' }), {
      code: 'ALX_ERR_NOT_FOUND',
      field: 'outline',
      elem: 'zz',
    });
    await storage.treeRemove(id, 'outline', 'a');
    assert.deepStrictEqual((await storage.get(id)).outline, [{ id: 'r', children: [], data: { title: 'Root' } }]);
    // A query reaches the strings of a list's elements for $text — through the composed view.
  });
});

describe("a peer's actor and from", () => {
  it('should treat a peer’s actor or from past MAX_ACTOR as malformed: never hashed, logged or relayed; a local one is a TypeError', async (t) => {
    const { MAX_ACTOR } = require('../src/shape.js');
    const { storage } = await openTemp(t);
    const long = 'a'.repeat(MAX_ACTOR + 1);
    const ok = remoteOp('peer', 1, 'write', 'r1', { data: { a: 1 }, actor: 'a'.repeat(MAX_ACTOR) });
    const badActor = remoteOp('peer', 2, 'set', 'r1', { data: { b: 2 }, actor: long });
    const badFrom = remoteOp('peer', 2, 'set', 'r1', { data: { b: 2 }, from: long });
    const next = storage.log.next;
    const result = await storage.applyRemote([ok, badActor, badFrom], { via: 'L' });
    assert.strictEqual(result.applied, 1, 'an actor at the bound is taken');
    assert.strictEqual(result.malformed, 2, 'one past it, as actor or as from, is malformed');
    assert.strictEqual(storage.log.next, next + 1, 'the malformed ones were not logged');
    assert.deepStrictEqual(await storage.get('r1'), { a: 1 });
    await assert.rejects(storage.set('local', { n: 1 }, { actor: long }), INVALID_ARGUMENT);
    await storage.set('local', { n: 1 }, { actor: 'a'.repeat(MAX_ACTOR) });
    assert.deepStrictEqual(await storage.get('local'), { n: 1 });
  });
});
