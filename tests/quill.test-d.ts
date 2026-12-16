import { expectError, expectType } from 'tsd';
import Quill from 'quill';
import { createQuill, quillToSpans, spansToQuill, DEFAULT_FORMATS } from '../src/quill/quill.js';
import type { QuillBinding, QuillKeyBinding, QuillOp, QuillEditor, QuillClass } from '../src/quill/quill.js';
import type { Database, TextSpan } from '../src/all/all.js';
import type { DeltaOp, TextBinding } from '../src/editor/editor.js';
import { createUndo } from '../src/undo/undo.js';
import { createPresence } from '../src/presence/presence.js';

declare const storage: Database;
declare const element: HTMLElement;

const qb = createQuill(
  storage,
  'id',
  'notes',
  { Quill },
  {
    onError: (error) => error.message,
    onUnfit: (delta) => expectType<DeltaOp[]>(delta),
    formats: {
      marks: { bold: null, underline: { mark: 'u' } },
      embeds: { mention: { type: 'mention', key: 'id' } },
      lines: ['callout'],
    },
  },
);
expectType<QuillBinding>(qb);
const { undo, redo, bindings } = qb.commands(createUndo(storage, { trackedSources: [qb.source] }));
expectType<boolean>(undo());
expectType<boolean>(redo());
expectType<Record<string, QuillKeyBinding>>(bindings);
const quill = new Quill(element, { modules: { keyboard: { bindings }, cursors: true } });
const cursors = qb.cursors(createPresence(storage), { label: (cursor) => cursor.node, color: () => '#000' });
cursors.stop();
expectType<TextBinding>(qb.attach(quill));
expectType<TextBinding | null>(qb.binding);
expectType<number>(qb.indexOf(4));
expectType<number>(qb.posOf(5));
expectError(qb.posOf('5'));
expectType<TextSpan[]>(quillToSpans(quill.getContents().ops));
expectType<QuillOp[]>(spansToQuill([{ type: 'text', text: 'a', marks: {} }]));
// Quill 2's own editor and class are what the adapter's types describe.
const editor: QuillEditor = quill;
const klass: QuillClass = Quill;
void [editor, klass];
expectType<readonly string[]>(DEFAULT_FORMATS.lines);
expectError(createQuill(storage, 'id', 'notes', {}));
expectError(qb.attach({}));
expectError(createQuill(storage, 'id', 'notes', { Quill }, { formats: { marks: { bold: { name: 'strong' } } } }));
