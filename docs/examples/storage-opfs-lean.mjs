// The OPFS page (docs/guide/storage-opfs.md) shows the region of this file: the files engine named by hand, as the core
// asks for in a browser. The same call writes files under node:fs in Node.js, where tests/package/docs-examples.test.js
// runs it from an empty temporary directory.
import assert from 'node:assert/strict';

// #region lean
import { createDatabase } from '@alexify/syncom';
import { filesEngine } from '@alexify/syncom/fs';

const db = await createDatabase({ path: 'board', engine: filesEngine() }); // OPFS in a browser, node:fs in Node.js
const sid = await db.insert({ title: 'Stored as a file' });
// #endregion lean
await db.close();
const again = await createDatabase({ path: 'board', engine: filesEngine() });
assert.deepEqual(await again.get(sid), { title: 'Stored as a file' });
await again.close();
