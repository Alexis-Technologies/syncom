'use strict';

// The body of a direct upload (./direct.js), as this platform's `fetch` sends one: a stream of the blob's chunks —
// each asked of the store only when the request took the one before — with the length said, which Node.js's fetch
// sends as it is told (`duplex: 'half'`; probed against a real S3 API, 2026-12-12: a stream body with its
// `content-length` is taken, one without is no signature). A blob is held whole nowhere. The browser's half is
// ./direct-body.browser.js.
//
// And which hosts this platform's `fetch` is sent to on a peer's word (`isPublicHost`): under Node.js a process
// stands inside a network — a host's answer of `https://10.0.0.7:6443/…`, of a loopback port, of a cloud's metadata
// address is a request made from inside it — so no address written as numbers, no loopback, no name of a private
// network. A browser has its own rules for those (mixed content, private network access): its half takes any.
// No requires.

// The last labels of a name that is this machine's or its network's own.
const PRIVATE = /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|home\.arpa)$/;
const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;

/**
 * Whether `hostname` (a `URL`'s: an IPv6 address in brackets, every way of writing an IPv4 one as four numbers)
 * names a host out on the network: a name with a dot in it that is none of a private network's.
 */
const isPublicHost = (hostname) => {
  const host = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  if (host.startsWith('[') || IPV4.test(host)) return false;
  return host.includes('.') && !PRIVATE.test(host);
};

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

module.exports = { isPublicHost, bodyOf };
