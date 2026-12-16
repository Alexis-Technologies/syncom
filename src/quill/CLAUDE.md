# src/quill/CLAUDE.md — The Quill adapter

The document as one text with block markers, Quill's lines carried across them. The rules of the core — the op model, the write paths, own keys, the log — are in [src/CLAUDE.md](../CLAUDE.md); what the adapters share is in [src/editor/CLAUDE.md](../editor/CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/quill/quill.js        the @alexify/syncom/quill subpath — Quill 2 (injected `{ Quill }`, its editor at `attach`) over the editor
                          binding: what hears the editor, the undo key bindings, quill-cursors' cursors; requires editor/editor.js,
                          quill/document.js, quill/formats.js, quill/model.js, quill/registry.js and argument-errors.js only
src/quill/document.js     QuillDocument — the document one editor shows as the binding's field: an edit inside lines op by op, else the
                          difference of two readings; a peer's change the same two ways, silently; the fit, what waits for an IME, the
                          indices across them; requires editor/editor.js, quill/formats.js, quill/model.js and quill/layout.js only
src/quill/model.js        a Quill document as the ProseMirror adapter's spans and back (a line a textblock, its containers its formats, a
                          code block's lines one), and the field as a Quill shows it at its best (`shownOf`); requires quill/formats.js
                          and argument-errors.js only
src/quill/formats.js      the model of a set of formats: marks, embeds and their markers, over what a registry says; the placeholders'
                          names; requires argument-errors.js only
src/quill/layout.js       Layout — an index carried across the markers, an edit inside lines translated; requires quill/formats.js only
src/quill/registry.js     one editor's registry asked: what an embed's name is, whether a value is shown, what a name formats; the
                          placeholder blots put in it; requires quill/formats.js only
```

## Rules

- **One field reads the same in Quill and in ProseMirror.** `quillToSpans` gives what `docToSpans`
  (src/prosemirror/prosemirror.js) gives for the same document of prosemirror-schema-basic and
  prosemirror-schema-list: a marker per container a line opens (a quote, a list, an item — an item is a line's own),
  then its textblock; a run of code lines one `code_block` whose lines are joined by a `\n` of its text. A change to
  the model keeps the two readings equal both ways (QUILL-2) and the keys of a marker's attrs in one order (`level`
  or `language` first, the rest sorted): `diffSpans` compares markers as JSON.
- **The fit carries what Quill shows otherwise, never an answer.** After every change that lands as the difference
  of two readings, the document Quill shows is read back (`#settle`) and what it differs from the field by is held in
  the fit (`createFit` of src/editor/editor.js) for the editor's next edit — an empty field's paragraph, a `\n` of a
  paragraph's text, an image in a code block, a container Quill cannot hold — and told (`unfitReporter`). Every index
  crosses the fit, the layout and what waits (`toField`, `toQuill`).
- **What is the field's alone is computed, never read off a difference.** `shownOf` is the field as this Quill would
  show it at its best — without the marks and attrs it has no format for, each value in the form it shows it — and the
  fit is what the document differs from THAT by, so no edit ever says the rest. What Quill has a format for and left
  out is a difference, held and sent: a rule that took any attr of one node for the field's alone hid a heading's
  indent from two editors that followed the field while one opened on it showed it. `droppedBy` is the one exception,
  for an embed's blot, whose attributes no registry names, and it takes a drop alone, never another value.
- **A line is one block of Quill's.** A heading, a code block, a quote and a list are blots a line is one of: asked for
  two (a ProseMirror heading in a list), Quill makes the one it comes to last, another by the path a change took.
  `formatsOf` asks for one, and for no value the registry does not take (`lineShown`, `styleShown`): a document handed
  to Quill reads back as it was handed, or the rest is Quill's limit.
- **The editor's own registry says what it shows, and is asked first.** A Quill made with `formats` has a registry of
  its own; `Quill.imports` is not it. An embed whose blot throws (no KaTeX), sanitizes or has no value is a
  placeholder; a mark named like a blot or a line's format never reaches Quill. A throw in the midst of `updateContents`
  leaves Quill's batch open and deaf to the DOM (`#write` closes it), and five stop the binding for every client of the
  field: a new way for a peer's value to reach a blot goes through `shows` or `takes`.
- **The fast path is exact or it is not taken.** An op inside one line's content, with a fit empty, translates op by
  op through the layout (`Layout#fromQuill`, `Layout#toQuillDelta`) and moves the lines after it; nothing reads the
  document back. So it takes only what Quill applies as it is: no `\n` or `\r`, no line format, no embed of a peer's, and
  in a code block's line (`isCode`) no format. A case found where Quill shows a fast-path change otherwise goes to the
  check, never to a repair after it: the field and the editor would part with the fit empty.
- **An IME has the DOM while it composes.** Quill batches its mutations and flushes them inside the next
  `updateContents`, the change and the composed text told as one edit of the user's. Nothing is written into Quill
  between `composition-start` and `composition-end`: it waits (`#held`), the composed edit transformed over it.
- **A fuzz whose peer is no Quill finds what the others cannot.** Two Quills write what Quill writes; the last test of
  tests/quill.test.js has a third node write marks, embeds and blocks no Quill makes. `QUILL_FUZZ=<seeds>` runs more of
  it: run a thousand after touching this folder — a fault one seed in four thousand shows was found that way.
- **A placeholder holds what Quill has no blot for** (`syncom-embed` inline, `syncom-block` a leaf), the marker its value:
  the field keeps it whole and the two keep one length.
- **Quill's history records this editor's edits alone.** Quill tells a silent change as `editor-change` and its
  history records it; `attach` sets `history.options.userOnly`, or an undo took a peer's text back. The undo meant is
  the storage's, `commands()` — its key bindings go into the keyboard module's options, ahead of the history's.
- **The types are what the adapter reads of Quill.** quill 2.0's declarations do not compile under `nodenext` with
  library checks on; `quill.d.ts` describes the editor and the class structurally and `tests/quill.test-d.ts` holds
  Quill 2's own to them. `quill` and `quill-cursors` are optional peerDependencies and devDependencies, never
  required.
