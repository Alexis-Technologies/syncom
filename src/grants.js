'use strict';

// A list of scopes as a grant: every scope, a few, or every one but a few — what `EXCEPT` marks in it (src/scope.js,
// whose `isInScope` reads it). The one place that takes such a list apart: a check for `'*'` alone would take
// everything but some for everything. Requires scope.js only.

const { GLOBAL_SCOPE, EXCEPT } = require('./scope.js');

/** Whether an entry of a list leaves a scope out of it, and no scope is asked for by it. */
const isException = (entry) => entry.startsWith(EXCEPT);

/** Whether `scopes` is every scope there is, none left out (null too). */
const isEverything = (scopes) => {
  if (!scopes) return true;
  if (!scopes.includes(GLOBAL_SCOPE)) return false;
  for (let i = 0; i < scopes.length; i++) if (isException(scopes[i])) return false;
  return true;
};

/**
 * `scopes` less the ones `taken` (a Set) names, every one where it names `'*'` — `{ kept, gone }`: the list left, and the
 * scopes that were in it.
 */
const lessOf = (scopes, taken) => {
  const kept = [];
  const gone = [];
  const isAllTaken = taken.has(GLOBAL_SCOPE);
  const hasEverything = scopes.includes(GLOBAL_SCOPE) && !isAllTaken;
  for (let i = 0; i < scopes.length; i++) {
    if (isAllTaken ? !isException(scopes[i]) : taken.has(scopes[i])) gone.push(scopes[i]);
    // What was left out of everything is out of a list without being said.
    else if (hasEverything || !isException(scopes[i])) kept.push(scopes[i]);
  }
  if (!hasEverything) return { kept, gone };
  for (const scope of taken) {
    if (kept.includes(EXCEPT + scope)) continue;
    kept.push(EXCEPT + scope);
    if (!gone.includes(scope)) gone.push(scope);
  }
  return { kept, gone };
};

/** The scopes `scopes` leaves out of everything, by their names. */
const exceptionsOf = (scopes) => {
  const names = [];
  for (let i = 0; i < scopes.length; i++) if (isException(scopes[i])) names.push(scopes[i].slice(EXCEPT.length));
  return names;
};

module.exports = { isException, isEverything, lessOf, exceptionsOf };
