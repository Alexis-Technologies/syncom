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
//   `serviceSkip(…)`, a name or a call that answers one), never a bare comparison;
// - end a test file's process before its report went. Every script that runs the suite under `--test-force-exit`
//   preloads tests/utils/whole-report.js, and the preload is held here to what it promises: a runner slow to read still
//   gets the last result. Without it a green run was short of tests, twelve and twenty-seven of 4 151.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createTemp, cleanupTemp } = require('../utils/temp.js');

const TESTS = path.join(__dirname, '..');
const ROOT = path.join(TESTS, '..');
const CLOCK = path.join(TESTS, 'utils', 'clock.js');
// A timer under a name that orders stamps: `const tick = () => new Promise(…)`, `const later = (…) => …setTimeout`.
const TIMED_ORDER = /\bconst\s+(?:tick|later)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>[^\n]*setTimeout/;
// An option `skip:` whose value is a comparison and nothing else: true or false, no reason.
const SKIP = /\bskip:\s*([^,}\n]+)/g;
const WHOLE_REPORT = './tests/utils/whole-report.js';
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

  it('should preload the wait for the report in every script that forces the exit of a test file', () => {
    const { scripts } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const forced = Object.keys(scripts).filter((name) => scripts[name].includes('--test-force-exit'));
    assert.deepStrictEqual(forced.sort(), ['test', 'test:coverage', 'test:package']);
    for (const name of forced) assert.ok(scripts[name].includes(`node --require ${WHOLE_REPORT} --test `), name);
  });

  it('should send a test file’s report whole to a runner slow to read it, and keep its exit code', async (t) => {
    const dir = await createTemp();
    t.after(() => cleanupTemp(dir));
    // A short report leaves nothing waiting at the exit, a long one does: both keep the code a failed test set.
    for (const count of [1, 500]) {
      const file = path.join(dir, `slow-reader-${count}.test.js`);
      await fs.writeFile(
        file,
        `const { it } = require('node:test');
for (let i = 0; i < ${count}; i++) it('passes ' + i + ' ' + 'x'.repeat(100), () => {});
it('THE LAST ONE fails', () => { throw new Error('as it should'); });
process.on('exit', () => require('node:fs').writeFileSync(__filename + '.unsent', String(process.stdout.writableLength)));
`,
      );
      // The process as the runner starts it, read as a busy runner reads: a chunk, then nothing for a while.
      const env = { ...process.env, NODE_TEST_CONTEXT: 'child-v8' };
      const args = ['--require', path.join(ROOT, WHOLE_REPORT), '--test-force-exit', file];
      const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'inherit'] });
      const chunks = [];
      child.stdout.on('data', (chunk) => {
        chunks.push(chunk);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      });
      const code = await new Promise((resolve) => child.once('close', resolve));
      const report = Buffer.concat(chunks).toString('latin1');
      assert.strictEqual(await fs.readFile(`${file}.unsent`, 'utf8'), '0', 'nothing left behind at the exit');
      assert.ok(report.includes('THE LAST ONE fails'), 'the last result');
      assert.ok(report.includes('test:summary'), 'and the file’s own closing word after it');
      assert.strictEqual(code, 1, `the failed test’s exit code, after ${count} others`);
    }
  });
});
