'use strict';

// The files engine named by hand (@alexify/syncom/fs) is the one `createDatabase({ path })` opens through in Node.js:
// the same files, and the same medium — a second open of a path in one process meets the first whichever way each was
// opened, though every `filesEngine()` is an engine of its own.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createDatabase, dropDatabase } = require('../index.js');
const { defaultFsi, filesEngine } = require('../src/fs/fs.js');
const { memory } = require('../src/memory/memory.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');

describe('the files engine by name', () => {
  it('should open the files a database with no engine wrote, and drop them', async (t) => {
    const root = await createTemp();
    t.after(() => cleanupTemp(root));
    const dir = path.join(root, 'db');
    const bare = await createDatabase({ path: dir, logger: false });
    const id = await bare.insert({ title: 'x' });
    await bare.close();
    const named = await createDatabase({ path: dir, engine: filesEngine(), logger: false });
    assert.deepStrictEqual([await named.get(id), named.nodeId], [{ title: 'x' }, bare.nodeId]);
    assert.strictEqual(named.fsi, defaultFsi);
    await named.close();
    await dropDatabase(dir, { engine: filesEngine() });
    assert.strictEqual(await defaultFsi.exists(dir, 'node.json'), false);
  });

  it('should meet the open database of its path whichever way each was opened: two engines over one backend are one medium', async () => {
    const fsi = memory();
    const ways = [{ fsi }, { engine: filesEngine(fsi) }, { engine: filesEngine(fsi) }];
    let last = null;
    for (const way of ways) {
      const db = await createDatabase({ path: 'app', ...way, logger: false, closeDuplicates: true });
      if (last !== null) await assert.rejects(last.insert({ n: 1 }), { code: 'ALX_ERR_CLOSED' });
      last = db;
    }
    await assert.rejects(createDatabase({ path: 'app', fsi, logger: false }), { code: 'ALX_ERR_LOCKED' });
    // Another backend is another medium: nothing to meet there.
    const other = await createDatabase({ path: 'app', engine: filesEngine(memory()), logger: false });
    await other.close();
    await last.insert({ n: 1 });
    await last.close();
  });
});
