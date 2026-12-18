// docs-examples: browser-only (Quill needs a page's DOM; docs/examples/editors.mjs runs the same adapter in Node over jsdom)
// The Editors page (docs/guide/editors.md) shows the regions of this file.
import { createDatabase } from '@alexify/syncom/all';
import { createPresence } from '@alexify/syncom/presence';

const db = await createDatabase({ path: 'notes', schema: { entities: { Task: {} } } });
const { sid } = await db.Task.insert({ title: 'Release notes' });
const presence = createPresence(db);
db.sync.presence(presence);
const element = document.querySelector('#editor');

// #region quill
import Quill from 'quill';
import QuillCursors from 'quill-cursors';
import { createQuill } from '@alexify/syncom/quill';
import { createUndo } from '@alexify/syncom/undo';

Quill.register('modules/cursors', QuillCursors);
const binding = createQuill(db, sid, 'notes', { Quill });
const undo = createUndo(db, { trackedSources: [binding.source], records: [sid] });
const { bindings } = binding.commands(undo); // Mod-z, Mod-Shift-z and Mod-y, ahead of Quill's history

const quill = new Quill(element, {
  theme: 'snow',
  modules: { keyboard: { bindings }, cursors: true },
});
const cursors = binding.cursors(presence); // the room's carets in quill-cursors; this editor's selection published
await binding.attach(quill).ready;
// #endregion quill
cursors.stop();
binding.stop();

// #region formats
const formats = {
  marks: { underline: { mark: 'underline' } }, // the field's mark keeps Quill's name
  embeds: { mention: { type: 'mention', key: 'id' } }, // { insert: { mention: 'ann' } } ↔ a `mention` marker
  lines: ['callout'], // a line format of your own: the paragraph's attrs
};
const withMentions = createQuill(db, sid, 'notes', { Quill }, { formats });
// #endregion formats
withMentions.stop();
await db.close();
