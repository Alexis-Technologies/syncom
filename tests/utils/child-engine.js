'use strict';

// The engine a child process of a test opens (tests/utils/many-writer.js, tests/utils/paused-writer.js): SQLite over
// the `file` its options name (`engine: 'sqlite'`), else MongoDB at `url` — and how to let go of what it holds.

const engineOf = async (options) => {
  if (options.engine === 'sqlite') {
    require('./quiet-sqlite.js');
    const { sqliteEngine } = require('../../src/sqlite/sqlite.js');
    const engine = sqliteEngine({ file: options.file, poll: 10 });
    return { engine, done: () => engine.close() };
  }
  const { MongoClient } = require('mongodb');
  const { mongoEngine } = require('../../src/mongodb/mongodb.js');
  const client = await new MongoClient(options.url).connect();
  const engine = mongoEngine({ client, name: options.name, transactions: true, changes: true });
  return { engine, done: () => client.close() };
};

module.exports = { engineOf };
