// The Database page (docs/guide/database.md, "Name a database") shows the regions of this file.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';
import { memoryEngine } from '@alexify/syncom/memory';
// #region name
import { createDatabase } from '@alexify/syncom/all';

const engine = memoryEngine();
const inbox = await createDatabase({ engine, path: 'tenant-7/inbox', name: 'inbox', logger: false });
const archive = await createDatabase({ engine, path: 'tenant-7/archive', name: 'archive', logger: false });
console.log(inbox.name, archive.name); // 'inbox' 'archive'
// #endregion name
assert.equal(inbox.stats().name, 'inbox');
await archive.close();

// #region kept
await inbox.close();
const again = await createDatabase({ engine, path: 'tenant-7/inbox', logger: false });
console.log(again.name); // 'inbox': the name it was first opened with
try {
  await createDatabase({ engine, path: 'tenant-7/inbox', name: 'outbox', logger: false });
} catch (error) {
  console.log(error.code); // 'ALX_ERR_NAME_MISMATCH'
}
// #endregion kept
assert.equal(again.name, 'inbox');

// #region duplicates
// A dev server reloads the module that opened the database: the instance before it is still open.
const reloaded = await createDatabase({ engine, path: 'tenant-7/inbox', closeDuplicates: true, logger: false });
console.log(again.stats().closed); // true: closed first, its lock let go of
// #endregion duplicates
assert.equal(again.stats().closed, true);
assert.equal(reloaded.name, 'inbox');
await reloaded.close();
