'use strict';

// The ports the examples of the docs listen on. tests/package/docs-examples.test.js RUNS every example, so a port
// an example listens on is a port the gate needs free: one a common service holds by default (a NATS server's
// monitor answers on 8222 — the suite was red on every machine that ran one), or one two examples share (they run
// one after another today; the next runner that runs them at once would meet itself). Read off the files that are
// run — one that is only parsed (`// docs-examples: browser-only (…)`) listens nowhere.

const path = require('node:path');
const { readFileSync, readdirSync } = require('node:fs');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const EXAMPLES = path.join(__dirname, '..', '..', 'docs', 'examples');
const PARSED_ONLY = /^\/\/ docs-examples: (?:browser-only|web-locks) \(.+\)/;
// What a developer's machine and a CI runner commonly have listening: NATS (its clients and its monitor), an object
// store and a PHP-FPM pool (9000), Redis, MongoDB.
const TAKEN = new Map([
  [4222, 'NATS'],
  [8222, 'the NATS monitor'],
  [9000, 'MinIO, PHP-FPM, SonarQube'],
  [6379, 'Redis'],
  [27017, 'MongoDB'],
]);
// A port an example listens on: a server's `port`, `listen(n`, or the argument of a helper that opens one.
const LISTENS = /\bport: (\d{4,5})\b|\blisten\((\d{4,5})\b|\bopenServer\((\d{4,5})\)/g;

const portsOf = (text) => {
  const ports = new Set();
  for (const match of text.matchAll(LISTENS)) ports.add(Number(match[1] ?? match[2] ?? match[3]));
  return ports;
};

describe('the ports of the docs examples', () => {
  const listening = new Map();
  for (const name of readdirSync(EXAMPLES)) {
    if (!name.endsWith('.mjs')) continue;
    const text = readFileSync(path.join(EXAMPLES, name), 'utf8');
    if (PARSED_ONLY.test(text)) continue;
    for (const port of portsOf(text)) {
      if (!listening.has(port)) listening.set(port, []);
      listening.get(port).push(name);
    }
  }

  it('should find the ports the examples that run listen on', () => {
    assert.ok(listening.size >= 8, `${listening.size} ports found: the pattern reads the examples no more`);
    assert.deepStrictEqual(listening.get(8231), ['leader-election-servers.mjs']);
  });

  it('should listen on no port a common service holds by default', () => {
    const met = [];
    for (const port of listening.keys()) {
      if (TAKEN.has(port)) met.push(`${listening.get(port).join(', ')}: ${port} is ${TAKEN.get(port)}'s`);
    }
    assert.deepStrictEqual(met, []);
  });

  it('should give every example that listens a port of its own', () => {
    const shared = [];
    for (const port of listening.keys()) {
      if (listening.get(port).length > 1) shared.push(`${port}: ${listening.get(port).join(', ')}`);
    }
    assert.deepStrictEqual(shared, []);
  });
});
