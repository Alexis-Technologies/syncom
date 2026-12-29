'use strict';

// The life of a database in its log: an open and a close, at `debug`, and the step of an open that takes long, at
// `warn`, while it runs; a node greeted and lost, on both ends, at `debug`; a state fetched whole and records forgotten
// here by no op, at `info`. One line each, and none a call, a page or an op.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { createServer } = require('../src/testing/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { waitUntil } = require('./utils/mesh.js');

// A logger that keeps its lines: `of(...events)` answers those of the events, in order, the level first, without the
// database's name and the time taken, which are checked.
const listening = () => {
  const lines = [];
  const keep = (level) => (line) => void lines.push({ level, ...line });
  const of = (...events) => {
    const found = [];
    for (const { db, ms, ...line } of lines) {
      if (!events.includes(line.event)) continue;
      assert.strictEqual(typeof db, 'string');
      assert.ok(ms === undefined || (Number.isInteger(ms) && ms >= 0));
      found.push(line);
    }
    return found;
  };
  return { of, logger: { debug: keep('debug'), info: keep('info'), warn: keep('warn'), error: keep('error') } };
};
const openAt = async (t, options = {}) => {
  const db = await createDatabase({ engine: memoryEngine(), path: 'app', logger: false, defer: 0, ...options });
  t.after(() => db.close().catch(() => {}));
  return db;
};
const turn = () => new Promise((resolve) => setImmediate(resolve));

describe('The life of a database in its log', () => {
  it('should say an open and a close, what was replayed and what is there', async () => {
    const engine = memoryEngine();
    const heard = listening();
    const LIFE = ['open.start', 'open.done', 'close.done'];
    const options = { engine, path: 'app', logger: heard.logger, defer: 0 };
    const first = await createDatabase(options);
    for (let i = 0; i < 3; i++) await first.set(`k${i}`, { n: i });
    await first.delete('k0');
    await first.close();
    const begun = { level: 'debug', event: 'open.start', path: 'app', engine: 'memory', writers: 'one' };
    const done = { level: 'debug', event: 'open.done', path: 'app' };
    const closed = { level: 'debug', event: 'close.done', path: 'app' };
    assert.deepStrictEqual(heard.of(...LIFE), [
      { ...begun, readOnly: false },
      { ...done, rows: 0, replayed: 0 },
      closed,
    ]);
    // A follower, opened over what is there: a tombstone is a row.
    const second = listening();
    const follower = await createDatabase({ ...options, logger: second.logger, readOnly: true });
    await follower.close();
    assert.deepStrictEqual(second.of(...LIFE), [
      { ...begun, readOnly: true },
      { ...done, rows: 3, replayed: 0 },
      closed,
    ]);
    // An open that fails is begun and never done: its error is the caller's.
    const third = listening();
    const refused = createDatabase({ ...options, logger: third.logger, name: 'another' });
    await assert.rejects(refused, { code: 'ALX_ERR_NAME_MISMATCH' });
    assert.deepStrictEqual(
      third.of(...LIFE).map((line) => line.event),
      ['open.start'],
    );
  });

  it('should say of a step of its open that it takes long, which, and open once it is done', async (t) => {
    const inner = memoryEngine();
    const first = await createDatabase({ engine: inner, path: 'app', logger: false, defer: 0 });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const heard = listening();
    // The medium answers late.
    const gate = Promise.withResolvers();
    const slow = { ...inner, open: async (...args) => gate.promise.then(() => inner.open(...args)) };
    const lock = { mode: 'wait', poll: 1000, timeout: 60_000 };
    const opening = createDatabase({ engine: slow, path: 'app', logger: heard.logger, defer: 0, lock });
    await turn();
    t.mock.timers.tick(4999);
    assert.deepStrictEqual(heard.of('open.step.slow'), []);
    t.mock.timers.tick(1);
    const line = { level: 'warn', event: 'open.step.slow', path: 'app' };
    assert.deepStrictEqual(heard.of('open.step.slow'), [{ ...line, step: 'the engine' }]);
    gate.resolve();
    // Then the lock another instance holds: once, however long it is waited for.
    for (let i = 0; i < 20; i++) {
      for (let k = 0; k < 5; k++) await turn();
      t.mock.timers.tick(1000);
    }
    assert.deepStrictEqual(heard.of('open.step.slow').slice(1), [{ ...line, step: 'the lock' }]);
    await first.close();
    const state = { isOpen: false };
    void opening.then(() => (state.isOpen = true));
    for (let i = 0; i < 100 && !state.isOpen; i++) {
      await turn();
      t.mock.timers.tick(1000);
    }
    t.mock.timers.reset();
    await (await opening).close();
    assert.strictEqual(heard.of('open.step.slow').length, 2);
  });
});

describe('The life of a node’s connection in both logs', () => {
  const scope = (sid, data) => data.team ?? '*';
  // A host of two teams' records, and a phone that asks for both.
  const pair = async (t) => {
    const host = listening();
    const phone = listening();
    // Its log lets go of all but the last ops: who comes with no cursor fetches the state.
    const sync = { scope, retention: { ops: 1 }, log: { rollAfter: 1 } };
    const hosted = await openAt(t, { path: 'host', logger: host.logger, sync });
    for (const team of ['a', 'b']) {
      for (let i = 0; i < 3; i++) await hosted.set(`${team}${i}`, { team, n: i });
    }
    const unit = hosted.sync.unit({ access: 'public', scopes: '*' });
    const links = [];
    const connect = () => {
      const link = new MemoryLink(unit, { server: createServer(), principal: { id: 'ann' } });
      links.push(link);
      return link;
    };
    const dialer = await openAt(t, { path: 'phone', logger: phone.logger, sync: { scope, connect, autoStart: false } });
    dialer.sync.on('error', () => {});
    await dialer.sync.addNode({ url: 'mem://host', scopes: ['a', 'b'] });
    await dialer.sync.start();
    await waitUntil(async () => (await dialer.list()).length === 6);
    await dialer.sync.awaitInSync();
    return { host, phone, hosted, dialer, links };
  };

  it('should say a node greeted and lost on both ends, and a state fetched whole', async (t) => {
    const { host, phone, hosted, dialer, links } = await pair(t);
    const url = 'mem://host';
    const PEER = ['sync.peer.connected', 'sync.peer.disconnected'];
    const connected = { level: 'debug', event: 'sync.peer.connected', url, node: hosted.nodeId };
    assert.deepStrictEqual(phone.of(...PEER), [connected]);
    const [fetched, ...more] = phone.of('sync.bootstrap');
    assert.deepStrictEqual(more, []);
    const state = { level: 'info', event: 'sync.bootstrap', url, node: hosted.nodeId, records: 6, pages: 1 };
    assert.deepStrictEqual(fetched, { ...state, scopes: null });
    const about = { node: dialer.nodeId, principal: 'ann' };
    const opened = { level: 'debug', event: 'sync.session.open', ...about, scopes: ['a', 'b'] };
    const SESSION = ['sync.session.open', 'sync.session.close'];
    assert.deepStrictEqual(host.of(...SESSION), [opened]);
    // The connection drops, and comes back: greeted anew, resumed from the cursor and fetched no more.
    links[0].disconnect();
    assert.deepStrictEqual(phone.of(...PEER).slice(1), [{ ...connected, event: 'sync.peer.disconnected' }]);
    await waitUntil(() => host.of(...SESSION).length === 2);
    assert.deepStrictEqual(host.of(...SESSION)[1], { level: 'debug', event: 'sync.session.close', ...about });
    links[0].reconnect();
    await waitUntil(() => phone.of(...PEER).length === 3);
    await dialer.sync.awaitInSync();
    assert.deepStrictEqual(phone.of(...PEER)[2], connected);
    assert.deepStrictEqual(host.of(...SESSION)[2], opened);
    assert.strictEqual(phone.of('sync.bootstrap').length, 1);
  });

  it('should say how many records went with a scope that was taken back: no op says it', async (t) => {
    const { phone, hosted, dialer } = await pair(t);
    await hosted.sync.revoke(dialer.nodeId, ['a']);
    await waitUntil(() => phone.of('sync.scopes.forgotten').length === 1);
    const line = { level: 'info', event: 'sync.scopes.forgotten', url: 'mem://host' };
    assert.deepStrictEqual(phone.of('sync.scopes.forgotten'), [{ ...line, scopes: ['a'], records: 3 }]);
    assert.deepStrictEqual((await dialer.list()).toSorted(), ['b0', 'b1', 'b2']);
  });

  it('should say no session of a hello that a read carries: it is over with its answer', async (t) => {
    const host = listening();
    const schema = { entities: { Task: {} } };
    const hosted = await openAt(t, { path: 'host', logger: host.logger, schema });
    const unit = hosted.sync.unit({ access: 'public', query: true });
    const hello = { node: 'thin', version: 1 };
    const link = new MemoryLink(unit, { server: createServer() });
    assert.strictEqual((await link.call('syncom/count', { hello, entity: 'Task', query: {} })).count, 0);
    assert.deepStrictEqual(host.of('sync.session.open', 'sync.session.close'), []);
  });
});
