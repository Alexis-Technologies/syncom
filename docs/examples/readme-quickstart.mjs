// The README's Quick Start (README.md): the region below is the block it shows, held to it by
// tests/package/readme.test.js. tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';

const log = [];
const say = console.log;
console.log = (...args) => {
  log.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  say(...args);
};

// #region quickstart
import { createDatabase, diff, merge } from '@alexify/syncom/all';

// A schema turns entity names into collections.
const storage = await createDatabase({
  path: 'data',
  schema: { entities: { Post: {}, Author: {} } },
});

const author = await storage.Author.insert({ name: 'Ada' });
const post = await storage.Post.insert({ title: 'Draft', author: author.sid });

// Records expose live properties and track their own delta.
post.title = 'Published';
console.log(post.delta()); // { title: 'Published' }
await post.save();

// Compare-and-swap, for writers that must not clobber each other.
await storage.swap(post.sid, { title: 'Final' }, { title: 'Published' });

// The CRDT helpers work standalone, on plain objects. Numbers ADD, which is
// what lets two peers each increment a counter and converge.
merge({ hits: 10 }, { hits: 1 }); // { hits: 11 }
diff({ tags: ['a'] }, { tags: ['a', 'b'] }); // { tags: ['b'] }
// #endregion quickstart
assert.deepEqual(log, ['{"title":"Published"}']);
assert.equal((await storage.Post.get(post.sid)).title, 'Final');
assert.deepEqual(merge({ hits: 10 }, { hits: 1 }), { hits: 11 });
assert.deepEqual(diff({ tags: ['a'] }, { tags: ['a', 'b'] }), { tags: ['b'] });
await storage.close();
console.log = say;
