// The files engine and the platform's backend (@alexify/syncom/fs): a database as a directory of files, over node:fs in
// Node.js and the Origin Private File System in a browser (fs.browser.d.ts), or over any backend of five functions. In
// Node.js it is the engine of a database that names none; in a browser a database names it:
// `createDatabase({ path, engine: filesEngine() })`.

export type { Engine, Fsi } from '../../index.js';

export { isFsi, read, write, exists, remove, list, defaultFsi, filesEngine } from '../../index.js';
