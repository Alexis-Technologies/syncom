'use strict';

// A blob's bytes straight to and from where a host's store keeps them (`sync.direct`): the host answers a URL it
// signed, and this node asks that URL with the platform's `fetch` instead of carrying the bytes over the link — an
// upload to a bucket, a download from one. The bytes never pass through the host.
//
// A host's answer is a URL, and a URL is a request this node makes. What it is held to here:
//   - `https:` alone, or an origin the application named (`origins`: a bucket's endpoint in development); a URL
//     that carries a user or a password is none;
//   - never followed elsewhere (`redirect: 'error'`), never with this origin's cookies (`credentials: 'omit'`);
//   - an upload is a PUT, and of the headers the host says only a type and the store's own (`x-amz-*`) are sent —
//     any other is no upload this node makes;
//   - given up once no byte moved for `timeout` ms.
// The caller sees to the rest: a URL is taken only as the answer to this node's own call that asked for one, and
// nothing trusts the bytes — a download is counted and hashed as it is kept, like any other (src/blobs/pipe.js).
// What fails is `ALX_ERR_DIRECT_FAILED` (`reason` `'url'`, `'status'` with `statusCode`, `'stalled'`, `'network'`
// with the `cause`): the caller's to log, and to send the bytes over the link instead.
// Requires direct-body.js and errors.js only.

const { bodyOf } = require('./direct-body.js');
const { SyncomError, ArgumentError } = require('../../errors.js');

const DEFAULT_TIMEOUT = 30_000;
// A timer takes 2^31 − 1 ms at most.
const MAX_TIMER = 2 ** 31 - 1;
const OK = 200;
const HEADER = /^(?:content-type|x-amz-[a-z0-9-]+)$/;
const KEYS = new Set(['get', 'put', 'fetch', 'origins', 'timeout']);

const failed = (reason, fields = {}) =>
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
 * The URL a host answered as one this node asks — or hands on to a reader: `https:` or of an origin named, with no
 * user and no password — or `ALX_ERR_DIRECT_FAILED` `url`.
 */
const urlOf = (text, origins) => {
  let url = null;
  try {
    url = new URL(text);
  } catch {
    throw failed('url');
  }
  const isAllowed = url.protocol === 'https:' || origins.has(url.origin);
  if (!isAllowed || url.username !== '' || url.password !== '') throw failed('url');
  return url;
};

// A request given up once no byte moved for `timeout` ms: `moved()` at every chunk, `over()` at its end.
const watched = (timeout) => {
  const controller = new AbortController();
  let timer = null;
  const moved = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(failed('stalled')), timeout);
    timer.unref?.();
  };
  moved();
  return { signal: controller.signal, moved, over: () => clearTimeout(timer) };
};

// The platform's fetch asked, its own failure (the network, a redirect, a body that broke) told as this module's.
const asked = async (fetcher, url, init, watch) => {
  try {
    return await fetcher(url, { ...init, redirect: 'error', credentials: 'omit', signal: watch.signal });
  } catch (error) {
    watch.over();
    throw error?.code === 'ALX_ERR_DIRECT_FAILED'
      ? error
      : failed(watch.signal.aborted ? 'stalled' : 'network', { cause: error });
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
          throw error?.code === 'ALX_ERR_DIRECT_FAILED'
            ? error
            : failed(watch.signal.aborted ? 'stalled' : 'network', { cause: error });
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
const directGet = async ({ fetch: fetcher, origins, timeout }, answer) => {
  const url = urlOf(answer?.url, origins);
  const watch = watched(timeout);
  const response = await asked(fetcher, url, { method: 'GET' }, watch);
  if (response.status !== OK || response.body === null) {
    watch.over();
    await response.body?.cancel().catch(() => {});
    throw failed('status', { statusCode: response.status });
  }
  return { size: answer.size, chunks: chunksOf(response, watch) };
};

/**
 * `reading` (`{ size, chunks }`) sent to the URL a host answered (`{ url, method, headers }`). Resolves to true
 * once the store took it, to false where this platform has no body for a blob that size — nothing was sent.
 */
const directPut = async ({ fetch: fetcher, origins, timeout }, put, reading) => {
  const url = urlOf(put?.url, origins);
  const said = put.headers === undefined ? {} : put.headers;
  if (put.method !== 'PUT' || said === null || typeof said !== 'object') throw failed('url');
  const headers = {};
  for (const name of Object.keys(said)) {
    if (!HEADER.test(name) || typeof said[name] !== 'string') throw failed('url');
    headers[name] = said[name];
  }
  const watch = watched(timeout);
  let made = null;
  try {
    made = await bodyOf(reading, watch.moved);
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
  const response = await asked(fetcher, url, init, watch);
  watch.over();
  await response.body?.cancel().catch(() => {});
  if (!response.ok) throw failed('status', { statusCode: response.status });
  return true;
};

module.exports = { dialerDirect, urlOf, directGet, directPut };
