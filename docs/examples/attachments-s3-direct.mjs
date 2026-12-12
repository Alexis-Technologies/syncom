// The S3 page (docs/guide/attachments-s3.md) shows the regions of this file: bytes that go straight between a device
// and the bucket, and a link to an attachment. tests/package/docs-examples.test.js runs it from an empty temporary
// directory: through the real AWS SDK and its presigner against the S3 API the S3_* variables name when S3_BUCKET
// is set (tests/utils/real-s3.js), through the SDK in memory of the repository's tests otherwise — whose presigner
// signs URLs that the same fake answers in place of the platform's fetch.
import assert from 'node:assert/strict';
import { MemoryLink } from '@alexify/syncom/testing';
import { createFakeS3 } from '../../tests/utils/fake-aws-sdk.js';
import { openRealS3, removeUnder } from '../../tests/utils/real-s3.js';

const real = process.env.S3_BUCKET ? await openRealS3() : null;
const fake = real === null ? createFakeS3({ buckets: ['my-app-attachments'] }) : null;
const { sdk, client } = real ?? fake;
const bucket = real?.bucket ?? 'my-app-attachments';
const prefix = real === null ? 'prod/' : `docs-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}/`;
const getSignedUrl = real === null ? fake.presigner : (await import('@aws-sdk/s3-request-presigner')).getSignedUrl;
if (fake !== null) globalThis.fetch = fake.fetch;
// A bucket served over plain http — a local S3 server — is named to the devices; AWS and the fake are https.
const endpoint = real === null ? null : (process.env.S3_ENDPOINT ?? null);
const local = endpoint !== null && endpoint.startsWith('http:') ? [new URL(endpoint).origin] : [];

// #region store
import { createDatabase, memoryEngine } from '@alexify/syncom/all';
import { attachments } from '@alexify/syncom/attachments';
import { blobsEngine } from '@alexify/syncom/blobs';
import { s3Blobs } from '@alexify/syncom/s3';

// `getSignedUrl` is the function of @aws-sdk/s3-request-presigner. With it the store can sign URLs.
const store = s3Blobs({ client, sdk, bucket, prefix, presigner: getSignedUrl });
const server = await createDatabase({
  path: 'server',
  engine: blobsEngine(memoryEngine(), store),
  plugins: [attachments()],
});
// #endregion store

// #region unit
// What the server mounts on its router. `direct: true` lets it answer URLs to the devices that ask.
const unit = server.sync.unit({ access: 'public', direct: true });
// #endregion unit

const connect = () => new MemoryLink(unit);
// #region device
const laptop = await createDatabase({
  path: 'laptop',
  engine: memoryEngine(),
  plugins: [attachments()],
  // `direct: true` asks for URLs. `local` is [] here; it names a bucket that is not served over https.
  sync: { connect, direct: { origins: local } },
});
await laptop.sync.addNode({ url: 'mem://server' });
await laptop.sync.awaitInitialReplication();
// #endregion device

const film = new Uint8Array(1024 * 1024).map((unused, index) => (index * 31) % 251);
const transfers = [];
laptop.sync.on('transfer', (told) => transfers.push(told));
// #region upload
laptop.sync.on('transfer', ({ direction, via, bytes, size }) => {
  if (bytes === size) console.log(direction, via, size); // upload direct 1048576
});

const task = await laptop.insert({ title: 'Edit the trailer' });
await laptop.attachments.put(task, 'trailer.mp4', film, { type: 'video/mp4' });
await laptop.sync.awaitInSync(); // the record went over the connection, the bytes to the bucket

console.log(await server.attachments.has(task, 'trailer.mp4')); // true: the server found them there
// #endregion upload
assert.equal(await server.attachments.has(task, 'trailer.mp4'), true);
assert.deepEqual(
  transfers.filter((told) => told.bytes === told.size).map((told) => [told.direction, told.via, told.size]),
  [['upload', 'direct', film.length]],
);

// #region download
const phone = await createDatabase({
  path: 'phone',
  engine: memoryEngine(),
  plugins: [attachments()],
  sync: { connect, direct: { origins: local } },
});
await phone.sync.addNode({ url: 'mem://server' });
await phone.sync.awaitInitialReplication();

const trailer = await phone.attachments.get(task, 'trailer.mp4'); // fetched from the bucket, checked by its digest
console.log(trailer.bytes.length); // 1048576
// #endregion download
assert.deepEqual([...trailer.bytes.subarray(0, 64)], [...film.subarray(0, 64)]);
assert.equal(trailer.bytes.length, film.length);

// #region link
// On the server, its own store signs: a URL that is good for five minutes.
const link = await server.attachments.url(task, 'trailer.mp4', { expires: 300 });
console.log(link.public, new Date(link.expires)); // false, five minutes from now

// On a device the server signs, for a device that may read the record.
const same = await laptop.attachments.url(task, 'trailer.mp4');
const response = await fetch(same.url); // what a <video src> does
console.log(response.status, response.headers.get('content-type')); // 200 video/mp4
// #endregion link
assert.equal(link.public, false);
assert.ok(Math.abs(link.expires - Date.now() - 300_000) < 10_000);
assert.equal(response.status, 200);
assert.equal(response.headers.get('content-type'), 'video/mp4');
assert.equal((await response.arrayBuffer()).byteLength, film.length);
assert.equal((await fetch(link.url)).status, 200);

// #region unsafe
await server.attachments.put(task, 'notes.html', '<h1>Cut list</h1>', { type: 'text/html' });
const page = await fetch((await server.attachments.url(task, 'notes.html')).url);
console.log(page.headers.get('content-disposition')); // attachment: a browser saves it and does not show it
// #endregion unsafe
assert.equal(page.headers.get('content-disposition'), 'attachment');
assert.equal(await page.text(), '<h1>Cut list</h1>');

// #region none
// A node that dials nobody, over a store that signs nothing: there is no one to sign.
const alone = await createDatabase({ path: 'alone', engine: memoryEngine(), plugins: [attachments()] });
const draft = await alone.insert({ title: 'Draft' });
await alone.attachments.put(draft, 'a.txt', 'hello');
try {
  await alone.attachments.url(draft, 'a.txt');
} catch (error) {
  console.log(error.code); // ALX_ERR_BLOB_URL_UNAVAILABLE
}
// #endregion none
const refusal = await alone.attachments.url(draft, 'a.txt').catch((error) => error);
assert.equal(refusal.code, 'ALX_ERR_BLOB_URL_UNAVAILABLE');
assert.equal(await alone.attachments.url(draft, 'no-such.txt'), null);

await alone.close();
await phone.close();
await laptop.close();
await server.close();
if (real !== null) {
  await removeUnder(real, prefix);
  client.destroy();
}
