'use strict';

// What a block carries is what its entry requires, and a CommonJS module is bundled whole: one require of a host's
// module in the dialing side brings thousands of lines a browser client never runs (`/sync` weighed twice what it does
// for three such lines, 2026-12-28). So the requires are walked from an entry, as a browser's bundler resolves them,
// and a zone that has no business there is named with the way it was reached by.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const pkg = require('../../package.json');

// The module a browser's bundler takes for `file` (a path from the root): its twin where package.json#browser has one.
const inBrowser = (file) => (pkg.browser[`./${file}`] ?? `./${file}`).slice(2);

// Every module reached from `entry`, each with the module that required it first.
const reachedFrom = (entry, resolve = inBrowser) => {
  const start = resolve(entry);
  const reached = new Map([[start, null]]);
  for (const file of reached.keys()) {
    const source = readFileSync(path.join(ROOT, file), 'utf8');
    for (const match of source.matchAll(/require\('(\.{1,2}\/[^']+)'\)/g)) {
      const target = resolve(path.posix.join(path.posix.dirname(file), match[1]));
      assert.ok(existsSync(path.join(ROOT, target)), `${file} requires ${match[1]}`);
      if (!reached.has(target)) reached.set(target, file);
    }
  }
  return reached;
};

// The way `file` was reached by, from the entry on.
const wayTo = (reached, file) => {
  const way = [];
  for (let at = file; at !== null; at = reached.get(at)) way.unshift(at);
  return way.join(' → ');
};

const straysOf = (entry, zones) => {
  const reached = reachedFrom(entry);
  const strays = [];
  for (const file of reached.keys()) {
    if (zones.some((zone) => file.startsWith(zone))) strays.push(wayTo(reached, file));
  }
  return strays;
};

describe('what a block carries', () => {
  it('should bring no files engine and no backend with the core in a browser', () => {
    assert.deepStrictEqual(straysOf('index.js', ['src/fs/', 'src/fsi']), []);
  });

  it('should bring nothing that takes another node’s state with the core', () => {
    const strays = straysOf('index.js', ['src/replication/', 'src/sync/', 'src/host/', 'src/hubs/']);
    // The contracts the barrel checks, and the symbol the core finds a hub by: a few lines each.
    assert.deepStrictEqual(strays.map((way) => way.split(' → ').at(-1)).sort(), [
      'src/hubs/shared-log.js',
      'src/sync/halves.js',
      'src/sync/link.js',
    ]);
  });

  it('should bring nothing of a host with the dialing side', () => {
    assert.deepStrictEqual(straysOf('src/sync/sync.js', ['src/host/', 'src/hubs/']), []);
  });

  it('should bring no hub of a shared log with a host', () => {
    assert.deepStrictEqual(straysOf('src/host/host.js', ['src/hubs/']), []);
  });

  it('should find the way to a module that is there, so that an empty list means none', () => {
    const strays = straysOf('src/all/all.js', ['src/host/host.js', 'src/hubs/hubs.js']);
    assert.deepStrictEqual(strays, ['src/all/all.js → src/host/host.js', 'src/all/all.js → src/hubs/hubs.js']);
  });
});
