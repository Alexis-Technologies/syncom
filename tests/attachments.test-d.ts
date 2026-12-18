import { expectError, expectType } from 'tsd';
import { attachments, FIELD } from '../src/attachments/attachments.js';
import type {
  Attachment,
  AttachmentEntry,
  AttachmentProgress,
  AttachmentReading,
  AttachmentLink,
  AttachmentPublicQuery,
  AttachmentSource,
  AttachmentSweep,
  AttachmentStats,
} from '../src/attachments/attachments.js';
import { Readable } from 'node:stream';
import { createDatabase } from '../src/all/all.js';

const db = await createDatabase({ path: 'data', plugins: [attachments({ compression: 'gzip' })] });
const entry = await db.attachments.put('t1', 'notes.txt', new Uint8Array([1, 2]), { type: 'text/plain' });
expectType<AttachmentEntry>(entry);
expectType<string>(entry.digest);
const got = await db.attachments.get('t1', 'notes.txt', { fetch: false });
expectType<Attachment | null>(got);
if (got !== null) expectType<Uint8Array>(got.bytes);
expectType<boolean>(await db.attachments.has('t1', 'notes.txt'));
expectType<Array<AttachmentEntry & { name: string }>>(await db.attachments.list('t1'));
await db.attachments.remove('t1', 'notes.txt');
const swept = await db.attachments.sweep({ dryRun: true, tags: false });
expectType<AttachmentSweep>(swept);
expectType<number>(swept.removed);
expectType<number>(swept.sessions);
expectType<string>(db.attachments.field('notes.txt'));
const counts: AttachmentStats = db.attachments.stats();
expectType<number>(counts.puts);
expectType<number>(counts.pending);
// Bytes that come in pieces: a Blob, a ReadableStream, a Node.js Readable, an iterable of chunks.
const controller = new AbortController();
const sources: AttachmentSource[] = [
  new Blob(['a film']),
  new Blob(['a film']).stream(),
  Readable.from([new Uint8Array(1)]),
  [new Uint8Array(1), new Uint8Array(2)],
  new DataView(new ArrayBuffer(2)),
  'a text',
];
expectType<AttachmentEntry>(
  await db.attachments.put('t1', 'film.mp4', sources[0], {
    type: 'video/mp4',
    signal: controller.signal,
    onProgress: (progress) => {
      expectType<AttachmentProgress>(progress);
      expectType<number | null>(progress.size);
    },
  }),
);
expectError(db.attachments.put('t1', 'n', 42));
expectError(db.attachments.put('t1', 'n', ['a', 'b']));
const reading = await db.attachments.stream('t1', 'film.mp4', { start: 0, end: 1024, signal: controller.signal });
expectType<AttachmentReading | null>(reading);
if (reading !== null) {
  expectType<number>(reading.length);
  expectType<AsyncIterable<Uint8Array>>(reading.bytes);
}
await db.attachments.get('t1', 'notes.txt', { signal: controller.signal });
const link = await db.attachments.url('t1', 'film.mp4', { expires: 300 });
expectType<AttachmentLink | null>(link);
if (link !== null) {
  expectType<string>(link.url);
  expectType<number | null>(link.expires);
  expectType<boolean>(link.public);
}
expectError(db.attachments.url('t1', 'film.mp4', { expires: '300' }));
expectError(db.attachments.url('t1'));
expectType<AttachmentEntry>(await db.attachments.put('t1', 'avatar.png', new Uint8Array(4), { access: 'public' }));
expectError(db.attachments.put('t1', 'avatar.png', new Uint8Array(4), { access: 'private' }));
const marked = await db.attachments.publish('t1', 'avatar.png');
expectType<AttachmentEntry | null>(marked);
expectType<'public' | undefined>(marked?.access);
expectType<AttachmentEntry | null>(await db.attachments.unpublish('t1', 'avatar.png'));
const ruled = await db.attachments.sweep({
  isPublic: (query: AttachmentPublicQuery) => query.name === 'avatar.png' && query.node === null,
});
expectType<number | undefined>(ruled.unpublished);
expectError(db.attachments.sweep({ isPublic: true }));
// The node's rule is the plugin's option; a call may name its own, which is asked in its place.
attachments({
  isPublic: ({ sid, name, entry, data, node }) =>
    entry.access === 'public' && node === null && sid !== name && data !== null,
});
attachments({ compression: 'gzip', isPublic: null });
expectError(attachments({ isPublic: 'all' }));
expectType<AttachmentLink | null>(
  await db.attachments.url('t1', 'avatar.png', {
    expires: 60,
    isPublic: (query: AttachmentPublicQuery) => query.name === 'avatar.png',
  }),
);
expectType<AttachmentEntry | null>(await db.attachments.publish('t1', 'avatar.png', { isPublic: () => true }));
expectError(db.attachments.url('t1', 'avatar.png', { isPublic: true }));
expectError(db.attachments.publish('t1', 'avatar.png', { isPublic: 'marked' }));
const kept = await db.attachments.store('a', new Uint8Array(1), { before: async (digest) => void digest });
expectType<{ entry: AttachmentEntry; field: string; stored: number }>(kept);
expectType<'_attachments'>(FIELD);
expectType<Uint8Array>(await db.sync.fetchBytes('a'.repeat(64)));
expectType<{ size: number; via: string }>(await db.sync.fetchBlob('a'.repeat(64)));
db.sync.unit({ allow: { blob: false } });
