'use strict';

// The browser half: a browser entry has no engine of its own. OPFS and the files engine are some 10 KB that a page over
// IndexedDB never runs, and a bundler cannot tell which of the two an application means — so the application says it.
// /all hands an engine over in the options (`[ENGINE_OVER]`). Requires engine-over.js and argument-errors.js only.

const { ENGINE_OVER } = require('./engine-over.js');
const { ArgumentError } = require('./argument-errors.js');

const defaultEngine = (options, where) => {
  const engineOver = options[ENGINE_OVER];
  if (engineOver !== undefined) return engineOver(options.fsi, where);
  const given = options.fsi === undefined ? 'no engine is given' : 'a backend is no engine here';
  throw new ArgumentError(
    `${where}: ${given}, and a browser has none by default — engine: idbEngine() of '@alexify/syncom/idb' for IndexedDB, filesEngine() of '@alexify/syncom/fs' for OPFS, filesEngine(fsi) for a backend`,
  );
};

module.exports = { defaultEngine };
