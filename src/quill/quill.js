'use strict';

// The Quill adapter (@alexify/syncom/quill): a Quill 2 editor bound to a text field through the editor binding
// (src/editor/editor.js). Quill is INJECTED — `{ Quill }`, the caller's own class, and `attach(quill)` its editor —
// and nothing here requires it; a presence room's cursors are drawn by the caller's quill-cursors module.
//
// The field holds the document as the ProseMirror adapter holds one, with a block marker per block-level node
// (src/quill/model.js), so one field reads the same in Quill, in ProseMirror and in `blocks()`. How an edit leaves and
// a peer's change lands is the document's (src/quill/document.js).
//
// What Quill makes of the field otherwise — an empty field shows one line, a paragraph's `\n` is a line of its own, a
// container it cannot hold is left out — goes to the field with the editor's next edit, never as an answer to a peer:
// until then the adapter holds the difference (`createFit`) and maps every index across it, and says what of it is a
// loss (`onUnfit`). A mark and an attr Quill has no format for stay the field's, and what this editor's registry has
// no blot for (src/quill/registry.js) is a placeholder holding the marker, so nothing of either is lost. While an IME
// composes the DOM is its own: a peer's change waits and lands once the composition ends. Undo is the storage's
// (`@alexify/syncom/undo` over the binding's `source`); Quill's own history is made to record this editor's edits
// alone, as it otherwise takes a peer's back. Requires editor/editor.js, quill/document.js, quill/formats.js,
// quill/model.js, quill/registry.js and argument-errors.js only.

const { createTextBinding, unfitReporter, followCursors, undoSteps, failureReporter } = require('../editor/editor.js');
const { QuillDocument } = require('./document.js');
const { DEFAULT_FORMATS, createModel } = require('./formats.js');
const { quillToSpans, spansToQuill } = require('./model.js');
const { registerPlaceholders, registryOf } = require('./registry.js');
const { ArgumentError } = require('../argument-errors.js');

// A caret's colour where the presence state names none, by its node.
const COLORS = ['#2563eb', '#db2777', '#16a34a', '#ea580c', '#7c3aed', '#0891b2', '#ca8a04', '#dc2626'];
const colorOf = (node) => {
  let hash = 0;
  for (let i = 0; i < node.length; i++) hash = (hash * 31 + node.charCodeAt(i)) >>> 0;
  return COLORS[hash % COLORS.length];
};

const checkModules = (modules) => {
  const Quill = modules?.Quill;
  if (typeof Quill !== 'function' || typeof Quill.import !== 'function' || typeof Quill.register !== 'function') {
    throw new ArgumentError('createQuill() takes { Quill }: the quill module’s editor class');
  }
};

const checkEditor = (quill) => {
  if (
    !quill ||
    typeof quill.getContents !== 'function' ||
    typeof quill.updateContents !== 'function' ||
    typeof quill.on !== 'function' ||
    typeof quill.off !== 'function' ||
    typeof quill.scroll?.query !== 'function' ||
    typeof quill.scroll.registry?.register !== 'function'
  ) {
    throw new ArgumentError('attach() takes a Quill 2 editor');
  }
};

// A key handler that takes `step` and ends the key's handling: answering anything but `true`, Quill's history never
// hears it.
const taking = (step) => () => {
  step();
  return false;
};

// The room's cursors in the module: a cursor made for a node first seen, and anew for one whose name or colour is
// another now, every one moved to where its tokens stand in Quill, the ones no longer in the room taken away.
const show = (module, shown, found, toQuill, { label, color }) => {
  const seen = new Set();
  for (const cursor of found) {
    const { node, state } = cursor;
    seen.add(node);
    const name = label === null ? String(state?.name ?? node) : label(cursor);
    const hue = color === null ? (state?.color ?? colorOf(node)) : color(cursor);
    const look = JSON.stringify([name, hue]);
    if (shown.get(node) !== look) {
      if (shown.has(node)) module.removeCursor(node);
      module.createCursor(node, name, hue);
      shown.set(node, look);
    }
    const anchor = toQuill(cursor.anchor);
    const head = toQuill(cursor.head);
    module.moveCursor(node, { index: Math.min(anchor, head), length: Math.abs(head - anchor) });
  }
  for (const node of shown.keys()) {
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
  const { storage, sid, path } = scope;
  // By node, the name and the colour its cursor was made with.
  const shown = new Map();
  let isStopped = false;
  let follow = null;
  const draw = (found) => {
    const module = scope.editor().getModule?.('cursors');
    if (!module || typeof module.createCursor !== 'function' || typeof module.moveCursor !== 'function') {
      throw new ArgumentError('cursors() needs the editor’s cursors module: quill-cursors registered and enabled');
    }
    show(module, shown, found, scope.toQuill, { label, color });
  };
  const selection = () => {
    const range = scope.editor().getSelection?.() ?? null;
    if (range === null) return null;
    return { anchor: scope.toField(range.index), head: scope.toField(range.index + range.length) };
  };
  // The editor's document or selection moved (a peer's change too, which Quill tells as `editor-change` alone).
  const moved = (name) => {
    follow.show();
    if (name === 'selection-change' || name === 'text-change') queueMicrotask(follow.share);
  };
  const start = () => {
    if (isStopped) return;
    const report = scope.failed('editor.cursors', onError);
    const { binding } = scope;
    follow = followCursors({ presence, storage, sid, path, key: field, binding, selection, draw, report });
    scope.editor().on('editor-change', moved);
    follow.share();
  };
  if (scope.editor() === null) scope.started.push(start);
  else start();
  return {
    stop: () => {
      isStopped = true;
      if (follow === null) return;
      follow.stop();
      const quill = scope.editor();
      quill.off('editor-change', moved);
      const module = quill.getModule?.('cursors');
      for (const node of shown.keys()) module?.removeCursor?.(node);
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

// The binding's adapter over the editor once it is there (`shown()`, its document), and what hears the editor.
const adapterOf = (shown) => {
  // The binding's ears, while it has any: an edit, and a failure to read or to show one.
  let report = null;
  let refuse = null;
  const adapter = {
    setContents: (contents) => shown().load(contents),
    updateContents: (delta) => shown().update(delta),
    onChange: (listener, fail) => {
      report = listener;
      refuse = fail;
      return () => {
        if (report === listener) report = null;
      };
    },
  };
  const listeners = {
    'text-change': (delta, before, from) => {
      if (report === null || from === 'silent') return;
      let edit = null;
      try {
        edit = shown().edited(delta.ops, before);
      } catch (error) {
        // Never thrown into Quill's own call: told, and the editor is read from the field again.
        return void refuse(error);
      }
      if (edit !== null) report(edit);
    },
    'composition-start': () => shown().composing(),
    // Quill has told the composed text by now (its `text-change` runs ahead of this).
    'composition-end': () => {
      if (report === null) return;
      try {
        shown().composed();
      } catch (error) {
        refuse(error);
      }
    },
  };
  return { adapter, listeners };
};

/**
 * Binds a Quill editor to text field `path` of record `sid`: `attach(quill)` starts the binding over the editor.
 * `options` are `createTextBinding`'s, `formats` (`{ lines, marks, embeds }`) what the document maps beyond
 * `DEFAULT_FORMATS` and `onUnfit` what hears the structure Quill cannot hold.
 */
const createQuill = (storage, sid, path, modules, options = {}) => {
  checkModules(modules);
  const { Quill } = modules;
  const { formats, onUnfit, ...bindingOptions } = options ?? {};
  // The formats checked here; what an editor's registry holds is known once there is one (`attach`).
  createModel({ formats });
  const source = bindingOptions.source ?? Symbol('quill');
  const failed = failureReporter(storage, sid, path);
  const started = [];
  let quill = null;
  let text = null;
  let shown = null;
  const { adapter, listeners } = adapterOf(() => shown);

  const attach = (target) => {
    checkEditor(target);
    if (text !== null) throw new ArgumentError('attach(): this binding is attached already');
    quill = target;
    registerPlaceholders(Quill, quill.scroll.registry);
    const model = createModel({ formats, ...registryOf(Quill, quill.scroll) });
    // What Quill could not hold goes to every peer with the editor's next edit: said, never silent.
    const tell = unfitReporter(storage, sid, path, 'quill', onUnfit);
    shown = new QuillDocument(quill, Quill.import('delta'), model, tell);
    // Quill's history records what it hears, a silent change too: undone, a peer's text went with this editor's.
    if (quill.history?.options !== undefined) quill.history.options.userOnly = true;
    for (const name of Object.keys(listeners)) quill.on(name, listeners[name]);
    text = createTextBinding(storage, sid, path, adapter, { ...bindingOptions, source });
    for (const start of started) start();
    return text;
  };

  const indexed = (name, map) => (index) => {
    if (shown === null) throw new ArgumentError(`${name}(): attach() first`);
    return map(index);
  };
  const toField = (index) => shown.toField(index);
  const toQuill = (index) => shown.toQuill(index);
  const editor = () => quill;
  const binding = () => text;
  const scope = { storage, sid, path, failed, started, toField, toQuill, editor, binding };

  return Object.freeze({
    source,
    attach,
    cursors: (presence, cursorOptions) => cursorsOf(scope, presence, cursorOptions),
    commands: (manager, commandOptions) => commandsOf(scope, manager, commandOptions),
    /** The field's index at Quill's index `index`: across the markers, and what the field lacks until an edit sends it. */
    indexOf: indexed('indexOf', toField),
    /** Quill's index at the field's index `index`. */
    posOf: indexed('posOf', toQuill),
    get binding() {
      return text;
    },
    stop: () => {
      text?.stop();
      for (const name of Object.keys(listeners)) quill?.off(name, listeners[name]);
    },
  });
};

module.exports = { DEFAULT_FORMATS, quillToSpans, spansToQuill, createQuill };
