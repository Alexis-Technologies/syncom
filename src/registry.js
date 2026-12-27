'use strict';

// The writers open in this process, by the medium they store through and their path: what tells a second open of a
// database this process holds already before its engine is opened — the lock key would refuse it too, but only after
// the engine opened, and not under `lock: false` — and what `closeDuplicates` closes first (a module reloaded by a
// dev server opens its database again while the instance before it is still open). The medium is the engine given,
// else the backend the files engine is made over, which is one object for every default open. A follower and an
// instance opened with `lock: false` are not kept: neither holds the database. No requires.

const BY_MEDIUM = new WeakMap();

const pathsOf = (medium) => {
  let paths = BY_MEDIUM.get(medium);
  if (paths === undefined) BY_MEDIUM.set(medium, (paths = new Map()));
  return paths;
};

/** The writer of this process open at `path` over `medium`, or null. */
const openAt = (medium, path) => BY_MEDIUM.get(medium)?.get(path)?.instance ?? null;

/**
 * What settles once the open of the writer held at `path` over `medium` is done, whichever way, or null: a writer is
 * held from its lock on, before its open is whole, and judged as a duplicate before then it was half made — its
 * `stats()` read a log not there yet, and `closeDuplicates` closed it in the middle of its open.
 */
const openingAt = (medium, path) => BY_MEDIUM.get(medium)?.get(path)?.opening ?? null;

/** Holds `path` over `medium` for `instance` (`opening` its open): what `openAt` answers until `forget`. */
const hold = (medium, path, instance, opening = null) => {
  pathsOf(medium).set(path, { instance, opening });
};

/** Lets go of `path` over `medium`, where `instance` holds it still. */
const forget = (medium, path, instance) => {
  const paths = BY_MEDIUM.get(medium);
  if (paths?.get(path)?.instance === instance) paths.delete(path);
};

module.exports = { openAt, openingAt, hold, forget };
