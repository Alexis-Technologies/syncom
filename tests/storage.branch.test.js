'use strict';

// Files land at once here (`defer: 0`): what these tests read of the disk is the engine's, not the window's — the window has tests of its own (storage.defer, storage.group).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const syncom = require('../src/all/all.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { runBranchTests } = require('./suites/branch.js');

describe('Branches (node)', () => {
  const dirs = new Map();
  const createStorage = async (t2, name, options = {}) => {
    const key = `${t2.name}:${name}`;
    let dir = dirs.get(key);
    if (!dir) {
      dir = await createTemp();
      dirs.set(key, dir);
      t2.after(() => cleanupTemp(dir));
    }
    const storage = await syncom.createDatabase({ defer: 0, path: dir, logger: false, ...options });
    t2.after(() => storage.close().catch(() => {}));
    return storage;
  };
  const branchPath = (t2, name) => {
    const key = `${t2.name}:branch:${name}`;
    if (!dirs.has(key)) {
      const dir = path.join(dirs.get(`${t2.name}:A`) ?? '/tmp', `branch-${name}-${Date.now()}`);
      dirs.set(key, dir);
    }
    return dirs.get(key);
  };
  runBranchTests(assert, createStorage, branchPath);
});

describe('drop() (lean core)', () => {
  it('should drop() a branch on the lean core, and on a drop cut short close the branch first and remove its branch.json last', async () => {
    const { memory } = require('../src/memory/memory.js');
    const { branch, drop, branchInfo } = require('../src/branch/branch.js');
    const { createDatabase } = require('../src/index.js');
    const { replication } = require('../src/replication/replication.js');
    const fsi = memory();
    // The lean core: no versions plugin, so no tags() — drop must not need it.
    const options = { path: 'p', fsi, logger: false, defer: 0, lock: false, plugins: [replication] };
    const parent = await createDatabase(options);
    await parent.insert({ n: 1 });
    const child = await branch(parent, { path: 'b', fsi, logger: false, defer: 0 });
    await drop(child);
    assert.deepStrictEqual(await fsi.list('b'), [], 'every file of the branch went');
    // A drop whose removal fails half way leaves branch.json, so drop() takes it again.
    const again = await branch(parent, { path: 'c', fsi, logger: false, defer: 0 });
    const remove = fsi.remove;
    let failing = true;
    fsi.remove = async (dir, name) => {
      if (failing && dir === 'c/log') throw new Error('disk gone');
      return remove(dir, name);
    };
    await assert.rejects(drop(again), /disk gone/);
    failing = false;
    assert.ok(await fsi.exists('c', 'branch.json'), 'branch.json stays until the end');
    const reopened = await createDatabase({ path: 'c', fsi, logger: false, defer: 0 });
    assert.notStrictEqual(await branchInfo(reopened), null);
    await drop(reopened);
    assert.strictEqual(await fsi.exists('c', 'branch.json'), false);
    await parent.close();
  });
});
