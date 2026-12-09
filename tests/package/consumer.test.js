'use strict';

// tests/consumer/consumer.mts imports every subpath by the package's name, under nodenext, and `pnpm test:types`
// compiles it: a subpath that `exports` names and no consumer could resolve to its types fails there. This holds the
// file to `exports`: a subpath added without its line would go unchecked.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const pkg = require('../../package.json');

describe('consumer types', () => {
  it('should import every subpath of exports by name in tests/consumer/consumer.mts', () => {
    const text = readFileSync(path.join(__dirname, '..', 'consumer', 'consumer.mts'), 'utf8');
    const imported = new Set();
    for (const match of text.matchAll(/from '(@alexify\/syncom[^']*)'/g)) imported.add(match[1]);
    const missing = [];
    for (const key of Object.keys(pkg.exports)) {
      if (key === './package.json') continue;
      const spec = key === '.' ? '@alexify/syncom' : `@alexify/syncom${key.slice(1)}`;
      if (!imported.has(spec)) missing.push(spec);
    }
    assert.deepStrictEqual(missing, []);
  });
});
