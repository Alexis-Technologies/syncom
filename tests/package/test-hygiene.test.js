'use strict';

// What the suite's own code may not do, read off its files (review №12, cluster 0):
//
// - order two nodes' writes by a timer. A `tick` or `later` of `setTimeout` between a write on one node and a write on
//   another made the second "later" only once the millisecond had moved past the first node's clock, which a few
//   writes in one millisecond leave ahead of the wall: the convergence suite went red one run in two. Stamps are
//   ordered by `later(...nodes)` of tests/utils/clock.js, which waits for the wall clock itself; a timer that lets the
//   event loop run is `turn(ms)` there, under a name that says it orders nothing;
// - skip a test without saying why. `{ skip: typeof globalThis.gc !== 'function' }` printed `# SKIP` and no reason in
//   every gate, and a test nobody ran held a guarantee for two months: a skip is a reason (a text, a ternary to one,
//   `serviceSkip(…)`, a name or a call that answers one), never a bare comparison.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');

const TESTS = path.join(__dirname, '..');
const ROOT = path.join(TESTS, '..');
const CLOCK = path.join(TESTS, 'utils', 'clock.js');
// A timer under a name that orders stamps: `const tick = () => new Promise(…)`, `const later = (…) => …setTimeout`.
const TIMED_ORDER = /\bconst\s+(?:tick|later)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>[^\n]*setTimeout/;
// An option `skip:` whose value is a comparison and nothing else: true or false, no reason.
const SKIP = /\bskip:\s*([^,}\n]+)/g;
const COMPARISON = /===|!==|==|!=|\btypeof\b|<|>/;
// A ternary hands a reason on one side; a comparison alone has none to hand.
const TERNARY = /\?/;

const sources = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') sources(full, out);
    } else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
};

const files = sources(TESTS).map((file) => ({
  file,
  name: path.relative(ROOT, file),
  lines: readFileSync(file, 'utf8').split('\n'),
}));

describe('test hygiene', () => {
  it('should order two nodes’ writes by the clock, never by a timer named tick or later', () => {
    const found = [];
    for (const { file, name, lines } of files) {
      if (file === CLOCK || file === __filename) continue;
      for (let i = 0; i < lines.length; i++) {
        if (TIMED_ORDER.test(lines[i])) found.push(`${name}:${i + 1}`);
      }
    }
    assert.deepStrictEqual(found, [], 'use later(...nodes) or turn(ms) of tests/utils/clock.js');
  });

  it('should skip a test only with a reason, never on a bare comparison', () => {
    const found = [];
    for (const { file, name, lines } of files) {
      if (file === __filename) continue;
      for (let i = 0; i < lines.length; i++) {
        for (const match of lines[i].matchAll(SKIP)) {
          const value = match[1].trim();
          if (COMPARISON.test(value) && !TERNARY.test(value)) found.push(`${name}:${i + 1}: skip: ${value}`);
        }
      }
    }
    assert.deepStrictEqual(found, [], 'a skip says why: a text, a ternary to one, serviceSkip(…)');
  });
});
