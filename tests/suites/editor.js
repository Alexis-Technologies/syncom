'use strict';

// The editor binding (src/editor/editor.js) against whichever half the
// caller builds: an editor loaded from the field and kept the same as it
// through local edits and a peer's, over the text plugin's handle — two
// editors on one storage, each over its own reading, two editors on two
// nodes, a reset and a flush not logged that reload — and the pure helpers:
// the diff between two readings, spans and blocks, transforms, selections as
// tokens, a presence room's cursors.

const { it } = require('node:test');
const { createMesh, settle, waitUntil, prng } = require('../utils/mesh.js');
const { createPresence } = require('../../src/presence/presence.js');
const E = require('../../src/editor/editor.js');
const { INVALID_ARGUMENT } = require('../utils/errors.js');

const tick = () => new Promise((resolve) => setTimeout(resolve, 3));

// A fake editor: a Quill-shaped document that reports its own edits.
const createEditor = () => {
  let ops = [];
  const listeners = new Set();
  let refuse = null;
  const editor = {
    setContents: (next) => void (ops = E.compose([], next)),
    updateContents: (delta) => void (ops = E.compose(ops, delta)),
    onChange: (listener, fail) => {
      listeners.add(listener);
      refuse = fail;
      return () => listeners.delete(listener);
    },
    // A failure of the adapter's own: an edit it could not read.
    fail: (error) => refuse(error),
    getContents: () => ops,
    text: () => ops.map((op) => (typeof op.insert === 'string' ? op.insert : E.EMBED)).join(''),
    edit: (delta) => {
      ops = E.compose(ops, delta);
      for (const listener of listeners) listener(delta);
    },
    // An edit as the editor reports it, in a shape of its own the fake's document does not hold.
    report: (delta) => {
      for (const listener of listeners) listener(delta);
    },
    type: (index, text, attributes) =>
      editor.edit([
        ...(index > 0 ? [{ retain: index }] : []),
        attributes ? { insert: text, attributes } : { insert: text },
      ]),
    erase: (index, count) => editor.edit([...(index > 0 ? [{ retain: index }] : []), { delete: count }]),
    format: (index, length, attributes) =>
      editor.edit([...(index > 0 ? [{ retain: index }] : []), { retain: length, attributes }]),
  };
  return editor;
};

// Two documents as one canonical delta each, for a comparison.
const canon = (ops) => E.compose([], ops);
const reading = async (storage, id) => canon(E.spansToDelta((await storage.spans(id, 'body')) ?? []));

// Random edits of an editor: inserts, cuts, marks.
const randomEdit = (editor, random, tag) => {
  const length = editor.text().length;
  const roll = random();
  if (length > 0 && roll < 0.3) {
    const index = Math.floor(random() * length);
    editor.erase(index, Math.min(length - index, 1 + Math.floor(random() * 3)));
  } else if (length > 0 && roll < 0.45) {
    const index = Math.floor(random() * length);
    editor.format(index, Math.min(length - index, 1 + Math.floor(random() * 4)), {
      bold: random() < 0.5 ? true : null,
    });
  } else {
    const index = Math.floor(random() * (length + 1));
    editor.type(index, `${tag}${Math.floor(random() * 10)}`);
  }
};

const runEditorTests = (assert, createStorage) => {
  it('should load the field into a bound editor, send its edits and take the storage’s, embeds and marks included', async (t2) => {
    const storage = await createStorage(t2, 'A');
    const id = await storage.insert({ title: 'x' });
    await storage.updateText(id, 'body', 'hello world');
    await storage.mark(id, 'body', 0, 5, 'bold', true);
    await storage.insertEmbed(id, 'body', 6, { type: 'image', attrs: { src: 'a.png' } });
    const editor = createEditor();
    const binding = E.createTextBinding(storage, id, 'body', editor);
    t2.after(() => binding.stop());
    await binding.ready;
    assert.deepStrictEqual(canon(editor.getContents()), await reading(storage, id));
    assert.strictEqual(binding.shadow, `hello ${E.EMBED}world`);
    // Local edits, one transaction each, land as the editor holds them.
    editor.type(5, ',');
    editor.erase(0, 1);
    editor.format(0, 4, { italic: true });
    assert.strictEqual(binding.pending, true);
    await binding.flush();
    assert.strictEqual(binding.pending, false);
    assert.strictEqual((await storage.get(id)).body, `ello, ${E.EMBED}world`);
    assert.deepStrictEqual(canon(editor.getContents()), await reading(storage, id));
    assert.strictEqual(binding.shadow, editor.text());
    // The storage's own edits — a peer's, as far as the binding knows — reach the editor.
    await storage.splice(id, 'body', 0, 0, 'H');
    await storage.unmark(id, 'body', 0, 5, 'italic');
    await storage.updateBlock(id, 'body', 7, { type: 'image', attrs: { src: 'b.png' }, isEmbed: true });
    await waitUntil(async () => editor.text() === `Hello, ${E.EMBED}world` && binding.shadow === editor.text());
    await tick();
    assert.deepStrictEqual(canon(editor.getContents()), await reading(storage, id));
    assert.deepStrictEqual(
      E.deltaToSpans(editor.getContents()).find((span) => span.type === 'embed'),
      {
        type: 'embed',
        value: { type: 'image', parents: [], attrs: { src: 'b.png' }, isEmbed: true },
        marks: {},
      },
    );
    // Stopped: nothing more crosses either way.
    binding.stop();
    editor.type(0, 'zzz');
    await storage.splice(id, 'body', 0, 1);
    await tick();
    assert.strictEqual((await storage.get(id)).body, `ello, ${E.EMBED}world`);
    assert.strictEqual(editor.text(), `zzzHello, ${E.EMBED}world`);
    // Arguments.
    assert.throws(() => E.createTextBinding(storage, id, 'body', {}), INVALID_ARGUMENT);
    assert.throws(() => E.createTextBinding({}, id, 'body', editor), INVALID_ARGUMENT);
    assert.throws(() => E.createTextBinding(storage, 5, 'body', editor), INVALID_ARGUMENT);
  });

  it('should converge two editors on one storage: each edits its own reading at once, both reach the field, nothing lost', async (t2) => {
    const storage = await createStorage(t2, 'A');
    const id = await storage.insert({});
    const a = createEditor();
    const b = createEditor();
    const resets = [];
    const ba = E.createTextBinding(storage, id, 'body', a, { onReset: () => resets.push('a') });
    const bb = E.createTextBinding(storage, id, 'body', b, { onReset: () => resets.push('b') });
    t2.after(() => ba.stop());
    t2.after(() => bb.stop());
    await Promise.all([ba.ready, bb.ready]);
    // Both type at one spot at once, each over its own reading: both words land whole, in the engine's order.
    a.type(0, 'abc');
    b.type(0, 'xyz');
    await Promise.all([ba.flush(), bb.flush()]);
    await waitUntil(async () => a.text() === b.text() && a.text() === (await storage.get(id)).body);
    assert.ok(['abcxyz', 'xyzabc'].includes(a.text()), a.text());
    assert.deepStrictEqual([ba.shadow, bb.shadow], [a.text(), a.text()]);
    // A storm from both, interleaved without a wait, converges on the field.
    for (const seed of [1, 2, 3]) {
      const random = prng(seed);
      for (let i = 0; i < 40; i++) {
        randomEdit(random() < 0.5 ? a : b, random, random() < 0.5 ? 'A' : 'B');
        if (random() < 0.2) await tick();
      }
      await Promise.all([ba.flush(), bb.flush()]);
      await waitUntil(async () => {
        const text = (await storage.get(id)).body;
        return a.text() === text && b.text() === text && ba.shadow === text && bb.shadow === text;
      });
      const expected = await reading(storage, id);
      assert.deepStrictEqual(canon(a.getContents()), expected, `seed ${seed}: a`);
      assert.deepStrictEqual(canon(b.getContents()), expected, `seed ${seed}: b`);
    }
    assert.deepStrictEqual(resets, []);
  });

  it('should converge two editors on two nodes once the nodes have', async (t2) => {
    const mesh = await createMesh(t2, ['A', 'B'], [['A', 'B']], createStorage);
    const [sa, sb] = ['A', 'B'].map((name) => mesh.get(name));
    const id = await sa.insert({ title: 'doc' });
    await settle([sa, sb]);
    const a = createEditor();
    const b = createEditor();
    const ba = E.createTextBinding(sa, id, 'body', a);
    const bb = E.createTextBinding(sb, id, 'body', b);
    t2.after(() => ba.stop());
    t2.after(() => bb.stop());
    await Promise.all([ba.ready, bb.ready]);
    const random = prng(7);
    for (let i = 0; i < 60; i++) {
      randomEdit(random() < 0.5 ? a : b, random, random() < 0.5 ? 'A' : 'B');
      if (random() < 0.3) await tick();
    }
    await Promise.all([ba.flush(), bb.flush()]);
    await settle([sa, sb]);
    await waitUntil(async () => {
      const text = (await sa.get(id)).body;
      return text === (await sb.get(id)).body && a.text() === text && b.text() === text;
    });
    const expected = await reading(sa, id);
    assert.deepStrictEqual(await reading(sb, id), expected);
    assert.deepStrictEqual(canon(a.getContents()), expected);
    assert.deepStrictEqual(canon(b.getContents()), expected);
  });

  it('should reload the editor on a reset and drop what was not sent; the record gone empties it', async (t2) => {
    const storage = await createStorage(t2, 'A');
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'before');
    const editor = createEditor();
    const resets = [];
    const binding = E.createTextBinding(storage, id, 'body', editor, { onReset: () => resets.push(editor.text()) });
    t2.after(() => binding.stop());
    await binding.ready;
    editor.type(0, 'unsent');
    await storage.set(id, { title: 'reset' });
    await waitUntil(() => resets.length === 1);
    assert.deepStrictEqual([resets, binding.shadow, binding.pending, editor.text()], [[''], '', false, '']);
    await storage.updateText(id, 'body', 'after');
    await waitUntil(() => editor.text() === 'after');
    editor.type(5, '!');
    await binding.flush();
    assert.strictEqual((await storage.get(id)).body, 'after!');
    await storage.delete(id);
    await waitUntil(() => resets.length === 2);
    assert.deepStrictEqual([resets[1], editor.text(), binding.shadow], ['', '', '']);
  });

  it('should reload the editor each time a flush keeps failing, and stop after five in a row', async (t2) => {
    // Every write to the field refused, as a hook might.
    const hooks = {
      beforeWrite: (ctx) => {
        if (ctx.type === 'splice') throw new Error('not now');
      },
    };
    const storage = await createStorage(t2, 'A', { hooks });
    const id = await storage.insert({});
    await storage.set(id, { title: 'x' });
    const editor = createEditor();
    const errors = [];
    const resets = [];
    const stops = [];
    const binding = E.createTextBinding(storage, id, 'body', editor, {
      onError: (error) => errors.push(error.code ?? error.name),
      onStop: (reason) => stops.push(reason?.code ?? reason?.name ?? null),
      // An editor that types again after every reload — what makes a failure repeat.
      onReset: () => {
        resets.push(editor.text());
        editor.type(0, 'x');
      },
    });
    t2.after(() => binding.stop());
    await binding.ready;
    editor.type(0, 'x');
    await waitUntil(() => errors.length === 5, { timeout: 3000 });
    await binding.flush();
    assert.deepStrictEqual(errors, [
      'ALX_ERR_UNLOGGED',
      'ALX_ERR_UNLOGGED',
      'ALX_ERR_UNLOGGED',
      'ALX_ERR_UNLOGGED',
      'ALX_ERR_UNLOGGED',
    ]);
    assert.deepStrictEqual(resets, ['', '', '', '', ''], 'a reload after each, what was typed dropped');
    assert.strictEqual(editor.text(), 'x', 'typed after the last reload, never logged');
    assert.strictEqual((await storage.get(id)).body, undefined);
    assert.strictEqual(binding.stopped, true);
    assert.deepStrictEqual(stops, ['ALX_ERR_UNLOGGED'], 'onStop hears the last failure, once');
    editor.type(0, 'y');
    // A stopped binding answers flush() at once, whatever was typed after it.
    await Promise.race([
      binding.flush(),
      new Promise((resolve, reject) => setTimeout(() => reject(new Error('flush hangs')), 200)),
    ]);
    assert.strictEqual(binding.pending, false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.strictEqual(errors.length, 5, 'nothing after the stop');
  });
  it('should load an editor that throws on a peer’s change from the field again, never leave it apart', async (t2) => {
    const storage = await createStorage(t2, 'A');
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'base');
    const editor = createEditor();
    let throwNext = false;
    const update = editor.updateContents;
    editor.updateContents = (delta) => {
      if (throwNext) {
        throwNext = false;
        throw new Error('the view is busy');
      }
      update(delta);
    };
    const errors = [];
    const resets = [];
    const binding = E.createTextBinding(storage, id, 'body', editor, {
      onError: (error) => errors.push(error.message),
      onReset: () => resets.push(editor.text()),
    });
    t2.after(() => binding.stop());
    await binding.ready;
    throwNext = true;
    await storage.splice(id, 'body', 4, 0, '!');
    await waitUntil(() => resets.length === 1, { timeout: 2000 });
    assert.deepStrictEqual(errors, ['the view is busy']);
    assert.strictEqual(editor.text(), 'base!', 'the editor holds the field');
    editor.type(0, '>');
    await binding.flush();
    assert.strictEqual((await storage.get(id)).body, '>base!', 'and edits it as before');
  });

  it('should stop the binding on a first load the editor refuses: ready rejects, onStop hears why', async (t2) => {
    const storage = await createStorage(t2, 'A');
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'base');
    const editor = createEditor();
    editor.setContents = () => {
      throw new Error('no document');
    };
    const stops = [];
    const binding = E.createTextBinding(storage, id, 'body', editor, {
      onError: () => {},
      onStop: (reason) => stops.push(reason.message),
    });
    await assert.rejects(binding.ready, /no document/);
    assert.strictEqual(binding.stopped, true);
    assert.deepStrictEqual(stops, ['no document']);
    await binding.flush();
  });

  it('should read the editor again on an edit the handle refuses — an editor apart from it', async (t2) => {
    const storage = await createStorage(t2, 'A');
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'base');
    const editor = createEditor();
    const errors = [];
    const resets = [];
    const binding = E.createTextBinding(storage, id, 'body', editor, {
      onError: (error) => errors.push(error.code),
      onReset: () => resets.push(editor.text()),
    });
    t2.after(() => binding.stop());
    await binding.ready;
    // An editor that reports an edit past its end: the handle refuses it, and the editor is read again.
    editor.edit([{ retain: 10 }, { insert: 'x' }]);
    assert.deepStrictEqual([errors, resets], [['ALX_ERR_OUT_OF_RANGE'], ['base']]);
    editor.type(4, '!');
    await binding.flush();
    assert.deepStrictEqual([editor.text(), (await storage.get(id)).body], ['base!', 'base!']);
  });

  it('should read the editor again on an edit that is no delta, and throw nothing into the editor’s call', async (t2) => {
    const storage = await createStorage(t2, 'A');
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'abcdef');
    const editor = createEditor();
    const errors = [];
    const resets = [];
    const binding = E.createTextBinding(storage, id, 'body', editor, {
      onError: (error) => errors.push(error.code),
      onReset: () => resets.push(editor.text()),
    });
    t2.after(() => binding.stop());
    await binding.ready;
    // An embed in the editor's own shape (Quill's `{ image }`), not the binding's `{ embed }`: the editor shows a
    // character the field lacks, so it is read again — and the edit typed after it lands where the field has it.
    assert.doesNotThrow(() => editor.report([{ retain: 1 }, { insert: { image: 'a.png' } }]));
    assert.deepStrictEqual([errors, resets], [['ALX_ERR_INVALID_ARGUMENT'], ['abcdef']]);
    editor.type(4, 'X');
    await binding.flush();
    assert.deepStrictEqual([editor.text(), (await storage.get(id)).body], ['abcdXef', 'abcdXef']);
  });

  it('should read the editor again on a failure the adapter tells of, as it is told, and stop on the fifth in a row with that reason', async (t2) => {
    const warned = [];
    const logger = { warn: (entry) => warned.push(entry) };
    const storage = await createStorage(t2, 'A', { logger });
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'base');
    const editor = createEditor();
    const errors = [];
    const stops = [];
    let resets = 0;
    const onError = (error) => errors.push(error.message);
    const onReset = () => resets++;
    const onStop = (reason) => stops.push(reason.message);
    const binding = E.createTextBinding(storage, id, 'body', editor, { onError, onReset, onStop });
    // Before the field is read there is nothing to read again.
    editor.fail(new Error('early'));
    await binding.ready;
    for (let i = 1; i <= 5; i++) editor.fail(new Error(`own ${i}`));
    editor.fail(new Error('late'));
    assert.deepStrictEqual([errors, resets], [['own 1', 'own 2', 'own 3', 'own 4', 'own 5'], 4]);
    assert.deepStrictEqual([stops, binding.stopped], [['own 5'], true]);
    const stopped = () => warned.filter((entry) => entry.event === 'editor.stopped');
    assert.deepStrictEqual(stopped(), [], 'onStop heard it');
    // With no one to hear it, a binding that stopped says so: what is typed from then on is kept nowhere.
    const other = createEditor();
    const unheard = E.createTextBinding(storage, id, 'body', other, { onError });
    await unheard.ready;
    for (let i = 1; i <= 5; i++) other.fail(new Error(`own ${i}`));
    assert.deepStrictEqual(
      stopped().map(({ field, err }) => [field, err.message]),
      [['body', 'own 5']],
    );
    const quiet = E.createTextBinding(storage, id, 'body', createEditor());
    await quiet.ready;
    quiet.stop();
    assert.strictEqual(stopped().length, 1, 'a stop asked for is no failure');
  });

  it('should tell what an adapter’s document leaves out of the field, each time to onUnfit or once in the log, and nothing of what it adds', () => {
    const warned = [];
    const storage = { logger: { warn: (entry) => warned.push(entry) } };
    const added = [{ insert: { embed: { type: 'paragraph' } } }];
    const cut = [{ retain: 2 }, { delete: 1 }];
    const restyled = [{ retain: 2, attributes: { comment: null } }];
    const tell = E.unfitReporter(storage, 'r', 'body', 'quill');
    for (const unfit of [[], added, cut, restyled]) tell(unfit);
    assert.deepStrictEqual(warned, [{ event: 'editor.unfit', sid: 'r', field: 'body', ops: 2 }]);
    const heard = [];
    const told = E.unfitReporter(storage, 'r', 'body', 'quill', (unfit) => heard.push(unfit));
    for (const unfit of [[], added, cut, restyled]) told(unfit);
    assert.deepStrictEqual(heard, [cut, restyled]);
    const error = new Error('no');
    E.unfitReporter(storage, 'r', 'body', 'quill', () => {
      throw error;
    })(cut);
    assert.deepStrictEqual(warned.at(-1), { event: 'listener.error', name: 'quill', err: error });
  });

  it('should drop what is typed before the field is read: it is over contents the load replaces', async (t2) => {
    const storage = await createStorage(t2, 'A');
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'before');
    const editor = createEditor();
    const binding = E.createTextBinding(storage, id, 'body', editor);
    t2.after(() => binding.stop());
    editor.type(0, 'lost ');
    await binding.ready;
    await binding.flush();
    assert.deepStrictEqual(
      [editor.text(), (await storage.get(id)).body],
      ['before', 'before'],
      'dropped, never logged',
    );
    editor.type(6, '!');
    await binding.flush();
    assert.deepStrictEqual([editor.text(), (await storage.get(id)).body], ['before!', 'before!']);
  });
  it('should drop what was typed on top of a flush that failed, and read the editor again', async (t2) => {
    let refuse = false;
    const hooks = {
      beforeWrite: (ctx) => {
        if (refuse && ctx.type === 'splice') {
          refuse = false;
          throw new Error('not now');
        }
      },
    };
    const storage = await createStorage(t2, 'A', { hooks });
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'base');
    refuse = true;
    const editor = createEditor();
    const errors = [];
    const resets = [];
    const binding = E.createTextBinding(storage, id, 'body', editor, {
      onError: (error) => errors.push(error.code),
      onReset: () => resets.push(editor.text()),
    });
    t2.after(() => binding.stop());
    await binding.ready;
    editor.type(0, 'x');
    const flushing = binding.flush();
    // Typed while the flush is out: over the edit it drops, so it goes with it.
    editor.type(0, 'y');
    assert.strictEqual(binding.pending, true);
    await flushing;
    await waitUntil(() => resets.length === 1);
    assert.deepStrictEqual(errors, ['ALX_ERR_UNLOGGED']);
    await binding.flush();
    assert.deepStrictEqual([editor.text(), (await storage.get(id)).body], ['base', 'base']);
    editor.type(4, '!');
    await binding.flush();
    assert.deepStrictEqual([editor.text(), (await storage.get(id)).body], ['base!', 'base!']);
  });
  it('should give the delta between two readings through diffSpans and diffBlocks; spans, blocks and deltas round-trip; transforms agree with the storage’s order', async (t2) => {
    const storage = await createStorage(t2, 'A');
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'Title\nFirst paragraph.');
    await storage.splitBlock(id, 'body', 0, { type: 'heading', attrs: { level: 1 } });
    await storage.splitBlock(id, 'body', 7, { type: 'paragraph' });
    await storage.insertEmbed(id, 'body', 14, { type: 'image', attrs: { src: 'a.png' } });
    await storage.mark(id, 'body', 1, 6, 'bold', true);
    const before = await storage.spans(id, 'body');
    // Round trips.
    assert.deepStrictEqual(E.blocksToSpans(E.spansToBlocks(before)), before);
    assert.deepStrictEqual(E.spansToBlocks(before), await storage.blocks(id, 'body'));
    assert.deepStrictEqual(E.deltaToSpans(E.spansToDelta(before)), canonSpans(before));
    assert.deepStrictEqual(E.spansToBlocks([{ type: 'text', text: 'ab', marks: {} }])[0], {
      index: null,
      type: null,
      parents: [],
      attrs: {},
      spans: [{ type: 'text', text: 'ab', marks: {} }],
    });
    assert.throws(() => E.deltaToSpans([{ retain: 1 }]), INVALID_ARGUMENT);
    // A block's slot is never paired with an embed, nor with text: a block that gives way to an image is a cut and an
    // insert, so a mark the field holds on the block's slot never comes to show on the image.
    const paragraph = { type: 'paragraph', parents: [], attrs: {}, isEmbed: false };
    const image = { type: 'image', parents: [], attrs: { src: 'a.png' }, isEmbed: true };
    assert.deepStrictEqual(
      E.diffSpans([{ type: 'block', value: paragraph }], [{ type: 'embed', value: image, marks: { bold: true } }]),
      [{ delete: 1 }, { insert: { embed: image }, attributes: { bold: true } }],
    );
    assert.deepStrictEqual(
      E.diffSpans([{ type: 'text', text: '\uFFFB', marks: {} }], [{ type: 'block', value: paragraph }]),
      [{ delete: 1 }, { insert: { embed: paragraph } }],
    );
    // A new reading: the heading's level, a word, the image gone, a mark off, a paragraph under a quote.
    const after = E.spansToBlocks(before);
    after[0].attrs = { level: 2 };
    after[0].spans = [{ type: 'text', text: 'Title!\n', marks: {} }];
    after[1].parents = ['blockquote'];
    after[1].spans = [{ type: 'text', text: 'First paragraph.', marks: {} }];
    const delta = E.diffBlocks(E.spansToBlocks(before), after);
    assert.deepStrictEqual(delta, [
      { retain: 1, attributes: { embed: { type: 'heading', parents: [], attrs: { level: 2 }, isEmbed: false } } },
      { retain: 5, attributes: { bold: null } },
      { insert: '!' },
      { retain: 1 },
      { retain: 1, attributes: { embed: { type: 'paragraph', parents: ['blockquote'], attrs: {}, isEmbed: false } } },
      { retain: 6 },
      { delete: 1 },
    ]);
    await storage.applyDelta(id, 'body', delta);
    // The paragraph's marker moved one along with the inserted `!`: the indices read again.
    assert.deepStrictEqual(await storage.blocks(id, 'body'), E.spansToBlocks(E.blocksToSpans(after)));
    assert.deepStrictEqual(E.diffSpans(await storage.spans(id, 'body'), E.blocksToSpans(after)), []);
    // Nothing to nothing, something to nothing.
    assert.deepStrictEqual(E.diffSpans([], []), []);
    assert.deepStrictEqual(E.diffSpans(before, []), [{ delete: textOf(before).length }]);
    // Transforms: the storage lands a before b; both orders of applying read the same.
    const base = 'hello';
    const a = [{ retain: 5 }, { insert: ' world' }];
    const b = [{ delete: 1 }, { insert: 'J' }, { retain: 4, attributes: { bold: true } }];
    const ab = E.applyToText(E.applyToText(base, a), E.transform(a, b, true));
    const ba = E.applyToText(E.applyToText(base, b), E.transform(b, a, false));
    assert.deepStrictEqual([ab, ba], ['Jello world', 'Jello world']);
    assert.deepStrictEqual(E.transform([{ insert: 'x' }], [{ insert: 'y' }], true), [{ retain: 1 }, { insert: 'y' }]);
    assert.deepStrictEqual(E.transform([{ insert: 'x' }], [{ insert: 'y' }], false), [{ insert: 'y' }]);
    assert.deepStrictEqual(E.compose([{ insert: 'ab' }], [{ retain: 1 }, { delete: 1 }, { insert: 'c' }]), [
      { insert: 'ac' },
    ]);
    // Over a retain a null still takes the mark off, as Quill keeps it.
    assert.deepStrictEqual(
      E.compose([{ retain: 2, attributes: { bold: true } }], [{ retain: 2, attributes: { bold: null } }]),
      [{ retain: 2, attributes: { bold: null } }],
    );
    assert.deepStrictEqual(
      E.compose([{ insert: 'ab', attributes: { bold: true } }], [{ retain: 2, attributes: { bold: null } }]),
      [{ insert: 'ab' }],
    );
    assert.strictEqual(E.transformIndex(3, [{ insert: 'ab' }]), 5);
    assert.strictEqual(E.transformIndex(3, [{ retain: 3 }, { insert: 'ab' }]), 5);
    assert.strictEqual(E.transformIndex(3, [{ retain: 3 }, { insert: 'ab' }], true), 3);
    assert.strictEqual(E.transformIndex(3, [{ retain: 1 }, { delete: 5 }]), 1);
    assert.strictEqual(
      E.applyToText('abc', [{ retain: 1 }, { insert: { embed: null } }, { delete: 1 }]),
      `a${E.EMBED}c`,
    );
    assert.throws(() => E.transform([{ retain: 0 }], []), INVALID_ARGUMENT);
    assert.throws(() => E.transformIndex(-1, []), INVALID_ARGUMENT);
    assert.throws(() => E.applyToText(5, []), INVALID_ARGUMENT);
  });

  it('should carry a selection as tokens that survive the edits around it, and resolve a presence room’s cursors to indices', async (t2) => {
    const storage = await createStorage(t2, 'A');
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'hello world');
    const tokens = await E.selectionToTokens(storage, id, 'body', { anchor: 6, head: 11 });
    assert.deepStrictEqual(
      [tokens.sid, tokens.field, typeof tokens.anchor, typeof tokens.head],
      [id, 'body', 'string', 'string'],
    );
    await storage.splice(id, 'body', 0, 0, 'well, ');
    assert.deepStrictEqual(await E.tokensToSelection(storage, tokens), { anchor: 12, head: 17 });
    const caret = await E.selectionToTokens(storage, id, 'body', { anchor: 3 });
    assert.strictEqual(caret.anchor, caret.head);
    assert.strictEqual(await E.selectionToTokens(storage, id, 'nope', { anchor: 0 }), null);
    await storage.splice(id, 'body', 12, 5);
    assert.deepStrictEqual(
      await E.tokensToSelection(storage, tokens),
      { anchor: 12, head: 12 },
      'a cut keeps the place',
    );
    const gone = await E.selectionToTokens(storage, id, 'body', { anchor: 2 });
    await storage.set(id, { title: 'reset' });
    assert.strictEqual(await E.tokensToSelection(storage, gone), null, 'the field is gone');
    await storage.updateText(id, 'body', 'well, hello ');
    // A caret made in the field as it is now: the one before the reset has no place.
    const fresh = await E.selectionToTokens(storage, id, 'body', { anchor: 3 });
    const presence = createPresence(storage, { timeout: 1000 });
    t2.after(() => presence.destroy());
    await presence.set({ name: 'ada', cursor: fresh });
    await presence.apply({
      p: 1,
      scope: '*',
      s: [['someone', 1, Date.now(), { cursor: { sid: id, field: 'body', anchor: tokens.anchor } }]],
    });
    await presence.apply({
      p: 1,
      scope: '*',
      s: [['other', 1, Date.now(), { cursor: { sid: 'x', field: 'body', anchor: tokens.anchor } }]],
    });
    // A peer whose token this field cannot read: its cursor alone is left out.
    await presence.apply({
      p: 1,
      scope: '*',
      s: [['broken', 1, Date.now(), { cursor: { sid: id, field: 'body', anchor: 'x' } }]],
    });
    await presence.apply({
      p: 1,
      scope: '*',
      s: [['odd', 1, Date.now(), { cursor: { sid: id, field: 'body', anchor: fresh.anchor, head: 7 } }]],
    });
    const cursors = await E.presenceCursors(presence, storage, id, 'body');
    assert.deepStrictEqual(
      cursors.map(({ node, anchor, head }) => [node, anchor, head]),
      [[storage.nodeId, 3, 3]],
      'this node’s caret; the other’s place is gone, the third is on another record, the broken tokens left out',
    );
    assert.strictEqual(cursors[0].state.name, 'ada');
    await assert.rejects(() => E.tokensToSelection(storage, { sid: id }), INVALID_ARGUMENT);
    await assert.rejects(() => E.selectionToTokens(storage, id, 'body', {}), INVALID_ARGUMENT);
    await assert.rejects(() => E.presenceCursors({}, storage, id, 'body'), INVALID_ARGUMENT);
  });

  it('should follow a room’s cursors with one lookup of them all, run once more for what came meanwhile, and publish the selection last made', async (t2) => {
    const storage = await createStorage(t2, 'A');
    const id = await storage.insert({});
    await storage.updateText(id, 'body', 'hello world');
    const presence = createPresence(storage, { timeout: 5000 });
    t2.after(() => presence.destroy());
    const at = [];
    for (let i = 0; i < 12; i++) at.push(await storage.cursor(id, 'body', i));
    const states = [];
    for (let i = 0; i < 50; i++) {
      states.push([`peer${i}`, 1, Date.now(), { cursor: { sid: id, field: 'body', anchor: at[i % 11] } }]);
    }
    await presence.apply({ p: 1, scope: '*', s: states });
    let lookups = 0;
    const counted = {
      logger: storage.logger,
      cursor: (...args) => storage.cursor(...args),
      positions: (...args) => {
        lookups++;
        return storage.positions(...args);
      },
    };
    // A room whose `set` takes a while: a selection moved meanwhile is the one published in the end.
    let sets = 0;
    const slow = {
      node: presence.node,
      get local() {
        return presence.local;
      },
      states: () => presence.states(),
      on: (...args) => presence.on(...args),
      off: (...args) => presence.off(...args),
      set: async (state) => {
        sets++;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return presence.set(state);
      },
    };
    const drawn = [];
    const errors = [];
    let anchor = 1;
    const binding = { flush: async () => {} };
    const follow = E.followCursors({
      presence: slow,
      storage: counted,
      sid: id,
      path: 'body',
      binding: () => binding,
      selection: () => ({ anchor, head: anchor }),
      draw: (cursors) => drawn.push(cursors.length),
      report: (error) => errors.push(error),
    });
    for (let i = 0; i < 20; i++) follow.show();
    await waitUntil(() => drawn.length === 2);
    assert.deepStrictEqual([drawn, lookups], [[50, 50], 2]);
    follow.share();
    await waitUntil(() => sets === 1);
    for (anchor = 2; anchor < 9; anchor++) follow.share();
    await waitUntil(() => presence.local?.cursor?.anchor === at[9]);
    assert.strictEqual(sets, 2, 'the ones between are passed over');
    // A token of a peer's this field cannot read costs that peer its cursor alone.
    await presence.apply({
      p: 1,
      scope: '*',
      s: [['bad', 1, Date.now(), { cursor: { sid: id, field: 'body', anchor: 'x' } }]],
    });
    await waitUntil(() => drawn.length > 2);
    assert.strictEqual(drawn.at(-1), 50);
    // A set that fails is told, and the selection goes with the next one.
    const { set } = slow;
    slow.set = () => Promise.reject(new Error('refused'));
    anchor = 4;
    follow.share();
    await waitUntil(() => errors.length === 1);
    slow.set = set;
    follow.share();
    await waitUntil(() => presence.local.cursor.anchor === at[4]);
    follow.stop();
    const before = drawn.length;
    follow.show();
    anchor = 5;
    follow.share();
    await presence.apply({
      p: 1,
      scope: '*',
      s: [['late', 1, Date.now(), { cursor: { sid: id, field: 'body', anchor: at[1] } }]],
    });
    await tick();
    assert.deepStrictEqual([drawn.length, presence.local.cursor.anchor], [before, at[4]]);
  });

  it('should keep the laws of the delta algebra over random deltas; one style in any key order is one op', () => {
    const rnd = prng(29);
    const randomDelta = (length) => {
      const ops = [];
      let at = 0;
      for (let step = 0; step < 32; step++) {
        const r = rnd();
        if (r < 0.3) ops.push({ insert: 'xyz'.slice(0, 1 + Math.floor(rnd() * 3)) });
        else if (at < length && r < 0.6) {
          const n = 1 + Math.floor(rnd() * Math.min(3, length - at));
          ops.push({ delete: n });
          at += n;
        } else if (at < length) {
          const n = 1 + Math.floor(rnd() * Math.min(4, length - at));
          ops.push({ retain: n });
          at += n;
        }
        if (at >= length && rnd() < 0.5) break;
      }
      return ops;
    };
    const lengthAfter = (length, delta) => E.applyToText('a'.repeat(length), delta).length;
    for (let i = 0; i < 300; i++) {
      const text = 'abcdefghij'.slice(0, Math.floor(rnd() * 10));
      const a = randomDelta(text.length);
      const b = randomDelta(lengthAfter(text.length, a));
      assert.strictEqual(
        E.applyToText(E.applyToText(text, a), b),
        E.applyToText(text, E.compose(a, b)),
        `compose: ${JSON.stringify([text, a, b])}`,
      );
      const c = randomDelta(text.length);
      const left = E.applyToText(E.applyToText(text, a), E.transform(a, c, true));
      const right = E.applyToText(E.applyToText(text, c), E.transform(c, a, false));
      assert.strictEqual(left, right, `transform: ${JSON.stringify([text, a, c])}`);
    }
    assert.deepStrictEqual(
      E.compose(
        [{ insert: 'a', attributes: { bold: true, italic: true } }],
        [{ retain: 1 }, { insert: 'b', attributes: { italic: true, bold: true } }],
      ),
      [{ insert: 'ab', attributes: { bold: true, italic: true } }],
      'two inserts of one style, keys in another order: one op',
    );
  });

  it('should hold in an adapter’s fit what its document differs by, and map indices across it', () => {
    const plain = (text) => [{ type: 'text', text, marks: {} }];
    let shown = 'ab\r\ncd';
    const fit = E.createFit(() => plain(shown), E.diffSpans);
    assert.throws(() => E.createFit(null, E.diffSpans), INVALID_ARGUMENT);
    assert.strictEqual(fit.toDoc(3), 3, 'nothing held: an index is the same on both sides');
    assert.strictEqual(fit.toField(3), 3);
    // The field reads `ab\ncd`; the document shows a `\r` more before the break.
    fit.hold(plain('ab\ncd'), [{ retain: 2 }, { insert: '\r' }]);
    assert.strictEqual(fit.toDoc(3), 4, 'after the break, one further in the document');
    assert.strictEqual(fit.toField(4), 3, 'and back, through the delta made from the document');
    // The editor's next edit takes what was held with it, in front.
    const delta = fit.send([{ retain: 6 }, { insert: '!' }], null);
    assert.deepStrictEqual(delta, [{ retain: 2 }, { insert: '\r' }, { retain: 3 }, { insert: '!' }]);
    assert.deepStrictEqual(fit.unfit, []);
    assert.strictEqual(fit.base, null);
    shown = 'x';
    assert.strictEqual(fit.toField(9), 9, 'nothing held again: the document is not read');
  });

  it('should answer through undo steps whether there is a step, and take it once the binding’s edits landed', async () => {
    assert.throws(
      () =>
        E.undoSteps(
          {},
          () => null,
          () => {},
        ),
      TypeError,
    );
    const taken = [];
    const failures = [];
    const manager = {
      canUndo: true,
      canRedo: false,
      undo: async () => taken.push('undo'),
      redo: async () => {
        throw new Error('redo failed');
      },
    };
    let flushed = 0;
    let binding = null;
    const steps = E.undoSteps(
      manager,
      () => binding,
      (error) => failures.push(error.message),
    );
    assert.strictEqual(steps.redo(true), false, 'no step to redo: nothing runs');
    assert.strictEqual(steps.undo(false), true, 'a dry run answers and takes nothing');
    await tick();
    assert.deepStrictEqual(taken, []);
    assert.strictEqual(steps.undo(true), true);
    binding = { flush: async () => void flushed++ };
    assert.strictEqual(steps.undo(true), true);
    manager.canRedo = true;
    steps.redo(true);
    await tick();
    assert.deepStrictEqual(taken, ['undo', 'undo']);
    assert.strictEqual(flushed, 2, 'the binding flushed before each step it was there for');
    assert.deepStrictEqual(failures, ['redo failed'], 'a step that fails is reported, never thrown');
    const warned = [];
    const report = E.failureReporter({ logger: { warn: (entry) => warned.push(entry) } }, 'r', 'body');
    const heard = [];
    report('editor.undo', (error) => heard.push(error.message))(new Error('one'));
    report('editor.cursors')(new Error('two'));
    assert.deepStrictEqual(heard, ['one']);
    assert.deepStrictEqual(
      warned.map(({ event, sid, field, err }) => [event, sid, field, err.message]),
      [['editor.cursors', 'r', 'body', 'two']],
    );
  });
};

const textOf = (spans) => spans.map((span) => (span.type === 'text' ? span.text : E.EMBED)).join('');
// Spans as a delta round trip gives: adjacent text spans of equal marks merged.
const canonSpans = (spans) => E.deltaToSpans(E.spansToDelta(spans));

module.exports = { runEditorTests, createEditor };
