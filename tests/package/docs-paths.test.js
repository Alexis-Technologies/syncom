'use strict';

// What the agent and contributor guides say about the code holds: every
// `src/…` path they name exists, and every "no requires" / "requires X only"
// a layout line of CLAUDE.md claims is what the file requires.

const path = require('node:path');
const { readFileSync, existsSync, readdirSync, statSync } = require('node:fs');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..', '..');

// Every CLAUDE.md of the repository: the root's and the nested ones it indexes.
const notes = () => {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(path.join(ROOT, dir))) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const rel = dir === '' ? name : `${dir}/${name}`;
      if (statSync(path.join(ROOT, rel)).isDirectory()) walk(rel);
      else if (name === 'CLAUDE.md') out.push(rel);
    }
  };
  walk('');
  return out.sort();
};

// The skills are alexiskills', linked from node_modules (CLAUDE.md, Skills): their paths are other projects'.
const guides = () => [...notes(), 'CONTRIBUTING.md', 'SECURITY.md'];

describe('docs paths', () => {
  it('should find every src/ path the guides name', () => {
    const missing = [];
    for (const guide of guides()) {
      const text = readFileSync(path.join(ROOT, guide), 'utf8');
      for (const match of text.matchAll(/src\/[A-Za-z0-9_./-]+\.(?:js|ts)/g)) {
        if (match[0].includes('<')) continue;
        if (!existsSync(path.join(ROOT, match[0]))) missing.push(`${guide}: ${match[0]}`);
      }
    }
    assert.deepStrictEqual(missing, []);
  });

  it('should require of a file what a CLAUDE.md layout line says it requires', () => {
    // A layout entry: a line naming a path at its start, and the indented lines that continue it.
    const entries = [];
    let current = null;
    let lines = [];
    for (const note of notes()) {
      const text = readFileSync(path.join(ROOT, note), 'utf8');
      const start = text.indexOf('## Layout');
      if (start === -1) continue;
      const end = text.indexOf('\n## ', start + 1);
      lines = lines.concat(text.slice(start, end === -1 ? text.length : end).split('\n'), ['']);
    }
    for (const line of lines) {
      if (/^src\/\S+\.js/.test(line)) {
        if (current !== null) entries.push(current);
        current = line;
      } else if (current !== null && /^\s{10,}\S/.test(line)) current += ` ${line.trim()}`;
      else {
        if (current !== null) entries.push(current);
        current = null;
      }
    }
    if (current !== null) entries.push(current);
    const wrong = [];
    for (const entry of entries) {
      const file = entry.match(/^(src\/\S+\.js)/)[1];
      if (!existsSync(path.join(ROOT, file)) || !statSync(path.join(ROOT, file)).isFile()) continue;
      const required = [];
      for (const match of readFileSync(path.join(ROOT, file), 'utf8').matchAll(/require\('(\.[^']+)'\)/g)) {
        required.push(path.basename(match[1], '.js'));
      }
      if (/no requires/.test(entry) && required.length > 0) wrong.push(`${file}: "no requires", requires ${required}`);
      const only = entry.match(/requires ([^—;()]*?) only/);
      if (only !== null) {
        const listed = new Set();
        for (const name of only[1].matchAll(/([a-z0-9-]+)(?:\.js)?/g)) listed.add(name[1]);
        for (const name of required) if (!listed.has(name)) wrong.push(`${file}: "${only[0]}", requires ${name} too`);
      }
    }
    assert.deepStrictEqual(wrong, []);
  });

  // A module's header says what it requires — "Requires a.js, b.js and c.js only", "No requires beyond ../a.js and
  // ./b.js", "no requires" — and the file does: a require added without its word in the header is caught here, as a
  // layout line's is above. A clause runs over the dots of its file names and of a relative path (`a.js`, `./a.js`,
  // `../b/c.js`: a dot with a letter, a slash or a dot behind it) and ends where its sentence does — at the first
  // `only` or `alone`, at a `;`, at a full stop. (The pattern once stopped at ANY dot — and every file name has
  // one — so it read the clauses that name a single file and passed over every clause that names two or more,
  // and every "no requires beyond a.js": 47 headers read of 108, and 35 requires no header named.) "No requires" is
  // a claim wherever a header says it. A clause that names no file ("no requires beyond the core's") is prose, not
  // checked.
  it('should require of a module what its header says it requires', () => {
    const wrong = [];
    let checked = 0;
    // The clauses that name two files or more: what a pattern that stops at a file name's dot would never read.
    let several = 0;
    const DOT = String.raw`\.(?=[A-Za-z./])`;
    const ONLY = new RegExp(String.raw`\b[Rr]equires ((?:[^.;]|${DOT})*?\.js(?:[^.;]|${DOT})*?) (?:only|alone)\b`);
    const NONE = new RegExp(String.raw`\b[Nn]o requires\b(?: beyond ((?:[^.;:]|${DOT})*))?`);
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith('.js')) check(full);
      }
    };
    const check = (full) => {
      const lines = readFileSync(full, 'utf8').split('\n');
      const header = [];
      for (let i = 1; i < lines.length; i++) {
        if (lines[i].startsWith('//')) header.push(lines[i].slice(2).trim());
        else if (header.length > 0 || lines[i].trim() !== '') break;
      }
      const text = header.join(' ');
      const only = text.match(ONLY);
      const beyond = text.match(NONE);
      let listed = null;
      if (only !== null) listed = only[1];
      else if (beyond !== null && (beyond[1] === undefined || /\.js/.test(beyond[1]))) listed = beyond[1] ?? '';
      if (listed === null) return;
      checked++;
      const names = new Set();
      for (const match of listed.matchAll(/([a-z0-9-]+)\.js/g)) names.add(match[1]);
      if (names.size >= 2) several++;
      for (const match of readFileSync(full, 'utf8').matchAll(/require\('(\.[^']+)'\)/g)) {
        const required = path.basename(match[1], '.js');
        if (!names.has(required)) {
          const said = (only ?? beyond)[0].trim();
          wrong.push(`${path.relative(ROOT, full)}: the header says "${said}", requires ${required} too`);
        }
      }
    };
    walk(path.join(ROOT, 'src'));
    // Close under what the headers of src/ say today (108, 53 of them naming several files): a pattern that reads
    // fewer is a pattern that broke, and it would pass every header it no longer reads. Said first: what a broken
    // pattern finds wrong is noise.
    assert.ok(checked >= 100, `${checked} headers checked`);
    assert.ok(several >= 50, `${several} headers that name several files checked`);
    assert.deepStrictEqual(wrong, []);
  });

  it('should find every src/ path a comment in src/ or a declaration file names', () => {
    const missing = [];
    const check = (full) => {
      for (const match of readFileSync(full, 'utf8').matchAll(/src\/[A-Za-z0-9_./-]+\.js/g)) {
        if (!existsSync(path.join(ROOT, match[0]))) missing.push(`${path.relative(ROOT, full)}: ${match[0]}`);
      }
    };
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith('.js') || full.endsWith('.d.ts')) check(full);
      }
    };
    walk(path.join(ROOT, 'src'));
    for (const name of ['index.d.ts', 'browser.d.ts']) check(path.join(ROOT, name));
    assert.deepStrictEqual(missing, []);
  });

  // A matrix cell's `source` is what it was decided from: a path of this
  // repository there exists. A segment that names another package
  // (`@alexify/wrpc@3.1.0 src/…`) is that package's path, not ours.
  it('should find every path the syncom column of a comparison matrix cites', () => {
    const missing = [];
    const pattern = /(?<![\w./@-])((?:src|tests|docs|bench|scripts)\/[\w./-]*\w|[\w-]+\.(?:md|json))(?::[\d,-]+)?/g;
    // The paths a cell's source cites, the segments of another package left out.
    const cited = (source) => {
      const paths = [];
      for (const segment of source.split('; ')) {
        if (segment.startsWith('@')) continue;
        for (const match of segment.matchAll(pattern)) paths.push(match[1]);
      }
      return paths;
    };
    for (const name of ['comparison', 'comparison-rxdb', 'comparison-crdt']) {
      const matrix = JSON.parse(readFileSync(path.join(ROOT, 'docs', `${name}.json`), 'utf8'));
      let syncom = null;
      for (const library of matrix.libraries) if (library.id === 'syncom') syncom = library;
      assert.ok(syncom, `${name}.json has a syncom column`);
      for (const id of Object.keys(syncom.cells)) {
        const source = syncom.cells[id].source;
        if (typeof source !== 'string') continue;
        for (const file of cited(source)) {
          if (!existsSync(path.join(ROOT, file))) missing.push(`${name}.json ${id}: ${file}`);
        }
      }
    }
    assert.deepStrictEqual(missing, []);
  });

  // A note names the code by its identifiers, and a rename leaves the old name behind: `blobEntry` and `blobUrl`
  // stood in a note long after the code called them `blobHeld` and `attachment` (review №8, M-6), and the core's
  // named four functions that were gone. Every camelCase name a note puts in backticks is a word of the sources,
  // of the types, of the tests' helpers or of a config — or one of the few that are another package's.
  it('should find every identifier a CLAUDE.md names in backticks among the words of the code', () => {
    // wrpc's option, the AWS SDK client's, RxDB's: named where syncom's own behaviour is set against them.
    const FOREIGN = new Set(['streamIdleTimeout', 'systemClockOffset', 'awaitBeforeReads']);
    const words = new Set();
    const WORD = /[#A-Za-z_$][A-Za-z0-9_$]*/g;
    const read = (file) => {
      for (const word of readFileSync(path.join(ROOT, file), 'utf8').match(WORD) ?? []) words.add(word);
    };
    const walk = (dir) => {
      for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const file = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(file);
        else if (/\.(js|mjs|d\.ts)$/.test(entry.name)) read(file);
      }
    };
    for (const dir of ['src', 'tests/utils', 'tests/suites', 'scripts', 'bench/support']) walk(dir);
    for (const file of ['index.d.ts', 'browser.d.ts', 'package.json', '.oxfmtrc.json', '.oxlintrc.json']) read(file);
    const NAMED = /`(#?[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*)(?:\(\))?`/g;
    const missing = [];
    let checked = 0;
    for (const note of notes()) {
      for (const match of readFileSync(path.join(ROOT, note), 'utf8').matchAll(NAMED)) {
        const name = match[1];
        checked++;
        if (FOREIGN.has(name) || words.has(name) || words.has(name.replace(/^#/, ''))) continue;
        missing.push(`${note}: \`${name}\``);
      }
    }
    assert.ok(checked > 500, `${checked} names checked`);
    assert.deepStrictEqual(missing, []);
  });

  // Three places went on describing the seal of a blob as 28 bytes long after it was 1 084 (review №8, G-1): the
  // guard on INVARIANTS.md compares titles, not what a row says. Wherever the reference or an invariant says how
  // many bytes stand beside MAX_STORED_BYTES, it is what the constant adds to MAX_BLOB_BYTES.
  it('should say beside MAX_STORED_BYTES the bytes the seal adds, as the constants have them', () => {
    const { MAX_BLOB_BYTES, MAX_STORED_BYTES } = require('../../src/blobs/door.js');
    const added = MAX_STORED_BYTES - MAX_BLOB_BYTES;
    const BYTES = /(\d[\d  ]*\d|\d)[  ]bytes/g;
    const AROUND = 200;
    const files = ['INVARIANTS.md'];
    for (const name of readdirSync(path.join(ROOT, 'docs', 'reference'))) {
      if (name.endsWith('.md')) files.push(`docs/reference/${name}`);
    }
    const wrong = [];
    let checked = 0;
    for (const file of files) {
      const text = readFileSync(path.join(ROOT, file), 'utf8');
      for (let at = text.indexOf('MAX_STORED_BYTES'); at !== -1; at = text.indexOf('MAX_STORED_BYTES', at + 1)) {
        const around = text.slice(Math.max(at - AROUND, 0), at + AROUND);
        for (const match of around.matchAll(BYTES)) {
          checked++;
          const said = Number(match[1].replace(/[  ]/g, ''));
          if (said !== added) wrong.push(`${file}: ${match[0]} beside MAX_STORED_BYTES, which adds ${added}`);
        }
      }
    }
    assert.ok(checked >= 3, `${checked} numbers checked`);
    assert.deepStrictEqual(wrong, []);
  });

  // The notes are split by folder: the root indexes every nested CLAUDE.md, and
  // none grows past what an agent reads at once (src/CLAUDE.md, the core's, is
  // the one allowed more).
  it('should index every nested CLAUDE.md in the root one, and keep each within its length', () => {
    const root = readFileSync(path.join(ROOT, 'CLAUDE.md'), 'utf8');
    const unlisted = [];
    const long = [];
    // src/CLAUDE.md: 560 → 600 with the catalog derived from the records and the tombstones (review №6, E1.5; 2026-11-02).
    const limits = new Map([
      ['CLAUDE.md', 250],
      ['src/CLAUDE.md', 600],
    ]);
    for (const note of notes()) {
      const length = readFileSync(path.join(ROOT, note), 'utf8').split('\n').length;
      const limit = limits.get(note) ?? 300;
      if (length > limit) long.push(`${note}: ${length} lines, past ${limit}`);
      if (note !== 'CLAUDE.md' && !root.includes(`](./${note})`)) unlisted.push(note);
    }
    assert.ok(notes().length > 5, 'the notes are split');
    assert.deepStrictEqual(unlisted, []);
    assert.deepStrictEqual(long, []);
  });
});
