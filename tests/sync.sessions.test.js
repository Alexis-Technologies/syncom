'use strict';

// What a host keeps for a greeted peer — its grant, its rooms, its presence — lasts as long as what it was given for:
// the scopes, and the identity of whoever said hello. Over the in-process link, whose identity a test changes
// (`identify`); the same over a real wrpc server is tests/wrpc.integration.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { createPresence } = require('../src/presence/presence.js');
const { packOps, unpackOps } = require('../src/sync/wire.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { greetedOn } = require('./utils/greeted.js');
const { createServer } = require('../src/testing/mesh.js');
const { waitUntil } = require('./utils/mesh.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { refusalOf, isRefusal } = require('./utils/refusal.js');

const scope = (id, data) => data.team ?? '*';

const open = async (t, options = {}) => {
  const path = options.path ?? 'host';
  const db = await createDatabase({
    engine: memoryEngine(),
    logger: false,
    ...options,
    path,
    sync: { scope, ...options.sync },
  });
  t.after(() => db.close().catch(() => {}));
  return db;
};

// A host and the links of its peers, over one server: `greet(node, scopes, principal)` is a peer greeted, with what it
// hears of the rooms kept in `heard`, and `says(state)` its own presence update.
const hosting = async (t, unitOptions = {}) => {
  const host = await open(t);
  const unit = host.sync.unit({ access: 'public', scopes: '*', ...unitOptions });
  const server = createServer();
  const dial = (principal) => new MemoryLink(unit, { server, principal });
  const greet = async (node, scopes, { principal, link = dial(principal) } = {}) => {
    const heard = [];
    link.on('syncom/presence', (update) => heard.push(update));
    await link.call('syncom/hello', { node, version: 1, scopes, scoped: true });
    let clock = 0;
    const says = (state, room = scopes[0]) =>
      link.send('syncom/presence', { p: 1, scope: room, s: [[node, ++clock, Date.now(), state]] });
    return { link, heard, says, node };
  };
  return { host, unit, server, dial, greet };
};

// What a peer was told of `node` in `room`: the states, and whether it was said to be gone.
const toldOf = (heard, node, room) => {
  const states = [];
  let isGone = false;
  for (const update of heard) {
    if (update.scope !== room) continue;
    for (const entry of update.s) if (entry[0] === node) states.push(entry[3]);
    if (update.gone?.includes(node)) isGone = true;
  }
  return { states, isGone };
};
const quiet = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('A peer and its presence', () => {
  it('should hear nothing of a room once its scope was taken back, and be gone for the others in it', async (t) => {
    const { host, greet } = await hosting(t);
    const ada = await greet('ada', ['design', 'ops']);
    const bob = await greet('bob', ['design', 'ops']);
    ada.says({ at: 1 });
    ada.says({ at: 1 }, 'ops');
    await waitUntil(() => toldOf(bob.heard, 'ada', 'ops').states.length === 1);
    host.sync.revoke('ada', ['design']);
    bob.says({ at: 2 });
    bob.says({ at: 2 }, 'ops');
    await waitUntil(() => toldOf(ada.heard, 'bob', 'ops').states.length === 1);
    assert.deepStrictEqual(toldOf(ada.heard, 'bob', 'design').states, [], 'out of the room');
    assert.strictEqual(toldOf(bob.heard, 'ada', 'design').isGone, true, 'the others are told at once');
    assert.strictEqual(toldOf(bob.heard, 'ada', 'ops').isGone, false);
    // Nor is a newcomer handed it.
    const eve = await greet('eve', ['design', 'ops']);
    assert.deepStrictEqual(toldOf(eve.heard, 'ada', 'design').states, []);
    assert.strictEqual(toldOf(eve.heard, 'ada', 'ops').states.length, 1);
  });

  it('should keep the state of a node that is there by another connection still', async (t) => {
    const { host, greet } = await hosting(t);
    const ann = { id: 'ann' };
    const phone = await greet('ada', ['design'], { principal: ann });
    await greet('ada', ['design'], { principal: ann });
    const bob = await greet('bob', ['design']);
    phone.says({ at: 1 });
    await waitUntil(() => toldOf(bob.heard, 'ada', 'design').states.length === 1);
    phone.link.identify(null);
    await quiet();
    assert.strictEqual(toldOf(bob.heard, 'ada', 'design').isGone, false);
    assert.deepStrictEqual(host.sync.sessions(), [
      { node: 'ada', connections: 1, principals: ['ann'] },
      { node: 'bob', connections: 1 },
    ]);
  });

  it('should end with the identity of whoever said hello: the rooms, the state, the session and what is kept of the hello', async (t) => {
    const { host, greet } = await hosting(t);
    const ada = await greet('ada', ['design'], { principal: { id: 'ann' } });
    const bob = await greet('bob', ['design'], { principal: { id: 'bob' } });
    ada.says({ at: 1 });
    await waitUntil(() => toldOf(bob.heard, 'ada', 'design').states.length === 1);
    const ended = [];
    ada.link.subscribe('syncom/changes', {}, { onData() {}, onError: (error) => ended.push(error.code) });
    await waitUntil(() => host.sync.hosted().length === 1);
    ada.link.identify(null, { reason: 'expired' });
    await waitUntil(() => ended.length === 1);
    assert.deepStrictEqual(ended, [401]);
    assert.strictEqual(toldOf(bob.heard, 'ada', 'design').isGone, true);
    assert.strictEqual(host.sync.hosted().length, 0);
    assert.deepStrictEqual(host.sync.sessions(), [{ node: 'bob', connections: 1, principals: ['bob'] }]);
    const count = ada.heard.length;
    bob.says({ at: 2 });
    await quiet();
    assert.strictEqual(ada.heard.length, count, 'nothing of the room goes to a connection that is nobody’s');
    // Somebody signs in on the same connection: nothing of the hello before is theirs.
    ada.link.identify({ id: 'eve' });
    await assert.rejects(() => ada.link.call('syncom/snapshot', {}), refusalOf(428, 'HELLO_FIRST'));
  });

  it('should let go of the hello before where another user signs in on the connection, and serve the new one', async (t) => {
    const { host, greet } = await hosting(t);
    const secret = await host.insert({ team: 'design', secret: 1 });
    const ada = await greet('ada', ['design'], { principal: { id: 'ann' } });
    const bob = await greet('bob', ['design']);
    ada.says({ at: 1 });
    await waitUntil(() => toldOf(bob.heard, 'ada', 'design').states.length === 1);
    ada.link.identify({ id: 'eve' });
    assert.strictEqual(toldOf(bob.heard, 'ada', 'design').isGone, true);
    await assert.rejects(() => ada.link.call('syncom/snapshot', {}), refusalOf(428, 'HELLO_FIRST'));
    await greet('eve-phone', ['ops'], { link: ada.link });
    const { records } = await ada.link.call('syncom/snapshot', {});
    assert.strictEqual(
      records.some((record) => record.sid === secret),
      false,
    );
    assert.deepStrictEqual([...ada.link.client.rooms], ['syncom:ops']);
  });

  it('should hear the end of a connection once, however often its user signed out and in on it', async (t) => {
    const { host, greet } = await hosting(t);
    const { link } = await greet('ada', ['design'], { principal: { id: 'ann' } });
    for (let i = 0; i < 20; i++) {
      link.identify({ id: `user-${i}` });
      await greet(`node-${i}`, ['design'], { link });
      await greet(`node-${i}`, ['design', 'ops'], { link });
    }
    assert.strictEqual(link.client.listenerCount('close'), 1);
    link.disconnect();
    assert.deepStrictEqual(host.sync.sessions(), []);
    // A connection come back is heard again.
    await link.reconnect();
    await greet('node-19', ['design'], { link });
    assert.strictEqual(host.sync.sessions().length, 1);
    link.disconnect();
    assert.deepStrictEqual(host.sync.sessions(), []);
  });

  it('should hear nothing of a room while nobody can tell what its user may have, and who is there once somebody can', async (t) => {
    const down = () => {
      throw new Error('the database of the rights is down');
    };
    // The function fails, or takes its time: a second of it is as good as no answer.
    const answers = { failing: down, hanging: () => new Promise((resolve) => (letGo = resolve)) };
    let letGo = null;
    for (const [how, answer] of Object.entries(answers)) {
      let isWell = true;
      const scopes = ({ id }) => (isWell || id !== 'ann' ? ['design'] : answer());
      const { host, greet } = await hosting(t, { scopes });
      const ada = await greet('ada', ['design'], { principal: { id: 'ann' } });
      const bob = await greet('bob', ['design'], { principal: { id: 'bob' } });
      ada.says({ at: 'ada' });
      bob.says({ at: 1 });
      await waitUntil(() => toldOf(ada.heard, 'bob', 'design').states.length === 1);
      isWell = false;
      host.sync.reauthorize(({ principal }) => principal.id === 'ann');
      const { rooms } = ada.link.client;
      await waitUntil(() => rooms.size === 0, { timeout: 3000 });
      bob.says({ at: 2 });
      await quiet();
      assert.strictEqual(toldOf(ada.heard, 'bob', 'design').states.length, 1, how);
      assert.strictEqual(toldOf(bob.heard, 'ada', 'design').isGone, false, `${how}: nobody is told that it is gone`);
      isWell = true;
      letGo?.(['design']);
      host.sync.reauthorize();
      await waitUntil(() => toldOf(ada.heard, 'bob', 'design').states.length === 2);
      assert.deepStrictEqual(
        toldOf(ada.heard, 'bob', 'design').states.at(-1),
        { at: 2 },
        `${how}: handed who is there`,
      );
      bob.says({ at: 3 });
      await waitUntil(() => toldOf(ada.heard, 'bob', 'design').states.length === 3);
    }
  });

  it('should come back to the rooms it may have still, and to none before its key is shown', async (t) => {
    let may = ['design', 'ops'];
    const { host, greet } = await hosting(t, { scopes: () => may ?? Promise.reject(new Error('down')) });
    const { link } = await greet('ada', ['design', 'ops'], { principal: { id: 'ann' } });
    const { rooms } = link.client;
    may = null;
    host.sync.reauthorize();
    await waitUntil(() => rooms.size === 0);
    may = ['ops'];
    host.sync.reauthorize();
    await waitUntil(() => rooms.size === 1);
    assert.deepStrictEqual([...rooms], ['syncom:ops']);
    may = ['design', 'ops'];
    const proving = host.sync.unit({ access: 'public', prove: true, scopes: () => may ?? Promise.reject(new Error()) });
    const unproven = new MemoryLink(proving, { server: createServer(), principal: { id: 'eve' } });
    await unproven.call('syncom/hello', { node: 'eve', version: 1, scopes: ['ops'], scoped: true });
    may = null;
    host.sync.reauthorize();
    await waitUntil(() => host.sync.sessions().every(({ undecided }) => undecided === 1));
    may = ['ops'];
    host.sync.reauthorize();
    await waitUntil(() => host.sync.sessions().every(({ undecided }) => undecided === undefined));
    assert.strictEqual(unproven.client.rooms.size, 0);
  });

  it('should follow a repeated hello: a room it asks for no more is left, and one watch is held, not one a hello', async (t) => {
    const { greet } = await hosting(t);
    const ada = await greet('ada', ['design', 'ops'], { principal: { id: 'ann' } });
    const bob = await greet('bob', ['design', 'ops']);
    ada.says({ at: 1 });
    ada.says({ at: 1 }, 'ops');
    await waitUntil(() => toldOf(bob.heard, 'ada', 'ops').states.length === 1);
    // More than a connection may hold at once (wrpc: 256).
    const hello = { node: 'ada', version: 1, scopes: ['ops'], scoped: true };
    for (let i = 0; i < 300; i++) await ada.link.call('syncom/hello', hello);
    assert.deepStrictEqual([...ada.link.client.rooms], ['syncom:ops']);
    assert.strictEqual(toldOf(bob.heard, 'ada', 'design').isGone, true);
    assert.strictEqual(toldOf(bob.heard, 'ada', 'ops').isGone, false);
  });

  // A feed on `link`: the sids it was sent, and what it ended with.
  const follow = (link, lastEventId) => {
    const feed = { sids: [], ended: null, isIdle: false };
    const onData = (value) => {
      feed.isIdle = value.idle === true;
      for (const op of unpackOps(value.ops)) feed.sids.push(op.sid);
    };
    const handlers = { lastEventId, onData, onEnd: () => (feed.ended ??= 'end') };
    link.subscribe('syncom/changes', {}, { ...handlers, onError: (error) => (feed.ended = error) });
    return feed;
  };

  it('should end the feed of the hello before with the next one, so that what is taken back reaches every feed', async (t) => {
    const log = createMemorySharedLog();
    for (const sharedLog of [undefined, { log, inbox: false }]) {
      const host = await open(t, { sync: { sharedLog } });
      const unit = host.sync.unit({ access: 'public', scopes: '*' });
      const link = new MemoryLink(unit, { server: createServer() });
      const hello = () => link.call('syncom/hello', { node: 'phone', version: 1, scopes: ['a', 'b'], scoped: true });
      await hello();
      const { eventId } = await link.call('syncom/snapshot', {});
      const first = follow(link, eventId);
      await waitUntil(() => first.isIdle);
      await hello();
      await waitUntil(() => first.ended !== null);
      assert.ok(isRefusal(first.ended, 428, 'HELLO_FIRST'));
      const second = follow(link, eventId);
      await waitUntil(() => second.isIdle);
      assert.strictEqual(host.sync.hosted().length, 1);
      host.sync.revoke('phone', ['a']);
      await waitUntil(() => second.ended !== null);
      await host.set('secret', { team: 'a' });
      await quiet();
      assert.deepStrictEqual([first.sids, second.sids, host.sync.hosted()], [[], [], []]);
    }
  });

  it('should be greeted once more, and once, where its feed ended with another hello on its connection', async (t) => {
    const { host, unit, server } = await hosting(t);
    let link = null;
    const phone = await open(t, {
      path: 'phone',
      sync: { autoStart: false, connect: () => (link = new MemoryLink(unit, { server })) },
    });
    await phone.sync.addNode({ url: 'mem://host', scopes: ['design'] });
    await phone.sync.start();
    await phone.sync.awaitInSync();
    const hellos = () => link.calls.filter((method) => method === 'syncom/hello').length;
    assert.strictEqual(hellos(), 1);
    await link.call('syncom/hello', { node: phone.nodeId, version: 1, scopes: ['design'], scoped: true });
    await host.set('task', { team: 'design' });
    await waitUntil(() => phone.hasRecord('task'));
    await quiet();
    assert.strictEqual(hellos(), 3, 'the one of the test, and one after it');
  });

  it('should leave no session where the socket went while the hello was answered', async (t) => {
    let answer = null;
    const { host, dial } = await hosting(t, { scopes: () => new Promise((resolve) => (answer = resolve)) });
    const link = dial({ id: 'ann' });
    const hello = link.call('syncom/hello', { node: 'ada', version: 1, scopes: ['design'], scoped: true });
    await waitUntil(() => answer !== null);
    link.disconnect();
    answer(['design']);
    await assert.rejects(hello, { code: 503 });
    await quiet();
    assert.deepStrictEqual(host.sync.sessions(), []);
    assert.strictEqual(greetedOn(link), undefined);
  });

  it('should leave the hello before as it was where the transport refuses the next: 429 goes to the caller as it is', async (t) => {
    const { host, unit } = await hosting(t);
    await host.insert({ team: 'design', n: 1 });
    const rooms = new Set();
    let isFull = false;
    const client = { id: 'c', data: {}, leave: (room) => rooms.delete(room) };
    const context = {
      client,
      principal: { id: 'ann' },
      watch: () => ({ signal: new AbortController().signal, release() {} }),
      join: (room) => {
        if (isFull && room === 'syncom:c') throw Object.assign(new Error('Too much held'), { code: 429 });
        const isNew = !rooms.has(room);
        rooms.add(room);
        return isNew;
      },
    };
    const hello = (scopes) => unit.hello.handler(context, { node: 'ada', version: 1, scopes, scoped: true });
    await hello(['design']);
    isFull = true;
    await assert.rejects(() => hello(['b', 'c']), { code: 429 });
    assert.deepStrictEqual([...rooms], ['syncom:design'], 'the room joined on the way left again');
    const { records } = await unit.snapshot.handler(context, {});
    assert.strictEqual(records.length, 1, 'the hello before still stands');
  });

  it('should let a node into no room under prove before its key is shown', async (t) => {
    const { host, server } = await hosting(t);
    const proving = host.sync.unit({ access: 'public', scopes: '*', prove: true });
    const link = new MemoryLink(proving, { server });
    await link.call('syncom/hello', { node: 'ada', version: 1, scopes: ['design'], scoped: true });
    assert.deepStrictEqual([...link.client.rooms], []);
  });

  it('should take no word of a peer on who is gone, and drop at the dialer what the host says is', async (t) => {
    const { host, unit, server, greet } = await hosting(t);
    const ada = await greet('ada', ['design']);
    const db = await open(t, {
      path: 'dialer',
      sync: { autoStart: false, connect: async () => new MemoryLink(unit, { server }) },
    });
    const presence = createPresence(db, { scope: 'design' });
    t.after(() => presence.destroy());
    db.sync.presence(presence);
    await db.sync.addNode({ url: 'mem://host', scopes: ['design'] });
    await db.sync.start();
    await db.sync.awaitInSync();
    ada.says({ at: 1 });
    await waitUntil(() => presence.get('ada') !== undefined);
    const mallory = await greet('mallory', ['design']);
    const refused = [];
    host.sync.on('refused', (event) => refused.push(event.reason));
    mallory.link.send('syncom/presence', { p: 1, scope: 'design', s: [], gone: ['ada'] });
    await waitUntil(() => refused.length === 1);
    assert.deepStrictEqual(refused, ['PRESENCE_MALFORMED']);
    assert.deepStrictEqual(presence.get('ada'), { at: 1 });
    const changes = [];
    presence.on('change', (change) => changes.push(change.removed));
    host.sync.revoke('ada', ['design']);
    await waitUntil(() => presence.get('ada') === undefined);
    assert.deepStrictEqual(changes, [['ada']]);
  });

  it('should drop at the dialer the states of a room it was taken out of: a scope taken back, its identity over', async (t) => {
    const { host, unit, server, greet } = await hosting(t);
    const ada = await greet('ada', ['design', 'ops']);
    let link = null;
    const db = await open(t, {
      path: 'dialer',
      sync: {
        autoStart: false,
        connect: async () => (link = new MemoryLink(unit, { server, principal: { id: 'ann' } })),
      },
    });
    const rooms = {};
    for (const name of ['design', 'ops']) {
      rooms[name] = createPresence(db, { scope: name });
      t.after(() => rooms[name].destroy());
      db.sync.presence(rooms[name]);
    }
    db.sync.on('error', () => {});
    await db.sync.addNode({ url: 'mem://host', scopes: ['design', 'ops'] });
    await db.sync.start();
    await db.sync.awaitInSync();
    await rooms.ops.set({ me: true });
    ada.says({ at: 1 });
    ada.says({ at: 1 }, 'ops');
    await waitUntil(() => rooms.design.get('ada') !== undefined && rooms.ops.get('ada') !== undefined);
    host.sync.revoke(db.nodeId, ['design']);
    await waitUntil(() => rooms.design.get('ada') === undefined);
    assert.deepStrictEqual(rooms.ops.get('ada'), { at: 1 });
    link.identify(null);
    await waitUntil(() => rooms.ops.get('ada') === undefined);
    assert.deepStrictEqual(rooms.ops.local, { me: true }, 'its own is its own');
  });

  it('should refuse a push of a hello whose identity is over, though the connection stands', async (t) => {
    const { host, greet } = await hosting(t);
    const ada = await greet('ada', ['design'], { principal: { id: 'ann' } });
    ada.link.identify(null);
    ada.link.identify({ id: 'ann' });
    const op = {
      origin: 'ada',
      seq: 1,
      ts: Date.now(),
      type: 'write',
      sid: 'x',
      scope: 'design',
      data: { team: 'design' },
    };
    await assert.rejects(() => ada.link.call('syncom/push', { ops: packOps([op]) }), refusalOf(428, 'HELLO_FIRST'));
    assert.strictEqual(await host.get('x'), null);
  });

  // A node that dials the host over `link`, as whoever the link says.
  const dialing = async (t, link, data = {}) => {
    const db = await open(t, { path: 'node', sync: { autoStart: false, connect: async () => link } });
    const errors = [];
    db.sync.on('error', (error) => errors.push(error));
    await db.sync.addNode({ url: 'mem://host', scopes: ['design'], ...data });
    await db.sync.start();
    return { db, errors, peer: () => db.sync.peers()[0] };
  };

  it('should greet again where the link only pushes and the hello it said is over: no feed hears of it', async (t) => {
    const { host, dial } = await hosting(t);
    const link = dial({ id: 'ann' });
    const { db, errors, peer } = await dialing(t, link, { direction: 'push' });
    await db.sync.awaitInSync();
    // A token run out and renewed on the connection: the same user, the hello before it over.
    link.identify(null, { reason: 'expired' });
    link.identify({ id: 'ann' });
    assert.deepStrictEqual(host.sync.sessions(), []);
    const id = await db.insert({ team: 'design', after: true });
    await waitUntil(() => host.hasRecord(id));
    await waitUntil(() => !peer().behind);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(host.sync.sessions().length, 1);
  });

  it('should wait no more for a host it is nobody to, and go on at sync() once its user signed in again', async (t) => {
    const { host, dial } = await hosting(t);
    const link = dial({ id: 'ann' });
    // What wrpc answers a call of nobody's, where the unit asks for a session: before the unit hears of it.
    let isOut = false;
    const out = () => Object.assign(new Error('Unauthorized'), { code: 401, details: { reason: 'expired' } });
    const { call } = link;
    link.call = (...args) => (isOut ? Promise.reject(out()) : call.apply(link, args));
    const { db, errors, peer } = await dialing(t, link);
    await db.sync.awaitInSync();
    isOut = true;
    link.identify(null, { reason: 'expired' });
    await waitUntil(() => peer().terminal);
    assert.strictEqual(errors.at(-1).code, 401);
    assert.strictEqual(peer().subscribed, false);
    await assert.rejects(() => db.sync.sync('mem://host'), { code: 401 });
    const missed = await host.insert({ team: 'design', n: 1 });
    isOut = false;
    link.identify({ id: 'ann' });
    await db.sync.sync('mem://host');
    assert.deepStrictEqual([peer().terminal, peer().subscribed], [false, true]);
    await waitUntil(() => db.hasRecord(missed));
    await db.sync.awaitInSync();
  });

  it('should be handed what landed while its feed’s idle page went out, not at the next write after it', async (t) => {
    const { host, unit } = await hosting(t);
    const client = { data: {}, id: 'c', join() {}, leave() {}, once() {} };
    const context = { client };
    await unit.hello.handler(context, { node: 'slow', version: 1, scoped: true });
    const ending = new AbortController();
    const feed = unit.changes.handler(context, {}, { signal: ending.signal });
    const { value: idle } = await feed.next();
    assert.strictEqual((idle.data ?? idle).idle, true);
    // The transport still holds the page; the op lands, and nobody waits to be woken.
    await host.set('k', { team: 'design' });
    const late = setTimeout(() => ending.abort(), 1000);
    const { value } = await feed.next();
    clearTimeout(late);
    assert.strictEqual((value?.data ?? value)?.ops.length, 1);
    ending.abort();
    await feed.return();
  });
});

describe('A unit and what it granted', () => {
  // Two databases a server mounts side by side, and one connection to both: `strict` lets nobody past 'design', `loose`
  // grants what it is asked for.
  const both = async (t) => {
    const strict = await open(t, { path: 'strict' });
    const loose = await open(t, { path: 'loose' });
    const server = createServer();
    const link = new MemoryLink(strict.sync.unit({ access: 'public', scopes: () => ['design'] }), { server });
    const other = loose.sync.unit({ access: 'public', scopes: '*' });
    const context = { client: link.client, server };
    const hello = { node: 'phone', version: 1, scopes: ['*'], scoped: true };
    return { strict, loose, link, other, context, hello };
  };

  it('should serve a caller by what this unit granted it, whatever another on its connection did', async (t) => {
    const { strict, link, other, context, hello } = await both(t);
    const design = await strict.insert({ team: 'design', n: 1 });
    await strict.insert({ team: 'payroll', salary: 1 });
    // Greeted by the other alone, it is nobody here.
    assert.strictEqual((await other.hello.handler(context, hello)).granted, undefined, 'everything, there');
    await assert.rejects(link.call('syncom/snapshot', {}), refusalOf(428, 'HELLO_FIRST'));
    assert.deepStrictEqual((await link.call('syncom/hello', hello)).granted, ['design']);
    await other.hello.handler(context, hello);
    const { records } = await link.call('syncom/snapshot', {});
    assert.deepStrictEqual(
      records.map((record) => record.sid),
      [design],
    );
  });

  it('should leave the rooms of one name as a node greets the unit again by another', async (t) => {
    const { strict, link, hello } = await both(t);
    const unit = strict.sync.unit({ access: 'public', scopes: '*' });
    const by = (method) => ({ client: link.client, server: null, method });
    const asked = { ...hello, scopes: ['design', 'ops'] };
    await unit.hello.handler(by('board/hello'), asked);
    assert.deepStrictEqual([...link.client.rooms], ['board:design', 'board:ops']);
    await unit.hello.handler(by('board.v2/hello'), asked);
    assert.deepStrictEqual([...link.client.rooms], ['board.v2:design', 'board.v2:ops']);
    // A transport that says no name has the one of old.
    await unit.hello.handler(by(undefined), asked);
    assert.deepStrictEqual([...link.client.rooms], ['syncom:design', 'syncom:ops']);
  });

  it('should hold a connection to one node a unit: another unit on it is free for another node', async (t) => {
    const { strict, loose, link, other, context, hello } = await both(t);
    await link.call('syncom/hello', hello);
    await other.hello.handler(context, { ...hello, node: 'archive-phone' });
    assert.deepStrictEqual(await link.call('syncom/bye', { node: 'phone' }), { left: true });
    assert.deepStrictEqual(strict.sync.sessions(), []);
    assert.deepStrictEqual(loose.sync.sessions(), [{ node: 'archive-phone', connections: 1 }]);
  });

  it('should keep a hello of another unit on the connection when its own is over, and end both with the socket', async (t) => {
    const { strict, loose, link, other, context, hello } = await both(t);
    await other.hello.handler(context, hello);
    await link.call('syncom/hello', hello);
    await link.call('syncom/hello', hello);
    assert.strictEqual(loose.sync.sessions().length, 1, 'a hello here replaces none there');
    await other.snapshot.handler(context, {});
    assert.strictEqual(link.client.listenerCount('close'), 2, 'each hears the end of the connection once');
    link.disconnect();
    assert.deepStrictEqual([strict.sync.sessions(), loose.sync.sessions()], [[], []]);
  });
});

describe('A node and its connection', () => {
  const helloOf = (node, scopes = ['design']) => ({ node, version: 1, scopes, scoped: true });
  const TAKEN = refusalOf(409, 'CONNECTION_TAKEN');

  it('should refuse a second node on a connection, bind it to nobody, and serve the first as before', async (t) => {
    const { host, greet, dial } = await hosting(t);
    const refused = [];
    const lines = [];
    host.logger.warn = (line) => lines.push(line);
    const ada = await greet('ada', ['design'], { principal: { id: 'ann' } });
    const pages = [];
    ada.link.subscribe('syncom/changes', {}, { onData: (page) => pages.push(page), onError: (e) => refused.push(e) });
    await waitUntil(() => host.sync.hosted().length === 1);
    await assert.rejects(ada.link.call('syncom/hello', helloOf('tab')), TAKEN);
    assert.deepStrictEqual(host.sync.sessions(), [{ node: 'ada', connections: 1, principals: ['ann'] }]);
    const id = await host.insert({ team: 'design', n: 1 });
    await waitUntil(() => pages.some((page) => page.ops?.some((packed) => JSON.stringify(packed).includes(id))));
    assert.deepStrictEqual(refused, [], 'the feed of the first goes on');
    // Refused before anybody asked whose it is: the node is free for the user that does greet as it.
    const eve = dial({ id: 'eve' });
    assert.strictEqual((await eve.call('syncom/hello', helloOf('tab'))).node, host.nodeId);
  });

  it('should take one of two nodes that greet at once on a connection', async (t) => {
    const answers = [];
    const { host, dial } = await hosting(t, { scopes: () => new Promise((resolve) => answers.push(resolve)) });
    const link = dial({ id: 'ann' });
    const both = Promise.allSettled([
      link.call('syncom/hello', helloOf('ada')),
      link.call('syncom/hello', helloOf('bob')),
    ]);
    await waitUntil(() => answers.length === 2);
    for (const answer of answers) answer(['design']);
    const [first, second] = await both;
    assert.strictEqual(first.status, 'fulfilled');
    assert.ok(isRefusal(second.reason, 409, 'CONNECTION_TAKEN'), String(second.reason));
    assert.deepStrictEqual(host.sync.sessions(), [{ node: 'ada', connections: 1, principals: ['ann'] }]);
  });

  it('should take the node that stands on a connection again, the node of another user, and a read that names another', async (t) => {
    const { host, greet, dial } = await hosting(t, { query: true });
    const ada = await greet('ada', ['design'], { principal: { id: 'ann' } });
    await greet('ada', ['ops'], { link: ada.link });
    assert.deepStrictEqual([...ada.link.client.rooms], ['syncom:ops']);
    // The hello a read carries is that read's alone: it takes no place.
    const read = { hello: helloOf('reports'), entity: 'Task', query: {} };
    await ada.link.call('syncom/count', read).catch((error) => assert.notStrictEqual(error.code, 409));
    ada.link.identify({ id: 'eve' });
    await greet('eve-phone', ['ops'], { link: ada.link });
    assert.deepStrictEqual(host.sync.sessions(), [{ node: 'eve-phone', connections: 1, principals: ['eve'] }]);
    // Whose transport tells no end of an identity: the next user's node is met with the user, not with the node before.
    const quietly = dial({ id: 'ann' });
    quietly.context.watch = undefined;
    await quietly.call('syncom/hello', helloOf('phone'));
  });

  it('should free a connection at the goodbye of its node: its feeds, its rooms and its presence go, and the next is served', async (t) => {
    const { host, greet } = await hosting(t);
    const told = [];
    host.sync.on('session', (event) => told.push(event));
    const ada = await greet('ada', ['design'], { principal: { id: 'ann' } });
    const bob = await greet('bob', ['design']);
    ada.says({ at: 1 });
    await waitUntil(() => toldOf(bob.heard, 'ada', 'design').states.length === 1);
    const ended = [];
    ada.link.subscribe('syncom/changes', {}, { onData() {}, onError: (error) => ended.push(error.code) });
    await waitUntil(() => host.sync.hosted().length === 1);
    assert.deepStrictEqual(await ada.link.call('syncom/bye', { node: 'ada' }), { left: true });
    await waitUntil(() => ended.length === 1);
    assert.deepStrictEqual(ended, [428]);
    assert.strictEqual(toldOf(bob.heard, 'ada', 'design').isGone, true, 'the others are told at once');
    assert.deepStrictEqual([...ada.link.client.rooms], []);
    assert.deepStrictEqual(host.sync.sessions(), [{ node: 'bob', connections: 1 }]);
    assert.deepStrictEqual(told, [], 'no rights were taken: it left');
    await assert.rejects(ada.link.call('syncom/snapshot', {}), refusalOf(428, 'HELLO_FIRST'));
    await greet('tab', ['ops'], { link: ada.link });
    assert.deepStrictEqual([...ada.link.client.rooms], ['syncom:ops']);
    assert.strictEqual(host.sync.sessions().length, 2);
  });

  it('should hear no goodbye of a node that does not stand on the connection', async (t) => {
    const { host, greet, dial } = await hosting(t);
    const ada = await greet('ada', ['design']);
    await assert.rejects(ada.link.call('syncom/hello', helloOf('tab')), TAKEN);
    for (const args of [{ node: 'tab' }, {}, undefined, null, { node: 1 }]) {
      assert.deepStrictEqual(await ada.link.call('syncom/bye', args), { left: false });
    }
    assert.deepStrictEqual(host.sync.sessions(), [{ node: 'ada', connections: 1 }]);
    assert.deepStrictEqual(await dial().call('syncom/bye', { node: 'ada' }), { left: false }, 'another connection');
    assert.strictEqual(host.sync.sessions().length, 1);
    assert.deepStrictEqual(await ada.link.call('syncom/bye', { node: 'ada' }), { left: true });
    assert.deepStrictEqual(await ada.link.call('syncom/bye', { node: 'ada' }), { left: false }, 'once');
  });

  it('should tell a database that dials over a connection another one stands on', async (t) => {
    const { host, dial } = await hosting(t);
    const link = dial();
    const dialing = (path) => open(t, { path, sync: { autoStart: false, connect: async () => link } });
    const first = await dialing('first');
    const second = await dialing('second');
    const errors = [];
    second.sync.on('error', (error) => errors.push(error));
    for (const db of [first, second]) {
      await db.sync.addNode({ url: 'mem://host' });
      await db.sync.start();
      if (db === first) await db.sync.awaitInSync();
    }
    await waitUntil(() => errors.length > 0);
    assert.ok(isRefusal(errors[0], 409, 'CONNECTION_TAKEN'), String(errors[0]));
    assert.match(errors[0].message, /a connection of its own/);
    assert.strictEqual(second.sync.peers()[0].lastError.code, 409);
    const id = await host.insert({ n: 1 });
    await waitUntil(() => first.hasRecord(id));
    assert.strictEqual(second.hasRecord(id), false);
  });
});

describe('A node over a connection the application keeps', () => {
  // The link a database dials, over a connection that outlives it (`keepOpen`), with what it called kept. Its goodbye is
  // slow on the way, as over a network: who does not wait for it goes first.
  const keptBy = (link, calls) => ({
    keepOpen: true,
    call: async (method, args, options) => {
      calls.push(method);
      if (method === 'syncom/bye') await quiet();
      return link.call(method, args, options);
    },
    subscribe: (method, args, handlers) => link.subscribe(method, args, handlers),
    stream: (id) => link.stream(id),
    createStream: (name, size) => link.createStream(name, size),
    send: (event, data) => link.send(event, data),
    on: (event, listener) => link.on(event, listener),
    off: (event, listener) => link.off(event, listener),
    close() {},
  });
  const URL = 'mem://host';
  const dialing = async (t, path, connect) => {
    const db = await open(t, { path, sync: { autoStart: false, connect } });
    await db.sync.addNode({ url: URL });
    await db.sync.start();
    return db;
  };

  it('should say goodbye as the node is switched off or its database closes, so the next one stands on the connection', async (t) => {
    const { host, dial } = await hosting(t);
    const link = dial();
    const calls = [];
    const connect = async () => keptBy(link, calls);
    const first = await dialing(t, 'first', connect);
    await first.sync.awaitInSync();
    await first.sync.enableNode(URL, false);
    await waitUntil(() => host.sync.sessions().length === 0);
    assert.deepStrictEqual([host.sync.hosted(), [...link.client.rooms]], [[], []]);
    // On again, at once after another off: the goodbye never takes away the hello said after it.
    await first.sync.enableNode(URL, true);
    await first.sync.awaitInSync();
    await first.sync.enableNode(URL, false);
    await first.sync.enableNode(URL, true);
    await first.sync.awaitInSync();
    await quiet();
    await quiet();
    assert.deepStrictEqual(host.sync.sessions(), [{ node: first.nodeId, connections: 1 }]);
    const hellos = calls.filter((method) => method === 'syncom/hello');
    assert.strictEqual(hellos.length, 3, 'one a dial: none was taken away and said again');
    const id = await host.insert({ n: 1 });
    await waitUntil(() => first.hasRecord(id));
    // The close is over once the goodbye was heard: the next database need not wait.
    await first.close();
    assert.deepStrictEqual(host.sync.sessions(), []);
    const second = await dialing(t, 'second', connect);
    await second.sync.awaitInSync();
    assert.strictEqual(second.hasRecord(id), true);
    assert.deepStrictEqual(host.sync.sessions(), [{ node: second.nodeId, connections: 1 }]);
    assert.strictEqual(calls.filter((method) => method === 'syncom/bye').length, 3);
  });

  it('should say goodbye behind a hello that is on its way: no host keeps a node that left before it was answered', async (t) => {
    const answers = [];
    const { host, dial } = await hosting(t, { scopes: () => new Promise((resolve) => answers.push(resolve)) });
    const link = dial();
    const calls = [];
    const db = await dialing(t, 'hasty', async () => keptBy(link, calls));
    await waitUntil(() => answers.length === 1);
    await db.sync.enableNode(URL, false);
    await quiet();
    assert.deepStrictEqual(calls, ['syncom/hello'], 'nobody stands there yet');
    answers[0](['*']);
    await waitUntil(() => calls.includes('syncom/bye'));
    await waitUntil(() => host.sync.sessions().length === 0);
    assert.deepStrictEqual([...link.client.rooms], []);
  });

  it('should say no goodbye where the connection closes with the link, nor wait for one a host does not answer', async (t) => {
    const { host, dial } = await hosting(t);
    const calls = [];
    const closing = await dialing(t, 'closing', async () => {
      const link = dial();
      return { ...keptBy(link, calls), keepOpen: undefined, close: () => link.close() };
    });
    await closing.sync.awaitInSync();
    await closing.close();
    assert.strictEqual(calls.includes('syncom/bye'), false);
    await waitUntil(() => host.sync.sessions().length === 0);
    // The connection down as the node goes: the call fails, and the host heard the end of it.
    const link = dial();
    const down = await dialing(t, 'down', async () => keptBy(link, []));
    await down.sync.awaitInSync();
    link.disconnect();
    await down.close();
    assert.deepStrictEqual(host.sync.sessions(), []);
  });
});
