'use strict';

// A suite over packages that may not be installed (an editor's modules, jsdom) is skipped where they are not, and
// there alone: a package that is there and fails to load — a broken import, a stub of the DOM it stopped taking —
// fails the file. A `catch` that took any error for an absent package skipped the whole suite under a green check.

/** What `load()` answers, or null where one of the packages `names` is not installed; any other error is thrown. */
const optional = (names, load) => {
  try {
    return load();
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    for (const name of names) if (error.message.includes(`'${name}'`)) return null;
    throw error;
  }
};

module.exports = { optional };
