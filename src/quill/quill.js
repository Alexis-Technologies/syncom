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
  unfitReporter,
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
  quillToSpans,
  spansToQuill,
  keptBy,
  Layout,
} = require('./model.js');
const { ArgumentError } = require('../argument-errors.js');

// syncom's own listener (src/symbols.js LISTEN: left by the application's bare `off()`/`clear()`), on an emitter
// of syncom's; `on` on any other.
const LISTEN = Symbol.for('syncom.listen');
const listen = (target, name, listener) =>
  typeof target[LISTEN] === 'function' ? target[LISTEN](name, listener) : target.on(name, listener);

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

// The placeholders of what an editor has no blot for, put into its own registry once: an inline one for an embed slot,
// a block one for a leaf. An editor made with Quill's `formats` has a registry of its own, which holds nothing else.
const REGISTERED = new WeakSet();
const register = (Quill, registry) => {
  if (REGISTERED.has(registry)) return;
  registry.register(
    placeholder(Quill.import('blots/embed'), EMBED_BLOT, 'SPAN'),
    placeholder(Quill.import('blots/block/embed'), BLOCK_BLOT, 'DIV'),
  );
  REGISTERED.add(registry);
};

// Quill's own embed blots that are no embed of a document: the caret's, an empty line's, the bases.
const CORE_BLOTS = ['blots/break', 'blots/cursor', 'blots/embed', 'blots/block/embed'];
// How many characters of values are remembered as shown before they are asked about again.
const MAX_SHOWN = 1_000_000;

// Whether a blot keeps a value as it is, and whether it makes a node of it too.
const isClean = (blot, value) => typeof blot.sanitize !== 'function' || blot.sanitize(value) === value;
const isMade = (blot, value) => isClean(blot, value) && Boolean(blot.create(value));

// What an editor's registry holds under an embed's name — a block embed, an inline one, or none — and whether its blot
// shows a value as it is: an image's or a video's `sanitize` makes a URL it does not take `//:0`, and a blot may throw
// for a value (a formula where the page has no KaTeX). One that throws in the midst of a change of Quill's leaves the
// editor apart from the field, and failures in a row stop the binding: so it is asked first, apart from the document.
const registryOf = (Quill, scroll) => {
  const { EmbedBlot, InlineBlot, Scope } = Quill.import('parchment');
  const BlockEmbed = Quill.import('blots/block/embed');
  const core = new Set();
  for (const name of CORE_BLOTS) core.add(Quill.import(name));
  const blotOf = (name) => {
    const blot = scroll.query(name);
    return typeof blot === 'function' && blot.prototype instanceof EmbedBlot && !core.has(blot) ? blot : null;
  };
  const kindOf = (name) => {
    const blot = blotOf(name);
    if (blot === null) return null;
    return blot.prototype instanceof BlockEmbed ? 'block' : 'inline';
  };
  // `ask(definition, value)` once per value it answered true for: a formula renders, an image loads, a link is parsed.
  // What it throws for is refused, and asked again: KaTeX may load after the editor.
  const shown = new Set();
  let size = 0;
  const isShown = (definition, name, value, ask) => {
    const key = JSON.stringify([name, value]);
    if (shown.has(key)) return true;
    try {
      if (!ask(definition, value)) return false;
    } catch {
      return false;
    }
    if (size > MAX_SHOWN) {
      shown.clear();
      size = 0;
    }
    shown.add(key);
    size += key.length;
    return true;
  };
  const shows = (name, value) => {
    const blot = blotOf(name);
    return blot !== null && isShown(blot, name, value, isMade);
  };
  // What a name formats: a line, the text in it, nothing (`other`: an embed's or a core blot's name), null for a name
  // the registry has not.
  const Inline = Quill.import('blots/inline');
  const scopeOf = (name) => {
    const definition = scroll.query(name);
    if (definition === null) return null;
    if (typeof definition !== 'function') return scroll.query(name, Scope.BLOCK) === null ? 'inline' : 'block';
    if (definition !== Inline && definition.prototype instanceof InlineBlot) return 'inline';
    return scroll.query(name, Scope.BLOCK) === null || core.has(definition) ? 'other' : 'block';
  };
  // Whether an inline format shows a value: a blot may sanitize it into another, an attributor sets those it takes.
  const isSet = (attributor, value) => {
    const node = scroll.domNode.ownerDocument.createElement('span');
    return attributor.add(node, value) && Boolean(attributor.value(node));
  };
  const takes = (name, value) => {
    const definition = scroll.query(name);
    return isShown(definition, name, value, typeof definition === 'function' ? isClean : isSet);
  };
  return { kindOf, shows, scopeOf, takes };
};

const checkModules = (modules) => {
  const Quill = modules?.Quill;
  if (typeof Quill !== 'function' || typeof Quill.import !== 'function' || typeof Quill.register !== 'function') {
    throw new ArgumentError('createQuill() takes { Quill }: the quill module’s editor class');
  }
};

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
      return { retain: op.retain, attributes: attributesOf(op.attributes, model, true) ?? {} };
    }
    const attributes = attributesOf(op.attributes, model);
    return attributes === undefined ? { insert: op.insert } : { insert: op.insert, attributes };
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
  const { formats, onUnfit, ...bindingOptions } = options ?? {};
  // The formats checked here; what an editor's registry holds is known once there is one (`attach`).
  let model = createModel({ formats });
  let ops = opsOf(model);
  const Delta = Quill.import('delta');
  const source = bindingOptions.source ?? Symbol('quill');
  const failed = failureReporter(storage, id, path);
  // What Quill could not hold goes to every peer with the editor's next edit: said, never silent.
  const tell = unfitReporter(storage, id, path, 'quill', onUnfit);
  let quill = null;
  let text = null;
  // The binding's ears, while it has any: an edit, and a failure to read one.
  let report = null;
  let refuse = null;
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
  let isWriting = false;
  const readingNow = () => {
    reading ??= quillToSpans(quill.getContents().ops, model);
    return reading;
  };
  const fit = createFit(readingNow, diffSpans);

  // Quill's own call for the field's change, silent. A blot that throws in the midst of it leaves the scroll's batch
  // open, and Quill hears no typing from then on: closed, what it tells of a change half made heard by no one here.
  const write = (change) => {
    isWriting = true;
    try {
      quill.updateContents(change, 'silent');
    } catch (error) {
      try {
        quill.scroll.batchEnd();
      } catch {
        // The document it stopped in is read again whatever it is.
      }
      throw error;
    } finally {
      isWriting = false;
    }
  };

  // Quill's document read again after the field's change landed: what it shows otherwise is held, never sent for. A
  // style of the field's alone is no difference: taken into the reading as Quill shows it, no edit ever says it.
  const settle = (expected) => {
    reading = quillToSpans(quill.getContents().ops, model);
    layout = new Layout(reading);
    let base = expected;
    let unfit = diffSpans(base, reading);
    const kept = unfit.length === 0 ? null : keptBy(base, unfit, model);
    if (kept !== null) {
      base = deltaToSpans(compose(spansToDelta(base), kept));
      unfit = diffSpans(base, reading);
    }
    if (unfit.length === 0) return void fit.hold(null);
    fit.hold(base, unfit);
    tell(unfit);
  };
  // The field's reading `expected` shown: the smallest change from what Quill shows, made silently.
  const land = (expected) => {
    const change = quill.getContents().diff(new Delta(spansToQuill(expected, model)));
    if (change.ops.length > 0) write(change);
    settle(expected);
  };

  // The editor's own edit as the field's: inside lines op by op, else the difference of the two readings — from what
  // the field lacked of the document before, so the fit goes with it.
  const local = (delta, before) => {
    if (fit.unfit.length === 0) {
      const edit = layout.fromQuill(delta, ops.isQuillLineEdit, ops.fieldOp);
      if (edit !== null) {
        reading = null;
        return edit;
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
  const onText = (delta, before, from) => {
    if (report === null || layout === null || isWriting || from === 'silent') return;
    let out;
    try {
      out = local(delta.ops, before);
    } catch (error) {
      // Never thrown into Quill's own call: told, and the editor is read from the field again.
      return void refuse(error);
    }
    if (held !== null) {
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
      const change = layout.toQuillDelta(delta, isFieldLineEdit, ops.quillOp);
      if (change !== null) {
        if (change.length > 0) write(change);
        reading = null;
        return;
      }
    }
    const base = fit.unfit.length > 0 ? fit.base : readingNow();
    land(deltaToSpans(compose(spansToDelta(base), delta)));
  };
  const adapter = {
    setContents: (contents) => {
      if (isComposing) held = { contents, delta: [] };
      else land(deltaToSpans(contents));
    },
    updateContents: (delta) => {
      if (!isComposing) return void take(delta);
      held ??= { contents: null, delta: [] };
      held.delta = compose(held.delta, delta);
    },
    onChange: (listener, fail) => {
      report = listener;
      refuse = fail;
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
      refuse(error);
    }
  };

  const attach = (target) => {
    if (
      !target ||
      typeof target.getContents !== 'function' ||
      typeof target.updateContents !== 'function' ||
      typeof target.on !== 'function' ||
      typeof target.off !== 'function' ||
      typeof target.scroll?.query !== 'function' ||
      typeof target.scroll.registry?.register !== 'function'
    ) {
      throw new ArgumentError('attach() takes a Quill 2 editor');
    }
    if (text !== null) throw new ArgumentError('attach(): this binding is attached already');
    quill = target;
    register(Quill, quill.scroll.registry);
    model = createModel({ formats, ...registryOf(Quill, quill.scroll) });
    ops = opsOf(model);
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
