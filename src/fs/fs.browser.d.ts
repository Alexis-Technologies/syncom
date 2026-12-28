// The files engine and the platform's backend (@alexify/syncom/fs), as a browser has them: a database as a directory of files, over node:fs in
// Node.js and the Origin Private File System in a browser, or over any backend of five functions. In Node.js it is the
// engine of a database that names none; in a browser a database names it: `createDatabase({ engine: filesEngine() })`.

import type { Engine, Fsi } from '../../index.js';

export type { Engine, Fsi };

export { isFsi, read, write, exists, remove, list } from './fs.js';

/** OPFS whole, frozen: the five functions, no `sync`, `create` or `append`. */
export declare const defaultFsi: Readonly<Fsi>;

/** The engine over a backend, OPFS where none is given: every database it opens is a directory of files. */
export declare function filesEngine(fsi?: Fsi): Engine;
