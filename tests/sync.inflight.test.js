'use strict';

// What is on its way to a peer as something is taken back from it: a page being read, a blob going out, the records
// beside a refusal. The last look at the grant is the last thing before an answer goes.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { attachments } = require('../src/attachments/attachments.js');
const { CURSOR } = require('../src/symbols.js');
const { packOps } = require('../src/sync/wire.js');
const { createServer } = require('../src/testing/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');
const { refusalOf } = require('./utils/refusal.js');

const scope = (id, data) => data.team ?? '*';
const HELLO = { node: 'phone', version: 1, scopes: ['a', 'b'], scoped: true };
const MB = 1024 * 1024;

const open = async (t, options = {}) => {
  const db = await createDatabase({
    engine: memoryEngine(),
    path: 'host',
    logger: false,
    defer: 0,
    ...options,
    sync: { scope, ...options.sync },
  });
  t.after(() => db.close().catch(() => {}));
  return db;
};
// A step of the host's held until it is let go of: `wrap(fn)` in its place, `begun` once it was reached.
const gate = () => {
  const { promise: begun, resolve: begin } = Promise.withResolvers();
  const { promise: opened, resolve: letGo } = Promise.withResolvers();
  const wrap =
    (fn) =>
    async (...args) => {
      const result = await fn(...args);
      begin();
      await opened;
      return result;
    };
  return { begun, letGo, wrap };
};
const greeted = async (host, options = {}, linkOptions = {}) => {
  const unit = host.sync.unit({ access: 'public', scopes: () => ['a', 'b'], query: true, ...options });
  const link = new MemoryLink(unit, { server: createServer(), principal: { id: 'ann' }, ...linkOptions });
  await link.call('syncom/hello', HELLO);
  return link;
};
const teamsOf = (rows) => [...new Set(rows.map((row) => (row.data ?? row).team))].toSorted();

// A host whose reads wait at `held` once they have read: a snapshot's page, the rows of a query.
const reading = async (t) => {
  const host = await open(t);
  for (const team of ['a', 'b']) await host.set(`${team}1`, { $type: 'Task', team });
  const held = gate();
  const { snapshot } = host;
  host.snapshot = held.wrap((options) => snapshot.call(host, options));
  const cursorOf = host[CURSOR];
  // A scoped read walks the cursor's stream: held at its end.
  const waiting = (cursor) =>
    new Proxy(cursor, {
      get: (target, key) => {
        if (key === 'limit') return (...args) => waiting(target.limit(...args));
        if (key !== 'stream') return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
        return async function* (options) {
          yield* target.stream(options);
          await held.wrap(async () => null)();
        };
      },
    });
  Object.defineProperty(host, CURSOR, { value: (...args) => waiting(cursorOf.apply(host, args)) });
  return { host, held };
};
const READS = {
  snapshot: [{}, ({ records }) => teamsOf(records)],
  query: [{ entity: 'Task' }, ({ rows }) => teamsOf(rows)],
  count: [{ entity: 'Task' }, ({ count }) => count],
};

describe('What is on its way as it is taken back', () => {
  it('should not be handed over once it was: a page of a snapshot, the rows of a query, a count', async (t) => {
    const takes = {
      'scopes taken back': (host) => host.sync.revoke('phone', ['a']),
      'a user signed out': (host, link) => link.identify(null),
    };
    for (const [method, [args]] of Object.entries(READS)) {
      for (const [what, take] of Object.entries(takes)) {
        const { host, held } = await reading(t);
        const link = await greeted(host);
        const answer = link.call(`syncom/${method}`, args);
        await held.begun;
        await take(host, link);
        held.letGo();
        await assert.rejects(answer, refusalOf(428, 'HELLO_FIRST'), `${method}, ${what}`);
      }
    }
  });

  it('should go where the peer may have it still: what was read is of the scopes that are left', async (t) => {
    const left = { snapshot: ['b'], query: ['b'], count: 1 };
    for (const [method, [args, seen]] of Object.entries(READS)) {
      const { host, held } = await reading(t);
      const link = await greeted(host);
      const answer = link.call(`syncom/${method}`, { ...args, scopes: ['b'] });
      await held.begun;
      await host.sync.revoke('phone', ['a']);
      held.letGo();
      assert.deepStrictEqual(seen(await answer), left[method], method);
    }
  });

  it('should leave a node that bootstrapped meanwhile with the rest, and with none of it', async (t) => {
    const { host, held } = await reading(t);
    let rights = ['b'];
    const unit = host.sync.unit({ access: 'public', scopes: () => rights });
    const phone = await open(t, {
      path: 'phone',
      sync: { autoStart: false, connect: () => new MemoryLink(unit, { server: createServer() }) },
    });
    phone.sync.on('error', () => {});
    await phone.sync.addNode({ url: 'mem://host', scopes: ['a', 'b'] });
    await phone.sync.start();
    await waitUntil(() => phone.hasRecord('b1'));
    // A scope more is a page of a snapshot.
    rights = ['a', 'b'];
    host.sync.reauthorize();
    await held.begun;
    await host.sync.revoke(phone.nodeId, ['a']);
    held.letGo();
    await waitUntil(() => phone.sync.listNodes()[0].granted?.length === 1 && phone.sync.peers()[0].subscribed);
    await phone.sync.awaitInSync();
    assert.deepStrictEqual(await phone.list(), ['b1']);
  });

  it('should be cut in the middle of a blob whose record is the peer’s no more, and go on for any other', async (t) => {
    const host = await open(t, { plugins: [attachments()] });
    const bytes = new Uint8Array(4 * MB).fill(7);
    const blobs = {};
    for (const team of ['a', 'b']) {
      const sid = await host.insert({ team });
      const { digest } = await host.attachments.put(sid, 'f', team === 'a' ? bytes : bytes.fill(8));
      blobs[team] = { digest, sid, name: 'f' };
    }
    const fetched = async (link, named, take) => {
      const { id } = await link.call('syncom/blob', named);
      let size = 0;
      let isTaken = false;
      const read = async () => {
        for await (const chunk of link.stream(id)) {
          size += chunk.length;
          if (!isTaken) await take(link);
          isTaken = true;
        }
      };
      const code = await read().then(
        () => 'whole',
        (error) => error.code,
      );
      return { code, isWhole: size === 4 * MB };
    };
    const revoke = () => host.sync.revoke('phone', ['a']);
    const mount = () => greeted(host, {}, { streams: true });
    assert.deepStrictEqual(await fetched(await mount(), blobs.b, revoke), { code: 'whole', isWhole: true });
    await host.sync.unrevoke('phone', ['a']);
    assert.deepStrictEqual(await fetched(await mount(), blobs.a, revoke), { code: 499, isWhole: false });
    await host.sync.unrevoke('phone', ['a']);
    // Narrowed for another scope first: it is watched on.
    const twice = async () => {
      await host.sync.revoke('phone', ['b']);
      await host.sync.revoke('phone', ['a']);
    };
    assert.deepStrictEqual(await fetched(await mount(), blobs.a, twice), { code: 499, isWhole: false });
    await host.sync.unrevoke('phone', ['*']);
    const out = (link) => link.identify(null);
    assert.deepStrictEqual(await fetched(await mount(), blobs.a, out), { code: 499, isWhole: false });
    // By its digest alone it is whoever's greeted.
    const any = await greeted(host, { allow: { blob: 'any' } }, { streams: true });
    assert.deepStrictEqual(await fetched(any, blobs.a, revoke), { code: 'whole', isWhole: true });
  });

  it('should let go of a blob going out where the host cannot tell any more whose its record is, and say why', async (t) => {
    const trouble = { isOn: false };
    const lines = [];
    const logger = { debug() {}, info() {}, warn: (line) => lines.push(line), error() {} };
    const asked = (sid, data) => {
      if (trouble.isOn) throw new Error('the rights are away');
      return scope(sid, data);
    };
    const host = await open(t, { logger, plugins: [attachments()], sync: { scope: asked } });
    const sid = await host.insert({ team: 'a' });
    const { digest } = await host.attachments.put(sid, 'f', new Uint8Array(4 * MB).fill(7));
    const link = await greeted(host, {}, { streams: true });
    const { id } = await link.call('syncom/blob', { digest, sid, name: 'f' });
    const read = async () => {
      for await (const chunk of link.stream(id)) {
        assert.ok(chunk.length > 0);
        if (trouble.isOn) continue;
        // Another scope is taken back: the grant is another one, and the record is asked about again.
        trouble.isOn = true;
        await host.sync.revoke('phone', ['b']);
      }
    };
    await assert.rejects(read(), { code: 499 });
    trouble.isOn = false;
    const said = lines.filter((line) => line.event === 'sync.blob.failed');
    assert.deepStrictEqual(
      said.map((line) => [line.operation, line.sid, line.node, line.err.message]),
      [['scope', sid, 'phone', 'the rights are away']],
    );
  });

  it('should not go beside a refusal either: the records of a push are those its peer may read as it is answered', async (t) => {
    const host = await open(t);
    for (const team of ['a', 'b']) await host.set(`${team}1`, { team, secret: team });
    const held = gate();
    const authorizeWrite = held.wrap(() => false);
    const link = await greeted(host, { authorizeWrite, actor: false });
    const op = (team, seq) => {
      const said = { origin: 'phone', scope: team, seq, ts: Date.now() + seq, type: 'set', sid: `${team}1` };
      return { ...said, data: { n: 1 } };
    };
    const pushing = link.call('syncom/push', { ops: packOps([op('a', 1), op('b', 1)]) });
    await held.begun;
    await host.sync.revoke('phone', ['a']);
    held.letGo();
    const { refused, records } = await pushing;
    assert.deepStrictEqual([refused.length, records.map(({ sid }) => sid)], [2, ['b1']]);
  });
});
