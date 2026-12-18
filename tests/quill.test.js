'use strict';

// The Quill adapter (src/quill/quill.js) and its document model (src/quill/model.js) over a real Quill 2 and
// quill-cursors in jsdom (devDependencies; skipped without them), the model held to ProseMirror's reading of the same
// document (QUILL-1…9).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { memory } = require('../src/memory/memory.js');
const { createUndo } = require('../src/undo/undo.js');
const { createPresence } = require('../src/presence/presence.js');
const PM = require('../src/prosemirror/prosemirror.js');
const { diffSpans, compose, spansToDelta, deltaToSpans } = require('../src/editor/editor.js');
const M = {
  ...require('../src/quill/formats.js'),
  ...require('../src/quill/model.js'),
  ...require('../src/quill/layout.js'),
};
const { registryOf } = require('../src/quill/registry.js');
const Q = require('../src/quill/quill.js');
const { createMesh, settle, waitUntil, prng } = require('./utils/mesh.js');
const { installDom, composeIn } = require('./utils/dom.js');
const { optional } = require('./utils/optional.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const PACKAGES = ['quill', 'quill-cursors', 'prosemirror-schema-basic', 'prosemirror-schema-list', 'prosemirror-model'];
// The DOM first: Quill listens on `document` as it loads.
const load = () => {
  const window = installDom();
  if (window === null) return null;
  // Quill's formula blot renders through KaTeX, which a page loads: a stand-in that writes the source.
  window.katex = { render: (value, node) => void (node.textContent = value) };
  const Quill = require('quill').default;
  Quill.register('modules/cursors', require('quill-cursors').default, true);
  const { schema } = require('prosemirror-schema-basic');
  const { addListNodes } = require('prosemirror-schema-list');
  const { Schema } = require('prosemirror-model');
  const pmSchema = new Schema({
    nodes: addListNodes(schema.spec.nodes, 'paragraph block*', 'block'),
    marks: schema.spec.marks,
  });
  return { Quill, window, pmSchema };
};
const env = optional(PACKAGES, load);
const skip = env === null ? 'quill, quill-cursors, jsdom or prosemirror-* is not installed' : false;

const createDatabase = async (t, name, options = {}) => {
  const storage = await syncom.createDatabase({ path: `/${name}`, fsi: memory(), logger: false, defer: 0, ...options });
  t.after(() => storage.close().catch(() => {}));
  return storage;
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 3));

const editorOf = (t, options = {}) => {
  const element = env.window.document.createElement('div');
  env.window.document.body.appendChild(element);
  const quill = new env.Quill(element, options);
  t.after(() => element.remove());
  return quill;
};

// What a field reads as, and the reading of what Quill shows: the same when the editor holds the field.
const fieldOf = async (storage, id) => (await storage.spans(id, 'notes')) ?? [];
const shows = (quill) => M.quillToSpans(quill.getContents().ops);
// What they differ by, what is the field's alone left out.
const unshown = (field, quill) => {
  const model = M.createModel(registryOf(env.Quill, quill.scroll));
  const base = M.shownOf(field, model);
  const unfit = diffSpans(base, shows(quill));
  const dropped = M.droppedBy(base, unfit, model);
  return dropped === null ? unfit : diffSpans(deltaToSpans(compose(spansToDelta(base), dropped)), shows(quill));
};
const isShown = async (storage, id, quill) => unshown(await fieldOf(storage, id), quill).length === 0;

// Every format the model maps by default, one document of each.
const DOCUMENTS = {
  text: [{ insert: 'Hello world\n' }],
  marks: [
    { insert: 'a' },
    { insert: 'b', attributes: { bold: true } },
    { insert: 'c', attributes: { italic: true, link: 'https://example.test/' } },
    { insert: 'd', attributes: { code: true } },
    { insert: '\n' },
  ],
  styles: [{ insert: 'u', attributes: { underline: true, color: '#ff0000', strike: true } }, { insert: '\n' }],
  headings: [
    { insert: 'Title' },
    { insert: '\n', attributes: { header: 1 } },
    { insert: 'Sub' },
    { insert: '\n', attributes: { header: 2 } },
    { insert: 'Body\n' },
  ],
  quote: [
    { insert: 'a' },
    { insert: '\n', attributes: { blockquote: true } },
    { insert: 'b' },
    { insert: '\n', attributes: { blockquote: true } },
    { insert: 'after\n' },
  ],
  lists: [
    { insert: 'one' },
    { insert: '\n', attributes: { list: 'bullet' } },
    { insert: 'nested' },
    { insert: '\n', attributes: { list: 'ordered', indent: 1 } },
    { insert: 'deep' },
    { insert: '\n', attributes: { list: 'bullet', indent: 2 } },
    { insert: 'two' },
    { insert: '\n', attributes: { list: 'bullet' } },
    { insert: 'first' },
    { insert: '\n', attributes: { list: 'ordered' } },
  ],
  checklist: [
    { insert: 'done' },
    { insert: '\n', attributes: { list: 'checked' } },
    { insert: 'todo' },
    { insert: '\n', attributes: { list: 'unchecked' } },
  ],
  code: [
    { insert: 'let a = 1;' },
    { insert: '\n', attributes: { 'code-block': 'plain' } },
    { insert: 'a += 1;' },
    { insert: '\n', attributes: { 'code-block': 'plain' } },
    { insert: 'prose\n' },
  ],
  lineAttrs: [{ insert: 'centred' }, { insert: '\n', attributes: { align: 'center', direction: 'rtl', indent: 2 } }],
  embeds: [
    { insert: 'a' },
    { insert: { image: 'https://example.test/a.png' }, attributes: { alt: 'A' } },
    { insert: { formula: 'e=mc^2' } },
    { insert: 'b\n' },
    { insert: { video: 'https://example.test/v' } },
    { insert: 'c\n' },
  ],
  empty: [{ insert: '\n' }],
};

// The formats ProseMirror's schema-basic and schema-list hold too.
const SHARED = ['text', 'marks', 'headings', 'quote', 'lists', 'code', 'empty'];

describe('Quill', { skip }, () => {
  it('should read a Quill document as the field’s spans with a marker per block and back as the same document, every default format', () => {
    for (const name of Object.keys(DOCUMENTS)) {
      const spans = M.quillToSpans(DOCUMENTS[name]);
      assert.deepStrictEqual(M.quillToSpans(M.spansToQuill(spans)), spans, name);
      // Quill reads what the model wrote as the model wrote it.
      const quill = new env.Quill(env.window.document.createElement('div'));
      quill.setContents(M.spansToQuill(spans), 'silent');
      assert.deepStrictEqual(M.quillToSpans(quill.getContents().ops), spans, `${name} in Quill`);
    }
    assert.deepStrictEqual(M.quillToSpans(DOCUMENTS.headings).slice(0, 2), [
      { type: 'block', value: { type: 'heading', parents: [], attrs: { level: 1 }, isEmbed: false } },
      { type: 'text', text: 'Title', marks: {} },
    ]);
    assert.deepStrictEqual(M.quillToSpans(DOCUMENTS.code), [
      { type: 'block', value: { type: 'code_block', parents: [], attrs: {}, isEmbed: false } },
      { type: 'text', text: 'let a = 1;\na += 1;', marks: {} },
      { type: 'block', value: { type: 'paragraph', parents: [], attrs: {}, isEmbed: false } },
      { type: 'text', text: 'prose', marks: {} },
    ]);
    assert.deepStrictEqual(M.spansToQuill([]), [{ insert: '\n' }]);
    assert.throws(() => M.quillToSpans('x'), INVALID_ARGUMENT);
    assert.throws(() => M.spansToQuill(null), INVALID_ARGUMENT);
    assert.throws(() => M.createModel({ formats: { marks: { bold: { mark: '' } } } }), INVALID_ARGUMENT);
  });

  it('should read a document the way ProseMirror’s adapter reads it from the same field, both ways', () => {
    for (const name of SHARED) {
      const spans = M.quillToSpans(DOCUMENTS[name]);
      assert.deepStrictEqual(PM.docToSpans(PM.spansToDoc(spans, env.pmSchema)), spans, name);
    }
    // A field ProseMirror wrote reads in Quill with no difference to fit.
    const { pmSchema: schema } = env;
    const doc = schema.node('doc', null, [
      schema.node('heading', { level: 2 }, [schema.text('Notes')]),
      schema.node('paragraph', null, [
        schema.text('plain '),
        schema.text('bold', [schema.marks.strong.create()]),
        schema.text(' link', [schema.marks.link.create({ href: 'https://example.test/' })]),
        schema.node('image', { src: 'https://example.test/i.png', alt: 'I' }),
      ]),
      schema.node('blockquote', null, [schema.node('paragraph', null, [schema.text('quoted')])]),
      schema.node('bullet_list', null, [
        schema.node('list_item', null, [
          schema.node('paragraph', null, [schema.text('item')]),
          schema.node('ordered_list', { order: 1 }, [
            schema.node('list_item', null, [schema.node('paragraph', null, [schema.text('inner')])]),
          ]),
        ]),
        schema.node('list_item', null, [schema.node('paragraph', null, [schema.text('next')])]),
      ]),
      schema.node('code_block', null, [schema.text('a\nb')]),
    ]);
    const field = PM.docToSpans(doc);
    assert.deepStrictEqual(M.quillToSpans(M.spansToQuill(field)), field);
  });

  it('should take formats of its own over the defaults: a line format, a mark by another name, an embed by its key, a default taken out', () => {
    const formats = {
      lines: ['callout'],
      marks: { bold: null, underline: { mark: 'u' } },
      embeds: { mention: { type: 'mention', key: 'id', attrs: { label: null } } },
    };
    const ops = [
      { insert: 'hi ', attributes: { bold: true, underline: true } },
      { insert: { mention: 'ann' }, attributes: { label: 'Ann' } },
      { insert: '\n', attributes: { callout: 'note' } },
    ];
    const spans = M.quillToSpans(ops, { formats, kindOf: (name) => (name === 'mention' ? 'inline' : null) });
    assert.deepStrictEqual(spans, [
      { type: 'block', value: { type: 'paragraph', parents: [], attrs: { callout: 'note' }, isEmbed: false } },
      { type: 'text', text: 'hi ', marks: { bold: true, u: true } },
      {
        type: 'embed',
        value: { type: 'mention', parents: [], attrs: { id: 'ann', label: 'Ann' }, isEmbed: true },
        marks: {},
      },
    ]);
    // Back, by the same formats; where the Quill has no blot of the name, the placeholder holds the marker.
    const kindOf = (name) => (name === 'mention' ? 'inline' : null);
    assert.deepStrictEqual(M.spansToQuill(spans, { formats, kindOf }), ops);
    assert.deepStrictEqual(M.spansToQuill(spans, { formats, kindOf: () => null })[1], {
      insert: { 'syncom-embed': spans[2].value },
    });
    for (const bad of [
      { formats: { lines: 'callout' } },
      { formats: { lines: [1] } },
      { formats: { marks: [] } },
      { formats: { embeds: { mention: { key: 'id' } } } },
      { formats: null },
      { kindOf: 1 },
      { shows: 1 },
      null,
    ]) {
      assert.throws(() => M.createModel(bad), INVALID_ARGUMENT, JSON.stringify(bad));
    }
    assert.throws(() => M.quillToSpans([{ retain: 1 }]), INVALID_ARGUMENT);
    assert.throws(() => M.quillToSpans([{ insert: 1 }]), INVALID_ARGUMENT);
    // A placeholder holds a marker of its own kind, or none: its HTML may come from a clipboard.
    const held = (value) => M.markerOfEmbed({ 'syncom-embed': value }, undefined, M.createModel());
    const marker = { type: 'rule', parents: [], attrs: {}, isEmbed: true };
    assert.deepStrictEqual([held(marker), held({ ...marker, isEmbed: false })], [marker, marker]);
    for (const value of [true, 'null', {}, { type: 1 }, null]) assert.strictEqual(held(value), null);
  });

  it('should read names and depths no Quill makes without a prototype of theirs or a cost of their size', () => {
    const own = (text) => JSON.parse(text);
    const hostile = own('{"__proto__":{"header":1},"align":"center"}');
    const block = (attrs) => ({ type: 'block', value: { type: 'paragraph', parents: [], attrs, isEmbed: false } });
    const [line] = M.spansToQuill([block(hostile)]);
    assert.deepStrictEqual(Object.getPrototypeOf(line.attributes), Object.prototype);
    assert.deepStrictEqual(line, { insert: '\n', attributes: { align: 'center' } });
    const [marked] = M.spansToQuill([{ type: 'text', text: 'a', marks: own('{"__proto__":{"bold":true},"em":true}') }]);
    assert.strictEqual(marked.attributes.bold, undefined);
    assert.deepStrictEqual(Object.keys(marked.attributes), ['italic']);
    const read = M.quillToSpans([
      { insert: 'a', attributes: own('{"__proto__":{"strong":true},"italic":true}') },
      { insert: '\n', attributes: hostile },
    ]);
    assert.strictEqual(read[1].marks.strong, undefined);
    assert.deepStrictEqual(Object.keys(read[0].value.attrs), ['align']);
    const video = { insert: { video: 'v' }, attributes: own('{"__proto__":{"src":"x"},"width":"5"}') };
    assert.deepStrictEqual(Object.keys(M.quillToSpans([video])[0].value.attrs), ['src', 'width']);
    // A list nested past any a Quill shows: as deep as the model goes, whatever the number says.
    const deep = M.quillToSpans([{ insert: '\n', attributes: { list: 'bullet', indent: 1e9 } }]);
    assert.ok(deep.length < 200, `${deep.length} markers`);
    assert.deepStrictEqual(M.quillToSpans(M.spansToQuill(deep)), deep);
  });

  it('should map an index of Quill to the field’s and back, line by line, and translate an edit inside lines', () => {
    const spans = M.quillToSpans([...DOCUMENTS.lists, ...DOCUMENTS.code, ...DOCUMENTS.embeds]);
    const layout = new M.Layout(spans);
    const length = M.spansToQuill(spans).reduce(
      (sum, op) => sum + (typeof op.insert === 'string' ? op.insert.length : 1),
      0,
    );
    for (let index = 0; index < length; index++) {
      // Back and forth again stands still; only a line's `\n` before a leaf shares the leaf's place in the field.
      const field = layout.toField(index);
      assert.strictEqual(layout.toField(layout.toQuill(field)), field, `quill ${index}`);
    }
    // The end of the text before a video is the line's end in Quill, before its `\n`.
    const video = new M.Layout(M.quillToSpans([{ insert: 'b\n' }, { insert: { video: 'v' } }, { insert: 'c\n' }]));
    assert.deepStrictEqual(
      [video.toField(1), video.toField(2), video.toQuill(2), video.toQuill(3), video.toQuill(4)],
      [2, 2, 1, 3, 3],
    );
    // The first line's text stands after its three markers (a list, its item, the paragraph).
    assert.deepStrictEqual([layout.toField(0), layout.toQuill(3), layout.toQuill(0)], [3, 0, 0]);
    const ops = (op) => op;
    const isEdit = () => true;
    // An insert in the first line and a cut in the second: the markers between them (a nested list, its item, the
    // paragraph) are retained over.
    assert.deepStrictEqual(
      layout.fromQuill([{ retain: 1 }, { insert: 'x' }, { retain: 5 }, { delete: 1 }], isEdit, ops),
      [{ retain: 4 }, { insert: 'x' }, { retain: 7 }, { delete: 1 }],
    );
    // The lines after them moved by the insert: the second line's text begins one on, at 5 in Quill and 10 in the
    // field, a marker before it its start.
    assert.deepStrictEqual([layout.toField(5), layout.toQuill(9)], [10, 5]);
    // A cut across a line's end is no edit inside lines.
    assert.strictEqual(new M.Layout(spans).fromQuill([{ retain: 2 }, { delete: 2 }], isEdit, ops), null);
  });

  it('should keep two editors on two nodes the same as the field through typing, Enter, joins, line formats on any line, lists, embeds and edits Quill makes', async (t2) => {
    const mesh = await createMesh(t2, ['A', 'B'], [['A', 'B']], createDatabase);
    const [sa, sb] = ['A', 'B'].map((name) => mesh.get(name));
    const id = await sa.insert({});
    await settle([sa, sb]);
    const qa = editorOf(t2);
    const qb = editorOf(t2);
    const a = Q.createQuill(sa, id, 'notes', env);
    const b = Q.createQuill(sb, id, 'notes', env);
    t2.after(() => a.stop());
    t2.after(() => b.stop());
    await Promise.all([a.attach(qa).ready, b.attach(qb).ready]);
    const same = async () => {
      const field = await fieldOf(sa, id);
      return (
        diffSpans(field, await fieldOf(sb, id)).length === 0 &&
        // One document whatever the order Quill lists a line's formats in.
        qa.getContents().diff(qb.getContents()).ops.length === 0 &&
        diffSpans(field, shows(qa)).length === 0
      );
    };
    const LINES = [
      ['header', 1],
      ['header', 2],
      ['header', false],
      ['list', 'bullet'],
      ['list', 'ordered'],
      ['list', 'checked'],
      ['list', false],
      ['blockquote', true],
      ['blockquote', false],
      ['code-block', 'plain'],
      ['code-block', false],
      ['align', 'center'],
    ];
    const edit = (quill, random, tag) => {
      const length = quill.getLength();
      const at = Math.floor(random() * length);
      const by = random() < 0.15 ? 'api' : 'user';
      const roll = random();
      if (roll < 0.3) quill.insertText(at, `${tag}${Math.floor(random() * 10)}`, by);
      else if (roll < 0.42) quill.insertText(at, '\n', by);
      else if (roll < 0.55 && length > 1) quill.deleteText(Math.min(at, length - 2), 1 + Math.floor(random() * 3), by);
      else if (roll < 0.72) {
        const [name, value] = LINES[Math.floor(random() * LINES.length)];
        quill.formatLine(at, 1, name, value, by);
      } else if (roll < 0.82) {
        quill.formatText(Math.min(at, length - 1), 1 + Math.floor(random() * 3), 'bold', random() < 0.6 || null, by);
      } else if (roll < 0.88) quill.insertEmbed(at, 'image', `https://example.test/${tag}.png`, by);
      else if (roll < 0.91) quill.formatLine(at, 1, 'indent', '+1', by);
      else quill.insertText(Math.min(at, length - 1), `${tag}`, { italic: true }, by);
    };
    for (const seed of [1, 2, 3, 4, 5]) {
      const random = prng(seed);
      for (let i = 0; i < 40; i++) {
        edit(random() < 0.5 ? qa : qb, random, random() < 0.5 ? 'a' : 'b');
        if (random() < 0.3) await tick();
      }
      await Promise.all([a.binding.flush(), b.binding.flush()]);
      await settle([sa, sb]);
      // A field a merge left in a shape Quill shows otherwise is fitted by the next edit of either editor.
      qa.insertText(0, '.', 'user');
      await a.binding.flush();
      await settle([sa, sb]);
      await waitUntil(same);
    }
  });

  it('should never answer a peer’s change: a field Quill shows otherwise is fitted by the editor’s next edit, what it has no blot for kept as a placeholder', async (t2) => {
    const storage = await createDatabase(t2, 'fit');
    const id = await storage.insert({});
    await storage.updateText(id, 'notes', 'ab');
    await storage.insertEmbed(id, 'notes', 1, { type: 'image', attrs: { src: 'a.png' } });
    await storage.splitBlock(id, 'notes', 3, { type: 'horizontal_rule' });
    const quill = editorOf(t2);
    const qb = Q.createQuill(storage, id, 'notes', env);
    t2.after(() => qb.stop());
    let commits = 0;
    storage.on('commit', () => commits++);
    await qb.attach(quill).ready;
    // A URL Quill would sanitize and a leaf it has no blot for are placeholders holding their markers.
    assert.deepStrictEqual(quill.getContents().ops, [
      { insert: 'a' },
      { insert: { 'syncom-embed': { type: 'image', parents: [], attrs: { src: 'a.png' }, isEmbed: true } } },
      { insert: 'b\n' },
      { insert: { 'syncom-block': { type: 'horizontal_rule', parents: [], attrs: {}, isEmbed: false } } },
    ]);
    // A peer's change lands; nothing is written for the paragraph the text before the rule lacks.
    await storage.splice(id, 'notes', 0, 0, 'P');
    await waitUntil(() => quill.getText().startsWith('Pa'));
    await qb.binding.flush();
    assert.strictEqual(commits, 1);
    assert.strictEqual(qb.indexOf(1), 1);
    // The editor's first edit sends it.
    quill.insertText(4, '!', 'user');
    await qb.binding.flush();
    assert.ok(await isShown(storage, id, quill));
    assert.deepStrictEqual((await fieldOf(storage, id))[0], {
      type: 'block',
      value: { type: 'paragraph', parents: [], attrs: {}, isEmbed: false },
    });
    assert.strictEqual(qb.indexOf(0), 1);
    assert.strictEqual(qb.posOf(1), 0);
    // A peer's image in a code block's line, which Quill does not take: held, and the next edit sends that it is not.
    quill.formatLine(0, 1, 'code-block', 'plain', 'user');
    await qb.binding.flush();
    await storage.insertEmbed(id, 'notes', 2, { type: 'image', attrs: { src: 'https://example.test/c.png' } });
    await qb.binding.flush();
    await waitUntil(async () => !(await isShown(storage, id, quill)));
    assert.deepStrictEqual(quill.getContents().ops[0], { insert: 'Pab!' });
    quill.insertText(0, '#', 'user');
    await qb.binding.flush();
    assert.ok(await isShown(storage, id, quill));
  });

  it('should tell a failure of its own and read the editor from the field again, never throw into Quill’s call', async (t2) => {
    const storage = await createDatabase(t2, 'failure');
    const id = await storage.insert({});
    const quill = editorOf(t2);
    const errors = [];
    const qb = Q.createQuill(storage, id, 'notes', env, { onError: (error) => errors.push(error.message) });
    t2.after(() => qb.stop());
    await qb.attach(quill).ready;
    quill.insertText(0, 'one', 'user');
    await qb.binding.flush();
    // The reading after an edit of lines fails once: the edit is not sent, the editor shows the field again.
    const read = quill.getContents.bind(quill);
    let isBroken = true;
    quill.getContents = (...args) => {
      if (isBroken) {
        isBroken = false;
        throw new Error('read failed');
      }
      return read(...args);
    };
    assert.doesNotThrow(() => quill.insertText(3, '\ntwo', 'user'));
    await waitUntil(() => quill.getText() === 'one\n');
    assert.deepStrictEqual(errors, ['read failed'], 'told once, as it was');
    quill.insertText(3, '!', 'user');
    await qb.binding.flush();
    assert.ok(await isShown(storage, id, quill));
  });

  it('should hold a line’s format on the last line, an image and an edit Quill makes itself, and never undo a peer’s text in Quill’s history', async (t2) => {
    const storage = await createDatabase(t2, 'regressions');
    const id = await storage.insert({});
    const quill = editorOf(t2);
    const errors = [];
    const qb = Q.createQuill(storage, id, 'notes', env, { onError: (error) => errors.push(error) });
    t2.after(() => qb.stop());
    await qb.attach(quill).ready;
    // The first line of an empty document, which is its last: a heading, then a list five times over.
    quill.insertText(0, 'Title', 'user');
    quill.formatLine(0, 1, 'header', 1, 'user');
    for (const value of ['bullet', 'ordered', 'bullet', 'checked', 'bullet']) {
      quill.formatLine(0, 1, 'list', value, 'user');
    }
    await qb.binding.flush();
    assert.deepStrictEqual(
      (await storage.blocks(id, 'notes')).map((block) => block.type),
      ['bullet_list', 'list_item', 'paragraph'],
    );
    // An image, then typing after it: every index lands where Quill has it.
    quill.insertText(5, '\nabcdef', 'user');
    quill.insertEmbed(7, 'image', 'https://example.test/a.png', 'user');
    quill.insertText(11, 'X', 'user');
    // An edit the application makes through Quill's API.
    quill.insertText(quill.getLength() - 1, ' api', 'api');
    await qb.binding.flush();
    assert.ok(await isShown(storage, id, quill));
    assert.strictEqual(quill.getText().split('\n')[1], 'abcdXef api');
    assert.deepStrictEqual(errors, []);
    // Quill's own history: an undo takes this editor's edit back, never a peer's.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    quill.insertText(0, 'mine ', 'user');
    await qb.binding.flush();
    await storage.splice(id, 'notes', qb.indexOf(0), 0, 'PEER ');
    await waitUntil(() => quill.getText().includes('PEER '));
    quill.history.undo();
    await qb.binding.flush();
    assert.ok(quill.getText().includes('PEER '));
    assert.ok(!quill.getText().includes('mine '));
    assert.ok(await isShown(storage, id, quill));
  });

  it('should make undo and redo the storage’s commands ahead of Quill’s history, show a presence room’s cursors in quill-cursors and publish this editor’s selection', async (t2) => {
    const storage = await createDatabase(t2, 'undo');
    const id = await storage.insert({});
    const qb = Q.createQuill(storage, id, 'notes', env);
    const manager = createUndo(storage, { trackedSources: [qb.source], records: [id], mergeInterval: 0 });
    const { undo, redo, bindings } = qb.commands(manager);
    const quill = editorOf(t2, { modules: { keyboard: { bindings }, cursors: true } });
    const presence = createPresence(storage, { timeout: 5000 });
    t2.after(() => presence.destroy());
    const cursors = qb.cursors(presence);
    t2.after(() => cursors.stop());
    t2.after(() => qb.stop());
    await qb.attach(quill).ready;
    quill.insertText(0, 'hello', 'user');
    await qb.binding.flush();
    quill.insertText(5, ' world', 'user');
    await qb.binding.flush();
    // Mod-z reaches the storage's undo, not Quill's history (Quill's keyboard hears a focused editor with a selection).
    quill.focus();
    quill.setSelection(quill.getLength() - 1, 0, 'silent');
    const key = (name, shiftKey = false) =>
      quill.root.dispatchEvent(
        new env.window.KeyboardEvent('keydown', { key: name, ctrlKey: true, shiftKey, bubbles: true }),
      );
    key('z');
    await waitUntil(() => quill.getText() === 'hello\n');
    key('z', true);
    await waitUntil(() => quill.getText() === 'hello world\n');
    assert.strictEqual(redo(), false, 'nothing to redo');
    assert.strictEqual(undo(), true, 'can');
    await waitUntil(() => quill.getText() === 'hello\n');
    assert.strictEqual(quill.history.stack.undo.length > 0, true, 'Quill’s history kept its own stack, unused');
    // This editor's selection reached the room as tokens over the field.
    quill.setSelection(2, 0, 'user');
    await waitUntil(() => presence.local?.cursor !== undefined);
    assert.strictEqual(presence.local.cursor.field, 'notes');
    // Another node's selection over `hello`: its cursor in the module, at Quill's indices.
    const tokens = {
      sid: id,
      field: 'notes',
      anchor: await storage.cursor(id, 'notes', 1),
      head: await storage.cursor(id, 'notes', 6),
    };
    await presence.apply({ p: 1, scope: '*', s: [['other', 1, Date.now(), { cursor: tokens, name: 'Ann' }]] });
    const module = quill.getModule('cursors');
    await waitUntil(() => module.cursors().length === 1);
    const [shown] = module.cursors();
    assert.deepStrictEqual([shown.id, shown.name, shown.range], ['other', 'Ann', { index: 0, length: 5 }]);
    // A peer's typing before it moves it.
    await storage.splice(id, 'notes', 1, 0, '> ');
    await waitUntil(() => module.cursors()[0]?.range.index === 2);
    // The node's state without a cursor takes it away.
    await presence.apply({ p: 1, scope: '*', s: [['other', 2, Date.now(), { name: 'Ann' }]] });
    await waitUntil(() => module.cursors().length === 0);
    await presence.apply({ p: 1, scope: '*', s: [['other', 3, Date.now(), { cursor: tokens }]] });
    await waitUntil(() => module.cursors().length === 1);
    // A name and a colour are the state's as it is now.
    await presence.apply({
      p: 1,
      scope: '*',
      s: [['other', 4, Date.now(), { cursor: tokens, name: 'Bo', color: '#000' }]],
    });
    await waitUntil(() => module.cursors()[0]?.name === 'Bo');
    assert.deepStrictEqual([module.cursors().length, module.cursors()[0].color], [1, '#000']);
    cursors.stop();
    assert.strictEqual(module.cursors().length, 0);
    // Stopped before the editor is there: nothing is heard once it is.
    const early = Q.createQuill(storage, id, 'notes', env);
    t2.after(() => early.stop());
    early.cursors(presence).stop();
    const late = editorOf(t2, { modules: { cursors: true } });
    await early.attach(late).ready;
    await tick();
    assert.strictEqual(late.getModule('cursors').cursors().length, 0);
    // An editor without the cursors module: told, never thrown.
    const failures = [];
    const plain = Q.createQuill(storage, id, 'notes', env);
    t2.after(() => plain.stop());
    const bare = plain.cursors(presence, { onError: (error) => failures.push(error.code) });
    t2.after(() => bare.stop());
    await plain.attach(editorOf(t2)).ready;
    await waitUntil(() => failures.length > 0);
    assert.strictEqual(failures[0], 'ALX_ERR_INVALID_ARGUMENT');
    assert.throws(() => qb.commands({}), INVALID_ARGUMENT);
    assert.throws(() => qb.cursors({}), INVALID_ARGUMENT);
    assert.throws(() => qb.attach(quill), INVALID_ARGUMENT, 'once');
    assert.throws(() => Q.createQuill(storage, id, 'notes', {}), INVALID_ARGUMENT);
    assert.throws(() => Q.createQuill(storage, id, 'notes', env).attach({}), INVALID_ARGUMENT);
    assert.throws(() => Q.createQuill(storage, id, 'notes', env).indexOf(0), INVALID_ARGUMENT);
  });

  it('should hold a peer’s changes while an IME composes and land them once it ends, in the line it composes in and in another, the field and the editor the same', async (t2) => {
    for (const line of [0, 1]) {
      for (const peers of [1, 6]) {
        const storage = await createDatabase(t2, `ime-${line}-${peers}`);
        const id = await storage.insert({});
        const quill = editorOf(t2);
        const errors = [];
        const qb = Q.createQuill(storage, id, 'notes', env, { onError: (error) => errors.push(error) });
        t2.after(() => qb.stop());
        await qb.attach(quill).ready;
        quill.insertText(0, 'top\nhello', 'user');
        await qb.binding.flush();
        const ime = composeIn(env.window, quill.root.querySelectorAll('p')[line].firstChild);
        await ime.type('n');
        for (let i = 0; i < peers; i++) await storage.splice(id, 'notes', 1 + i, 0, `${i}`);
        // A line of the peer's too: no edit inside a line.
        await storage.splitBlock(id, 'notes', 1, { type: 'paragraph' });
        await tick();
        const typed = ['top', 'hello'];
        typed[line] += 'n';
        // The DOM the IME writes in stands untouched; every index is the field's as the storage has it already.
        assert.strictEqual(quill.root.querySelectorAll('p')[line].textContent, typed[line]);
        assert.strictEqual(qb.indexOf(0), 2 + peers);
        assert.strictEqual(qb.posOf(2 + peers), 0);
        await ime.type('i');
        await ime.end();
        await qb.binding.flush();
        await tick();
        typed[line] += 'i';
        const digits = '012345'.slice(0, peers);
        assert.strictEqual(quill.getText(), `\n${digits}${typed[0]}\n${typed[1]}\n`);
        assert.ok(await isShown(storage, id, quill));
        assert.deepStrictEqual(errors, []);
      }
    }
  });

  it('should read the field again after an IME whose field was reset meanwhile, and hear nothing once stopped in one', async (t2) => {
    const storage = await createDatabase(t2, 'ime-reset');
    const id = await storage.insert({});
    const quill = editorOf(t2);
    const qb = Q.createQuill(storage, id, 'notes', env);
    await qb.attach(quill).ready;
    quill.insertText(0, 'hello', 'user');
    await qb.binding.flush();
    const ime = composeIn(env.window, quill.root.querySelector('p').firstChild);
    await ime.type('n');
    await storage.unset(id, 'notes');
    await storage.updateText(id, 'notes', 'anew');
    await storage.splice(id, 'notes', 4, 0, '!');
    await tick();
    await ime.end();
    await waitUntil(() => quill.getText() === 'anew!\n');
    assert.deepStrictEqual(await fieldOf(storage, id), [{ type: 'text', text: 'anew!', marks: {} }]);
    const again = composeIn(env.window, quill.root.querySelector('p').firstChild);
    await again.type('x');
    await storage.splice(id, 'notes', 0, 0, 'late ');
    qb.stop();
    await again.end();
    assert.strictEqual(quill.getText(), 'anew!x\n');
    assert.strictEqual((await storage.get(id)).notes, 'late anew!');
  });

  it('should show as a placeholder what this editor’s own registry lacks — a Quill made with some formats alone, no KaTeX, a value no blot takes — and never stop on it', async (t2) => {
    const image = { type: 'image', attrs: { src: 'https://example.test/a.png' } };
    const formula = { type: 'formula', attrs: { value: 'e=mc^2' } };
    const { katex } = env.window;
    t2.after(() => void (env.window.katex = katex));
    const CASES = [
      {
        name: 'formats',
        options: { formats: ['bold'] },
        markers: [image, formula, { type: 'rule' }],
        isShown: [0, 0, 0],
      },
      { name: 'katex', markers: [image, formula, { type: 'rule' }], isShown: [1, 0, 0], hasNoKatex: true },
      {
        name: 'values',
        markers: [
          { type: 'formula', attrs: { value: null } },
          { type: 'image', attrs: {} },
          { type: 'cursor', attrs: { value: 'x' } },
        ],
        isShown: [0, 0, 0],
      },
    ];
    for (const { name, options, markers, isShown: shown, hasNoKatex = false } of CASES) {
      env.window.katex = hasNoKatex ? undefined : katex;
      for (const isOpen of [false, true]) {
        const storage = await createDatabase(t2, `registry-${name}-${isOpen}`);
        const id = await storage.insert({});
        await storage.updateText(id, 'notes', 'ab');
        const quill = editorOf(t2, options);
        const errors = [];
        const qb = Q.createQuill(storage, id, 'notes', env, { onError: (error) => errors.push(error.message) });
        t2.after(() => qb.stop());
        if (isOpen) {
          await qb.attach(quill).ready;
          quill.insertText(2, '.', 'user');
          await qb.binding.flush();
        }
        // From the end: every one right after `a`.
        for (const marker of markers.toReversed()) await storage.insertEmbed(id, 'notes', isOpen ? 2 : 1, marker);
        if (!isOpen) await qb.attach(quill).ready;
        await tick();
        const { ops } = quill.getContents();
        assert.strictEqual(ops[0].insert, 'a', name);
        assert.deepStrictEqual(
          markers.map((_marker, at) => (Object.hasOwn(ops[at + 1].insert, 'syncom-embed') ? 0 : 1)),
          shown,
          `${name}, ${isOpen ? 'open' : 'opening'}`,
        );
        quill.insertText(quill.getLength() - 1, '!', 'user');
        await qb.binding.flush();
        assert.ok(await isShown(storage, id, quill));
        const held = (await fieldOf(storage, id)).filter((span) => span.type === 'embed').map((span) => span.value);
        assert.deepStrictEqual(
          held.map(({ type, attrs }) => ({ type, attrs })),
          markers.map(({ type, attrs = {} }) => ({ type, attrs })),
          'the field keeps each as it is',
        );
        assert.deepStrictEqual([errors, qb.binding.stopped], [[], false], name);
      }
    }
  });

  it('should keep an embed taken out of the formats a placeholder under any key, a marker of null, and a line break of a peer’s text in step', async (t2) => {
    const storage = await createDatabase(t2, 'peers');
    const id = await storage.insert({});
    const quill = editorOf(t2);
    const errors = [];
    const qb = Q.createQuill(storage, id, 'notes', env, {
      formats: { embeds: { video: null } },
      onError: (error) => errors.push(error.message),
    });
    t2.after(() => qb.stop());
    await qb.attach(quill).ready;
    quill.insertText(0, 'hello', 'user');
    await qb.binding.flush();
    await storage.splitBlock(id, 'notes', 6, { type: 'video', attrs: { src: 'https://example.test/' } });
    await storage.splitBlock(id, 'notes', 7, { type: 'video', attrs: { value: 'https://example.test/' } });
    await storage.applyDelta(id, 'notes', [{ retain: 2 }, { insert: { embed: null } }]);
    await tick();
    assert.strictEqual(quill.root.querySelectorAll('iframe').length, 0);
    assert.strictEqual(quill.root.querySelectorAll('.syncom-block').length, 2);
    assert.deepStrictEqual(
      [quill.getText(), quill.getContents().ops[1]],
      ['hello\n', { insert: { 'syncom-embed': 'null' } }],
    );
    // A lone carriage return is a line of Quill's: shown as one, and its line's format lands where Quill has it.
    await storage.splice(id, 'notes', 5, 0, '\r');
    await waitUntil(() => quill.getText() === 'hel\nlo\n');
    quill.formatLine(6, 1, 'header', 1, 'user');
    await qb.binding.flush();
    assert.ok(await isShown(storage, id, quill));
    const spans = await fieldOf(storage, id);
    assert.deepStrictEqual(
      spans.map((span) => span.value?.type ?? span.text ?? span.value),
      ['paragraph', 'h', null, 'el', 'heading', 'lo', 'video', 'video'],
    );
    assert.deepStrictEqual(errors, []);
  });

  it('should read the editor again where a blot throws in the midst of Quill’s change, and leave Quill hearing its typing even where the binding stops on it', async (t2) => {
    const Embed = env.Quill.import('blots/embed');
    let throws = 0;
    class Fragile extends Embed {
      static blotName = 'fragile';
      static className = 'fragile';
      static tagName = 'SPAN';
      static value = (node) => node.getAttribute('data-value');
      static create(value) {
        const node = super.create(value);
        node.setAttribute('data-value', value);
        return node;
      }
      constructor(scroll, node) {
        super(scroll, node);
        if (throws > 0) {
          throws--;
          throw new Error('fragile');
        }
      }
    }
    env.Quill.register(Fragile, true);
    const storage = await createDatabase(t2, 'throws');
    const id = await storage.insert({});
    const quill = editorOf(t2);
    const errors = [];
    const qb = Q.createQuill(storage, id, 'notes', env, { onError: (error) => errors.push(error.message) });
    t2.after(() => qb.stop());
    await qb.attach(quill).ready;
    quill.insertText(0, 'hello', 'user');
    await qb.binding.flush();
    throws = 1;
    await storage.insertEmbed(id, 'notes', 3, { type: 'fragile', attrs: { value: 'v' } });
    await tick();
    assert.deepStrictEqual(errors, ['fragile']);
    assert.deepStrictEqual(quill.getContents().ops[1], { insert: { fragile: 'v' } });
    // Quill's batch is closed: what is typed in the DOM is heard.
    quill.root.querySelector('p').lastChild.data = 'llo, typed';
    await tick();
    await qb.binding.flush();
    assert.ok(await isShown(storage, id, quill));
    assert.ok((await storage.get(id)).notes.endsWith('llo, typed'));
    // Failures in a row stop the binding; the editor is the application's, and tells what is typed in it as before.
    throws = Infinity;
    await storage.insertEmbed(id, 'notes', 3, { type: 'fragile', attrs: { value: 'w' } });
    await waitUntil(() => qb.binding.stopped);
    let heard = 0;
    quill.on('text-change', () => heard++);
    quill.root.querySelector('p').lastChild.data += '!';
    await tick();
    assert.strictEqual(heard, 1);
  });
  it('should leave in the field the marks and attrs Quill has no format for or shows otherwise, whether they came before the editor or while it is open', async (t2) => {
    const block = (type, attrs = {}) => ({ insert: { embed: { type, parents: [], attrs, isEmbed: false } } });
    const picture = {
      type: 'image',
      parents: [],
      attrs: { src: 'https://example.test/a.png', title: 'T', caption: 'C' },
      isEmbed: true,
    };
    const FOREIGN = { comment: 'c1', link: { href: 'app://note/1' }, image: 'x', cursor: true, header: 1 };
    for (const isOpen of [false, true]) {
      const storage = await createDatabase(t2, `foreign-${isOpen}`);
      const id = await storage.insert({});
      const quill = editorOf(t2);
      const errors = [];
      const qb = Q.createQuill(storage, id, 'notes', env, { onError: (error) => errors.push(error.message) });
      t2.after(() => qb.stop());
      if (isOpen) await qb.attach(quill).ready;
      await storage.applyDelta(id, 'notes', [
        block('paragraph', { id: 'p1' }),
        { insert: 'plain ' },
        { insert: 'marked', attributes: { strong: true } },
        { insert: { embed: picture }, attributes: { size: 'wide' } },
        block('ordered_list', { order: 5 }),
        { insert: { embed: { type: 'list_item', parents: ['ordered_list'], attrs: {}, isEmbed: false } } },
        { insert: { embed: { type: 'paragraph', parents: ['ordered_list', 'list_item'], attrs: {}, isEmbed: false } } },
        { insert: 'item' },
      ]);
      await storage.applyDelta(id, 'notes', [{ retain: 7 }, { retain: 6, attributes: FOREIGN }]);
      if (!isOpen) await qb.attach(quill).ready;
      await waitUntil(() => quill.getText() === 'plain marked\nitem\n');
      const before = await fieldOf(storage, id);
      // What Quill shows of it: the mark it has, no link it would make another, no heading of a mark's making.
      assert.deepStrictEqual(quill.getContents().ops[1], { insert: 'marked', attributes: { bold: true } });
      // Typing, a line more and a format inside the line.
      quill.insertText(0, '>', 'user');
      quill.insertText(quill.getLength() - 1, '\nmore', 'user');
      quill.formatText(1, 5, 'italic', true, 'user');
      await qb.binding.flush();
      const after = await fieldOf(storage, id);
      assert.deepStrictEqual(after[0], before[0], 'the paragraph’s id');
      const marked = after.find((span) => span.text === 'marked');
      assert.deepStrictEqual(marked.marks, { strong: true, ...FOREIGN });
      assert.deepStrictEqual(
        after.find((span) => span.type === 'embed'),
        { type: 'embed', value: picture, marks: { size: 'wide' } },
      );
      assert.deepStrictEqual(after.find((span) => span.value?.type === 'ordered_list').value.attrs, { order: 5 });
      assert.strictEqual(after.at(-1).text, 'more');
      // A line made a heading is another block, the editor's own.
      quill.formatLine(0, 1, 'header', 2, 'user');
      await qb.binding.flush();
      const edited = await fieldOf(storage, id);
      assert.deepStrictEqual(edited[0].value, { type: 'heading', parents: [], attrs: { level: 2 }, isEmbed: false });
      assert.deepStrictEqual(edited.find((span) => span.text === 'marked').marks, { strong: true, ...FOREIGN });
      // A link made one Quill does not take is shown no more, and a colour that is none takes the one before it off.
      const at = qb.indexOf(0);
      await storage.mark(id, 'notes', at, at + 2, 'link', { href: 'https://example.test/' });
      await storage.mark(id, 'notes', at, at + 2, 'color', '#ff0000');
      await waitUntil(() => quill.getContents().ops[0].attributes?.color === '#ff0000');
      await storage.mark(id, 'notes', at, at + 2, 'link', { href: 'app://note/2' });
      await storage.mark(id, 'notes', at, at + 2, 'color', { a: 1 });
      await waitUntil(() => quill.getContents().ops[0].attributes?.color === undefined);
      assert.strictEqual(quill.root.querySelectorAll('a').length, 0);
      assert.deepStrictEqual(errors, []);
    }
  });

  it('should ask Quill for one block a line — a heading or code, else the innermost list or quote — and for no value it would not take, so a field shows the same whatever way it came', async (t2) => {
    const marker = (type, parents, attrs = {}) => ({ insert: { embed: { type, parents, attrs, isEmbed: false } } });
    const LIST = ['bullet_list', 'list_item'];
    const LINES = [
      [marker('bullet_list', []), marker('list_item', ['bullet_list']), marker('heading', LIST, { level: 2 })],
      [marker('paragraph', LIST, { align: 'center', indent: 3 })],
      [marker('blockquote', LIST), marker('paragraph', [...LIST, 'blockquote'])],
      [marker('blockquote', []), marker('bullet_list', ['blockquote']), marker('list_item', ['blockquote', LIST[0]])],
      [marker('paragraph', ['blockquote', ...LIST], { align: 'sideways' })],
      [marker('heading', [], { level: 1, indent: 2, align: null })],
      [marker('code_block', LIST, { language: 'js' })],
    ];
    const storage = await createDatabase(t2, 'one-block');
    const id = await storage.insert({});
    const bind = async () => {
      const quill = editorOf(t2);
      const binding = Q.createQuill(storage, id, 'notes', env, { onUnfit: () => {} });
      t2.after(() => binding.stop());
      await binding.attach(quill).ready;
      return quill;
    };
    const live = await bind();
    let end = 0;
    for (const markers of LINES) {
      const retained = end > 0 ? [{ retain: end }] : [];
      await storage.applyDelta(id, 'notes', [...retained, ...markers, { insert: 'x' }]);
      end += markers.length + 1;
      await tick();
    }
    const opened = await bind();
    assert.deepStrictEqual(live.getContents().diff(opened.getContents()).ops, []);
    const formats = live
      .getContents()
      .ops.flatMap(({ insert, attributes }) => (/\n$/.test(insert) ? [attributes] : []));
    assert.deepStrictEqual(formats, [
      { header: 2 },
      { list: 'bullet', align: 'center' },
      { blockquote: true },
      { list: 'bullet' },
      { header: 1, indent: 2 },
      { 'code-block': 'js' },
    ]);
    // Nothing is asked for again: a peer's keystroke is the one change Quill makes of it.
    const changes = [];
    const own = live.updateContents.bind(live);
    live.updateContents = (change, source) => {
      changes.push(change.ops ?? change);
      return own(change, source);
    };
    await storage.splice(id, 'notes', 3, 0, 'y');
    await waitUntil(() => live.getText().startsWith('yx'));
    assert.deepStrictEqual(changes, [[{ insert: 'y' }]]);
  });

  it('should open an empty editor with the document laid whole, the caret where it was, and one that shows text by what differs', async (t2) => {
    const storage = await createDatabase(t2, 'open');
    const id = await storage.insert({});
    await storage.applyDelta(id, 'notes', spansToDelta(M.quillToSpans([...DOCUMENTS.headings, ...DOCUMENTS.embeds])));
    const calls = [];
    const open = async (contents) => {
      const quill = editorOf(t2);
      if (contents !== undefined) quill.setContents(contents, 'silent');
      for (const name of ['setContents', 'updateContents']) {
        const own = quill[name].bind(quill);
        quill[name] = (...args) => {
          calls.push([name, args[1]]);
          return own(...args);
        };
      }
      quill.focus();
      const binding = Q.createQuill(storage, id, 'notes', env);
      t2.after(() => binding.stop());
      await binding.attach(quill).ready;
      assert.ok(await isShown(storage, id, quill));
      return quill;
    };
    const { index, length } = (await open()).getSelection();
    assert.deepStrictEqual([index, length], [0, 0]);
    await open([{ insert: 'Title' }, { insert: '\n', attributes: { header: 1 } }]);
    assert.deepStrictEqual(calls, [
      ['setContents', 'silent'],
      ['updateContents', 'silent'],
    ]);
  });

  it('should say what Quill leaves out of the field before its next edit sends it, and nothing of an empty field’s line', async (t2) => {
    const warned = [];
    const logger = { warn: (entry) => void (entry.event.startsWith('editor.') && warned.push(entry)) };
    const storage = await createDatabase(t2, 'unfit', { logger });
    const empty = await storage.insert({});
    const id = await storage.insert({});
    const marker = (type, parents) => ({ insert: { embed: { type, parents, attrs: {}, isEmbed: false } } });
    await storage.applyDelta(id, 'notes', [
      marker('table', []),
      marker('table_row', ['table']),
      marker('table_cell', ['table', 'table_row']),
      marker('paragraph', ['table', 'table_row', 'table_cell']),
      { insert: 'cell' },
    ]);
    const bind = async (record, options) => {
      const binding = Q.createQuill(storage, record, 'notes', env, options);
      t2.after(() => binding.stop());
      await binding.attach(editorOf(t2)).ready;
      return binding;
    };
    await bind(empty);
    assert.deepStrictEqual(warned, []);
    await bind(id);
    await storage.splice(id, 'notes', 4, 0, 'a ');
    await tick();
    assert.deepStrictEqual(
      warned.map(({ event, sid: record, field }) => [event, record, field]),
      [['editor.unfit', id, 'notes']],
      'once for a binding',
    );
    const heard = [];
    await bind(id, { onUnfit: (unfit) => heard.push(unfit) });
    // The cell's paragraph, which Quill shows outside the table its placeholders keep.
    const paragraph = { type: 'paragraph', parents: [], attrs: {}, isEmbed: false };
    assert.deepStrictEqual(heard, [[{ retain: 3 }, { retain: 1, attributes: { embed: paragraph } }]]);
    assert.strictEqual(warned.length, 1);
  });

  it('should keep each node of a run its own where Quill leaves one of the run out: none is taken for the one of its type beside it', async (t2) => {
    const storage = await createDatabase(t2, 'run');
    const id = await storage.insert({});
    const block = (type, attrs = {}) => ({ insert: { embed: { type, parents: [], attrs, isEmbed: false } } });
    // An embed in code and a list of no items, neither of which Quill shows: past the first the difference meets the run
    // from its end, and cuts a slot of it that is not the list's.
    await storage.applyDelta(id, 'notes', [
      block('code_block'),
      { insert: { embed: { type: 'mention', parents: [], attrs: {}, isEmbed: true } } },
      block('horizontal_rule', { n: 1 }),
      block('horizontal_rule', { n: 2 }),
      block('horizontal_rule', { n: 3 }),
      block('ordered_list'),
      block('paragraph'),
    ]);
    const quill = editorOf(t2);
    const unfit = [];
    const qb = Q.createQuill(storage, id, 'notes', env, { onUnfit: (delta) => unfit.push(delta) });
    t2.after(() => qb.stop());
    await qb.attach(quill).ready;
    assert.strictEqual(unfit.length, 1);
    // Before the run: what follows is met from its end again.
    quill.insertText(0, '!', 'user');
    await qb.binding.flush();
    const spans = await fieldOf(storage, id);
    assert.deepStrictEqual(
      spans.map((span) => span.value?.attrs.n ?? span.value?.type ?? span.text),
      ['code_block', '!', 1, 2, 3, 'paragraph'],
    );
    assert.ok(await isShown(storage, id, quill));
  });

  it('should hold a block embed’s formats and every line format the editor’s registry has: a video’s size and place, a table’s cells', async (t2) => {
    const storage = await createDatabase(t2, 'block-formats');
    const id = await storage.insert({});
    const [one, two] = [editorOf(t2), editorOf(t2)];
    const bindings = [one, two].map(() => Q.createQuill(storage, id, 'notes', env));
    for (const binding of bindings) t2.after(() => binding.stop());
    await Promise.all([bindings[0].attach(one).ready, bindings[1].attach(two).ready]);
    one.insertText(0, 'a\n', 'user');
    one.insertEmbed(2, 'video', 'https://example.test/v', 'user');
    one.formatText(2, 1, { width: '500', align: 'center' }, 'user');
    await bindings[0].binding.flush();
    const video = (await fieldOf(storage, id)).find((span) => span.value?.type === 'video');
    assert.deepStrictEqual(video.value.attrs, { src: 'https://example.test/v', align: 'center', width: '500' });
    await waitUntil(() => one.getContents().diff(two.getContents()).ops.length === 0);
    two.formatText(2, 1, 'width', '300', 'user');
    one.setContents(
      [
        { insert: 'x' },
        { insert: '\n', attributes: { table: 'row-1' } },
        { insert: 'y' },
        { insert: '\n', attributes: { table: 'row-1' } },
        { insert: 'after\n' },
      ],
      'user',
    );
    await Promise.all(bindings.map((binding) => binding.binding.flush()));
    await waitUntil(() => one.getContents().diff(two.getContents()).ops.length === 0);
    assert.strictEqual(two.root.querySelectorAll('td').length, 2);
    assert.deepStrictEqual((await storage.blocks(id, 'notes'))[0].attrs, { table: 'row-1' });
  });
  it('should keep two editors the same as the field, with no failure, while a peer that is no Quill writes what Quill never would: marks and embeds it lacks, hostile names, line breaks, nested and foreign blocks, an IME composing meanwhile', async (t2) => {
    // QUILL_FUZZ=<n> runs n seeds of it.
    const seeds = Number(process.env.QUILL_FUZZ ?? 12);
    const URL = 'https://example.test/a.png';
    const VALUES = [null, true, 7, 'x', { a: 1 }, URL, 'app://x'];
    const TYPES = ['image', 'formula', 'video', 'mention', 'cursor', 'break', 'block/embed', 'text', 'syncom-embed'];
    const OWN = { strong: [true], em: [true], color: ['#ff0000'], link: [{ href: URL }, { href: 'app://x' }] };
    const FOREIGN = ['comment', 'size', 'image', 'cursor', 'header', 'list', 'text', 'inline', 'syncom-block'];
    const BLOCKS = ['paragraph', 'heading', 'code_block', 'blockquote', 'bullet_list', 'ordered_list', 'list_item'];
    const OTHER = ['table', 'table_row', 'callout', 'video', 'horizontal_rule', 'syncom-block'];
    const ATTRS = ['value', 'src', 'level', 'language', 'order', 'id', 'align', 'header'];
    const TEXTS = ['p', 'peer ', '\r', 'a\r\nb', '\n', '\uFEFF', '\uFFFB', '\t', 'é'];
    const LINES = [
      ['header', 1],
      ['header', false],
      ['list', 'bullet'],
      ['list', 'ordered'],
      ['list', false],
      ['code-block', 'plain'],
      ['code-block', false],
    ];
    // What a field and an editor are both read as: the marks Quill has, a node by its type and where it stands.
    const plain = (spans) => {
      const out = [];
      for (const { type, text, value, marks } of spans) {
        if (type === 'block') {
          out.push({ type, value: { type: value.type, parents: value.parents, attrs: {}, isEmbed: false } });
          continue;
        }
        const own = {};
        for (const name of ['strong', 'em', 'color']) if (marks[name] !== undefined) own[name] = true;
        if (marks.link?.href === URL) own.link = URL;
        if (type === 'text') out.push({ type, text, marks: own });
        else {
          const slot = { type: value?.type ?? null, parents: [], attrs: {}, isEmbed: true };
          out.push({ type, value: slot, marks: own });
        }
      }
      return out;
    };
    // An index another node's edit outran.
    const late = (error) => {
      if (error.code !== 'ALX_ERR_OUT_OF_RANGE') throw error;
    };
    for (let seed = 1; seed <= seeds; seed++) {
      const random = prng(seed);
      const upTo = (count) => Math.floor(random() * count);
      const pick = (list) => list[upTo(list.length)];
      const edges = [
        ['A', 'B'],
        ['B', 'C'],
      ];
      const mesh = await createMesh(t2, ['A', 'B', 'C'], edges, createDatabase);
      const nodes = ['A', 'B', 'C'].map((name) => mesh.get(name));
      const other = nodes[1];
      const id = await nodes[0].insert({});
      await settle(nodes);
      const errors = [];
      const sides = [nodes[0], nodes[2]].map((storage) => {
        const onError = (error) => errors.push(error.message);
        return { quill: editorOf(t2), binding: Q.createQuill(storage, id, 'notes', env, { onError }) };
      });
      await Promise.all(sides.map(({ binding, quill }) => binding.attach(quill).ready));
      const markerOf = (type) => {
        const parents = [];
        for (let depth = upTo(4); depth > 0; depth--) parents.push(pick(BLOCKS));
        return { type, parents, attrs: { [pick(ATTRS)]: pick(VALUES) } };
      };
      const writeAsPeer = async () => {
        const { length } = (await other.get(id)).notes ?? '';
        const at = upTo(length + 1);
        const last = Math.min(at, length - 1);
        const roll = random();
        if (roll < 0.35 || length === 0) return other.splice(id, 'notes', at, 0, pick(TEXTS));
        if (roll < 0.45) return other.splice(id, 'notes', last, 1);
        if (roll < 0.65) {
          const name = pick([...Object.keys(OWN), ...FOREIGN]);
          const value = pick(OWN[name] ?? VALUES) ?? true;
          return other.mark(id, 'notes', last, Math.min(length, last + 1 + upTo(4)), name, value);
        }
        if (roll < 0.82) return other.insertEmbed(id, 'notes', at, markerOf(pick(TYPES)));
        return other.splitBlock(id, 'notes', at, markerOf(pick(random() < 0.8 ? BLOCKS : OTHER)));
      };
      const composeAt = async ({ quill }) => {
        const texts = [];
        const walker = env.window.document.createTreeWalker(quill.root, env.window.NodeFilter.SHOW_TEXT);
        // A guard of an embed's is no text of the document's.
        while (walker.nextNode()) if (!walker.currentNode.data.includes('\uFEFF')) texts.push(walker.currentNode);
        if (texts.length === 0) return;
        const ime = composeIn(env.window, pick(texts));
        await ime.type('i');
        await writeAsPeer().catch(late);
        await tick();
        await ime.end();
      };
      const type = async (side) => {
        const { quill } = side;
        const length = quill.getLength();
        const at = upTo(length);
        const roll = random();
        if (roll < 0.45) quill.insertText(at, pick(['u', 'user ']), 'user');
        else if (roll < 0.6) quill.insertText(at, '\n', 'user');
        else if (roll < 0.72 && length > 2) quill.deleteText(Math.min(at, length - 2), 1, 'user');
        else if (roll < 0.8) quill.formatLine(at, 1, ...pick(LINES), 'user');
        else if (roll < 0.88) quill.formatText(at, 2, 'bold', random() < 0.5, 'user');
        else await composeAt(side);
      };
      const landed = async () => {
        await Promise.all(sides.map(({ binding }) => binding.binding.flush()));
        await settle(nodes);
        await tick();
      };
      for (let step = 0; step < 40; step++) {
        if (random() < 0.5) await writeAsPeer().catch(late);
        else await type(pick(sides));
        if (random() < 0.3) await tick();
      }
      await landed();
      // Each editor sends what it holds with an edit of its own.
      for (const { quill } of sides) {
        quill.insertText(0, '.', 'user');
        await landed();
      }
      assert.deepStrictEqual(errors, [], `seed ${seed}`);
      const field = plain(await fieldOf(nodes[0], id));
      for (const { quill, binding } of sides) {
        assert.deepStrictEqual(diffSpans(field, plain(shows(quill))), [], `seed ${seed}`);
        binding.stop();
      }
      // An editor opened on the field as it is now shows what the two that followed it here do.
      const fresh = { quill: editorOf(t2), binding: Q.createQuill(other, id, 'notes', env) };
      await fresh.binding.attach(fresh.quill).ready;
      fresh.binding.stop();
      const [one, two, three] = [...sides, fresh].map(({ quill }) => quill.getContents());
      assert.deepStrictEqual(one.diff(two).ops, [], `seed ${seed}`);
      assert.deepStrictEqual(one.diff(three).ops, [], `seed ${seed}, opened last`);
      await Promise.all(nodes.map((node) => node.close()));
    }
  });
});
