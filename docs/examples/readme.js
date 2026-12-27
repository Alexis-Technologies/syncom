// The README's first example (README.md), from CommonJS: the region below — the whole program — is the block it shows,
// held to it by tests/package/readme.test.js. tests/package/docs-examples.test.js runs it from an empty temporary
// directory, and what it prints is checked once it is done.
// #region intro
'use strict';

const { createDatabase } = require('@alexify/syncom/all');

const main = async () => {
  const storage = await createDatabase({ path: 'data' });

  const sid = await storage.insert({ name: 'Ada' });
  const record = await storage.document(sid);

  record.on('update', (data, delta) => console.log('changed', delta));

  record.name = 'Ada Lovelace'; // changed { name: 'Ada Lovelace' }
  await record.save();
  await storage.inc(sid, 'hits', 1); // a counter: increments add up across nodes

  console.log(await storage.validate({ last: 10 })); // true
};

main();
// #endregion intro

const assert = require('node:assert/strict');

const log = [];
const say = console.log;
console.log = (...args) => {
  log.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  say(...args);
};
process.once('beforeExit', () => {
  assert.deepEqual(log, ['changed {"name":"Ada Lovelace"}', 'changed {"hits":1}', 'true']);
});
