/**
 * Replication between nodes over an in-process link (tests/utils/memory-link.js
 * — JSON across the boundary, like a wrpc client, no socket): how long a
 * write on one node takes to be applied two hops away, what a host pays to
 * serve a snapshot page, what a new node pays to bootstrap from a host with
 * thousands of records, and what the host's live feed costs when every op
 * is another scope's.
 *
 * Writes go to a temp directory that is removed on exit.
 *
 * Run with `node bench/sync.js` or `pnpm bench`.
 */

'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { bench } = require('./support/harness.js');
const { createDatabase } = require('../src/all/all.js');
const { MemoryLink } = require('../tests/utils/memory-link.js');
const { PROTOCOL } = require('../src/sync/protocol.js');
const { packOps } = require('../src/sync/wire.js');

const record = { name: 'Example', email: 'example@example.com', hits: 0 };

// Nodes by name; a node dials `mem://<name>` and gets the host's unit.
const createNodes = async (root, names, options = {}) => {
  const units = new Map();
  const connect = (node) => new MemoryLink(units.get(node.url.slice('mem://'.length)));
  const nodes = new Map();
  for (const name of names) {
    const storage = await createDatabase({
      path: path.join(root, name),
      logger: false,
      ...options,
      sync: { connect, autoStart: false, ...options.sync },
    });
    nodes.set(name, storage);
    units.set(name, storage.sync.unit({ access: 'public' }));
  }
  return { nodes, units };
};

const applied = (storage) => new Promise((resolve) => storage.once('change', resolve));

// Pages of 500 `set` ops a peer pushes to `host`, over 100 records of the peer's scope.
const benchPush = async (label, host, data) => {
  const { scope } = data;
  const link = new MemoryLink(host.sync.unit({ access: 'public', scopes: '*' }));
  const scopes = scope === undefined ? ['*'] : [scope];
  await link.call('syncom/hello', { node: 'pusher', version: PROTOCOL, scopes, scoped: true });
  let seq = 0;
  const page = () => {
    const ops = [];
    for (let i = 0; i < 500; i++) {
      seq++;
      const op = { origin: 'pusher', seq, ts: Date.now(), type: seq > 100 ? 'set' : 'write', sid: `p-${seq % 100}` };
      op.data = seq > 100 ? { n: seq } : { ...data, n: seq };
      if (scope !== undefined) op.scope = scope;
      ops.push(op);
    }
    return { ops: packOps(ops) };
  };
  await bench(label, () => link.call('syncom/push', page()), { warmup: 20 });
};

const main = async () => {
  console.log(`Sync benchmark — Node ${process.version}\n`);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'syncom-bench-sync-'));
  try {
    // A → B → C: a write on A is pushed to B and relayed to C.
    const { nodes } = await createNodes(root, ['A', 'B', 'C']);
    const [A, B, C] = ['A', 'B', 'C'].map((name) => nodes.get(name));
    await A.sync.addNode({ url: 'mem://B' });
    await B.sync.addNode({ url: 'mem://C' });
    await A.sync.start();
    await B.sync.start();
    let n = 0;
    await bench(
      'write on A, applied on B (one hop)',
      async () => {
        const seen = applied(B);
        await A.set(`a-${++n}`, record);
        await seen;
      },
      { warmup: 10 },
    );
    await bench(
      'write on A, applied on C (two hops)',
      async () => {
        const seen = applied(C);
        await A.set(`a-${++n}`, record);
        await seen;
      },
      { warmup: 10 },
    );
    await bench(
      'update on A, applied on C (two hops)',
      async () => {
        const seen = applied(C);
        await A.update('a-1', { hits: n++ });
        await seen;
      },
      { warmup: 10 },
    );
    for (const storage of [A, B, C]) await storage.close();

    // A host with thousands of records whose log is compacted — a fresh node
    // cannot resume from it and bootstraps from a snapshot: one page served,
    // and a whole join.
    const many = 2000;
    const { nodes: hosts, units } = await createNodes(root, ['H'], {
      sync: { log: { rollAfter: 50 }, retention: { ops: 200 } },
    });
    const H = hosts.get('H');
    for (let i = 0; i < many; i++) await H.set(`h-${i}`, { ...record, i });
    await bench(`snapshot — one page of 500 out of ${many} (host side)`, () => H.snapshot({ limit: 500 }), {
      warmup: 5,
    });
    let joins = 0;
    await bench(
      `bootstrap — a new node joins a host of ${many} records`,
      async () => {
        const dir = path.join(root, `joiner-${++joins}`);
        const connect = () => new MemoryLink(units.get('H'));
        const joiner = await createDatabase({ path: dir, logger: false, sync: { connect, autoStart: false } });
        const done = new Promise((resolve) => joiner.sync.once('bootstrap', resolve));
        await joiner.sync.addNode({ url: 'mem://H' });
        await joiner.sync.start();
        await done;
        await joiner.close();
        await fs.rm(dir, { recursive: true, force: true });
      },
      { warmup: 1, measureMs: 3000 },
    );

    // What a node that greets costs its host: whose it is and what was taken back from it, read from the medium.
    const greeted = H.sync.unit({ access: 'public', scopes: () => ['*'] });
    let hellos = 0;
    await bench('hello — a node of a user greets and leaves', async () => {
      const link = new MemoryLink(greeted, { principal: { id: 'ann' } });
      await link.call('syncom/hello', { node: `n-${++hellos % 100}`, version: PROTOCOL });
      link.close();
    });

    // The live feed under scopes: a subscriber of scope `a` while the host
    // appends ops of scope `b` only — every append wakes the feed, which
    // moves its cursor past the op and sends nothing.
    const scoped = await createDatabase({
      path: path.join(root, 'scoped'),
      logger: false,
      sync: { autoStart: false, scope: (id, data) => data.scope ?? '*' },
    });
    const unit = scoped.sync.unit({ access: 'public', scopes: '*' });
    const link = new MemoryLink(unit);
    await link.call('syncom/hello', { node: 'listener', version: PROTOCOL, scopes: ['a'], scoped: true });
    link.subscribe('syncom/changes', { scopes: ['a'] }, { onData() {} });
    let k = 0;
    await bench(
      "append of another scope's op while a scoped feed listens",
      () => scoped.set(`b-${++k}`, { scope: 'b' }),
      {
        warmup: 20,
      },
    );

    // What a host pays for a page a peer pushes, and what holding every op of it to the scope of its record adds.
    await benchPush('push — a page of 500 ops', H, {});
    await benchPush('push — a page of 500 ops, a host that scopes its records', scoped, { scope: 'a' });
    await scoped.close();
    await H.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
