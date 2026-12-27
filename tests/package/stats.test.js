'use strict';

// What `stats()` answers is one surface said three times: by the code, by `StorageStats` of index.d.ts, by the row
// of docs/reference/api.md. Their top-level keys are held equal here (G-12 of review №12: `commits` and `handles`
// were in no type, `writers` in no row).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDatabase } = require('../../src/all/all.js');
const { memoryEngine } = require('../../src/memory/memory.js');

const ROOT = path.join(__dirname, '..', '..');

// The keys of an object literal's top level in `text` from `start` (its `{`): at depth one, before a `:` or a `,`.
const topKeysOf = (text, start) => {
  const keys = [];
  let depth = 0;
  let word = '';
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) break;
    }
    if (depth !== 1 || char === '{') {
      word = '';
      continue;
    }
    if (/[\w$]/.test(char)) word += char;
    else {
      if ((char === ':' || char === ',' || char === '}' || char === '?') && word !== '') keys.push(word);
      word = '';
    }
  }
  return [...new Set(keys)].sort();
};

// The members of an interface of index.d.ts: its lines at two spaces, `name:` or `name?:`.
const membersOf = (name) => {
  const text = fs.readFileSync(path.join(ROOT, 'index.d.ts'), 'utf8');
  const start = text.indexOf(`export interface ${name} {`);
  const end = text.indexOf('\n}\n', start);
  const out = [];
  for (const line of text.slice(start, end).split('\n')) {
    const match = /^ {2}(?:readonly )?(\w+)\??:/.exec(line);
    if (match) out.push(match[1]);
  }
  return out.sort();
};

describe('stats()', () => {
  it('should answer the keys its type and its reference row say, no more and no fewer', async (t) => {
    const db = await createDatabase({ engine: memoryEngine(), path: 'stats', logger: false });
    t.after(() => db.close());
    const runtime = Object.keys(db.stats()).sort();
    assert.deepStrictEqual(membersOf('StorageStats'), runtime, 'index.d.ts StorageStats');
    const api = fs.readFileSync(path.join(ROOT, 'docs', 'reference', 'api.md'), 'utf8');
    const row = api.indexOf('| `stats()` | `{');
    assert.ok(row !== -1, 'the stats() row of api.md');
    // The row's shape without its alternatives (`… \| null`): the keys alone.
    const shape = api.slice(api.indexOf('{', row)).replace(/\\?\|\s*null/g, '');
    assert.deepStrictEqual(topKeysOf(shape, 0), runtime, 'docs/reference/api.md');
  });
});
