'use strict';

// MongoDB driver syntax over the collections (src/mql/): the collection hook that puts a plugin's methods on every
// collection, then the driver's readers and writers over `/all` — a document `{ _id, sid, ...data }`, a filter, an
// update and a pipeline translated, the cursors, the bulk's verdicts, a follower of /shared reading here and writing
// through its leader. The lean core with the plugins by hand is tests/mql.lean.test.js; the same calls against a
// real MongoDB, tests/mql.mongodb.test.js.

const { runMqlTests } = require('./suites/mql.js');

runMqlTests();
