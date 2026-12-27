'use strict';

// A record's storage-local `_id`: the medium's own id of its document, on a query's rows, a Document and
// `localIdOf()`, queryable and sortable, never in `get()`, never written, never replicated.

const { runLocalIdTests } = require('./suites/local-id.js');

runLocalIdTests();
