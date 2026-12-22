'use strict';

// Every JavaScript block of the README is a region of a file of docs/examples/ that the suite runs
// (tests/package/docs-examples.test.js), named by the marker on the line before it — `<!-- example:
// docs/examples/<file>#<region> -->` — and held here to that region's text (decision 12 of review №12): its first two
// examples threw as they were written (the bare package has no chain nor schema), and nothing ran them.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const MARKER = /^<!-- example: (docs\/examples\/[^#\s]+)#([\w-]+) -->$/;

// A region's lines, as a page shows them: between its two markers, the indent they share taken off.
const regionOf = (file, name) => {
  const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
  const start = lines.findIndex((line) => line.trim() === `// #region ${name}`);
  const end = lines.findIndex((line) => line.trim() === `// #endregion ${name}`);
  assert.ok(start !== -1 && end > start, `${file} has no region ${name}`);
  const body = lines.slice(start + 1, end);
  const indents = body.filter((line) => line.trim() !== '').map((line) => line.length - line.trimStart().length);
  const cut = Math.min(...indents);
  return body
    .map((line) => line.slice(cut))
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
};

describe('the README', () => {
  it('should show in every JavaScript block a region of an example the suite runs, word for word', () => {
    const lines = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').split('\n');
    let blocks = 0;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] !== '```js') continue;
      blocks++;
      const marker = MARKER.exec(lines[i - 1] ?? '');
      assert.ok(marker, `README.md:${i + 1}: a JavaScript block without its example's marker on the line before`);
      const close = lines.indexOf('```', i + 1);
      const shown = lines.slice(i + 1, close).join('\n');
      assert.strictEqual(shown, regionOf(marker[1], marker[2]), `README.md:${i + 1} is not ${marker[1]}#${marker[2]}`);
    }
    assert.ok(blocks >= 4, `${blocks} blocks`);
  });
});
