'use strict';

// What the hubs of a shared log say to each other beside their ops — scopes taken back, whose a node is, what a host
// refused: said until the topic takes it, taken until it lands, and asked for by a hub that has no place in the topic.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { DB, SOURCE } = require('../src/symbols.js');
const { hashText } = require('../src/crypto/digest.js');
const { createServer } = require('../src/testing/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { waitUntil, prng } = require('./utils/mesh.js');
const { refusalOf } = require('./utils/refusal.js');

const TOPIC = 'syncom';
const NO = { actor: 'no' };
const authorizeWrite = ({ op }) => op.actor !== 'no';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const open = async (t, path, options = {}) => {
  const db = await createDatabase({ engine: memoryEngine(), path, logger: false, defer: 0, ...options });
  t.after(() => db.close().catch(() => {}));
  return db;
};
const hubOf = (t, path, log, options = {}) =>
  open(t, path, { ...options, sync: { sharedLog: { log, inbox: false }, ...options.sync } });
// A log whose appends of the texts `isRefused` picks fail.
const refusing = (log, isRefused) => ({
  ...log,
  append: async (topic, text, options) => {
    if (isRefused(text)) throw Object.assign(new Error('not taken'), { code: 503 });
    return log.append(topic, text, options);
  },
});
const said = (log, what) => log.entries(TOPIC).filter(({ value }) => value.includes(`"${what}":`)).length;
const settled = (hubs) => waitUntil(() => hubs.every(({ sync }) => sync.shared().words === 0));
const bound = (hub) => waitUntil(async () => (await hub[DB].kv.list('nodes')).length === 1);
const greet = (hub, id, node = 'phone') => {
  const unit = hub.sync.unit({ access: 'public', scopes: '*' });
  const link = new MemoryLink(unit, { server: createServer(), principal: { id } });
  return link.call('syncom/hello', { node, version: 1, scopes: ['a', 'b'], scoped: true });
};

describe('What a hub says to the others', () => {
  it('should reach them however often the topic refuses it, and leave every hub with one state', async (t) => {
    const log = createMemorySharedLog();
    let failures = 0;
    const center = await open(t, 'center');
    await center.set('k', { title: 'T' });
    await center.inc('k', 'hits', 5);
    const unit = center.sync.unit({ access: 'public', authorizeWrite });
    const shaky = refusing(log, (text) => text.includes('"refused":') && failures++ < 2);
    const one = await hubOf(t, 'one', shaky, {
      sync: { sharedLog: { log: shaky, inbox: false }, autoStart: false, connect: async () => new MemoryLink(unit) },
    });
    const errors = [];
    one.sync.on('error', (error) => errors.push([error.code, error.reason]));
    await one.sync.addNode({ url: 'mem://center' });
    await one.sync.start();
    const two = await hubOf(t, 'two', log);
    await waitUntil(() => two.hasRecord('k'));
    await two.inc('k', 'hits', 1, NO);
    await waitUntil(() => failures > 0);
    // What it did not take holds up nothing behind it.
    await two.inc('k', 'hits', 10);
    await waitUntil(async () => (await center.get('k')).hits === 15);
    assert.ok(one.sync.shared().words > 0);
    await waitUntil(async () => (await two.get('k')).hits === 15, { timeout: 8000 });
    await settled([one]);
    assert.ok(failures > 2, `${failures}`);
    assert.deepStrictEqual(
      errors.filter(([code]) => code === 'ALX_ERR_SHARED_LOG_FAILED'),
      [['ALX_ERR_SHARED_LOG_FAILED', 'word']],
      'told once a run of failures',
    );
  });

  it('should be said by its next run where the process ended before the topic took it', async (t) => {
    const log = createMemorySharedLog();
    const engine = memoryEngine();
    const down = refusing(log, (text) => text.includes('"revoked":') || text.includes('"binding":'));
    const one = await hubOf(t, 'one', down, { engine });
    const two = await hubOf(t, 'two', log);
    one.sync.on('error', () => {});
    await greet(one, 'ann');
    await one.sync.revoke('phone', ['a']);
    await one.close();
    assert.strictEqual(said(log, 'revoked'), 0);
    const again = await hubOf(t, 'one', log, { engine });
    await settled([again, two]);
    await waitUntil(async () => (await greet(two, 'ann')).revoked?.length === 1);
    await assert.rejects(() => greet(two, 'eve'), refusalOf(403, 'NODE_CLAIMED'));
    // Once: the next run has nothing of it left.
    await again.close();
    const last = await hubOf(t, 'one', log, { engine });
    await settled([last]);
    assert.deepStrictEqual([said(log, 'revoked'), said(log, 'binding')], [1, 1]);
  });

  it('should give back what the giver had heard was taken, on every hub, and leave a revoke it had not heard of', async (t) => {
    const log = createMemorySharedLog();
    let isDown = false;
    const shaky = refusing(log, () => isDown);
    const [one, two] = [await hubOf(t, 'one', shaky), await hubOf(t, 'two', log)];
    await settled([one, two]);
    const heldAt = async (hub) => (await greet(hub, 'ann')).revoked ?? [];
    const events = [];
    two.sync.on('unrevoke', (event) => events.push(event));
    isDown = true;
    one.sync.on('error', () => {});
    await one.sync.revoke('phone', ['a']);
    assert.deepStrictEqual(await two.sync.unrevoke('phone', ['a']), [], 'nothing it knows of');
    isDown = false;
    await waitUntil(async () => (await heldAt(two)).length === 1, { timeout: 8000 });
    assert.deepStrictEqual(await heldAt(one), ['a']);
    assert.deepStrictEqual(await two.sync.unrevoke('phone', ['a']), ['a']);
    await waitUntil(async () => (await heldAt(one)).length === 0);
    assert.deepStrictEqual([await heldAt(two), events], [[], [{ node: 'phone', scopes: ['a'] }]]);
    // The word of the revoke once more, late: it means the same as the first time.
    const [first] = log.entries(TOPIC).filter(({ value }) => value.includes('"revoked":'));
    await log.append(TOPIC, first.value, { headers: { by: 'another' } });
    await two.sync.revoke('desk', ['b']);
    await waitUntil(async () => (await greet(one, 'bob', 'desk')).revoked?.length === 1);
    assert.deepStrictEqual([await heldAt(one), await heldAt(two)], [[], []]);
    // A hub new to the topic is told what was given back too.
    log.trim(TOPIC, 0);
    const three = await hubOf(t, 'three', log);
    await waitUntil(async () => (await greet(three, 'bob', 'desk')).revoked?.length === 1, { timeout: 8000 });
    assert.deepStrictEqual(await heldAt(three), []);
  });

  it('should give back on every hub what one of them could not even write down', async (t) => {
    const log = createMemorySharedLog();
    const [one, two] = [await hubOf(t, 'one', log), await hubOf(t, 'two', log)];
    const { kv } = one[DB];
    const put = kv.put;
    kv.put = (space, ...rest) =>
      space === 'revoked' ? Promise.reject(new Error('EIO')) : put.call(kv, space, ...rest);
    one.sync.on('error', () => {});
    const link = new MemoryLink(one.sync.unit({ access: 'public', scopes: '*' }), { server: createServer() });
    const told = [];
    link.on('syncom/greet', () => told.push('greet'));
    await link.call('syncom/hello', { node: 'phone', version: 1, scopes: ['a'], scoped: true });
    await assert.rejects(() => one.sync.revoke('phone', ['a']), { code: 'ALX_ERR_UNPERSISTED' });
    await waitUntil(async () => (await greet(two, 'ann')).revoked?.length === 1);
    assert.deepStrictEqual(await two.sync.unrevoke('phone', ['a']), ['a']);
    await waitUntil(() => told.length === 1);
    assert.strictEqual((await greet(one, 'ann')).revoked, undefined);
    kv.put = put;
  });

  it('should leave every hub holding back the same, whoever takes and gives at random while the broker fails, and the last word standing', async (t) => {
    const walk = async (seed) => {
      const random = prng(seed);
      const below = (n) => Math.floor(random() * n);
      const log = createMemorySharedLog();
      let odds = 3;
      const shaky = refusing(log, () => odds > 0 && below(odds) === 0);
      const hubs = [];
      for (let i = 0; i < 3; i++) {
        hubs.push(await hubOf(t, `hub-${seed}-${i}`, shaky));
        hubs[i].sync.on('error', () => {});
      }
      const scopes = ['a', 'b', '*'];
      for (let i = 0; i < 14; i++) {
        const act = below(5) < 3 ? 'revoke' : 'unrevoke';
        const done = hubs[below(3)].sync[act]('phone', [scopes[below(3)]]);
        if (below(2) === 0) await done;
        if (below(3) === 0) await sleep(below(4));
      }
      const last = below(3);
      await hubs[last].sync.revoke('phone', ['a']);
      odds = 0;
      const heard = async () => {
        const rows = await Promise.all(hubs.map((hub) => hub[DB].kv.get('revoked', hashText('phone'))));
        const [one, ...rest] = rows.map((text) => JSON.stringify(JSON.parse(text)?.marks.toSorted()));
        return rest.every((row) => row === one);
      };
      await waitUntil(async () => hubs.every(({ sync }) => sync.shared().words === 0) && (await heard()), {
        timeout: 15_000,
      });
      const held = await Promise.all(hubs.map(async (hub) => (await greet(hub, 'ann')).revoked ?? []));
      assert.deepStrictEqual([held[1], held[2]], [held[0], held[0]], `seed ${seed}`);
      assert.ok(held[0].includes('a'), `seed ${seed}: the last revoke stands`);
      const giver = hubs[below(3)];
      await giver.sync.unrevoke('phone', ['*']);
      const isFree = async (hub) => (await greet(hub, 'ann')).revoked === undefined;
      for (const hub of hubs) await waitUntil(() => isFree(hub), { timeout: 8000 });
      for (const hub of hubs) await hub.close();
    };
    const count = Number(process.env.SYNC_WALK ?? 0) || 6;
    for (let seed = 1; seed <= count; seed += 6) {
      const seeds = [];
      for (let i = seed; i < seed + 6 && i <= count; i++) seeds.push(i);
      await Promise.all(seeds.map(walk));
    }
  });

  it('should be told again by a release said again, for a hub that did not hear the first', async (t) => {
    const log = createMemorySharedLog();
    const [one, two] = [await hubOf(t, 'one', log), await hubOf(t, 'two', log)];
    await greet(one, 'ann');
    await bound(two);
    await assert.rejects(() => greet(two, 'eve'), refusalOf(403, 'NODE_CLAIMED'));
    assert.strictEqual(await one.sync.release('phone'), true);
    assert.strictEqual(await one.sync.release('phone'), false);
    await waitUntil(() => said(log, 'binding') === 3);
    await waitUntil(() =>
      greet(two, 'eve')
        .then(() => true)
        .catch(() => false),
    );
  });

  it('should be taken again by a hub whose medium failed, its place in the topic not past it meanwhile', async (t) => {
    const log = createMemorySharedLog();
    const [one, two] = [await hubOf(t, 'one', log), await hubOf(t, 'two', log)];
    // What the two asked each other is passed.
    await waitUntil(() => two.sync.shared().entries === 2);
    const { kv } = two[DB];
    const put = kv.put;
    let failures = 0;
    kv.put = (space, ...rest) =>
      space === 'revoked' && failures++ === 0 ? Promise.reject(new Error('EIO')) : put.call(kv, space, ...rest);
    const errors = [];
    two.sync.on('error', (error) => errors.push(error.reason));
    const before = two.sync.shared().cursor.topic;
    await one.sync.revoke('phone', ['a']);
    await waitUntil(() => errors.length === 1);
    assert.deepStrictEqual([errors, two.sync.shared().cursor.topic], [['apply'], before]);
    await waitUntil(() => failures === 2, { timeout: 5000 });
    await waitUntil(async () => (await kv.list('revoked')).length === 1);
  });

  it('should be asked for by a hub new to the topic, what said it gone from there: one of the others answers', async (t) => {
    const log = createMemorySharedLog();
    const [one, two] = [await hubOf(t, 'one', log), await hubOf(t, 'two', log)];
    for (let i = 0; i < 3; i++) await one.sync.revoke(`phone-${i}`, ['a']);
    await greet(one, 'ann', 'phone-0');
    // Hubs that came up together know nothing of each other's, and take it so after a while.
    await waitUntil(() => [one, two].every(({ sync }) => !sync.shared().asking));
    await bound(two);
    log.trim(TOPIC, 0);
    const three = await hubOf(t, 'three', log, { sync: { sharedLog: { log, inbox: false }, pageSize: 2 } });
    await waitUntil(() => three.sync.shared().asking);
    await waitUntil(() => !three.sync.shared().asking);
    for (let i = 0; i < 3; i++) assert.deepStrictEqual((await greet(three, 'ann', `phone-${i}`)).revoked, ['a']);
    await assert.rejects(() => greet(three, 'eve', 'phone-0'), refusalOf(403, 'NODE_CLAIMED'));
    await sleep(600);
    const answers = log.entries(TOPIC).filter(({ value }) => value.includes('"tables":'));
    assert.strictEqual(new Set(answers.map(({ value }) => JSON.parse(value).node)).size, 1);
  });
});

describe('A refused op a medium could not undo', () => {
  it('should come again with its page, and be told of once it is undone', async (t) => {
    const host = await open(t, 'host');
    await host.set('k', { title: 'T' });
    // The hub took the op and handed it on before the host refused it.
    const hub = await open(t, 'hub', {
      sync: {
        autoStart: false,
        connect: async () => new MemoryLink(host.sync.unit({ access: 'public', authorizeWrite })),
      },
    });
    await hub.sync.addNode({ url: 'mem://host' });
    const phone = await open(t, 'phone', {
      sync: { connect: async () => new MemoryLink(hub.sync.unit({ access: 'public' })) },
    });
    await phone.sync.addNode({ url: 'mem://hub' });
    await phone.sync.awaitInitialReplication();
    await hub.set('k', { title: 'T' });
    await hub.inc('k', 'hits', 1, NO);
    await waitUntil(async () => (await phone.get('k'))?.hits === 1);
    const withhold = phone.log.withhold.bind(phone.log);
    let failures = 0;
    phone.log.withhold = (...rest) => (failures++ === 0 ? Promise.reject(new Error('EIO')) : withhold(...rest));
    const errors = [];
    phone.sync.on('error', (error) => errors.push(error.code));
    await hub.sync.start();
    await waitUntil(async () => (await phone.get('k')).hits === undefined);
    assert.deepStrictEqual([failures, errors], [2, ['ALX_ERR_PAGE_FAILED']]);
    await phone.sync.awaitInSync();
    const states = await Promise.all([hub, phone].map((db) => db[SOURCE].entry('k')));
    assert.deepStrictEqual(states[0].data, states[1].data);
  });
});
