// The `@alexify/syncom/quill` subpath: a Quill 2 editor bound to a text field through the editor binding, the
// document as one text with a block marker per block-level node — ProseMirror's adapter's form. Quill is injected —
// the caller's own `quill` class and editor, and the presence cursors' module (quill-cursors) registered by the
// caller. Its types are what the adapter reads of it, not Quill's own: quill 2.0's declarations do not compile under
// `nodenext` with library checks on (its `Delta` is a namespace there), and a consumer of this subpath would inherit
// that. A Quill 2 editor and class are assignable to them (tests/quill.test-d.ts).

import type { Database, TextMethods, TextSpan } from '../../index.js';
import type { DeltaOp, TextBinding, TextBindingOptions, PresenceCursor } from '../editor/editor.js';
import type { Presence } from '../presence/presence.js';
import type { UndoManager } from '../undo/undo.js';

/** An op of a Quill delta. */
export interface QuillOp {
  insert?: string | Record<string, unknown>;
  retain?: number | Record<string, unknown>;
  delete?: number;
  attributes?: Record<string, unknown>;
}

/** A Quill delta: what `getContents()` hands back. */
export interface QuillDelta {
  readonly ops: QuillOp[];
  diff(other: QuillDelta): QuillDelta;
}

/** The Quill editor the adapter drives: what of Quill 2's API it reads. */
export interface QuillEditor {
  getContents(): QuillDelta;
  getLength(): number;
  setContents(delta: QuillDelta | QuillOp[], source?: string): unknown;
  updateContents(delta: QuillDelta | QuillOp[], source?: string): unknown;
  on(name: string, handler: (...args: any[]) => void): unknown;
  off(name: string, handler: (...args: any[]) => void): unknown;
  getModule(name: string): unknown;
  getSelection(): { index: number; length: number } | null;
  setSelection(index: number, length: number, source?: string): unknown;
  /** The document's root blot: its registry says what this editor shows, and takes the placeholders of the rest. */
  readonly scroll: {
    query(name: string): unknown;
    batchEnd(): unknown;
    readonly registry: { register(...definitions: any[]): unknown };
  };
  /** Quill's history module: the adapter makes it record this editor's own edits alone (`options.userOnly`). */
  readonly history?: unknown;
}

/** The quill module's editor class: what the placeholders are made of. */
export interface QuillClass {
  import(name: string): unknown;
  register(...args: any[]): unknown;
}

/** The quill module the adapter works with: its editor class. */
export interface QuillModules {
  Quill: QuillClass;
}

/** An inline format the field names otherwise: the mark's name, its attribute where the format's value is one. */
export interface QuillMarkFormat {
  mark: string;
  key?: string;
  attrs?: Record<string, unknown>;
}

/** An embed of Quill: the marker's type, the embed's value as its attribute `key`, the op's attributes it takes. */
export interface QuillEmbedFormat {
  type: string;
  key?: string;
  attrs?: Record<string, unknown>;
  /** A block embed, where no Quill registers the name. */
  block?: boolean;
}

/**
 * What the document maps beyond `DEFAULT_FORMATS`. A null takes a default out: a mark then keeps Quill's name, and an
 * embed is shown as a placeholder whatever a peer's marker says. To allow an editor some formats alone, give Quill its
 * own `formats` option: what its registry lacks is a placeholder too.
 */
export interface QuillFormats {
  /** Quill's line formats of your own: a `\n`'s attributes, kept as the textblock's attrs. */
  lines?: readonly string[];
  marks?: Record<string, QuillMarkFormat | null>;
  embeds?: Record<string, QuillEmbedFormat | null>;
}

export interface QuillOptions extends TextBindingOptions {
  formats?: QuillFormats;
  /**
   * The field holds structure Quill cannot (a table's cells, a list past its levels, a break in a paragraph's text):
   * Quill shows it otherwise, and the next edit sends that to every peer — the delta from the field to the document.
   * A warn (`editor.unfit`, once) without one. A mark or an attr Quill has no format for stays in the field, and what
   * the document only adds (an empty one's paragraph) is not told.
   */
  onUnfit?: (delta: DeltaOp[]) => void;
}

/** A key binding of Quill's keyboard module, as `modules.keyboard.bindings` takes it. */
export interface QuillKeyBinding {
  key: string;
  shortKey?: boolean;
  shiftKey?: boolean;
  handler: () => boolean;
}

export interface QuillCursorOptions {
  /** The key of the presence state the selection travels under; `cursor` by default. */
  field?: string;
  /** A cursor's name in its flag; the state's `name`, else its node, by default. */
  label?: (cursor: PresenceCursor) => string;
  /** A cursor's colour; the state's `color`, else one picked by its node, by default. */
  color?: (cursor: PresenceCursor) => string;
  /** A failure to show the cursors or publish the selection; a warn (`editor.cursors`) without one. */
  onError?: (error: Error) => void;
}

export interface QuillBinding {
  /** The source the binding's transactions carry — what an undo manager tracks. */
  readonly source: unknown;
  /** The text binding, once attached. */
  readonly binding: TextBinding | null;
  /** Starts the binding over a Quill editor; once. */
  attach(quill: QuillEditor): TextBinding;
  /**
   * A presence room's cursors in the editor's cursors module (quill-cursors, registered as `modules/cursors` and
   * enabled), and this editor's selection published to the room.
   */
  cursors(presence: Presence, options?: QuillCursorOptions): { stop(): void };
  /**
   * Undo and redo over an undo manager of the storage's (`createUndo({ trackedSources: [binding.source] })`), and
   * the key bindings for `modules.keyboard.bindings`, which run ahead of Quill's history.
   */
  commands(
    manager: UndoManager,
    options?: { onError?: (error: Error) => void },
  ): { undo(): boolean; redo(): boolean; bindings: Record<string, QuillKeyBinding> };
  /**
   * The field's index at Quill's index `index`, across the block markers and what the field lacks of the document
   * until the editor's next edit sends it; after `attach()`.
   */
  indexOf(index: number): number;
  /** Quill's index at the field's index `index`; after `attach()`. */
  posOf(index: number): number;
  stop(): void;
}

/** The formats the document maps by default: ProseMirror's schema-basic and schema-list names. */
export declare const DEFAULT_FORMATS: {
  readonly lines: readonly string[];
  readonly marks: Readonly<Record<string, QuillMarkFormat>>;
  readonly embeds: Readonly<Record<string, QuillEmbedFormat>>;
};

/** Binds a Quill editor to text field `path` of record `sid`. */
export declare function createQuill(
  storage: Database & TextMethods,
  sid: string,
  path: string,
  modules: QuillModules,
  options?: QuillOptions,
): QuillBinding;

/** A Quill document (a delta of inserts) as the field's typed spans: a marker per block-level node, then its content. */
export declare function quillToSpans(ops: readonly QuillOp[], options?: { formats?: QuillFormats }): TextSpan[];

/** Typed spans as a Quill document: a textblock a line, its containers its formats, what Quill cannot show a placeholder. */
export declare function spansToQuill(spans: readonly TextSpan[], options?: { formats?: QuillFormats }): QuillOp[];
