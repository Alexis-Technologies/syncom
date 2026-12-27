'use strict';

// The table of docs/reference/wire.md that lays out what each native engine keeps is held to what the engines make:
// IndexedDB's object stores (`STORES`), SQLite's tables (`CREATE TABLE`), MongoDB's collections (`COLLECTIONS`, and
// the leases' three). It said `_id: JSON [p, sid]` of MongoDB, a log keyed with no slot, and nine of eleven tables.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const listOf = (text, name) => {
  const match = new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(text);
  assert.ok(match, `${name} not found`);
  return [...match[1].matchAll(/'([\w]+)'/g)].map((found) => found[1]);
};

// The rows of the layout table: its cells by column.
const tableRows = () => {
  const wire = read('docs/reference/wire.md');
  const start = wire.indexOf('| Store | IndexedDB (`idbEngine`) | SQLite (`sqliteEngine`) | MongoDB (`mongoEngine`) |');
  assert.ok(start !== -1, 'the layout table of wire.md');
  const rows = [];
  for (const line of wire.slice(start).split('\n').slice(2)) {
    if (!line.startsWith('|')) break;
    rows.push(line.split(' | ').map((cell) => cell.replace(/^\| ?| ?\|$/g, '')));
  }
  return rows;
};

const sorted = (values) => [...new Set(values)].sort();

describe('the layouts of the native engines', () => {
  const rows = tableRows();

  it('should name in wire.md every table SQLite makes, and none it does not', () => {
    const made = [...read('src/sqlite/sqlite.js').matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(/g)].map((m) => m[1]);
    const said = rows.flatMap((row) => [...row[2].matchAll(/`(\w+) \(/g)].map((m) => m[1]));
    assert.deepStrictEqual(sorted(said), sorted(made));
  });

  it('should name in wire.md every collection MongoDB makes, and none it does not', () => {
    const text = read('src/mongodb/mongodb.js');
    const made = [...listOf(text, 'COLLECTIONS'), 'locks', 'mutexes', 'waits'];
    const said = rows.flatMap((row) => [...row[3].matchAll(/`(\w+) \{/g)].map((m) => m[1]));
    assert.deepStrictEqual(sorted(said), sorted(made));
  });

  it('should name in wire.md every object store IndexedDB makes, and none it does not', () => {
    const made = listOf(read('src/idb/engine.js'), 'STORES');
    const said = [];
    for (const row of rows) {
      const cell = row[1];
      if (cell.startsWith('`[')) said.push(/`(\w+)`/.exec(row[0])[1]);
      else for (const found of cell.matchAll(/`(\w+)` `\[/g)) said.push(found[1]);
    }
    assert.deepStrictEqual(sorted(said), sorted(made));
  });
});
