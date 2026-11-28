'use strict';

// The names of src/ (js-conventions, alexiskills): a boolean says it is one — `is`, `has`, `can` or `should` — read
// off the lines alone, as the review that renamed them did: a `let`/`const` or a private field set to `true`/`false`,
// and a `const` whose value is a comparison at its own level (not inside a call, a ternary or an arrow). A property or
// an option the API names keeps its name (`closed`, `leader`, `readOnly`); a key of what is stored or crosses the wire
// is no binding and never reaches these lines.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const BOOLEAN = /^(?:is|has|can|should)[A-Z0-9]/;
const LITERAL = /^\s*(?:let|const) ([a-z][A-Za-z0-9]*) = (?:true|false);/;
const PRIVATE = /^\s*#([a-z][A-Za-z0-9]*) = (?:true|false);/;
const ASSIGNED = /^\s*const ([a-z][A-Za-z0-9]*) = (.*);$/;
const COMPARISON = /===|!==|>=|<=| > | < | instanceof /;
const NOT_A_VALUE = /=>|\?/;
const QUOTES = new Set(["'", '"', '`']);
const OPENING = new Set(['(', '[', '{']);
const CLOSING = new Set([')', ']', '}']);

const sources = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sources(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
};

// An expression's text at its own level: every bracketed group and every string taken out.
const topLevel = (text) => {
  let out = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote !== null) {
      if (char === '\\') i++;
      else if (char === quote) quote = null;
    } else if (QUOTES.has(char)) quote = char;
    else if (OPENING.has(char)) depth++;
    else if (CLOSING.has(char)) depth--;
    else if (depth === 0) out += char;
  }
  return out;
};

// The boolean a line declares, or null.
const booleanOf = (line) => {
  const literal = LITERAL.exec(line) ?? PRIVATE.exec(line);
  if (literal !== null) return literal[1];
  const assigned = ASSIGNED.exec(line);
  if (assigned === null) return null;
  const value = topLevel(assigned[2]);
  return !NOT_A_VALUE.test(value) && COMPARISON.test(value) ? assigned[1] : null;
};

const files = sources(path.join(ROOT, 'src')).map((file) => ({
  name: path.relative(ROOT, file),
  lines: readFileSync(file, 'utf8').split('\n'),
}));

describe('naming', () => {
  it('should name every boolean of src/ with is, has, can or should', () => {
    const unnamed = [];
    for (const { name, lines } of files) {
      for (let i = 0; i < lines.length; i++) {
        const declared = booleanOf(lines[i]);
        if (declared !== null && !BOOLEAN.test(declared)) unnamed.push(`${name}:${i + 1} ${declared}`);
      }
    }
    assert.deepEqual(unnamed, []);
  });

  it('should read a boolean off a line as the guard means it', () => {
    assert.equal(booleanOf('    let stopped = false;'), 'stopped');
    assert.equal(booleanOf('  #closed = true;'), 'closed');
    assert.equal(booleanOf('    const same = a === b || c;'), 'same');
    assert.equal(booleanOf('    const payload = spliceArgs(field, vals !== undefined);'), null);
    assert.equal(booleanOf("    const label = kind === 'text' ? 'a' : 'b';"), null);
    assert.equal(booleanOf('    const test = (a) => a === 1;'), null);
    assert.equal(booleanOf("    const text = 'a === b';"), null);
  });
});
