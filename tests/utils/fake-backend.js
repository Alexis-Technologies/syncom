'use strict';

// A backend for the connector tests: documents by sid with a revision each, a
// change feed by sequence, compare-and-set on write (a row whose `assumed`
// is not what the backend holds is a conflict; a row that assumes nothing
// known — `assumed` undefined, a probe — is answered as the backend holds it
// and nothing is written), a row refused by name (`refuse(sid, error)` →
// `{ sid, error }`), and a stream of changes — what a CouchDB, a REST endpoint
// or a table with a `modified` column do, in memory. `handlers()` is the pair
// `replicate()` takes.

const { canonical } = require('../../src/connector/same.js');

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
// The same reading whatever the order of the keys: a compare-and-set judges the data, not its text.
const same = (a, b) => canonical(a ?? null) === canonical(b ?? null);

const createFakeBackend = () => {
  const docs = new Map();
  const changes = [];
  const listeners = new Set();
  const failing = { pull: 0, push: 0 };
  const refusing = new Map();
  const backend = {
    docs,
    changes,
    calls: { pull: 0, push: 0 },
    /** The next `count` pulls or pushes fail. */
    fail(direction, count = 1) {
      failing[direction] = count;
    },
    /** A row with this sid is refused by name — answered `{ sid, error }`, nothing written — until `refuse(sid, null)`. */
    refuse(sid, error) {
      if (error === null) {
        refusing.delete(sid);
      } else {
        refusing.set(sid, error);
      }
    },
    /** A write made on the backend itself (another client's): told to the streams. */
    write(sid, data, { deleted = false } = {}) {
      const doc = backend.set(sid, data, { deleted });
      const seq = changes.length;
      for (const emit of listeners) {
        emit({ documents: [clone({ sid, data: doc.data, deleted })], checkpoint: seq });
      }
      return doc;
    },
    /** A write made on the backend that no stream tells of (another client's, behind the connector's back). */
    set(sid, data, { deleted = false } = {}) {
      const held = docs.get(sid);
      const doc = { sid, data: deleted ? null : clone(data), deleted, rev: (held?.rev ?? 0) + 1 };
      docs.set(sid, doc);
      changes.push(clone(doc));
      return doc;
    },
    read(sid) {
      const doc = docs.get(sid);
      return doc === undefined || doc.deleted ? null : clone(doc.data);
    },
    handlers() {
      return {
        pull: {
          handler: async (checkpoint, batchSize) => {
            backend.calls.pull++;
            if (failing.pull > 0) {
              failing.pull--;
              throw new Error('backend down (pull)');
            }
            const from = typeof checkpoint === 'number' ? checkpoint : 0;
            const page = changes.slice(from, from + batchSize);
            const documents = [];
            for (let i = 0; i < page.length; i++) {
              // One row per document, as a change feed answers: its newest state, where a later change is this
              // page's or a later one's the document comes there.
              const current = docs.get(page[i].sid) ?? page[i];
              if (current !== page[i] && changes.indexOf(current) > from + i) {
                continue;
              }
              documents.push(clone({ sid: current.sid, data: current.data, deleted: current.deleted }));
            }
            return { documents, checkpoint: from + page.length };
          },
          stream: (emit) => {
            listeners.add(emit);
            return () => listeners.delete(emit);
          },
        },
        push: {
          handler: async (rows) => {
            backend.calls.push++;
            if (failing.push > 0) {
              failing.push--;
              throw new Error('backend down (push)');
            }
            const conflicts = [];
            for (const row of rows) {
              const held = docs.get(row.sid);
              const heldData = held === undefined || held.deleted ? null : held.data;
              const refusal = refusing.get(row.sid);
              if (refusal !== undefined) {
                conflicts.push({ sid: row.sid, error: clone(refusal) });
                continue;
              }
              // A probe (`assumed` undefined): "tell me what you hold" — answered as a refusal, nothing written.
              // Compare-and-set otherwise: the row's `assumed` must be what the backend holds.
              if (row.assumed === undefined || !same(heldData, row.assumed)) {
                conflicts.push(clone({ sid: row.sid, data: heldData, deleted: heldData === null }));
                continue;
              }
              const doc = {
                sid: row.sid,
                data: row.deleted ? null : clone(row.data),
                deleted: row.deleted,
                rev: (held?.rev ?? 0) + 1,
              };
              docs.set(row.sid, doc);
              changes.push(clone(doc));
            }
            return conflicts;
          },
        },
      };
    },
  };
  return backend;
};

module.exports = { createFakeBackend };
