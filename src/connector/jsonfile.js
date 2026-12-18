'use strict';

// One JSON file as a backend — what the Google Drive and OneDrive adapters
// share. The file holds `{ seq, docs: { [sid]: { n, data } | { n, deleted } } }`:
// `n` the position of a document's newest write, `seq` the newest of them. A
// pull reads the file (its ETag probed first where the store can: unchanged,
// nothing is downloaded) and answers the documents with `n` after the
// checkpoint, in that order, `batchSize` at a time. A push is a
// read-modify-write under the file's ETag: every row's document as the file
// holds it compared with what the row assumed — written where the same
// (`n = ++seq`), a conflict where not — and the file saved whole with
// `If-Match`; a 412 (another device wrote first) or a 409 (another device
// made the file first) reads the file again and tries once more, `RETRIES`
// times in all — a write is never unconditional, so two devices' first
// pushes into an empty drive end in one file. The stream, where `poll` is
// set, probes the ETag every `poll` ms and says `RESYNC` when it moved. The
// store is the backend's door: `load()` → `{ etag, text }` or null for no
// file (an empty text is an empty collection), `save(text, etag)` → `{ etag }`
// (an error with `statusCode` 412 or 409 is the conflict; `etag` null means no
// file is known — the store must make it conditionally), `probe()` → the
// ETag or null. `requester` is the fetch the two
// drives share: the common headers on every request, an error with the status
// for every answer that is not ok. Requires same.js and argument-errors.js only.

const { isSame } = require('./same.js');
const { ArgumentError } = require('../argument-errors.js');

const RETRIES = 3;

const empty = () => ({ seq: 0, docs: {} });

// The file's text read into its shape — or refused: a file this is not is never overwritten.
const parse = (text) => {
  let file = null;
  try {
    file = JSON.parse(text);
  } catch (error) {
    throw new Error('jsonFile: the file is not JSON', { cause: error });
  }
  if (
    file === null ||
    typeof file !== 'object' ||
    typeof file.seq !== 'number' ||
    file.docs === null ||
    typeof file.docs !== 'object' ||
    Array.isArray(file.docs)
  ) {
    throw new Error('jsonFile: the file is not a collection file ({ seq, docs })');
  }
  return file;
};

/** `{ pull, push }` for `replicate()` over one file held by `store`; `poll` ms between probes for the stream (0: none). */
const jsonFile = (store, { poll = 0 } = {}) => {
  if (
    store === null ||
    typeof store !== 'object' ||
    typeof store.load !== 'function' ||
    typeof store.save !== 'function'
  ) {
    throw new ArgumentError('jsonFile(): store must have load() and save()');
  }
  if (!Number.isFinite(poll) || poll < 0) throw new ArgumentError('jsonFile(): poll must be a non-negative number');
  const canProbe = typeof store.probe === 'function';
  let etag = null;
  let file = empty();
  let isLoaded = false;

  // The file as the store holds it now — not downloaded again where the ETag says it did not move.
  const refresh = async (force = false) => {
    if (isLoaded && !force && canProbe && (await store.probe()) === etag) return;
    const got = await store.load();
    if (got === null) {
      etag = null;
      file = empty();
    } else {
      // A file just made and never written (a drive's create answers an empty one) is an empty collection.
      file = got.text === '' ? empty() : parse(got.text);
      etag = got.etag ?? null;
    }
    isLoaded = true;
  };

  return {
    pull: {
      async handler(checkpoint, batchSize) {
        await refresh();
        const since = typeof checkpoint === 'number' ? checkpoint : 0;
        const rows = [];
        for (const sid of Object.keys(file.docs)) {
          const doc = file.docs[sid];
          if (typeof doc?.n === 'number' && doc.n > since) rows.push([doc.n, sid, doc]);
        }
        rows.sort((a, b) => a[0] - b[0]);
        const documents = [];
        let last = since;
        for (let i = 0; i < rows.length && i < batchSize; i++) {
          const row = rows[i];
          const position = row[0];
          const sid = row[1];
          const doc = row[2];
          documents.push(doc.deleted === true ? { sid, deleted: true } : { sid, data: doc.data });
          last = position;
        }
        return { documents, checkpoint: last };
      },
      ...(poll > 0 && canProbe
        ? {
            // A probe a timer asks (one at a time, the process not held open for it); a failure the next probe tells,
            // but a status that will not change (401, 403, 404) ends the stream: `END`, the connector's backoff after.
            stream(emit) {
              let isBusy = false;
              const probe = async () => {
                try {
                  if ((await store.probe()) !== etag) emit('RESYNC');
                } catch (error) {
                  const status = error?.statusCode;
                  const isFinal =
                    Number.isInteger(status) && status >= 400 && status < 500 && status !== 408 && status !== 429;
                  if (isFinal) {
                    clearInterval(timer);
                    emit('END');
                  }
                }
                isBusy = false;
              };
              const timer = setInterval(() => {
                if (isBusy) return;
                isBusy = true;
                void probe();
              }, poll);
              timer.unref?.();
              return () => clearInterval(timer);
            },
          }
        : {}),
    },
    push: {
      async handler(rows) {
        if (!isLoaded) await refresh();
        for (let attempt = 0; ; attempt++) {
          const conflicts = [];
          const next = { seq: file.seq, docs: { ...file.docs } };
          let hasChanged = false;
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const doc = file.docs[row.sid];
            const current = doc === undefined || doc.deleted === true ? null : doc.data;
            // A probe is the document as the file holds it; a row that assumed another state the same, a conflict.
            if (row.assumed === undefined || !isSame(current, row.assumed)) {
              conflicts.push(current === null ? { sid: row.sid, deleted: true } : { sid: row.sid, data: current });
              continue;
            }
            next.docs[row.sid] = row.deleted ? { n: ++next.seq, deleted: true } : { n: ++next.seq, data: row.data };
            hasChanged = true;
          }
          if (!hasChanged) return conflicts;
          try {
            const saved = await store.save(JSON.stringify(next), etag);
            etag = saved?.etag ?? null;
            file = next;
            return conflicts;
          } catch (error) {
            // Another device wrote first (412), or made the file first (409): its file read, the rows judged again.
            if ((error?.statusCode !== 412 && error?.statusCode !== 409) || attempt >= RETRIES) throw error;
            await refresh(true);
          }
        }
      },
    },
    /** The position of a document's newest write as this adapter last read the file, or undefined. */
    positionOf: (sid) => file.docs[sid]?.n,
  };
};

/**
 * A fetch over `fetch` with `headers` (and `token` as a bearer) on every
 * request, that answers the response when ok and throws an error carrying
 * `statusCode` — `<label> <what> answered <status>` — otherwise.
 */
const requester = (fetch, { headers = {}, token = null, label }) => {
  if (typeof fetch !== 'function') throw new ArgumentError(`${label}: fetch must be a function`);
  if (token !== null && typeof token !== 'string') throw new ArgumentError(`${label}: token must be a string`);
  const common = { accept: 'application/json', ...headers };
  if (token !== null) common.authorization = `Bearer ${token}`;
  return async (url, init = {}, what) => {
    const response = await fetch(url, { ...init, headers: { ...common, ...init.headers } });
    if (response.ok) return response;
    let text = '';
    if (response.status !== 404 && response.status !== 412) {
      try {
        text = await response.text();
      } catch {
        // The body is not the point.
      }
    }
    const error = new Error(`${label} ${what} answered ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
    error.statusCode = response.status;
    throw error;
  };
};

module.exports = { RETRIES, jsonFile, requester };
