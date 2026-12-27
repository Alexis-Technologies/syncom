'use strict';

// A hub in a thread of its own (tests/wrpc.auth.test.js): a database, the unit whose user's scopes are the session's
// (`{ id, scopes }`), and a server on the port the thread was given, its sessions and its backplane the ones every
// thread of the application has (`host.shared`). `admin` is what the test says from another thread.

const { Server, defineRouter, procedure } = require('@alexify/wrpc');
const { bearerTransport } = require('@alexify/wrpc/auth');
const { serveWorker } = require('@alexify/wrpc/worker');
const { createDatabase, memoryEngine } = require('../../src/all/all.js');

module.exports = serveWorker(async (host) => {
  const scope = (id, data) => data.team ?? '*';
  const hub = await createDatabase({ engine: memoryEngine(), path: 'hub', logger: false, sync: { scope } });
  const { store } = host.shared.sessions;
  const router = defineRouter({
    syncom: hub.sync.unit({ scopes: (principal) => principal.scopes }),
    admin: {
      insert: procedure({ handler: (context, data) => hub.insert(data) }),
      hosted: procedure({ handler: async () => hub.sync.sessions().map(({ principals }) => principals) }),
      change: procedure({
        handler: async (context, { token, state }) => {
          await store.set(token, state, { subject: state.id });
          return true;
        },
      }),
      recheck: procedure({
        handler: async (context, where) => {
          await context.server.recheck(where);
          return true;
        },
      }),
      revoke: procedure({
        handler: async (context, where) => {
          await context.server.revoke(where);
          return true;
        },
      }),
    },
  });
  return new Server({
    router,
    protocol: 'http',
    logger: false,
    workers: host.workers,
    ...host.listen,
    ...host.shared,
    sessions: { ...host.shared.sessions, transport: bearerTransport() },
    auth: { revalidate: 0 },
  });
});
