'use strict';

// The body of a direct upload (./direct.js), as this platform's `fetch` sends one: a stream of the blob's chunks —
// each asked of the store only when the request took the one before — with the length said, which Node.js's fetch
// sends as it is told (`duplex: 'half'`; probed against a real S3 API, 2026-12-12: a stream body with its
// `content-length` is taken, one without is no signature). A blob is held whole nowhere. The browser's half is
// ./direct-body.browser.js. No requires.

/** `{ body, headers, duplex }` for a PUT of `reading` (`{ size, chunks }`); `moved()` is told at every chunk. */
const bodyOf = async ({ size, chunks }, moved) => {
  const iterator = chunks[Symbol.asyncIterator]();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const step = await iterator.next();
        moved();
        if (step.done) controller.close();
        else controller.enqueue(step.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.();
    },
  });
  return { body, headers: { 'content-length': String(size) }, duplex: 'half' };
};

module.exports = { bodyOf };
