'use strict';

// Time as the tests need it, in two kinds that are never mixed.
//
// `later(...nodes)`: before a write that must be stamped after every stamp the given nodes hold. Two nodes' clocks
// are independent, and a node's next stamp is `max(Date.now(), last + 1)` (src/vector.js): a few writes of one node
// in one millisecond leave its clock ahead of the wall, and a 3 ms timer moved the wall by 2 ms about once in eighty
// tries (measured, review №12) — a tie of two stamps, which the origins decide, and the convergence suite went red. So
// the wall clock itself is waited for, until it is past the newest stamp any of the nodes holds (`stats().log.latestTs`).
//
// `turn(ms)`: the event loop let run — a fuzz's interleaving, or the quiet before a test asserts that nothing more
// came. Never to order two nodes' writes (that is `later`), and never for a delivery a test can name (`waitUntil`).

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const newestOf = (nodes) => {
  let newest = 0;
  for (const node of nodes) {
    const ts = node.stats().log.latestTs;
    if (typeof ts === 'number' && ts > newest) newest = ts;
  }
  return newest;
};

/** Resolves once `Date.now()` is past every stamp the nodes hold, and past the moment it was called. */
const later = async (...nodes) => {
  const past = Math.max(newestOf(nodes), Date.now());
  while (Date.now() <= past) await sleep(1);
};

/** The event loop let run for `ms` (3 by default). */
const turn = (ms = 3) => sleep(ms);

module.exports = { later, turn };
