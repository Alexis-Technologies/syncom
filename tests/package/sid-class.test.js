'use strict';

// One class of characters names a record, a slot, an instance and a lock: a sid is a file name on three platforms
// (src/CLAUDE.md, "A sid is checked where it enters"), and a module that cannot require src/shape.js for it says the
// expression again. This holds every copy in src/ to the one of shape.js, so the class is never widened in one place.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'src');
const SID_CLASS = '/^[A-Za-z0-9_@-][A-Za-z0-9._@-]{0,127}$/';
// A regular expression literal that begins as the class does: a copy of it, or a drift from it.
const COPY = /\/\^\[A-Za-z0-9_@-\][^\n]*?\$\//g;

const filesOf = (dir) => {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesOf(file));
    else if (entry.name.endsWith('.js')) found.push(file);
  }
  return found;
};

describe('the sid class', () => {
  it('should be one expression wherever src/ says it: a slot, an instance and a lock are named as a record is', () => {
    const copies = [];
    for (const file of filesOf(SRC)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(COPY)) copies.push([path.relative(SRC, file), match[0]]);
    }
    const files = copies.map(([file]) => file).sort();
    assert.deepStrictEqual(files, ['concurrent.js', 'named-lock.js', 'options.js', 'shape.js']);
    for (const [file, expression] of copies) assert.strictEqual(expression, SID_CLASS, file);
  });
});
