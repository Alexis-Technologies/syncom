'use strict';

// The Quill adapter (@alexify/syncom/quill): a Quill 2 editor bound to a text field through the editor binding
// (src/editor/editor.js). Quill is INJECTED — `{ Quill }`, the caller's own class, and `attach(quill)` its editor —
// and nothing here requires it; a presence room's cursors are drawn by the caller's quill-cursors module.
//
// The field holds the document as the ProseMirror adapter holds one, with a block marker per block-level node
// (src/quill/model.js), so one field reads the same in Quill, in ProseMirror and in `blocks()`. An edit inside lines —
// typing, a cut, an inline format, an inline embed — leaves as its own ops, each index carried across the markers by
// the layout; an edit of lines — Enter, a join, a line's format, a block embed — leaves as the difference of the two
// readings. A peer's change lands the same two ways, silently: inside lines as Quill's ops (Quill moves the selection
// through them), else as the difference between the document Quill shows and the one the field makes.
//
// What Quill makes of the field otherwise — an empty field shows one line, a paragraph's `\n` is a line of its own, a
// container it cannot hold is left out — goes to the field with the editor's next edit, never as an answer to a peer:
// until then the adapter holds the difference (`createFit`) and maps every index across it. What Quill has no blot
// for is a placeholder holding the marker, so nothing of it is lost. While an IME composes the DOM is its own: a
// peer's change waits (`held`) and lands once the composition ends, an edit and an index crossing what waits. Undo is the storage's (`@alexify/syncom/undo`
// over the binding's `source`); Quill's own history is made to record this editor's edits alone, as it otherwise takes
// a peer's back. Requires editor/editor.js, quill/model.js and argument-errors.js only.

const {
  createTextBinding,
  compose,
  transform,
  transformIndex,
  spansToDelta,
  deltaToSpans,
  diffSpans,
  selectionToTokens,
  presenceCursors,
  createFit,
  undoSteps,
  failureReporter,
} = require('../editor/editor.js');
const {
  DEFAULT_FORMATS,
  EMBED_BLOT,
  BLOCK_BLOT,
  createModel,
  marksOf,
  attributesOf,
  markerOfEmbed,
  embedOfMarker,
  quillToSpans,
  spansToQuill,
  Layout,
} = require('./model.js');
const { ArgumentError } = require('../argument-errors.js');

// syncom's own listener (src/symbols.js LISTEN: left by the application's bare `off()`/`clear()`), on an emitter
// of syncom's; `on` on any other.
const LISTEN = Symbol.for('syncom.listen');
const listen = (target, name, listener) =>
  typeof target[LISTEN] === 'function' ? target[LISTEN](name, listener) : target.on(name, listener);

// An edit the binding refuses (no delta): it reloads the editor from the field, as it does for one the handle refuses.
const REFUSED = Object.freeze([Object.freeze({})]);

// A caret's colour where the presence state names none, by its node.
const COLORS = ['#2563eb', '#db2777', '#16a34a', '#ea580c', '#7c3aed', '#0891b2', '#ca8a04', '#dc2626'];
const colorOf = (node) => {
  let hash = 0;
  for (let i = 0; i < node.length; i++) hash = (hash * 31 + node.charCodeAt(i)) >>> 0;
  return COLORS[hash % COLORS.length];
};

const hasKeys = (object) => {
  for (const key in object) if (Object.hasOwn(object, key)) return true;
  return false;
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

// A placeholder blot over `Base` (Quill's inline or block embed): the marker its value, a `data-type` to style it by.
const placeholder = (Base, name, tagName) => {
  class Placeholder extends Base {
    static create(value) {
      const node = super.create(value);
      node.setAttribute('data-marker', JSON.stringify(value ?? null));
      if (typeof value?.type === 'string') node.setAttribute('data-type', value.type);
      return node;
    }

    static value(node) {
      try {
        return JSON.parse(node.getAttribute('data-marker'));
      } catch {
        return null;
      }
    }
  }
  Placeholder.blotName = name;
  Placeholder.tagName = tagName;
  Placeholder.className = name;
  return Placeholder;
};

// The placeholders of what Quill has no blot for, registered once per Quill class: an inline one for an embed slot,
// a block one for a leaf.
const REGISTERED = new WeakSet();
const register = (Quill) => {
  if (REGISTERED.has(Quill)) return;
  REGISTERED.add(Quill);
  Quill.register(placeholder(Quill.import('blots/embed'), EMBED_BLOT, 'SPAN'), true);
  Quill.register(placeholder(Quill.import('blots/block/embed'), BLOCK_BLOT, 'DIV'), true);
};

// What a Quill class registers under an embed's name — a block embed, an inline one, or none — and whether its blot
// shows a value as it is (an image's or a video's `sanitize` makes a URL it does not take `//:0`).
const blotsOf = (Quill) => {
  const { EmbedBlot } = Quill.import('parchment');
  const BlockEmbed = Quill.import('blots/block/embed');
  const known = new Map();
  const blotOf = (name) => {
    const blot = Quill.imports?.[`formats/${name}`];
    return typeof blot === 'function' && blot.prototype instanceof EmbedBlot ? blot : null;
  };
  const kindOf = (name) => {
    const seen = known.get(name);
    if (seen !== undefined) return seen;
    const blot = blotOf(name);
    if (blot === null) return null;
    const kind = blot.prototype instanceof BlockEmbed ? 'block' : 'inline';
    known.set(name, kind);
    return kind;
  };
  const accepts = (name, value) => {
    const blot = blotOf(name);
    if (blot === null || typeof blot.sanitize !== 'function') return true;
    try {
      return blot.sanitize(value) === value;
    } catch {
      return false;
    }
  };
  return { kindOf, accepts };
};

const checkModules = (modules) => {
  const Quill = modules?.Quill;
  if (typeof Quill !== 'function' || typeof Quill.import !== 'function' || typeof Quill.register !== 'function') {
    throw new ArgumentError('createQuill() takes { Quill }: the quill module’s editor class');
  }
};

// A peer's op Quill takes as it is, inside a line: in a code block's line no embed and no format, which Quill would
// leave out.
const isFieldLineEdit = (op, line) => {
  if (op.delete !== undefined) return true;
  if (line.isCode && (op.attributes !== undefined || typeof op.insert !== 'string')) return false;
  if (op.insert === undefined) return !Object.hasOwn(op.attributes, 'embed');
  if (typeof op.insert === 'string') return !op.insert.includes('\n');
  return op.insert.embed === null || op.insert.embed?.isEmbed !== false;
};

// An edit's ops either way under a model: whether one of Quill's stays inside a line, and an op as the other side's.
const opsOf = (model) => {
  const hasLineFormat = (attributes) => {
    if (attributes === undefined || attributes === null) return false;
    for (const name of Object.keys(attributes)) {
      if (model.lines.has(name) || model.embedAttrs.has(name)) return true;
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
    if (op.retain !== undefined) return { retain: op.retain, attributes: attributesOf(op.attributes, model) ?? {} };
    const attributes = attributesOf(op.attributes, model);
    if (typeof op.insert === 'string') {
      return attributes === undefined ? { insert: op.insert } : { insert: op.insert, attributes };
    }
    const embed = embedOfMarker(op.insert.embed, model);
    if (attributes !== undefined) embed.attributes = { ...attributes, ...embed.attributes };
    return embed;
  };
  return { isQuillLineEdit, fieldOp, quillOp };
};

// A key handler that takes `step` and ends the key's handling: answering anything but `true`, Quill's history never
// hears it.
const taking = (step) => () => {
  step();
  return false;
};

// The room's cursors in the module: a cursor made for a node first seen, every one moved to where its tokens stand in
// Quill, the ones no longer in the room taken away.
const show = (module, shown, found, own, toQuill, { label, color }) => {
  const seen = new Set();
  for (const cursor of found) {
    if (cursor.node === own) continue;
    seen.add(cursor.node);
    if (!shown.has(cursor.node)) {
      const name = label === null ? String(cursor.state?.name ?? cursor.node) : label(cursor);
      const hue = color === null ? (cursor.state?.color ?? colorOf(cursor.node)) : color(cursor);
      module.createCursor(cursor.node, name, hue);
      shown.add(cursor.node);
    }
    const anchor = toQuill(cursor.anchor);
    const head = toQuill(cursor.head);
    module.moveCursor(cursor.node, { index: Math.min(anchor, head), length: Math.abs(head - anchor) });
  }
  for (const node of shown) {
    if (seen.has(node)) continue;
    module.removeCursor(node);
    shown.delete(node);
  }
};

// A presence room's cursors in the editor's cursors module (quill-cursors' `createCursor`, `moveCursor`,
// `removeCursor`), and this editor's selection published to the room. `scope` is the adapter's: the storage and the
// field, the editor and the binding once attached, the index maps, `started` for what waits for `attach`.
const cursorsOf = (scope, presence, { field = 'cursor', label = null, color = null, onError } = {}) => {
  if (!presence || typeof presence.states !== 'function' || typeof presence.set !== 'function') {
    throw new ArgumentError('cursors() takes a presence');
  }
  const { storage, id, path } = scope;
  const shown = new Set();
  let isStopped = false;
  let turn = 0;
  let published = null;
  let isPublishing = false;
  const refresh = async () => {
    const quill = scope.editor();
    if (quill === null || isStopped) return;
    const module = quill.getModule?.('cursors');
    if (!module || typeof module.createCursor !== 'function' || typeof module.moveCursor !== 'function') {
      throw new ArgumentError('cursors() needs the editor’s cursors module: quill-cursors registered and enabled');
    }
    const mine = ++turn;
    const found = await presenceCursors(presence, storage, id, path, { key: field });
    if (isStopped || mine !== turn) return;
    show(module, shown, found, presence.node, scope.toQuill, { label, color });
  };
  const publish = async () => {
    const text = scope.binding();
    if (isPublishing || text === null || isStopped) return;
    isPublishing = true;
    try {
      await text.flush();
      const range = isStopped ? null : scope.editor().getSelection?.();
      if (range === null || range === undefined) return;
      const selection = { anchor: scope.toField(range.index), head: scope.toField(range.index + range.length) };
      const tokens = await selectionToTokens(storage, id, path, selection);
      const next = JSON.stringify(tokens);
      if (isStopped || tokens === null || next === published) return;
      published = next;
      await presence.set({ ...presence.local, [field]: tokens });
    } finally {
      isPublishing = false;
    }
  };
  const reportCursors = scope.failed('editor.cursors', onError);
  const changed = () => void refresh().catch(reportCursors);
  const share = () => void publish().catch(reportCursors);
  // The editor's document or selection moved (a peer's change too, which Quill tells as `editor-change` alone).
  const moved = (name) => {
    changed();
    if (name === 'selection-change' || name === 'text-change') queueMicrotask(share);
  };
  const start = () => {
    listen(presence, 'change', changed);
    scope.editor().on('editor-change', moved);
    changed();
    share();
  };
  if (scope.editor() === null) scope.started.push(start);
  else start();
  return {
    stop: () => {
      isStopped = true;
      presence.off('change', changed);
      const quill = scope.editor();
      if (quill === null) return;
      quill.off('editor-change', moved);
      const module = quill.getModule?.('cursors');
      for (const node of shown) module?.removeCursor?.(node);
      shown.clear();
    },
  };
};

// Undo and redo over an undo manager of the storage's: the field's edits taken back after every edit sent has
// landed. `bindings` go into Quill's keyboard module, ahead of its history's.
const commandsOf = (scope, manager, { onError } = {}) => {
  const steps = undoSteps(manager, scope.binding, scope.failed('editor.undo', onError));
  const undo = () => steps.undo(true);
  const redo = () => steps.redo(true);
  return {
    undo,
    redo,
    bindings: {
      'syncom-undo': { key: 'z', shortKey: true, handler: taking(undo) },
      'syncom-redo': { key: 'z', shortKey: true, shiftKey: true, handler: taking(redo) },
      'syncom-redo-y': { key: 'y', shortKey: true, handler: taking(redo) },
    },
  };
};

/**
 * Binds a Quill editor to text field `path` of record `id`: `attach(quill)` starts the binding over the editor.
 * `options` are `createTextBinding`'s, and `formats` (`{ lines, marks, embeds }`) what the document maps beyond
 * `DEFAULT_FORMATS`.
 */
const createQuill = (storage, id, path, modules, options = {}) => {
  checkModules(modules);
  const { Quill } = modules;
  const { formats, ...bindingOptions } = options ?? {};
  register(Quill);
  const model = createModel({ formats, ...blotsOf(Quill) });
  const Delta = Quill.import('delta');
  const source = bindingOptions.source ?? Symbol('quill');
  const failed = failureReporter(storage, id, path);
  let quill = null;
  let text = null;
  let report = null;
  // The document Quill shows read as the field's spans (null once an edit inside lines made it stale), and where its
  // lines stand in each: both of Quill's document, which the field differs from by the fit.
  let reading = null;
  let layout = null;
  const started = [];
  // What reached the field while an IME composes: a change written into Quill then takes the composed text with it,
  // and Quill tells the two as one edit of the user's. `contents` a reload's, `delta` the peers' changes after it —
  // null while nothing composes or nothing came.
  let held = null;
  let isComposing = false;
  const readingNow = () => {
    reading ??= quillToSpans(quill.getContents().ops, model);
    return reading;
  };
  const fit = createFit(readingNow, diffSpans);

  const { isQuillLineEdit, fieldOp, quillOp } = opsOf(model);

  // Quill's document read again after the field's change landed: what it shows otherwise is held, never sent for.
  const settle = (expected) => {
    reading = quillToSpans(quill.getContents().ops, model);
    layout = new Layout(reading);
    const unfit = diffSpans(expected, reading);
    if (unfit.length === 0) fit.hold(null);
    else fit.hold(expected, unfit);
  };
  // The field's reading `expected` shown: the smallest change from what Quill shows, made silently.
  const land = (expected) => {
    const change = quill.getContents().diff(new Delta(spansToQuill(expected, model)));
    if (change.ops.length > 0) quill.updateContents(change, 'silent');
    settle(expected);
  };

  // The editor's own edit as the field's: inside lines op by op, else the difference of the two readings — from what
  // the field lacked of the document before, so the fit goes with it.
  const local = (delta, before) => {
    if (fit.unfit.length === 0) {
      const ops = layout.fromQuill(delta, isQuillLineEdit, fieldOp);
      if (ops !== null) {
        reading = null;
        return ops;
      }
    }
    const base = fit.unfit.length > 0 ? fit.base : (reading ?? quillToSpans(before.ops, model));
    const after = quillToSpans(quill.getContents().ops, model);
    const out = diffSpans(base, after);
    fit.hold(null);
    reading = after;
    layout = new Layout(after);
    return out;
  };
  const reportChanges = failed('editor.change', bindingOptions.onError);
  const onText = (delta, before, from) => {
    if (report === null || layout === null || from === 'silent') return;
    let out;
    try {
      out = local(delta.ops, before);
    } catch (error) {
      // Never thrown into Quill's own call: told, and the editor is read from the field again.
      reportChanges(error);
      out = REFUSED;
    }
    if (held !== null && out !== REFUSED) {
      // What was composed over contents a reload replaces goes with them, as what is typed before the first load.
      if (held.contents !== null) return;
      // The field has what is held already: the edit goes after it, and it lands after the edit.
      const sent = transform(held.delta, out, true);
      held.delta = transform(out, held.delta, false);
      out = sent;
    }
    if (out.length > 0) report(out);
  };

  // A peer's change is never answered with an edit.
  const take = (delta) => {
    if (fit.unfit.length === 0) {
      const ops = layout.toQuillDelta(delta, isFieldLineEdit, quillOp);
      if (ops !== null) {
        if (ops.length > 0) quill.updateContents(ops, 'silent');
        reading = null;
        return;
      }
    }
    const base = fit.unfit.length > 0 ? fit.base : readingNow();
    land(deltaToSpans(compose(spansToDelta(base), delta)));
  };
  const adapter = {
    setContents: (ops) => {
      if (isComposing) held = { contents: ops, delta: [] };
      else land(deltaToSpans(ops));
    },
    updateContents: (delta) => {
      if (!isComposing) return void take(delta);
      held ??= { contents: null, delta: [] };
      held.delta = compose(held.delta, delta);
    },
    onChange: (listener) => {
      report = listener;
      return () => {
        if (report === listener) report = null;
      };
    },
  };

  const onCompositionStart = () => {
    isComposing = true;
  };
  // Quill has told the composed text by now (its `text-change` runs ahead of `composition-end`).
  const onCompositionEnd = () => {
    isComposing = false;
    if (held === null) return;
    const { contents, delta } = held;
    held = null;
    if (report === null) return;
    try {
      if (contents === null) take(delta);
      else land(deltaToSpans(compose(contents, delta)));
    } catch (error) {
      reportChanges(error);
      report(REFUSED);
    }
  };

  const attach = (target) => {
    if (
      !target ||
      typeof target.getContents !== 'function' ||
      typeof target.updateContents !== 'function' ||
      typeof target.on !== 'function' ||
      typeof target.off !== 'function'
    ) {
      throw new ArgumentError('attach() takes a Quill editor');
    }
    if (text !== null) throw new ArgumentError('attach(): this binding is attached already');
    quill = target;
    // Quill's history records what it hears, a silent change too: undone, a peer's text went with this editor's.
    if (quill.history?.options !== undefined) quill.history.options.userOnly = true;
    isComposing = quill.composition?.isComposing === true;
    quill.on('text-change', onText);
    quill.on('composition-start', onCompositionStart);
    quill.on('composition-end', onCompositionEnd);
    text = createTextBinding(storage, id, path, adapter, { ...bindingOptions, source });
    for (const start of started) start();
    return text;
  };

  const attached = (name) => {
    if (quill === null) throw new ArgumentError(`${name}(): attach() first`);
  };
  const toField = (index) => {
    const at = fit.toField(layout === null ? index : layout.toField(index));
    return held === null ? at : transformIndex(at, held.delta);
  };
  const toQuill = (index) => {
    const at = fit.toDoc(held === null ? index : indexBefore(index, held.delta));
    return layout === null ? at : layout.toQuill(at);
  };

  const scope = {
    storage,
    id,
    path,
    failed,
    started,
    toField,
    toQuill,
    editor: () => quill,
    binding: () => text,
  };

  return Object.freeze({
    source,
    attach,
    cursors: (presence, cursorOptions) => cursorsOf(scope, presence, cursorOptions),
    commands: (manager, commandOptions) => commandsOf(scope, manager, commandOptions),
    /** The field's index at Quill's index `index`: across the markers, and what the field lacks until an edit sends it. */
    indexOf: (index) => {
      attached('indexOf');
      return toField(index);
    },
    /** Quill's index at the field's index `index`. */
    posOf: (index) => {
      attached('posOf');
      return toQuill(index);
    },
    get binding() {
      return text;
    },
    stop: () => {
      text?.stop();
      quill?.off('text-change', onText);
      quill?.off('composition-start', onCompositionStart);
      quill?.off('composition-end', onCompositionEnd);
      report = null;
    },
  });
};

module.exports = { createQuill, DEFAULT_FORMATS, quillToSpans, spansToQuill };
