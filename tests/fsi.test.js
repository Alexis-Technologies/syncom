'use strict';

const { describe, it } = require('node:test');
const fsi = require('../src/fsi.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { runFsiTests } = require('./suites/fsi.js');

describe('fsi module', () => {
  runFsiTests(fsi, {
    getRoot: createTemp,
    afterEach: cleanupTemp,
  });

  it('should hold a few descriptors in fsi append: more files than it holds, a remove, a directory gone, a failure', async () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const dir = await createTemp();
    try {
      // Twelve files, more than the eight it holds: the least recently used is closed, never lost.
      const names = Array.from({ length: 12 }, (_, i) => `f${i}.jsonl`);
      for (const line of ['a\n', 'b\n']) for (const name of names) await fsi.append(dir, name, line);
      for (const name of names) assert.strictEqual(await fsi.read(dir, name), 'a\nb\n', name);
      // A remove closes its own descriptor first: the next append is a new file, not the unlinked one.
      await fsi.remove(dir, 'f11.jsonl');
      await fsi.append(dir, 'f11.jsonl', 'c\n');
      assert.strictEqual(await fsi.read(dir, 'f11.jsonl'), 'c\n');
      // A directory removed behind its back is made again.
      const nested = path.join(dir, 'n');
      await fsi.append(nested, 'x.jsonl', '1');
      await fsi.remove(nested, 'x.jsonl');
      await fs.rm(nested, { recursive: true, force: true });
      await fsi.append(nested, 'x.jsonl', '2');
      assert.strictEqual(await fsi.read(nested, 'x.jsonl'), '2');
      // A descriptor that failed is not kept: once the cause is gone, the next append opens again.
      await fs.mkdir(path.join(dir, 'busy.jsonl'));
      await assert.rejects(() => fsi.append(dir, 'busy.jsonl', 'x'), { code: 'EISDIR' });
      await fs.rmdir(path.join(dir, 'busy.jsonl'));
      await fsi.append(dir, 'busy.jsonl', 'y');
      assert.strictEqual(await fsi.read(dir, 'busy.jsonl'), 'y');
      for (const name of [...names, 'busy.jsonl']) await fsi.remove(dir, name);
      await fsi.remove(nested, 'x.jsonl');
    } finally {
      await cleanupTemp(dir);
    }
  });

  it('should make the directory once on fsi write, and again when it went away', async () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const dir = await createTemp();
    try {
      const nested = path.join(dir, 'a', 'b');
      await fsi.write(nested, 'x.json', '1');
      await fsi.write(nested, 'y.json', '2');
      await fs.rm(nested, { recursive: true, force: true });
      await fsi.write(nested, 'z.json', '3');
      assert.deepStrictEqual(await fsi.list(nested), ['z.json']);
      await fsi.write(dir, 'private.pem', 'secret', { mode: 0o600 });
      const { mode } = await fs.stat(path.join(dir, 'private.pem'));
      if (process.platform !== 'win32') assert.strictEqual(mode & 0o777, 0o600);
    } finally {
      await cleanupTemp(dir);
    }
  });

  it('should land fsi write { atomic } whole: a rename puts it in place, a temporary is never listed, an append after it goes to the new file', async () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const dir = await createTemp();
    try {
      await fsi.write(dir, 'r.json', 'one');
      // A reader racing a write sees the old file or the new one, whole.
      const reads = [];
      const writing = fsi.write(dir, 'r.json', 'two'.repeat(100000), { atomic: true });
      for (let i = 0; i < 20; i++) reads.push(fsi.read(dir, 'r.json'));
      await writing;
      for (const text of await Promise.all(reads)) {
        assert.ok(text === 'one' || text === 'two'.repeat(100000), text.length);
      }
      // A temporary left by a crash is not a file of the store.
      await fs.writeFile(path.join(dir, 'r.json.123-1.tmp~'), 'half');
      assert.deepStrictEqual(await fsi.list(dir), ['r.json']);
      // A file appended through a held descriptor, then written whole: the next append lands in what was written.
      await fsi.append(dir, 'j.jsonl', 'a\n');
      await fsi.write(dir, 'j.jsonl', 'b\n', { atomic: true });
      await fsi.append(dir, 'j.jsonl', 'c\n');
      assert.strictEqual(await fsi.read(dir, 'j.jsonl'), 'b\nc\n');
    } finally {
      await cleanupTemp(dir);
    }
  });
  it('should sync the temporary file and the directory of an atomic durable write, leaving nothing behind', async () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs/promises');
    const dir = await createTemp();
    try {
      await fsi.write(dir, 'index.json', '{"a":1}', { atomic: true, durable: true });
      await fsi.write(dir, 'index.json', '{"a":2}', { atomic: true, durable: true, mode: 0o600 });
      assert.strictEqual(await fsi.read(dir, 'index.json'), '{"a":2}');
      assert.deepStrictEqual(await fs.readdir(dir), ['index.json'], 'no temporary file is left');
      if (process.platform !== 'win32') assert.strictEqual((await fs.stat(`${dir}/index.json`)).mode & 0o777, 0o600);
    } finally {
      await cleanupTemp(dir);
    }
  });

  it('should remove the temporary file of an atomic write that fails', async () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs/promises');
    const dir = await createTemp();
    try {
      // A directory where the target is: the rename fails (EISDIR / EPERM), the staged file goes with it.
      await fs.mkdir(`${dir}/taken`);
      await assert.rejects(fsi.write(dir, 'taken', 'x', { atomic: true }));
      assert.deepStrictEqual(await fs.readdir(dir), ['taken']);
    } finally {
      await cleanupTemp(dir);
    }
  });

  it('should make the directory again for fsi create when it went away, and refuse a file that is there', async () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs/promises');
    const dir = await createTemp();
    try {
      await fsi.create(`${dir}/db`, 'lock.json', '1');
      await fs.rm(`${dir}/db`, { recursive: true });
      await fsi.create(`${dir}/db`, 'lock.json', '2');
      assert.strictEqual(await fsi.read(`${dir}/db`, 'lock.json'), '2');
      await assert.rejects(fsi.create(`${dir}/db`, 'lock.json', '3'), { code: 'EEXIST' });
    } finally {
      await cleanupTemp(dir);
    }
  });

  it('should take a directory under the name for no file in exists and remove, and fail what is no absence', async () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs/promises');
    const { fileExists } = require('../src/utils.js');
    const dir = await createTemp();
    try {
      await fs.mkdir(`${dir}/sub`);
      assert.strictEqual(await fsi.exists(dir, 'sub'), false);
      await fsi.remove(dir, 'sub');
      await fsi.remove(dir, 'absent');
      assert.strictEqual(await fsi.exists(`${dir}/absent-dir`, 'x'), false);
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        // A directory that cannot be searched: its files are not "absent", the stat failed.
        await fsi.write(`${dir}/locked`, 'index.json', '{}');
        await fs.chmod(`${dir}/locked`, 0o000);
        try {
          await assert.rejects(fileExists(`${dir}/locked/index.json`), { code: 'EACCES' });
          await assert.rejects(fsi.exists(`${dir}/locked`, 'index.json'), { code: 'EACCES' });
        } finally {
          await fs.chmod(`${dir}/locked`, 0o700);
        }
      }
    } finally {
      await cleanupTemp(dir);
    }
  });

  it('should let go of the descriptors and directories it holds under a path in fsi forget, and write there again', async () => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs/promises');
    const dir = await createTemp();
    try {
      await fsi.append(`${dir}/db/log/open`, 'j.jsonl', 'a\n');
      await fsi.append(`${dir}/other`, 'j.jsonl', 'a\n');
      await fsi.forget(`${dir}/db`);
      await fs.rm(`${dir}/db`, { recursive: true });
      // Forgotten: the directory is made again at once, never a write into what was removed.
      await fsi.append(`${dir}/db/log/open`, 'j.jsonl', 'b\n');
      assert.strictEqual(await fsi.read(`${dir}/db/log/open`, 'j.jsonl'), 'b\n');
      await fsi.append(`${dir}/other`, 'j.jsonl', 'b\n');
      assert.strictEqual(await fsi.read(`${dir}/other`, 'j.jsonl'), 'a\nb\n');
      await fsi.forget(`${dir}`);
    } finally {
      await cleanupTemp(dir);
    }
  });
});
