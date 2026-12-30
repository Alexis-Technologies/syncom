'use strict';

// What a unit keeps on the client of a connection for the node it greeted there (src/host/sessions.js `greetedOn`): the
// state of the one unit a test's link dials, undefined where nobody stands.

const greetedOn = (link) => {
  const states = link.client.data.syncom;
  return states === undefined ? undefined : states.values().next().value;
};

module.exports = { greetedOn };
