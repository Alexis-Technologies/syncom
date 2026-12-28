'use strict';

// The engine a database stores through where none was given: in Node.js the files engine over the backend given, or over
// node:fs (src/fs/over.js). In a browser there is none (default-engine.browser.js) — but on /all, which hands its own
// over by `[ENGINE_OVER]` in the options. Requires fs/over.js and engine-over.js only.

const { engineOver } = require('./fs/over.js');
const { ENGINE_OVER } = require('./engine-over.js');

/** The engine for `options` that name none: `where` is the call they were given to. */
const defaultEngine = (options, where) => (options[ENGINE_OVER] ?? engineOver)(options.fsi, where);

module.exports = { defaultEngine };
