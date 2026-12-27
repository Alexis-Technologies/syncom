'use strict';

// A record sid's class: letters, digits, `.`, `_`, `-`, `@`, not starting with a dot, 128 at most — a file name on
// three platforms (src/CLAUDE.md, "A sid is checked where it enters"). What else takes it — a slot's name, a lock's,
// an instance's — asks here: in a module of its own, since src/shape.js would ship whole with an engine's subpath for
// one expression, and four copies of it were held equal by a test. No requires.

const RECORD_SID = /^[A-Za-z0-9_@-][A-Za-z0-9._@-]{0,127}$/;

// The length first: a regular expression flattens a string built by concatenation (a text's reading) before it reads
// its first character.
const isRecordSid = (sid) => typeof sid === 'string' && sid.length <= 128 && RECORD_SID.test(sid);

/** The least of the sids in `holders` (any iterable), in code-unit order — who keeps a value two records hold. */
const leastOf = (holders) => {
  let least = null;
  for (const sid of holders) {
    if (least === null || sid < least) least = sid;
  }
  return least;
};

module.exports = { isRecordSid, leastOf };
