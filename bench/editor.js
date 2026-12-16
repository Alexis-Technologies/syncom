/**
 * The Quill adapter over a real Quill 2 in jsdom (devDependencies; skipped
 * without them), at three sizes of a document: the editor opened over the
 * field, a keystroke and an Enter in its middle beside the same two in a
 * Quill bound to nothing, a peer's keystroke landing, and the same while the
 * document holds what it shows otherwise (a fit), which is read whole at
 * every one. jsdom is no browser: the rows are for a before and an after and
 * for how a cost grows, not for what a page takes.
 *
 * Run with `node bench/editor.js` or `pnpm bench editor`.
 */

'use strict';

const { bench } = require('./support/harness.js');
const { createDatabase } = require('../src/all/all.js');
const { memory } = require('../src/memory/memory.js');
const { spansToDelta } = require('../src/editor/editor.js');
const { createQuill, quillToSpans } = require('../src/quill/quill.js');
const { installDom } = require('../tests/utils/dom.js');
const { optional } = require('../tests/utils/optional.js');

const SIZES = [200, 2_000, 10_000];
// A flush every so many keystrokes: the window's timer never runs in a loop of microtasks.
const FLUSH_EVERY = 32;

const documentOf = (lines) => {
  const ops = [];
  for (let i = 0; i < lines; i++) {
    ops.push({ insert: `The quick brown fox jumps over the lazy dog ${i}` });
    ops.push(i % 5 === 0 ? { insert: '\n', attributes: { header: 2 } } : { insert: '\n' });
  }
  return ops;
};

const middleOf = (quill) => Math.floor(quill.getLength() / 2);

const measure = async (Quill, lines) => {
  const size = `${lines.toLocaleString('en-US')} lines`;
  const few = { warmup: 2, measureMs: 400 };
  const storage = await createDatabase({ path: `/editor-${lines}`, fsi: memory(), logger: false });
  const id = await storage.insert({});
  const ops = documentOf(lines);
  await storage.applyDelta(id, 'notes', spansToDelta(quillToSpans(ops)));
  const open = async () => {
    const quill = new Quill(document.createElement('div'));
    const binding = createQuill(storage, id, 'notes', { Quill });
    await binding.attach(quill).ready;
    return { quill, binding };
  };
  // Lines a second: a large document opens less than once in one.
  const opening = { warmup: 1, measureMs: 400, opsPerIteration: lines };
  await bench(`open, lines a second — ${size}`, async () => (await open()).binding.stop(), opening);
  const alone = new Quill(document.createElement('div'));
  alone.setContents(ops);
  const { quill, binding } = await open();
  let typed = 0;
  const typing = (editor, text) => async () => {
    editor.insertText(middleOf(editor), text, 'user');
    if (editor === quill && ++typed % FLUSH_EVERY === 0) await binding.binding.flush();
  };
  await bench(`keystroke — ${size}`, typing(quill, 'x'), few);
  await bench(`keystroke, Quill alone — ${size}`, typing(alone, 'x'), few);
  await bench(`Enter — ${size}`, typing(quill, '\n'), few);
  await bench(`Enter, Quill alone — ${size}`, typing(alone, '\n'), few);
  await binding.binding.flush();
  const peer = () => storage.splice(id, 'notes', binding.indexOf(middleOf(quill)), 0, 'y');
  await bench(`a peer's keystroke — ${size}`, peer, few);
  await storage.splice(id, 'notes', binding.indexOf(3), 0, 'a\nb');
  await bench(`a peer's keystroke over a fit — ${size}`, peer, few);
  binding.stop();
  await storage.close();
};

const main = async () => {
  console.log(`Editor adapters benchmark — Node ${process.version}\n`);
  const quill = installDom() === null ? null : optional(['quill'], () => require('quill').default);
  if (quill === null) return void console.log('quill or jsdom is not installed: skipped');
  for (const lines of SIZES) await measure(quill, lines);
};

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
