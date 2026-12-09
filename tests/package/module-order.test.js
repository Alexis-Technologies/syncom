'use strict';

// The order of a module of src/ (js-conventions, alexiskills): the requires, then the constants, the functions, the
// classes, and `module.exports` last with its names in the order the file defines them. Read off the top-level
// lines alone, as the review that put it in order did: a require after a constant, a function defined after the
// first class, an export out of order — each named by file and line.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const REQUIRE = /^const .*= require\('[^']+'\)(\.[\w$]+)?;$/;
const MULTILINE_REQUIRE_END = /^\} = require\('[^']+'\);$/;
const FUNCTION =
  /^const [A-Za-z_$][\w$]* = (?:async\s*)?(?:\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|function\b|\($|async\s+function\b)/;
const DECLARED = /^(?:const|let|class)\s+([A-Za-z_$][\w$]*)/;
const DESTRUCTURED = /^const \{([^}]*)\} =/;
const EXPORTS = /^module\.exports = \{(.*?)\};/ms;
// The barrels spell their names as their module lexer reads them (src/index.js says why): left as they are.
const BARRELS = new Set(['src/index.js', 'src/index.browser.js', 'src/all/all.js']);

const sources = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sources(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
};

const files = sources(path.join(ROOT, 'src')).map((file) => ({
  name: path.relative(ROOT, file),
  lines: readFileSync(file, 'utf8').split('\n'),
}));

describe('module order', () => {
  it('should require every module before the first constant of a src/ file', () => {
    const late = [];
    for (const { name, lines } of files) {
      let isRequiring = true;
      let seenConstant = -1;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const isRequire = REQUIRE.test(line) || MULTILINE_REQUIRE_END.test(line);
        if (isRequire && seenConstant !== -1 && isRequiring) late.push(`${name}:${i + 1}`);
        if (line.startsWith('const ') && !isRequire && !line.endsWith('{')) seenConstant = i;
        if (line.startsWith('class ') || FUNCTION.test(line)) isRequiring = false;
      }
    }
    assert.deepStrictEqual(late, []);
  });

  it('should define no function of a src/ file after its first class', () => {
    const after = [];
    for (const { name, lines } of files) {
      let seenClass = false;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('class ')) seenClass = true;
        else if (seenClass && FUNCTION.test(lines[i])) after.push(`${name}:${i + 1}`);
      }
    }
    assert.deepStrictEqual(after, []);
  });

  it('should export the names of a src/ file in the order it defines them', () => {
    const unordered = [];
    for (const { name, lines } of files) {
      if (BARRELS.has(name.split(path.sep).join('/'))) continue;
      const text = lines.join('\n');
      const exported = EXPORTS.exec(text);
      if (exported === null) continue;
      const keys = exported[1].split(/[,\s]+/).filter((key) => key.length > 0);
      if (keys.some((key) => !/^[A-Za-z_$][\w$]*$/.test(key))) continue;
      const at = new Map();
      for (let i = 0; i < lines.length; i++) {
        const declared = DECLARED.exec(lines[i]);
        if (declared !== null && !at.has(declared[1])) at.set(declared[1], i);
        const destructured = DESTRUCTURED.exec(lines[i]);
        if (destructured === null) continue;
        for (const part of destructured[1].split(',')) {
          const bound = part.split(':').pop().trim();
          if (bound.length > 0 && !at.has(bound)) at.set(bound, i);
        }
      }
      let last = -1;
      for (const key of keys) {
        const line = at.get(key) ?? Infinity;
        if (line < last) {
          unordered.push(`${name}: ${key}`);
          break;
        }
        last = line;
      }
    }
    assert.deepStrictEqual(unordered, []);
  });
});
