'use strict';

// Whether a regular expression's source is safe to run over a peer's rows, and the bound it then runs under. What a
// host serving `query` under `regex: 'safe'` asks of a `$regex` before it compiles it (src/sync/reads.js); the rest of
// a pattern is the engine's to judge. A scan of the source, never a compile: a character class is skipped whole, an
// escape with the character it escapes. Refused: a quantified group with a quantifier or an alternation inside it
// (`(a+)+`, `(a|aa)*`, `(\w+\s?)+`), a backreference (`\1`, `\k<name>`), a lookaround (`(?=`, `(?!`, `(?<=`,
// `(?<!`), more than one unbounded quantifier (`*`, `+`, `{n,}` and `{n,m}` past BOUNDED) — `a*a*a*a*a*b` took 25 s
// over 150 characters, each one more is a power more — and more than MAX_QUANTIFIERS quantifiers in all (`a?` many
// times over is exponential). What passes is at worst quadratic in the text it reads — `/a*b/` took 4 s over 100 000
// characters — so the host runs it over a value's first MATCHED_PREFIX characters alone (`boundRegex`, PREFIX, read
// by src/query/cursor.js). No requires: shared by both halves.

const QUANTIFIER = new Set(['*', '+', '?', '{']);
const COUNTED = /^\{(\d+)(,(\d*))?\}/;
const BOUNDED = 16;
const MAX_QUANTIFIERS = 8;
const MATCHED_PREFIX = 1000;
// What a RegExp carries for its matcher to read a value's first characters alone: a registry symbol, so src/query
// cursor.js and cache.js read it with no require, and no JSON — no peer — can set it.
const PREFIX = Symbol.for('syncom.regexPrefix');

// A quantifier at `i`: its length in the source, and whether it is unbounded — or null where `{` is no quantifier.
const quantifierAt = (source, i) => {
  const character = source[i];
  if (character !== '{') return { length: source[i + 1] === '?' ? 2 : 1, unbounded: character !== '?' };
  const counted = COUNTED.exec(source.slice(i));
  if (counted === null) return null;
  const isOpen = counted[2] !== undefined && counted[3] === '';
  const upper = counted[2] === undefined ? Number(counted[1]) : Number(counted[3]);
  const length = counted[0].length + (source[i + counted[0].length] === '?' ? 1 : 0);
  return { length, unbounded: isOpen || upper > BOUNDED };
};

/** True where `source` passes every rule above. */
const safeRegex = (source) => {
  if (typeof source !== 'string') return false;
  // One frame per open group: whether a quantifier or an alternation was seen inside it.
  const groups = [];
  // Whether the last token closed a group that held either: a quantifier right after it nests or alternates.
  let isClosedAmbiguous = false;
  let unbounded = 0;
  let quantifiers = 0;
  for (let i = 0; i < source.length; i++) {
    const character = source[i];
    if (character === '\\') {
      const next = source[i + 1];
      if (next === undefined) return false;
      if ((next >= '1' && next <= '9') || next === 'k') return false;
      i++;
      isClosedAmbiguous = false;
      continue;
    }
    if (character === '[') {
      // A class: to its closing bracket, an escape taken with its character.
      for (i++; i < source.length && source[i] !== ']'; i++) {
        if (source[i] === '\\') i++;
      }
      isClosedAmbiguous = false;
      continue;
    }
    if (character === '(') {
      if (source[i + 1] === '?') {
        const kind = source[i + 2];
        if (kind === '=' || kind === '!') return false;
        if (kind === '<' && (source[i + 3] === '=' || source[i + 3] === '!')) return false;
        // `(?:` and `(?<name>`: the group's opening, not a quantifier.
        i += 2;
      }
      groups.push(false);
      isClosedAmbiguous = false;
      continue;
    }
    if (character === ')') {
      isClosedAmbiguous = groups.pop() ?? false;
      continue;
    }
    if (character === '|') {
      for (let j = 0; j < groups.length; j++) groups[j] = true;
      isClosedAmbiguous = false;
      continue;
    }
    const quantifier = QUANTIFIER.has(character) ? quantifierAt(source, i) : null;
    if (quantifier === null) {
      isClosedAmbiguous = false;
      continue;
    }
    if (isClosedAmbiguous) return false;
    if (quantifier.unbounded) unbounded++;
    quantifiers++;
    if (unbounded > 1 || quantifiers > MAX_QUANTIFIERS) return false;
    for (let j = 0; j < groups.length; j++) groups[j] = true;
    i += quantifier.length - 1;
    isClosedAmbiguous = false;
  }
  return true;
};

// A pattern from the wire as the cursor runs it: compiled once, over a value's first MATCHED_PREFIX characters.
const boundRegex = (source, flags) => {
  const regex = new RegExp(source, flags);
  regex[PREFIX] = MATCHED_PREFIX;
  return regex;
};

module.exports = { MATCHED_PREFIX, PREFIX, safeRegex, boundRegex };
