'use strict';

// @alexify/syncom/blobs — a store of their own for the attachments' bytes: `blobsEngine(engine, store)` (./engine.js)
// keeps every blob of the engine's databases in `store`, `memoryBlobs()` (./memory.js) is the store in memory, and
// `isBlobStore` (./store.js) the contract's check. The door every store stands behind is ./door.js; a store over a
// medium ships on a subpath of its own. Requires engine.js, memory.js and store.js only.

const { blobsEngine } = require('./engine.js');
const { memoryBlobs } = require('./memory.js');
const { isBlobStore } = require('./store.js');

module.exports = { blobsEngine, memoryBlobs, isBlobStore };
