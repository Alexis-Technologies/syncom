'use strict';

// What the hubs of a shared log say to each other beside their ops — scopes taken back, whose a node is, what a host
// refused: said until the topic takes it, taken until it lands, and asked for by a hub that has no place in the topic.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { DB, SOURCE } = require('../src/symbols.js');
const { hashText } = require('../src/crypto/digest.js');
const { WordQueue } = require('../src/sync/hubs/words.js');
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
// By the key of the entry: an answer to a hub that asked has a table `revoked` in it, and is no word of one.
const said = (log, what) => log.entries(TOPIC).filter(({ value }) => JSON.parse(value)[what] !== undefined).length;
// How many refusals the topic tells of, whatever words they came in.
const refusals = (log) => {
  let count = 0;
  for (const { value } of log.entries(TOPIC)) count += JSON.parse(value).refused?.length ?? 0;
  return count;
};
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
    // Refused until the test has looked at what waits: twice, and a slow machine had said it by then.
    let isTaking = false;
    let failures = 0;
    const center = await open(t, 'center');
    await center.set('k', { title: 'T' });
    await center.inc('k', 'hits', 5);
    const unit = center.sync.unit({ access: 'public', authorizeWrite });
    const shaky = refusing(log, (text) => text.includes('"refused":') && !isTaking && ++failures > 0);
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
    await waitUntil(() => failures > 1);
    isTaking = true;
    await waitUntil(async () => (await two.get('k')).hits === 15, { timeout: 8000 });
    await settled([one]);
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
    // Heard before it is greeted there: a hub that heard of nobody binds the node itself, and says so too.
    await bound(two);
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
    // What the two asked each other, and answered, is passed: an answer that came later, with the revoke in it, would be
    // tried again for as long as the medium fails, and what is given back is behind it in the topic.
    await waitUntil(() => [one, two].every(({ sync }) => sync.shared().entries === 4));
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
    // What the two asked each other, and answered, is passed.
    await waitUntil(() => two.sync.shared().entries === 4);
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
    // The two wait at random, one for the other's answer: as far apart as they may be, or both are heard now and then.
    let draws = 0;
    t.mock.method(Math, 'random', () => (draws++ % 2 === 0 ? 0 : 0.99));
    const three = await hubOf(t, 'three', log, { sync: { sharedLog: { log, inbox: false }, pageSize: 2 } });
    await waitUntil(async () => (await three[DB].kv.list('revoked')).length === 3);
    await waitUntil(() => !three.sync.shared().asking);
    for (let i = 0; i < 3; i++) assert.deepStrictEqual((await greet(three, 'ann', `phone-${i}`)).revoked, ['a']);
    await assert.rejects(() => greet(three, 'eve', 'phone-0'), refusalOf(403, 'NODE_CLAIMED'));
    await sleep(600);
    const answers = log.entries(TOPIC).filter(({ value }) => value.includes('"tables":'));
    assert.strictEqual(new Set(answers.map(({ value }) => JSON.parse(value).node)).size, 1);
  });
});

describe('A word the topic takes late, or never', () => {
  // Time passes as the test says, a turn of the loop at every step: a hub waits three seconds for an answer. `pass(ms)`
  // is so much of it, `passUntil(what, isDone)` as much as it takes, held to the wall's clock: a signature is checked on
  // the thread pool, in time nobody mocks, and under a loaded one a minute of steps was over before the topic was read.
  const passing = (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const step = async () => {
      t.mock.timers.tick(50);
      for (let i = 0; i < 5; i++) await new Promise(setImmediate);
    };
    const pass = async (ms) => {
      for (let at = 0; at < ms; at += 50) await step();
    };
    const passUntil = async (what, isDone) => {
      const deadline = Date.now() + 20_000;
      while (!isDone()) {
        assert.ok(Date.now() < deadline, `never came: ${what}`);
        await step();
      }
    };
    return { pass, passUntil };
  };

  it('should be taken by the hub that asked whenever it comes, which waits from its own question on', async (t) => {
    const log = createMemorySharedLog();
    const one = await hubOf(t, 'one', log);
    for (let i = 0; i < 5; i++) await one.sync.revoke(`phone-${i}`, ['a']);
    for (let i = 0; i < 100; i++) await one.set(`r${i}`, { i });
    await settled([one]);
    // A topic of some ten seconds' reading, what said what was taken back trimmed from it.
    const slow = {
      ...log,
      read: (topic, options) => {
        const inner = log.read(topic, options);
        const entries = async function* () {
          for await (const entry of inner) {
            if (entry.value?.includes('"revoked":{')) continue;
            await sleep(100);
            yield entry;
          }
        };
        return { ready: inner.ready, [Symbol.asyncIterator]: entries };
      },
    };
    const { pass, passUntil } = passing(t);
    const two = await hubOf(t, 'two', slow);
    const { sync } = two;
    await passUntil('its question', () => sync.shared().asking);
    await pass(5000);
    assert.strictEqual(sync.shared().asking, true, 'its question is behind what it reads still');
    await passUntil('the end of its wait', () => !sync.shared().asking);
    assert.deepStrictEqual((await greet(two, 'ann', 'phone-4')).revoked, ['a']);
    let isClosed = false;
    two.close().then(() => (isClosed = true));
    await passUntil('its close', () => isClosed);
  });

  it('should wait a pause no longer for the words that came meanwhile: many refused in a row, all said a second on', async (t) => {
    const log = createMemorySharedLog();
    let tries = 0;
    let isDown = true;
    const { pass, passUntil } = passing(t);
    const one = await hubOf(
      t,
      'one',
      refusing(log, () => isDown && ++tries > 0),
    );
    one.sync.on('error', () => {});
    // Each is tried as it comes, and those before it with it: a try that made the pause twice as long had it at a
    // minute by the eighth, and the revokes waited that out with the broker long well.
    for (let i = 0; i < 8; i++) {
      const before = tries;
      await one.sync.revoke(`phone-${i}`, ['a']);
      await passUntil(`the try of word ${i}`, () => tries > before);
    }
    // The last of the tries over too.
    await pass(100);
    isDown = false;
    await pass(1300);
    assert.deepStrictEqual([said(log, 'revoked'), one.sync.shared().words], [8, 0]);
  });

  it('should be told where nobody answered and others wrote there, never by the first hub of a topic', async (t) => {
    const log = createMemorySharedLog();
    const { passUntil } = passing(t);
    const told = [];
    const asked = async (hub, name) => {
      hub.sync.on('error', ({ reason, hubs }) => {
        if (reason === 'unanswered') told.push([name, hubs]);
      });
      await passUntil(`the question of ${name}`, () => hub.sync.shared().asking);
      await passUntil(`the end of the wait of ${name}`, () => !hub.sync.shared().asking);
    };
    const one = await hubOf(t, 'one', log);
    await one.set('k', { n: 1 });
    await asked(one, 'one');
    const { nodeId } = one;
    await one.close();
    await asked(await hubOf(t, 'two', log), 'two');
    assert.deepStrictEqual(told, [['two', [nodeId]]]);
  });

  it('should hold up no other, however many the broker takes for no size: a revoke goes, and what was refused without its records', async (t) => {
    const log = createMemorySharedLog();
    const MAX = 100_000;
    const small = refusing(log, (text) => text.length > MAX);
    const center = await open(t, 'center');
    for (let i = 0; i < 4; i++) {
      await center.set(`big${i}`, { n: 0 });
      for (const field of ['a', 'b', 'c']) await center.update(`big${i}`, { [field]: field.repeat(MAX / 2) });
    }
    const unit = center.sync.unit({ access: 'public', authorizeWrite });
    const connect = async () => new MemoryLink(unit);
    const sharedLog = { log: small, inbox: false };
    const one = await hubOf(t, 'one', small, { sync: { sharedLog, autoStart: false, pageSize: 1, connect } });
    const errors = [];
    one.sync.on('error', ({ code, words }) => {
      if (code === 'ALX_ERR_SHARED_LOG_FAILED') errors.push(words);
    });
    await one.sync.addNode({ url: 'mem://center' });
    await one.sync.start();
    const two = await hubOf(t, 'two', small);
    const has = (n) => async () => (await two.get('big3'))?.n === n;
    await waitUntil(() => two.hasRecord('big3') && two.hasRecord('big0'));
    for (let i = 0; i < 4; i++) {
      await one.update(`big${i}`, { n: 1 }, NO);
      // Waiting to be said, or said since: it waits a tenth of a second, which a look every so often may miss.
      await waitUntil(() => one.sync.shared().words > 0 || refusals(log) > i);
      await sleep(260);
    }
    await one.sync.revoke('phone', ['a']);
    await waitUntil(async () => (await greet(two, 'ann')).revoked?.length === 1);
    assert.deepStrictEqual(errors[0], { refused: 1 });
    await settled([one]);
    await waitUntil(has(0), { timeout: 8000 });
    assert.ok(log.entries(TOPIC).some(({ value }) => value.includes('"records":null')));
  });

  it('should be one with what else was refused meanwhile, its record in the topic once', async (t) => {
    const log = createMemorySharedLog();
    const engine = memoryEngine();
    const sync = { sharedLog: { log }, authorizeWrite };
    const writer = await open(t, 'hub', { engine, sync });
    await writer.set('k', { title: 'x'.repeat(10_000) });
    const follower = await open(t, 'hub', { engine, readOnly: true, sync });
    const unit = follower.sync.unit({ access: 'public' });
    const phone = await open(t, 'phone', { sync: { autoStart: false, connect: async () => new MemoryLink(unit) } });
    await phone.sync.addNode({ url: 'mem://hub', direction: 'push' });
    await phone.sync.start();
    for (let i = 1; i <= 60; i++) await phone.inc('k', 'hits', 1, NO);
    await waitUntil(() => writer.sync.shared().applied >= 0 && said(log, 'refused') > 0);
    await waitUntil(() => refusals(log) === 60, { timeout: 5000 });
    assert.ok(said(log, 'refused') <= 5, `${said(log, 'refused')} entries`);
  });

  it('should take the number of no word a run before left, where those did not read at first', async () => {
    const texts = new Map();
    let isDown = false;
    const kv = {
      list: async () => {
        if (isDown) throw new Error('EIO');
        return [...texts.keys()];
      },
      get: async (space, key) => texts.get(key) ?? null,
      put: async (space, key, text) => void texts.set(key, text),
      remove: async (space, key) => void texts.delete(key),
    };
    const logger = { warn() {} };
    const before = new WordQueue(kv, logger);
    await before.add('revoked', 'old').kept;
    const queue = new WordQueue(kv, logger);
    isDown = true;
    await assert.rejects(queue.load(), /EIO/);
    const { kept } = queue.add('revoked', 'new');
    await assert.rejects(kept, /EIO/, 'nothing is written while the numbers taken are not known');
    const heard = [];
    const append = async (text) => void heard.push(text);
    // Said all the same.
    assert.strictEqual((await queue.say(append)).failure.message, 'EIO');
    isDown = false;
    await queue.add('binding', 'newer').kept;
    assert.strictEqual((await queue.say(append)).failure, null);
    assert.deepStrictEqual([heard, texts.size], [['new', 'old', 'newer'], 0]);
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
