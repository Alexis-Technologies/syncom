/**
 * What an open costs where the review found it grew, and one query that once stopped the event loop:
 *
 * - an open and a close on disk under the default lock (`lock: 'fail'`): the lock key made, beaten and let go of;
 * - the same with 100 000 chain blocks in the database: the sweep of leftover temporary files walks the directory as
 *   it lists it, in the background, and a close stops it — an open once read the whole listing first;
 * - an open of 20 000 records over one SQLite file that two builds write (`writers: 'many'`), each defining another
 *   set of collections: a row is stamped by its own collection, so neither reads every record again at its open;
 * - `aggregate()` with a `$sort` and a `$limit` as large as the stage's bound of rows (`mql.limits.stageRows`), the
 *   rows coming worst first: the best are kept in a heap, where they were sorted again at every better row.
 *
 * Run with `node bench/open.js` or `pnpm bench open`.
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { bench } = require('./support/harness.js');
require('../tests/utils/quiet-sqlite.js');
const { createDatabase } = require('../src/all/all.js');
const { sqliteEngine } = require('../src/sqlite/sqlite.js');
const { memoryEngine } = require('../src/memory/engine.js');

const BLOCKS = 100_000;
const SHARED = 20_000;
const TOP = 5_000;

const main = async () => {
  console.log(`Open benchmark — Node ${process.version}\n`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'syncom-bench-open-'));
  try {
    const dir = path.join(root, 'locked');
    await (await createDatabase({ path: dir, logger: false })).close();
    await bench(
      'open + close — on disk, the default lock',
      async () => {
        const db = await createDatabase({ path: dir, logger: false });
        await db.close();
      },
      { warmup: 5 },
    );

    // A chain's directory keeps a file a landed batch: 100 000 of them, none a leftover — under the default lock, as
    // the sweep runs only where the lock is held.
    const chained = path.join(root, 'chained');
    await (await createDatabase({ path: chained, logger: false })).close();
    fs.mkdirSync(path.join(chained, 'blockchain'), { recursive: true });
    const blocks = path.join(chained, 'blockchain');
    for (let i = 0; i < BLOCKS; i++) fs.writeFileSync(path.join(blocks, `${`${i}`.padStart(64, '0')}.json`), '{}');
    await bench(
      `open + close — on disk, ${BLOCKS.toLocaleString('en-US')} chain blocks`,
      async () => {
        const db = await createDatabase({ path: chained, logger: false });
        await db.close();
      },
      { warmup: 3 },
    );

    // Two builds of one application over one SQLite file: the API defines Task, the worker Task and Job.
    const file = path.join(root, 'shared.sqlite');
    const builds = [{ entities: { Task: { index: ['done'] } } }, { entities: { Task: { index: ['done'] }, Job: {} } }];
    const openBuild = (schema) =>
      createDatabase({ engine: sqliteEngine({ file }), path: 'board', logger: false, schema, writers: 'many' });
    const seed = await openBuild(builds[0]);
    await seed.transact(async (tx) => {
      for (let i = 0; i < SHARED; i++) await tx.insert({ $type: 'Task', title: `task ${i}`, done: i % 2 === 0 });
    });
    await seed.close();
    let turn = 0;
    await bench(
      `open + close — SQLite, ${SHARED.toLocaleString('en-US')} records, several writers, two builds`,
      async () => {
        const opened = await openBuild(builds[turn++ % 2]);
        await opened.close();
      },
      { warmup: 2, measureMs: 2000 },
    );

    // The rows of a stage that keeps them all come worst first: every one better than the best kept so far.
    const db = await createDatabase({
      engine: memoryEngine(),
      path: 'top',
      logger: false,
      schema: { entities: { Score: {} } },
      mql: { limits: { stageRows: TOP } },
    });
    await db.transact(async (tx) => {
      for (let i = 0; i < 2 * TOP; i++) await tx.insert({ $type: 'Score', n: i });
    });
    const pipeline = [{ $set: { rank: '$n' } }, { $sort: { rank: -1 } }, { $limit: TOP }];
    await bench(
      `aggregate — $sort + $limit of ${TOP.toLocaleString('en-US')}, the stage's bound`,
      async () => {
        const rows = await db.Score.aggregate(pipeline).toArray();
        if (rows.length !== TOP || rows[0].rank !== 2 * TOP - 1) throw new Error('the top rows are wrong');
      },
      { warmup: 2 },
    );
    await db.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
