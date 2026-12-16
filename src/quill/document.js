'use strict';

// The document one Quill editor shows, as the binding's field (src/quill/quill.js): its reading, where its lines stand
// in each (src/quill/layout.js), what it differs from the field by, and what waits for it while an IME composes.
//
// An edit inside lines — typing, a cut, an inline format, an inline embed — leaves as its own ops, each index carried
// across the markers by the layout; an edit of lines — Enter, a join, a line's format, a block embed — leaves as the
// difference of the two readings. A change of the field's lands the same two ways, silently: inside lines as Quill's
// ops (Quill moves the selection through them), else as the difference between the document Quill shows and the one
// the field makes. Every index crosses the layout, the fit and what waits. Requires editor/editor.js,
// quill/formats.js, quill/model.js and quill/layout.js only.

const {
  compose,
  transform,
  transformIndex,
  spansToDelta,
  deltaToSpans,
  diffSpans,
  createFit,
} = require('../editor/editor.js');
const { hasKeys, marksOf, attributesOf, markerOfEmbed } = require('./formats.js');
const { quillToSpans, spansToQuill, shownOf, droppedBy } = require('./model.js');
const { Layout } = require('./layout.js');

const LINE_BREAK = /[\n\r]/;
// A peer's op Quill takes as it is, inside a line: no embed, whose blot may show its value otherwise, and in a code
// block's line no format, which Quill would leave out.
const isFieldLineEdit = (op, line) => {
  if (op.delete !== undefined) return true;
  if (line.isCode && op.attributes !== undefined) return false;
  if (op.insert === undefined) return !Object.hasOwn(op.attributes, 'embed');
  return typeof op.insert === 'string' && !LINE_BREAK.test(op.insert);
};

// An edit's ops either way under a model: whether one of Quill's stays inside a line, and an op as the other side's.
const opsOf = (model) => {
  const hasLineFormat = (attributes) => {
    if (attributes === undefined || attributes === null) return false;
    for (const name of Object.keys(attributes)) {
      if (model.isLine(name) || model.embedAttrs.has(name)) return true;
    }
    return false;
  };
  const isQuillLineEdit = (op) => {
    if (op.insert === undefined) return op.delete !== undefined || !hasLineFormat(op.attributes);
    if (typeof op.insert === 'string') return !op.insert.includes('\n') && !hasLineFormat(op.attributes);
    return op.insert !== null && typeof op.insert === 'object' && model.kind(Object.keys(op.insert)[0]) === 'inline';
  };
  const fieldOp = (op) => {
    if (op.delete !== undefined) return { delete: op.delete };
    if (op.retain !== undefined) return { retain: op.retain, attributes: marksOf(op.attributes, model) };
    if (typeof op.insert === 'string') {
      const marks = marksOf(op.attributes, model);
      return hasKeys(marks) ? { insert: op.insert, attributes: marks } : { insert: op.insert };
    }
    const own = model.embeds.get(Object.keys(op.insert)[0])?.attrs ?? null;
    const marks = marksOf(op.attributes, model, own);
    const embed = { insert: { embed: markerOfEmbed(op.insert, op.attributes, model) } };
    if (hasKeys(marks)) embed.attributes = marks;
    return embed;
  };
  const quillOp = (op) => {
    if (op.delete !== undefined) return { delete: op.delete };
    if (op.retain !== undefined) {
      return { retain: op.retain, attributes: attributesOf(op.attributes, model, 'change') ?? {} };
    }
    const attributes = attributesOf(op.attributes, model, 'text');
    return attributes === undefined ? { insert: op.insert } : { insert: op.insert, attributes };
  };
  return { isQuillLineEdit, fieldOp, quillOp };
};

// Where `index` of the text once `delta` has applied stood before it; a place inside what it inserted is the insert's.
const indexBefore = (index, delta) => {
  let now = 0;
  let was = 0;
  for (const op of delta) {
    if (op.delete !== undefined) {
      was += op.delete;
      continue;
    }
    const length = op.retain ?? (typeof op.insert === 'string' ? op.insert.length : 1);
    if (index <= now + length) return op.retain === undefined ? was : was + (index - now);
    now += length;
    if (op.retain !== undefined) was += length;
  }
  return was + (index - now);
};

/**
 * `quill`'s document under `model`; `Delta` is Quill's own class, `tell(unfit)` hears what Quill shows otherwise as it
 * comes to be held. A method that writes throws what Quill throws: the caller reads the field again.
 */
class QuillDocument {
  #quill;
  #Delta;
  #model;
  #ops;
  #tell;
  // The document read as the field's spans (null once an edit inside lines made it stale), and where its lines stand in
  // each: both of Quill's document, which the field differs from by the fit. No layout before the field's first load.
  #reading = null;
  #layout = null;
  #fit;
  // What reached the field while an IME composes: a change written into Quill then takes the composed text with it, and
  // Quill tells the two as one edit of the user's. `contents` a reload's, `delta` the changes after it — null while
  // nothing composes or nothing came.
  #held = null;
  #isComposing;
  #isWriting = false;

  constructor(quill, Delta, model, tell) {
    this.#quill = quill;
    this.#Delta = Delta;
    this.#model = model;
    this.#ops = opsOf(model);
    this.#tell = tell;
    this.#fit = createFit(() => this.#read(), diffSpans);
    this.#isComposing = quill.composition?.isComposing === true;
  }

  /** The field read whole (a load, a reset): shown, or once the IME is through. */
  load(contents) {
    if (this.#isComposing) this.#held = { contents, delta: [] };
    else this.#land(deltaToSpans(contents));
  }

  /** A change of the field's another writer made: shown, or once the IME is through; never answered with an edit. */
  update(delta) {
    if (!this.#isComposing) return void this.#take(delta);
    this.#held ??= { contents: null, delta: [] };
    this.#held.delta = compose(this.#held.delta, delta);
  }

  /** The editor's own edit (a `text-change`: its `delta`, the document `before` it) as the field's; null for none. */
  edited(delta, before) {
    if (this.#layout === null || this.#isWriting) return null;
    const out = this.#local(delta, before);
    const held = this.#held;
    if (held === null) return out.length > 0 ? out : null;
    // What was composed over contents a reload replaces goes with them, as what is typed before the first load.
    if (held.contents !== null || out.length === 0) return null;
    // The field has what is held already: the edit goes after it, and it lands after the edit.
    const sent = transform(held.delta, out, true);
    held.delta = transform(out, held.delta, false);
    return sent;
  }

  composing() {
    this.#isComposing = true;
  }

  /** The IME through, its text told (`edited`): what waited lands. */
  composed() {
    this.#isComposing = false;
    if (this.#held === null) return;
    const { contents, delta } = this.#held;
    this.#held = null;
    if (contents === null) this.#take(delta);
    else this.#land(deltaToSpans(compose(contents, delta)));
  }

  /** The field's index at Quill's `index`: across the markers, the fit and what waits. */
  toField(index) {
    const at = this.#fit.toField(this.#layout === null ? index : this.#layout.toField(index));
    return this.#held === null ? at : transformIndex(at, this.#held.delta);
  }

  /** Quill's index at the field's `index`. */
  toQuill(index) {
    const at = this.#fit.toDoc(this.#held === null ? index : indexBefore(index, this.#held.delta));
    return this.#layout === null ? at : this.#layout.toQuill(at);
  }

  #spans() {
    return quillToSpans(this.#quill.getContents().ops, this.#model);
  }

  #read() {
    this.#reading ??= this.#spans();
    return this.#reading;
  }

  // Quill's own call for the field's change, silent. A blot that throws in the midst of it leaves the scroll's batch
  // open, and Quill hears no typing from then on: closed, what it tells of a change half made heard by no one here.
  #write(change, isWhole = false) {
    const quill = this.#quill;
    this.#isWriting = true;
    try {
      if (isWhole) quill.setContents(change, 'silent');
      else quill.updateContents(change, 'silent');
    } catch (error) {
      try {
        quill.scroll.batchEnd();
      } catch {
        // The document it stopped in is read again whatever it is.
      }
      throw error;
    } finally {
      this.#isWriting = false;
    }
  }

  // Quill's document read again after the field's change landed: what it shows otherwise is held, never sent for. What
  // it has no format for is no difference: the reading the adapter keeps of the field is without it, and no edit made
  // over that says it.
  #settle(expected) {
    const reading = this.#spans();
    this.#reading = reading;
    this.#layout = new Layout(reading);
    let base = shownOf(expected, this.#model);
    let unfit = diffSpans(base, reading);
    const dropped = unfit.length === 0 ? null : droppedBy(base, unfit, this.#model);
    if (dropped !== null) {
      base = deltaToSpans(compose(spansToDelta(base), dropped));
      unfit = diffSpans(base, reading);
    }
    if (unfit.length === 0) return void this.#fit.hold(null);
    this.#fit.hold(base, unfit);
    this.#tell(unfit);
  }

  // The field's reading `expected` shown, silently: the smallest change from what Quill shows — or the document whole
  // where it shows one empty line, which Quill lays in blocks and a change op by op (four times slower at 10 000 lines).
  #land(expected) {
    const quill = this.#quill;
    const Delta = this.#Delta;
    const contents = new Delta(spansToQuill(expected, this.#model));
    if (expected.length > 0 && quill.getLength() <= 1) {
      const isFocused = quill.getSelection() !== null;
      this.#write(contents, true);
      if (isFocused) quill.setSelection(0, 0, 'silent');
    } else {
      const change = quill.getContents().diff(contents);
      if (change.ops.length > 0) this.#write(change);
    }
    this.#settle(expected);
  }

  // Inside lines op by op, else the difference of the two readings — from what the field lacked of the document
  // before, so the fit goes with it.
  #local(delta, before) {
    const isFitted = this.#fit.unfit.length === 0;
    if (isFitted) {
      const edit = this.#layout.fromQuill(delta, this.#ops.isQuillLineEdit, this.#ops.fieldOp);
      if (edit !== null) {
        this.#reading = null;
        return edit;
      }
    }
    const base = isFitted ? (this.#reading ?? quillToSpans(before.ops, this.#model)) : this.#fit.base;
    const after = this.#spans();
    const out = diffSpans(base, after);
    this.#fit.hold(null);
    this.#reading = after;
    this.#layout = new Layout(after);
    return out;
  }

  #take(delta) {
    const isFitted = this.#fit.unfit.length === 0;
    if (isFitted) {
      const change = this.#layout.toQuillDelta(delta, isFieldLineEdit, this.#ops.quillOp);
      if (change !== null) {
        if (change.length > 0) this.#write(change);
        this.#reading = null;
        return;
      }
    }
    const base = isFitted ? this.#read() : this.#fit.base;
    this.#land(deltaToSpans(compose(spansToDelta(base), delta)));
  }
}

module.exports = { QuillDocument };
