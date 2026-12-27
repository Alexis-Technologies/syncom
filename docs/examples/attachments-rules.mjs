// The Attachments page (docs/guide/attachments.md) shows the regions of this file: what a host lets its peers
// attach. tests/package/docs-examples.test.js runs it from an empty temporary directory. The link is the in-process
// one of @alexify/syncom/testing; an app dials over wrpc (docs/guide/replication-websocket.md).
import assert from 'node:assert/strict';
import { memoryEngine, MemoryLink } from '@alexify/syncom/testing';
import { createDatabase } from '@alexify/syncom/all';
import { attachments } from '@alexify/syncom/attachments';

const server = await createDatabase({ engine: memoryEngine(), path: 'server', plugins: [attachments()] });

// #region rule
const ALLOWED = new Set(['image/png', 'image/jpeg']);
const MAX_BYTES = 5 * 1024 * 1024;

// Every attachment entry of a record: one field per name, or the whole `_attachments` field written at once.
const entriesOf = (data) =>
  Object.entries(data ?? {}).flatMap(([field, value]) => {
    if (field === '_attachments') return Object.values(value ?? {});
    return field.startsWith('_attachments/') ? [value] : [];
  });

// A write that would leave the record with an attachment of another type, or a larger one, is refused.
const authorizeWrite = ({ after }) =>
  entriesOf(after).every((entry) => ALLOWED.has(entry?.type) && entry.length <= MAX_BYTES);

const unit = server.sync.unit({ access: 'public', authorizeWrite, limits: { bytesPerBlob: MAX_BYTES } });
// #endregion rule

const phone = await createDatabase({
  engine: memoryEngine(),
  path: 'phone',
  plugins: [attachments()],
  sync: { connect: () => new MemoryLink(unit) },
});
await phone.sync.addNode({ url: 'mem://server' });
await phone.sync.awaitInitialReplication();
const profile = await phone.insert({ name: 'Ada' });
await phone.sync.awaitDocumentPushed(profile);

// #region refused
phone.sync.on('error', (error) => {
  if (error.code === 'ALX_ERR_WRITE_REFUSED') console.log(`${error.sid}: the server did not take the attachment`);
});
await phone.attachments.put(profile, 'avatar.png', new Uint8Array(2048), { type: 'image/png' }); // taken
await phone.attachments.put(profile, 'resume.pdf', new Uint8Array(2048), { type: 'application/pdf' });
// ...a moment later, once the server answered the push:
// <sid>: the server did not take the attachment
// #endregion refused
const refused = await phone.sync.toPromise('error');
assert.equal(refused.code, 'ALX_ERR_WRITE_REFUSED');
assert.equal(refused.sid, profile);
assert.deepEqual(refused.touched, ['_attachments/resume.pdf']);
await phone.sync.awaitInSync();
const deadline = Date.now() + 3000;
while (!(await server.attachments.has(profile, 'avatar.png')) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 10));
}
// The server holds the picture, its bytes too, and nothing of the PDF: neither the name nor the bytes.
assert.deepEqual(
  (await server.attachments.list(profile)).map((entry) => entry.name),
  ['avatar.png'],
);
assert.equal(await server.attachments.has(profile, 'avatar.png'), true);
assert.equal((await server.get(profile))._attachments['resume.pdf'], undefined);
// The phone was set back to what the server holds: the name it could not push is gone there too.
assert.deepEqual(
  (await phone.attachments.list(profile)).map((entry) => entry.name),
  ['avatar.png'],
);
// The whole field written at once names an attachment too: the rule reads the record, not the shape of the op.
const draft = await phone.insert({ name: 'Grace' });
await phone.sync.awaitDocumentPushed(draft);
const again = phone.sync.toPromise('error');
const page = { digest: 'f'.repeat(64), type: 'text/html', length: 12 };
await phone.update(draft, { _attachments: { 'page.html': page } });
const second = await again;
assert.equal(second.code, 'ALX_ERR_WRITE_REFUSED');
assert.equal(second.sid, draft);
await phone.sync.awaitInSync();
assert.equal((await server.get(draft))._attachments, undefined);
await phone.close();
await server.close();
