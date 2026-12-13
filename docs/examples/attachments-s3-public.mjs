// The S3 page (docs/guide/attachments-s3.md) shows the regions of this file: attachments a reader fetches with no
// signature. tests/package/docs-examples.test.js runs it from an empty temporary directory: through the real AWS SDK
// against the S3 API the S3_* variables name when S3_BUCKET is set (tests/utils/real-s3.js), through the SDK in
// memory of the repository's tests otherwise — whose `fetch` answers what a bucket's policy opens.
import assert from 'node:assert/strict';
import { MemoryLink } from '@alexify/syncom/testing';
import { createFakeS3 } from '../../tests/utils/fake-aws-sdk.js';
import { openRealS3, mayOpen, openedTo, removeUnder } from '../../tests/utils/real-s3.js';

const real = process.env.S3_BUCKET ? await openRealS3() : null;
const fake = real === null ? createFakeS3({ buckets: ['my-app-attachments'] }) : null;
const { sdk, client } = real ?? fake;
const bucket = real?.bucket ?? 'my-app-attachments';
const prefix = real === null ? 'prod/' : `docs-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}/`;
const getSignedUrl = real === null ? fake.presigner : (await import('@aws-sdk/s3-request-presigner')).getSignedUrl;
const endpoint = real === null ? null : (process.env.S3_ENDPOINT ?? null);
// Where a copy is read: the fake's own address of the bucket, a test server's, or AWS's.
let publicUrl = `https://${bucket}.s3.amazonaws.com`;
if (fake !== null) publicUrl = `https://${bucket}.s3.fake`;
if (endpoint !== null) publicUrl = `${endpoint}/${bucket}`;
// The policy of the page: anyone may read what lies under public/, and nothing else. A policy REPLACES the one a
// bucket had, so against a real service the example sets one only where the bucket is a test's to rule (a server
// of this machine's own, or S3_TEST_POLICY=1: tests/utils/real-s3.js) and puts back what was there; otherwise it
// sets none — a bucket is its operator's — and asks for no copy without a signature.
const isRuled = endpoint !== null && mayOpen();
const isOpen = fake !== null || isRuled;
let restorePolicy = async () => {};
if (fake !== null) {
  fake.allowPublic(bucket, `${prefix}public/`);
  globalThis.fetch = fake.fetch;
} else if (isRuled) {
  restorePolicy = await openedTo(real);
}
const local = endpoint !== null && endpoint.startsWith('http:') ? [new URL(endpoint).origin] : [];
const avatar = new Uint8Array(2048).map((unused, index) => (index * 13) % 251);
const scan = new Uint8Array(4096).map((unused, index) => (index * 7) % 251);

// #region store
import { createDatabase, memoryEngine } from '@alexify/syncom/all';
import { attachments } from '@alexify/syncom/attachments';
import { blobsEngine } from '@alexify/syncom/blobs';
import { s3Blobs } from '@alexify/syncom/s3';

const store = s3Blobs({
  client,
  sdk,
  bucket,
  prefix,
  presigner: getSignedUrl, // for the attachments that stay private
  publicUrl, // where the published copies are read: 'https://cdn.example.com'
  publicAccess: 'marked', // only what is marked public; 'all' is the default
});
const server = await createDatabase({
  path: 'server',
  engine: blobsEngine(memoryEngine(), store),
  plugins: [attachments()],
});
// #endregion store

// #region mark
const user = await server.insert({ name: 'Ada' });
await server.attachments.put(user, 'avatar.png', avatar, { type: 'image/png', access: 'public' });
await server.attachments.put(user, 'passport.pdf', scan, { type: 'application/pdf' });

const open = await server.attachments.url(user, 'avatar.png');
console.log(open.public, open.expires); // true null: a URL that does not end

const closed = await server.attachments.url(user, 'passport.pdf');
console.log(closed.public, closed.expires > Date.now()); // false true: signed, for a minute
// #endregion mark
assert.deepEqual([open.public, open.expires], [true, null]);
assert.equal(open.url.startsWith(`${publicUrl}/${prefix}public/`), true);
assert.deepEqual([closed.public, closed.expires > Date.now()], [false, true]);
if (isOpen) {
  // #region read
  const response = await fetch(open.url); // no signature: what an <img src> does
  console.log(response.status, response.headers.get('content-type'), response.headers.get('cache-control'));
  // 200 image/png public, max-age=31536000, immutable
  // #endregion read
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal((await response.arrayBuffer()).byteLength, avatar.length);
}

// #region toggle
await server.attachments.publish(user, 'passport.pdf'); // a mistake
const leaked = await server.attachments.url(user, 'passport.pdf');

await server.attachments.unpublish(user, 'passport.pdf'); // the mark is gone, the copy is not
const swept = await server.attachments.sweep();
console.log(swept.unpublished); // 1: now the copy is gone too
// #endregion toggle
assert.equal(leaked.public, true);
assert.equal(swept.unpublished, 1);
assert.equal((await server.attachments.url(user, 'passport.pdf')).public, false);
if (isOpen) {
  assert.notEqual((await fetch(leaked.url)).status, 200);
  assert.equal((await fetch(open.url)).status, 200);
}

// #region rule
// The server decides, for itself and for every device: an avatar is public, and nothing else, whatever is marked.
const isPublic = ({ name }) => name === 'avatar.png';
const hub = await createDatabase({
  path: 'hub',
  engine: blobsEngine(memoryEngine(), store),
  plugins: [attachments({ isPublic })],
});
const unit = hub.sync.unit({ access: 'public', direct: true });
// #endregion rule

const laptop = await createDatabase({
  path: 'laptop',
  engine: memoryEngine(),
  plugins: [attachments()],
  sync: { connect: () => new MemoryLink(unit), direct: { origins: local } },
});
await laptop.sync.addNode({ url: 'mem://server' });
await laptop.sync.awaitInitialReplication();
// #region device
const me = await laptop.insert({ name: 'Grace' });
await laptop.attachments.put(me, 'avatar.png', avatar, { type: 'image/png' }); // not marked
await laptop.attachments.put(me, 'notes.txt', 'private', { type: 'text/plain', access: 'public' });
await laptop.sync.awaitInSync();

console.log((await laptop.attachments.url(me, 'avatar.png')).public); // true: the server's rule says so
console.log((await laptop.attachments.url(me, 'notes.txt')).public); // false: and it says no here
// #endregion device
assert.equal((await laptop.attachments.url(me, 'avatar.png')).public, true);
assert.equal((await laptop.attachments.url(me, 'notes.txt')).public, false);
// #region own
console.log((await hub.attachments.url(me, 'notes.txt')).public); // false: the server's own link, by the same rule

// One call may decide for itself.
const once = await hub.attachments.url(me, 'notes.txt', { isPublic: () => true });
console.log(once.public); // true
// #endregion own
assert.equal((await hub.attachments.url(me, 'notes.txt')).public, false);
assert.equal(once.public, true);
// #region sweep
// A sweep goes by the node's rule too: it takes back the copy that one call laid, and keeps the avatar's.
const tidy = await hub.attachments.sweep();
console.log(tidy.unpublished); // 1
// #endregion sweep
assert.equal(tidy.unpublished, 1);
if (isOpen) assert.equal((await fetch((await laptop.attachments.url(me, 'avatar.png')).url)).status, 200);

await laptop.close();
await hub.close();
await server.close();
if (real !== null) {
  await restorePolicy();
  await removeUnder(real, prefix);
  client.destroy();
}
