'use strict';

// The files engine and the platform's backend (@alexify/syncom/fs): a database as a directory of files, over node:fs in
// Node.js and the Origin Private File System in a browser (src/fsi.js and its twin) — `filesEngine()` with no backend
// given — or over any object with the five functions. In Node.js it is what `createDatabase({ path })` opens through
// (src/default-engine.js), and the root exports the same names; a browser entry has no engine of its own, so a page
// that keeps its records in IndexedDB carries none of this, and one that wants OPFS names it:
// `createDatabase({ path, engine: filesEngine() })`.
//
// `defaultFsi` is the backend whole: on the server the five functions with the ones an adapter may add (`sync`, fsync,
// what `durable` calls; `create`, exclusive, what the lock needs; `append`, what the journal prefers), in a browser the
// five alone — so a backend built from it (a spy, `layered()`, `atRest()`) loses none. Not the three by name: `sync` is
// the replication plugin's name in `/all` and `/sync`.

const { isFsi } = require('../backend.js');
const files = require('./files.js');
const fsi = require('../fsi.js');

const { read, write, exists, remove, list } = fsi;
const defaultFsi = Object.freeze({ ...fsi });

/** The engine over a backend, the platform's by default: every database it opens is a directory of files. */
const filesEngine = (backend = defaultFsi) => files.filesEngine(backend);

module.exports = { isFsi, read, write, exists, remove, list, defaultFsi, filesEngine };
