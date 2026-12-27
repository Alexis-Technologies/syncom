'use strict';

// Scopes: a record belongs to one (`'*'`, the global scope, by default), a
// peer asks for a list, and an op reaches a peer when its scope is global,
// the peer takes everything, or the peer named the scope. A list that takes
// everything may leave scopes out of it: `['*', '@a']` is every scope but `a`
// — what is left of a grant of everything once `a` was taken back. No scope's
// name has an `@` in it, so the mark is never one. One definition, used by
// the log, the storage and the sync manager. No requires.

const GLOBAL_SCOPE = '*';
const EXCEPT = '@';

const isInScope = (scope, scopes) => {
  if (!scopes || scope === GLOBAL_SCOPE || scopes.includes(scope)) return true;
  return scopes.includes(GLOBAL_SCOPE) && (scopes.length === 1 || !scopes.includes(EXCEPT + scope));
};

// An op without a `scope` is in the global one.
const isOpInScope = (op, scopes) => isInScope(op.scope ?? GLOBAL_SCOPE, scopes);

module.exports = { GLOBAL_SCOPE, EXCEPT, isInScope, isOpInScope };
