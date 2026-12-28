'use strict';

// The engine of a database opened with a backend, or with nothing: the files engine over it, the platform's by default.
// What `createDatabase()` and `dropDatabase()` do of their own in Node.js (src/default-engine.js), and in a browser
// where /all is what they are called on. Requires backend.js and fs.js only.

const { checkFsi } = require('../backend.js');
const { defaultFsi, filesEngine } = require('./fs.js');

/** `fsi` undefined is the platform's; what is no backend is refused in the name of `where`. */
const engineOver = (fsi, where) =>
  filesEngine(checkFsi(fsi === undefined ? defaultFsi : fsi, where.replace('()', '({ fsi })')));

module.exports = { engineOver };
