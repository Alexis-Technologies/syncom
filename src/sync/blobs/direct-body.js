'use strict';

// The body of a direct upload (./direct.js), as this platform's `fetch` sends one: a stream of the blob's chunks —
// each asked of the store only when the request took the one before — with the length said, which Node.js's fetch
// sends as it is told (`duplex: 'half'`; probed against a real S3 API, 2026-12-12: a stream body with its
// `content-length` is taken, one without is no signature). A blob is held whole nowhere. The browser's half is
// ./direct-body.browser.js.
//
// The body goes a PIECE at a pull, whatever the store's chunks are. The request pulls once it took what it was
// handed, so a pull is what says bytes moved (`moved()`, the idle timer of direct.js; `sent(bytes)`, the progress):
// handed a chunk whole, a store that reads a blob as one chunk (the files engine) had one pull for the whole
// upload — `timeout` for all of it, then given up as stalled with the bytes moving.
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

// What the request is handed at a pull, at most.
const PIECE = 64 * 1024;

/**
 * `{ body, headers, duplex }` for a PUT of `reading` (`{ size, chunks }`). `moved()` is told at every pull and at
 * every chunk the store gave; `sent(bytes)` how many bytes the request has taken, at every pull.
 */
const bodyOf = async ({ size, chunks }, moved, sent) => {
  const iterator = chunks[Symbol.asyncIterator]();
  // The chunk being handed out, how far into it, and how much was handed in all.
  let chunk = null;
  let at = 0;
  let handed = 0;
  const body = new ReadableStream({
    async pull(controller) {
      try {
        // Asked for more: what was handed before is taken.
        moved();
        sent(handed);
        if (chunk === null || at >= chunk.length) {
          const step = await iterator.next();
          moved();
          if (step.done) return void controller.close();
          chunk = step.value;
          at = 0;
        }
        const end = Math.min(at + PIECE, chunk.length);
        controller.enqueue(at === 0 && end === chunk.length ? chunk : chunk.subarray(at, end));
        handed += end - at;
        at = end;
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

module.exports = { isPublicHost, PIECE, bodyOf };
