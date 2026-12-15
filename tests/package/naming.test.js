'use strict';

// The names of src/ (js-conventions, alexiskills), read off the lines alone, as the review that renamed them did. A
// boolean says it is one — `is`, `has`, `can` or `should`: a `let`/`const` or a private field set to `true`/`false`,
// and a `const` whose value is a comparison at its own level (not inside a call, a ternary or an arrow). A property or
// an option the API names keeps its name (`closed`, `leader`, `readOnly`); a key of what is stored or crosses the wire
// is no binding and never reaches these lines. A binding is a word, never an abbreviation (`ctx`, `idx`, `len`…): the
// abbreviation as an identifier of the code — not a property (`op.msg`), not a key (`{ msg: message }`), not in a
// comment or a string. The one-letter names are oxlint's `id-length` (.oxlintrc.json).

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
const ABBREVIATIONS = ['ctx', 'idx', 'len', 'msg', 'req', 'err', 'st', 'fi', 'seg', 'rec', 'ev', 'acc'];
const ABBREVIATED = new RegExp(`(?<![.#\\w$])(${ABBREVIATIONS.join('|')})(?![\\w$])(?!\\s*:(?!:))`);
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;
// An array destructured: in a declaration (`const [a, b] =`, `for (const [key, value] of`) or as an arrow's first
// parameter — a `(` that opens no call (nothing an identifier or a bracket ends stands before it).
const ARRAY_PATTERN = /\b(?:const|let|var)\s*\[|(?<![\w$)\]])\(\[[^\]]*\](?:,[^)]*)?\)\s*=>/;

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

// A line of code with its strings and its trailing comment taken out; a comment line is no code.
const codeOf = (line) => {
  if (COMMENT_LINE.test(line)) return '';
  let out = '';
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote !== null) {
      if (char === '\\') i++;
      else if (char === quote) quote = null;
    } else if (QUOTES.has(char)) quote = char;
    else if (char === '/' && line[i + 1] === '/') break;
    else out += char;
  }
  return out;
};

// The abbreviation a line names as an identifier, or null.
const abbreviationOf = (line) => ABBREVIATED.exec(codeOf(line))?.[1] ?? null;

// The array pattern a line holds, as its text, or null: comments and strings set aside, as for an abbreviation.
const arrayPatternOf = (line) => ARRAY_PATTERN.exec(codeOf(line))?.[0] ?? null;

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

  // No array is destructured in src/ (js-conventions, Iteration): an element is read by its index. The branch that
  // brought the blobs' streams added six where `main` had none, and nothing said so.
  it('should destructure no array in src/: an element is read by its index', () => {
    const destructured = [];
    for (const { name, lines } of files) {
      for (let i = 0; i < lines.length; i++) {
        if (arrayPatternOf(lines[i]) !== null) destructured.push(`${name}:${i + 1}`);
      }
    }
    assert.deepEqual(destructured, []);
  });

  it('should read an array pattern off a line as the guard means it', () => {
    assert.equal(arrayPatternOf("    const [start, end] = rangeOf(range, size, 'blobs.read()');"), 'const [');
    assert.equal(arrayPatternOf('      for (const [digest, head] of heads) named.push(digest);'), 'const [');
    assert.equal(arrayPatternOf('    pairs.sort(([left], [right]) => compare(left, right));'), '([left], [right]) =>');
    assert.equal(arrayPatternOf('    const pair = [left, right];'), null);
    assert.equal(arrayPatternOf('    stack.push([list[i], at + 1]);'), null);
    assert.equal(arrayPatternOf('    const taken = compressed([bytes], encoding);'), null);
    assert.equal(arrayPatternOf("    return transaction(['kv'], 'readonly', async ({ kv }) => kv.get(key));"), null);
    assert.equal(arrayPatternOf('    // const [start, end] = bounds'), null);
  });

  it('should spell every binding of src/ as a word, never an abbreviation', () => {
    const abbreviated = [];
    for (const { name, lines } of files) {
      for (let i = 0; i < lines.length; i++) {
        const found = abbreviationOf(lines[i]);
        if (found !== null) abbreviated.push(`${name}:${i + 1} ${found}`);
      }
    }
    assert.deepEqual(abbreviated, []);
  });

  it('should read an abbreviation off a line as the guard means it', () => {
    assert.equal(abbreviationOf('  const ctx = setup();'), 'ctx');
    assert.equal(abbreviationOf('  } catch (err) {'), 'err');
    assert.equal(abbreviationOf('  run(op, len);'), 'len');
    assert.equal(abbreviationOf('  const { msg: message } = op;'), null);
    assert.equal(abbreviationOf('  return op.msg ?? this.#ctx;'), null);
    assert.equal(abbreviationOf("  log('ctx', message); // the ctx"), null);
    assert.equal(abbreviationOf('  // `ctx` is the hook context'), null);
    assert.equal(abbreviationOf('  const context = { len: 0 };'), null);
  });
});
