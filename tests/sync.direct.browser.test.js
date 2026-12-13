'use strict';

// Direct transfers over the browser halves (package.json#browser): the body of an upload is a Blob there, which goes
// with no word of how far it is — so a request has a time for the whole of it, by its size, where a stream is given
// up by how long no byte moved.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { prime } = require('./utils/browser-env.js');
// Before everything it loads: direct.js resolves its body to the browser's half.
prime();
const { dialerDirect, directPut } = require('../src/sync/blobs/direct.js');
const body = require('../src/sync/blobs/direct-body.js');
const browserBody = require('../src/sync/blobs/direct-body.browser.js');

const MIB = 1024 * 1024;
const FAILED = { name: 'SyncomError', code: 'ALX_ERR_DIRECT_FAILED' };
const put = { url: 'https://bucket.example/blob', method: 'PUT', headers: {} };
// A fetch that answers `ms` after it was asked, and is given up by the signal like the platform's.
const answering =
  (ms, seen = []) =>
  (url, init) =>
    new Promise((resolve, reject) => {
      seen.push(init.body);
      const timer = setTimeout(() => resolve(new Response(null, { status: 200 })), ms);
      init.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(init.signal.reason);
        },
        { once: true },
      );
    });
const blobOf = (size) => ({ size, chunks: [new Uint8Array(size)] });

describe('a direct transfer (browser)', () => {
  it('should run over the browser’s half of the body', () => {
    assert.strictEqual(body.bodyOf, browserBody.bodyOf);
    assert.strictEqual(body.isPublicHost('10.0.0.7'), true, 'where a page’s fetch may go is the browser’s to rule');
  });

  it('should give a Blob a time by its size — a timeout a mebibyte — where no byte can be seen to move, and tell its progress only once it went', async () => {
    const seen = [];
    // 300 ms on its way: more than the time no byte may stand still (100 ms), and within a 4 MiB body's 400 ms.
    const direct = dialerDirect({ fetch: answering(300, seen), timeout: 100 });
    const told = [];
    assert.strictEqual(await directPut(direct, put, blobOf(4 * MIB), (bytes) => told.push(bytes)), true);
    assert.ok(seen[0] instanceof Blob);
    assert.strictEqual(seen[0].size, 4 * MIB);
    // Laid together first, the Blob told the whole upload done before a byte left: nothing is said until it went.
    assert.deepStrictEqual(told, [4 * MIB]);
    // The same request with a mebibyte to send has a mebibyte's time: given up.
    const late = [];
    await assert.rejects(
      directPut(direct, put, blobOf(MIB), (bytes) => late.push(bytes)),
      { ...FAILED, reason: 'stalled' },
    );
    assert.deepStrictEqual(late, []);
    // And a blob past what a page holds at once has no direct body at all: nothing is asked.
    seen.length = 0;
    let isRead = false;
    const large = {
      size: browserBody.MAX_BODY + 1,
      chunks: (async function* never() {
        isRead = true;
        yield new Uint8Array(1);
      })(),
    };
    assert.strictEqual(await directPut(direct, put, large), false);
    assert.deepStrictEqual([seen.length, isRead], [0, false]);
  });
});
