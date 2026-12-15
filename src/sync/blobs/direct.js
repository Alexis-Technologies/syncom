'use strict';

// A blob's bytes straight to and from where a host's store keeps them (`sync.direct`): the host answers a URL it
// signed, and this node asks that URL with the platform's `fetch` instead of carrying the bytes over the link — an
// upload to a bucket, a download from one. The bytes never pass through the host.
//
// A host's answer is a URL, and a URL is a request this node makes — to wherever the host says, from wherever this
// node stands: a host that answers `https://10.0.0.7:6443/…` or the address of a cloud's metadata has this node
// ask it. What a URL is held to here (`urlOf`), by the owner's decision of 2026-12-13:
//   - `http:` or `https:` and nothing else (`blob:https://named.example/…` has a named origin, and is no request
//     to it); a URL that carries a user or a password is none;
//   - where the application named origins (`origins`), they are the WHOLE list: a URL of any other origin is none;
//   - where it named none, `https:` alone and — under Node.js — to no address written as numbers, no loopback and
//     no name of a private network (`isPublicHost` of direct-body.js; a browser has its own rules for those). A NAME
//     that resolves to such an address is not told apart here: that is the `fetch`'s to guard, where it connects
//     (`sync.direct.fetch`), and the guide says so;
//   - never followed elsewhere (`redirect: 'error'`), never with this origin's cookies (`credentials: 'omit'`);
//   - an upload is a PUT, and of the headers the host says only the store's own (`x-amz-*`) and a type are sent,
//     the type `application/octet-stream` and no other — any other is no upload this node makes;
//   - given up once no byte moved for `timeout` ms — a download by its chunks, an upload by its body's pulls
//     (direct-body.js: a piece at a pull) — or, where the platform sends a body with no word of how far it is (a
//     browser's Blob), once it took longer than `timeout` a mebibyte in all (`within`).
// The caller sees to the rest: a URL is taken only as the answer to this node's own call that asked for one, and
// nothing trusts the bytes — a download is counted and hashed as it is kept, like any other (src/blobs/pipe.js).
// What fails is `ALX_ERR_DIRECT_FAILED` (`reason` `'url'`, `'status'` with `statusCode`, `'stalled'`, `'network'`
// with the `cause`, and the caller's `'mismatch'`: bytes that came and were not the digest's): the caller's to log,
// and to send the bytes over the link instead — after a mismatch as after a failure, so what the host sees next
// does not tell it whether its URL answered.
// Requires direct-body.js and errors.js only.

const { bodyOf, isPublicHost } = require('./direct-body.js');
const { SyncomError, ArgumentError } = require('../../errors.js');

const DEFAULT_TIMEOUT = 30_000;
// A timer takes 2^31 − 1 ms at most.
const MAX_TIMER = 2 ** 31 - 1;
const OK = 200;
const HEADER = /^(?:content-type|x-amz-[a-z0-9-]+)$/;
const BINARY = 'application/octet-stream';
const KEYS = new Set(['get', 'put', 'fetch', 'origins', 'timeout']);

const directFailed = (reason, fields = {}) =>
  new SyncomError(`A direct transfer failed (${reason})`, { code: 'ALX_ERR_DIRECT_FAILED', reason, ...fields });

/** `sync.direct` as the dialer reads it — `{ get, put, fetch, origins, timeout }` — or null where it asks for no URL. */
const dialerDirect = (direct) => {
  if (direct === undefined || direct === null || direct === false) return null;
  const given = direct === true ? {} : direct;
  if (typeof given !== 'object') {
    throw new ArgumentError('sync.direct: true, false or { get, put, fetch, origins, timeout }');
  }
  for (const key of Object.keys(given)) {
    if (!KEYS.has(key)) throw new ArgumentError(`sync.direct: unknown option '${key}'`);
  }
  const { get = true, put = true, fetch: fetcher = globalThis.fetch, origins = [], timeout = DEFAULT_TIMEOUT } = given;
  if (typeof get !== 'boolean' || typeof put !== 'boolean') {
    throw new ArgumentError('sync.direct: get and put are booleans');
  }
  if (typeof fetcher !== 'function') {
    throw new ArgumentError('sync.direct: fetch must be a function — the platform has none');
  }
  if (!(Number.isInteger(timeout) && timeout > 0 && timeout <= MAX_TIMER)) {
    throw new ArgumentError('sync.direct: timeout is a positive integer of milliseconds');
  }
  if (!Array.isArray(origins)) throw new ArgumentError('sync.direct: origins is a list of origins');
  const allowed = new Set();
  for (let i = 0; i < origins.length; i++) {
    let origin = null;
    try {
      ({ origin } = new URL(origins[i]));
    } catch {
      // Told below.
    }
    if (origin === null || origin !== origins[i]) {
      throw new ArgumentError(
        `sync.direct: ${JSON.stringify(origins[i])} is no origin — 'https://host' or 'http://host:port'`,
      );
    }
    allowed.add(origin);
  }
  if (!get && !put) return null;
  return { get, put, fetch: fetcher, origins: allowed, timeout };
};

/**
 * The URL a host answered as one this node asks — or hands on to a reader: of an origin named where any is, else
 * `https:` to a host that is no address and no name of this machine's or its network's own (Node.js), with no user
 * and no password — or `ALX_ERR_DIRECT_FAILED` `url`.
 */
const urlOf = (text, origins) => {
  let url = null;
  try {
    url = new URL(text);
  } catch {
    throw directFailed('url');
  }
  const { protocol } = url;
  const isWeb = protocol === 'https:' || protocol === 'http:';
  const isAllowed = origins.size > 0 ? origins.has(url.origin) : protocol === 'https:' && isPublicHost(url.hostname);
  if (!isWeb || !isAllowed || url.username !== '' || url.password !== '') throw directFailed('url');
  return url;
};

// A request given up once no byte moved for `timeout` ms: `moved()` at every chunk, `over()` at its end.
// `within(span)`: nothing will say that bytes move from here on, so the whole of it has `span` timeouts instead.
// `ending` — a signal of the caller's (the manager that stops) — gives it up with its own reason the moment it
// aborts: a request to a URL goes over no link, so closing the links ended none.
const watched = (timeout, ending = null) => {
  const controller = new AbortController();
  let timer = null;
  let isTimed = false;
  const ended = () => controller.abort(ending.reason);
  if (ending !== null) {
    if (ending.aborted) ended();
    else ending.addEventListener('abort', ended, { once: true });
  }
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(directFailed('stalled')), Math.min(ms, MAX_TIMER));
    timer.unref?.();
  };
  const moved = () => {
    if (!isTimed) arm(timeout);
  };
  const within = (span) => {
    isTimed = true;
    arm(timeout * span);
  };
  const over = () => {
    clearTimeout(timer);
    ending?.removeEventListener('abort', ended);
  };
  moved();
  return { signal: controller.signal, moved, within, over };
};

const NOOP = () => {};

// What a request threw, as this module tells it: its own failure as it is, the reason a watch was given up with (no
// byte moved — or the caller's own, which is no failure of the URL and is thrown as it came), else the network's.
const failureOf = (error, watch) => {
  if (error?.code === 'ALX_ERR_DIRECT_FAILED') return error;
  if (!watch.signal.aborted) return directFailed('network', { cause: error });
  const { reason } = watch.signal;
  return reason?.code === 'ALX_ERR_DIRECT_FAILED' ? reason : (reason ?? directFailed('stalled'));
};

// The platform's fetch asked, its own failure (the network, a redirect, a body that broke) told as this module's.
const asked = async (fetcher, url, init, watch) => {
  try {
    return await fetcher(url, { ...init, redirect: 'error', credentials: 'omit', signal: watch.signal });
  } catch (error) {
    watch.over();
    throw failureOf(error, watch);
  }
};

const END = Object.freeze({ done: true, value: undefined });

// The chunks of a response's body, the request given up where they stop coming. ONE iterator, whoever asks for it,
// and no generator — whose return before its first `next()` would say nothing to the body: left early, or never
// begun, the body is let go of and the timer cleared, once.
const chunksOf = (response, watch) => {
  let iterator = null;
  const taken = () => {
    const reader = response.body.getReader();
    let isOver = false;
    const over = async () => {
      if (isOver) return;
      isOver = true;
      watch.over();
      await reader.cancel().catch(() => {});
    };
    return {
      async next() {
        if (isOver) return END;
        let step = null;
        try {
          step = await reader.read();
        } catch (error) {
          await over();
          throw failureOf(error, watch);
        }
        if (step.done) {
          await over();
          return END;
        }
        watch.moved();
        return { done: false, value: step.value };
      },
      async return() {
        await over();
        return END;
      },
    };
  };
  return {
    [Symbol.asyncIterator]() {
      iterator ??= taken();
      return iterator;
    },
  };
};

/**
 * The blob behind the URL a host answered (`{ url, size }`), as a source of chunks: `{ size, chunks }`. The size
 * is the host's word and the bytes are nobody's: the caller counts and hashes them.
 */
const directGet = async ({ fetch: fetcher, origins, timeout }, answer, ending = null) => {
  const url = urlOf(answer?.url, origins);
  const watch = watched(timeout, ending);
  const response = await asked(fetcher, url, { method: 'GET' }, watch);
  if (response.status !== OK || response.body === null) {
    watch.over();
    await response.body?.cancel().catch(() => {});
    throw directFailed('status', { statusCode: response.status });
  }
  return { size: answer.size, chunks: chunksOf(response, watch) };
};

/**
 * `reading` (`{ size, chunks }`) sent to the URL a host answered (`{ url, method, headers }`). Resolves to true
 * once the store took it, to false where this platform has no body for a blob that size — nothing was sent.
 * `sent(bytes)` is told how far the request is where the platform says (never past the truth: a browser's Blob
 * says nothing until it is answered) — 0 as the request is made, the whole once the store took it.
 */
const directPut = async ({ fetch: fetcher, origins, timeout }, put, reading, sent = NOOP, ending = null) => {
  const url = urlOf(put?.url, origins);
  const said = put.headers === undefined ? {} : put.headers;
  if (put.method !== 'PUT' || said === null || typeof said !== 'object') throw directFailed('url');
  const headers = {};
  for (const name of Object.keys(said)) {
    if (!HEADER.test(name) || typeof said[name] !== 'string') throw directFailed('url');
    // The type is bytes, whatever the host says: a PUT of this node's making is no request with a body of the
    // host's choosing (`application/json` to an address inside this node's network).
    if (name === 'content-type' && said[name] !== BINARY) throw directFailed('url');
    headers[name] = said[name];
  }
  const watch = watched(timeout, ending);
  let made = null;
  try {
    made = await bodyOf(reading, watch.moved, sent);
  } catch (error) {
    watch.over();
    throw error;
  }
  if (made === null) {
    watch.over();
    return false;
  }
  const init = { method: 'PUT', headers: { ...headers, ...made.headers }, body: made.body };
  if (made.duplex !== undefined) init.duplex = made.duplex;
  if (made.span !== undefined) watch.within(made.span);
  // The request is made from here: told, so that whoever shows a transfer has its start before its bytes.
  sent(0);
  const response = await asked(fetcher, url, init, watch);
  watch.over();
  await response.body?.cancel().catch(() => {});
  if (!response.ok) throw directFailed('status', { statusCode: response.status });
  sent(reading.size);
  return true;
};

module.exports = { MAX_TIMER, directFailed, dialerDirect, urlOf, directGet, directPut };
