'use strict';

// Several PROCESSES writing one database at once over a MongoDB replica set (`writers: 'many'`, MONGODB_URL): each a
// slot of its own, every write landed with its log at the rev it read — no update lost however they interleave, no
// unique value taken twice, every record each wrote there for the others.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { fork } = require('node:child_process');
const { serviceSkip } = require('./utils/services.js');

const WRITERS = 3;
const COUNT = 25;

const run = (options) =>
  new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, 'utils', 'many-writer.js'), [JSON.stringify(options)], { stdio: 'pipe' });
    let told = null;
    child.on('message', (message) => (told = message));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (told?.error !== undefined) reject(new Error(told.error));
      else if (code !== 0 || told === null) reject(new Error(`a writer exited ${code}`));
      else resolve(told);
    });
  });

describe('Several processes writing one MongoDB database', { skip: serviceSkip('MONGODB_URL') }, () => {
  it('should lose no update and take no unique value twice, whatever the processes interleave', async (t) => {
    const { MongoClient } = require('mongodb');
    const { createDatabase } = require('../src/all/all.js');
    const { mongoEngine } = require('../src/mongodb/mongodb.js');
    const url = process.env.MONGODB_URL;
    const name = `syncom_processes_${process.pid}`;
    const client = await new MongoClient(url).connect();
    t.after(async () => {
      await client.db(name).dropDatabase();
      await client.close();
    });
    const engine = mongoEngine({ client, name, transactions: true, changes: true });
    const dbPath = 'board';
    const db = await createDatabase({ engine, path: dbPath, logger: false, writers: 'many' });
    const sid = await db.insert({ title: 'board' });
    await db.close();
    const told = await Promise.all(
      Array.from({ length: WRITERS }, (_, k) => run({ url, name, path: dbPath, sid, count: COUNT, tag: `w${k}` })),
    );
    assert.strictEqual(new Set(told.map((one) => one.slot)).size, WRITERS, 'a slot each');
    const schema = { entities: { Claim: { unique: ['value'] } } };
    const reader = await createDatabase({ engine, path: dbPath, logger: false, writers: 'many', schema });
    const board = await reader.get(sid);
    assert.strictEqual(board.votes, WRITERS * COUNT, 'every inc');
    assert.strictEqual(board.tags.length, WRITERS * COUNT, 'every add');
    for (let k = 0; k < WRITERS; k++) {
      for (let i = 0; i < COUNT; i++) assert.deepStrictEqual(await reader.get(`w${k}-${i}`), { by: `w${k}`, i });
    }
    let claimed = 0;
    for (const one of told) claimed += one.claimed;
    assert.strictEqual(claimed, COUNT, 'every value taken once');
    assert.strictEqual(await reader.Claim.count({}), COUNT);
    // Closed before the driver the after hook closes.
    await reader.close();
  });
});
