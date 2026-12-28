// The README's "Syncing between nodes" (README.md): the two regions below are the blocks it shows, held to them by
// tests/package/readme.test.js. Its hub listens on port 8010 of this machine. tests/package/docs-examples.test.js runs
// it from an empty temporary directory.
import assert from 'node:assert/strict';
import { settle } from '@alexify/syncom/testing';

// #region hub
import { Server, defineRouter } from '@alexify/wrpc';
import { createDatabase } from '@alexify/syncom';
import { sync } from '@alexify/syncom/sync';
import { host } from '@alexify/syncom/host';

const hub = await createDatabase({ path: 'hub', plugins: [sync, host] });
const router = defineRouter({ syncom: hub.sync.unit({ access: 'public' }) });
const server = new Server({ router, host: '127.0.0.1', port: 8010, protocol: 'http' });
await server.listen();
// #endregion hub

// #region node
import { WrpcClient } from '@alexify/wrpc';
import { createWrpcLink } from '@alexify/syncom/wrpc';

// A node — a server, a CLI, a browser tab — with the imports above.
const node = await createDatabase({
  path: 'data',
  plugins: [sync],
  sync: {
    connect: async (peer) => createWrpcLink(await WrpcClient.connect(peer.url, { retry: { attempts: Infinity } })),
  },
});
await node.sync.addNode({ url: 'ws://127.0.0.1:8010/api' });
// #endregion node

const sid = await hub.insert({ from: 'the hub' });
await settle([hub, node], { timeout: 10_000 });
assert.deepEqual(await node.get(sid), { from: 'the hub' });
await node.close();
await hub.close();
await server.close();
