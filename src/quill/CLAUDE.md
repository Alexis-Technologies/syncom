# src/quill/CLAUDE.md — The Quill adapter

The document as one text with block markers, Quill's lines carried across them. The rules of the core — the op model, the write paths, own keys, the log — are in [src/CLAUDE.md](../CLAUDE.md); what the adapters share is in [src/editor/CLAUDE.md](../editor/CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/quill/quill.js        the @alexify/syncom/quill subpath — Quill 2 (injected `{ Quill }`, its editor at `attach`) over the editor
                          binding: an edit inside lines op by op, else the difference of two readings; a peer's change the same
                          two ways, silently; the fit, the placeholders, the undo key bindings, quill-cursors' cursors; requires
                          editor/editor.js, quill/model.js and argument-errors.js only
src/quill/model.js        the document model: a Quill document as the ProseMirror adapter's spans and back (a line a textblock, its
                          containers its formats, a code block's lines one), the formats, the layout that carries an index across
                          the markers and translates an edit inside lines; requires argument-errors.js only
```

## Rules

- **One field reads the same in Quill and in ProseMirror.** `quillToSpans` gives what `docToSpans`
  (src/prosemirror/prosemirror.js) gives for the same document of prosemirror-schema-basic and
  prosemirror-schema-list: a marker per container a line opens (a quote, a list, an item — an item is a line's own),
  then its textblock; a run of code lines one `code_block` whose lines are joined by a `\n` of its text. A change to
  the model keeps the two readings equal both ways (QUILL-2) and the keys of a marker's attrs in one order (`level`
  or `language` first, the rest sorted): `diffSpans` compares markers as JSON.
- **The fit carries what Quill shows otherwise, never an answer.** After every change that lands as the difference
  of two readings, the document Quill shows is read back (`settle`) and what it differs from the field by is held in
  the fit (`createFit` of src/editor/editor.js) for the editor's next edit — an empty field's paragraph, a `\n` of a
  paragraph's text, an image in a code block, a container Quill cannot hold. Every index crosses the fit and the
  layout (`indexOf`, `posOf`, the cursors).
- **The fast path is exact or it is not taken.** An op inside one line's content, with a fit empty, translates op by
  op through the layout (`Layout#fromQuill`, `Layout#toQuillDelta`) and moves the lines after it; nothing reads the
  document back. So it takes only what Quill applies as it is: no `\n`, no line format, no block embed, and in a
  code block's line (`isCode`) neither an embed nor a format, which Quill leaves out. A case found where Quill shows a
  fast-path change otherwise goes to the check, never to a repair after it: the field and the editor would part with
  the fit empty. The fuzz of QUILL-3 is what finds them.
- **A placeholder holds what Quill has no blot for.** A marker whose type Quill does not register, or whose value its
  blot would change (an image URL its `sanitize` turns to `//:0`), is `syncom-embed` (inline) or `syncom-block` (a
  leaf) with the marker as its value — the field keeps it whole and the two keep one length.
- **Quill's history records this editor's edits alone.** Quill tells a silent change as `editor-change` and its
  history records it; `attach` sets `history.options.userOnly`, or an undo took a peer's text back. The undo meant is
  the storage's, `commands()` — its key bindings go into the keyboard module's options, ahead of the history's.
- **The types are what the adapter reads of Quill.** quill 2.0's declarations do not compile under `nodenext` with
  library checks on; `quill.d.ts` describes the editor and the class structurally and `tests/quill.test-d.ts` holds
  Quill 2's own to them. `quill` and `quill-cursors` are optional peerDependencies and devDependencies, never
  required.
