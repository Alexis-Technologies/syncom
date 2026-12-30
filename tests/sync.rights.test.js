'use strict';

// What a user may have of a host — the unit's `scopes(principal, hello)` — asked at hello and again while the session
// lasts, over the in-process link; the same behind a real server's sessions is tests/wrpc.auth.test.js. The clock is
// the test's: a minute is no minute here.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { packOps, unpackOps } = require('../src/sync/wire.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { greetedOn } = require('./utils/greeted.js');
const { createServer } = require('../src/testing/mesh.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { DISABLED } = require('../src/telemetry/writer.js');
const { waitUntil } = require('./utils/mesh.js');
const { refusalOf, isRefusal } = require('./utils/refusal.js');

const scope = (id, data) => data.team ?? '*';
const ANN = { id: 'ann' };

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

const write = (seq, sid, data) => ({
  origin: 'phone',
  seq,
  ts: Date.now() + seq,
  type: 'write',
  sid,
  data,
  ...(data.team === undefined ? {} : { scope: data.team }),
});

// A host whose user's rights are `rights.answer()`, asked `rights.asked` times, and Ann's phone greeted at it.
const greeted = async (t, { scopes = ['a', 'b'], unit = {}, host: given = null, sync } = {}) => {
  const rights = { asked: 0, answer: () => ['a', 'b'] };
  const host = given ?? (await open(t, { sync }));
  const mounted = host.sync.unit({
    access: 'public',
    ...unit,
    scopes: (principal, hello) => {
      rights.asked++;
      rights.last = [principal, hello];
      return rights.answer();
    },
  });
  const link = new MemoryLink(mounted, { server: createServer(), principal: ANN });
  const told = [];
  link.on('syncom/revoke', (event) => told.push(event));
  const answer = await link.call('syncom/hello', { node: 'phone', version: 1, scopes, scoped: true, vector: {} });
  // A feed of the phone's: the sids it was sent, in order, and how it ended.
  const follow = (lastEventId) => {
    const feed = { sids: [], ended: null, isIdle: false };
    link.subscribe(
      'syncom/changes',
      {},
      {
        lastEventId,
        onData: (value) => {
          for (const op of unpackOps(value.ops)) feed.sids.push(op.sid);
          feed.isIdle = value.idle === true;
        },
        onError: (error) => (feed.ended = error),
        onEnd: () => (feed.ended ??= 'end'),
      },
    );
    return feed;
  };
  return { host, link, rights, told, answer, follow, unit: mounted };
};

// Lets what waits on promises alone go on, the clock standing.
const turns = async (count = 20) => {
  for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve));
};
const APIS = { apis: ['Date', 'setTimeout'], now: Date.now() };

describe('What a user may have', () => {
  it('should grant what the node asked for of what its user may have, and everything it may to a node that asks for all', async (t) => {
    const cases = [
      [['a', 'b'], ['a', 'b'], undefined],
      [['a', 'b'], ['a', 'c'], ['a']],
      [['a'], ['c'], []],
      [['*'], ['a', 'b'], ['a', 'b']],
      [undefined, ['a'], ['a']],
      [['*'], ['*'], undefined],
      [['a'], ['*'], undefined],
      [[], ['a'], undefined],
      [['a'], [], []],
      // What is no scope's name is none, a scope said twice one.
      [['*'], ['a', 'a', 7, 'x@y'], ['a']],
    ];
    const host = await open(t);
    for (const [asked, allowed, granted] of cases) {
      const unit = host.sync.unit({ access: 'public', scopes: () => allowed });
      const link = new MemoryLink(unit);
      const answer = await link.call('syncom/hello', { node: 'phone', version: 1, scopes: asked, scoped: true });
      assert.deepStrictEqual(answer.granted, granted, JSON.stringify([asked, allowed]));
    }
  });

  it('should refuse a user whose answer is no list: a function that forgot to answer allowed nothing', async (t) => {
    const host = await open(t);
    for (const answer of [undefined, null, false, true, 'a', { a: true }]) {
      const link = new MemoryLink(host.sync.unit({ access: 'public', scopes: async () => answer }));
      const hello = { node: 'phone', version: 1, scopes: ['a'], scoped: true };
      await assert.rejects(() => link.call('syncom/hello', hello), refusalOf(403, 'UNAUTHORIZED'));
    }
  });

  it('should ask with who calls and what the node said of itself, but its vector', async (t) => {
    const { rights } = await greeted(t);
    const [principal, hello] = rights.last;
    assert.deepStrictEqual(principal, ANN);
    assert.deepStrictEqual(hello, { node: 'phone', version: 1, scopes: ['a', 'b'], scoped: true });
  });

  it('should keep of a hello what a hello has: no word of a peer’s of another name or shape stays with the session', async (t) => {
    const { host, rights, unit } = await greeted(t);
    const link = new MemoryLink(unit, { server: createServer(), principal: ANN });
    const junk = 'x'.repeat(100_000);
    const said = { node: 'phone', scopes: ['a', junk, 'a', 7], schema: { version: 2, hash: junk, more: junk } };
    await link.call('syncom/hello', { ...said, kinds: ['text', junk], scoped: true, direction: junk, junk });
    const kept = { node: 'phone', scopes: ['a'], scoped: true, schema: { version: 2, hash: null }, kinds: ['text'] };
    assert.deepStrictEqual(rights.last[1], kept);
    assert.strictEqual(greetedOn(link).hello, rights.last[1]);
    assert.strictEqual(host.sync.sessions()[0].connections, 2);
  });

  it('should be made of a host with scopes only where somebody says who may have which', async (t) => {
    const host = await open(t);
    const wrong = [undefined, { scopes: ['a'] }, { scopes: true }, { scopes: null }];
    for (const options of wrong) assert.throws(() => host.sync.unit(options), { code: 'ALX_ERR_INVALID_ARGUMENT' });
    for (const revalidate of [-1, NaN, '60', Infinity]) {
      assert.throws(() => host.sync.unit({ scopes: '*', revalidate }), { code: 'ALX_ERR_INVALID_ARGUMENT' });
    }
    // A rule under a name the unit does not know would be no rule.
    assert.throws(() => host.sync.unit({ scopes: '*', authorize: () => false }), /unknown option 'authorize'/);
    host.sync.unit({ scopes: '*' });
    const plain = await createDatabase({ engine: memoryEngine(), path: 'plain', logger: false });
    t.after(() => plain.close());
    plain.sync.unit();
  });

  it('should ask again once an answer is old, before anything goes out, and never for a feed at rest', async (t) => {
    t.mock.timers.enable(APIS);
    const { host, link, rights, follow, told } = await greeted(t);
    const feed = follow();
    await turns();
    assert.strictEqual(feed.isIdle, true);
    // A tenth of the minute sooner at most, at random: the sessions greeted together are not asked about together.
    t.mock.timers.tick(53_000);
    await host.insert({ team: 'a', n: 1 });
    await turns();
    assert.strictEqual(feed.sids.length, 1);
    assert.strictEqual(rights.asked, 1, 'the answer of hello stands');
    t.mock.timers.tick(3_600_000);
    await turns();
    assert.strictEqual(rights.asked, 1, 'nothing to send, nobody asked');
    rights.answer = () => ['a'];
    const lost = await host.insert({ team: 'b', n: 1 });
    await turns();
    assert.strictEqual(rights.asked, 2);
    assert.strictEqual(feed.sids.includes(lost), false, 'asked before the page went');
    assert.deepStrictEqual(told, [{ scopes: ['b'], durable: false }]);
    // A call the same: asked where the answer has run out, and the grant is the narrower one.
    await assert.rejects(() => link.call('syncom/snapshot', { scopes: ['b'] }), refusalOf(428, 'HELLO_FIRST'));
    assert.strictEqual(rights.asked, 2);
    t.mock.timers.tick(60_000);
    await link.call('syncom/snapshot', {});
    assert.strictEqual(rights.asked, 3);
  });

  it('should never ask again where the unit says 0', async (t) => {
    t.mock.timers.enable(APIS);
    const { link, rights } = await greeted(t, { unit: { revalidate: 0 } });
    t.mock.timers.tick(86_400_000);
    await link.call('syncom/snapshot', {});
    assert.strictEqual(rights.asked, 1);
  });

  const paused = async (t, setup) => {
    t.mock.timers.enable(APIS);
    const entries = [];
    const logger = { debug() {}, info() {}, warn: (entry) => entries.push(entry), error() {} };
    const { host, link, rights, follow } = await greeted(t, await setup(logger));
    const feed = follow(setup.from);
    await turns();
    const first = await host.insert({ team: 'a', n: 0 });
    await turns();
    if (setup.from === undefined) assert.deepStrictEqual(feed.sids, [first]);
    rights.answer = () => {
      throw new Error('the database of rights is down');
    };
    t.mock.timers.tick(60_000);
    const sids = [];
    for (let i = 0; i < 3; i++) sids.push(await host.insert({ team: 'a', n: i }));
    await turns();
    // A call is told so, and that a new credential would not help.
    const undecided = { code: 503, details: { reason: 'undecided', check: 'UNDECIDED' } };
    await assert.rejects(() => link.call('syncom/snapshot', {}), undecided);
    await assert.rejects(() => link.call('syncom/push', { ops: packOps([write(1, 'x', { team: 'a' })]) }), undecided);
    // The feed says nothing and asks: after a second, then two, up to thirty.
    const asked = rights.asked;
    for (let i = 0; i < 6; i++) {
      t.mock.timers.tick(40_000);
      await turns();
    }
    assert.strictEqual(rights.asked, asked + 6);
    assert.strictEqual(feed.sids.length, 1);
    assert.strictEqual(feed.ended, null, 'it waits, it does not end');
    assert.strictEqual(await host.get('x'), null);
    // One line in ten seconds at most, however many ask: one for each time it was asked here.
    const failed = entries.filter((entry) => entry.event === 'sync.scopes.failed');
    assert.deepStrictEqual(
      failed.map((entry) => entry.failures),
      Array(asked + 5).fill(1),
    );
    rights.answer = () => ['a', 'b'];
    t.mock.timers.tick(40_000);
    await turns();
    assert.deepStrictEqual(feed.sids, [first, ...sids], 'all of it, in order, once');
  };

  it('should take nothing and send nothing while nobody can tell what the user may have, and lose nothing of it', async (t) => {
    await paused(t, async (logger) => ({ host: await open(t, { logger }) }));
  });

  it('should answer a hello 503 while nobody can tell, wrpc’s word for it beside the check', async (t) => {
    const host = await open(t);
    const scopes = async () => {
      throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
    };
    const link = new MemoryLink(host.sync.unit({ access: 'public', scopes }));
    const hello = { node: 'phone', version: 1, scopes: ['a'], scoped: true };
    const undecided = { code: 503, details: { reason: 'undecided', check: 'UNDECIDED' } };
    await assert.rejects(() => link.call('syncom/hello', hello), undecided);
  });

  it('should take an error with a status of its own for the function’s answer: the session is over', async (t) => {
    t.mock.timers.enable(APIS);
    const { host, link, rights, follow } = await greeted(t);
    const feed = follow();
    await turns();
    const locked = () => {
      throw Object.assign(new Error('The account is locked'), { code: 423 });
    };
    rights.answer = locked;
    t.mock.timers.tick(60_000);
    await host.insert({ team: 'a', n: 1 });
    await turns();
    assert.strictEqual(feed.ended.code, 423);
    assert.strictEqual(feed.ended.message, 'The account is locked');
    assert.deepStrictEqual(feed.sids, []);
    await assert.rejects(() => link.call('syncom/snapshot', {}), refusalOf(428, 'HELLO_FIRST'));
    const hello = { node: 'phone', version: 1, scopes: ['a'], scoped: true };
    await assert.rejects(() => link.call('syncom/hello', hello), { code: 423 });
  });

  it('should ask again at once as the transport looks at the user anew, once however much waits for the answer', async (t) => {
    const { host, link, rights, follow, told } = await greeted(t);
    const feed = follow();
    await waitUntil(() => feed.isIdle);
    const waiting = Promise.withResolvers();
    rights.answer = () => waiting.promise;
    // The same user: a recheck, a session read again.
    link.identify({ id: 'ann', roles: ['guest'] });
    const calls = [link.call('syncom/snapshot', {}), link.call('syncom/snapshot', {})];
    const lost = await host.insert({ team: 'b', n: 1 });
    await turns();
    assert.strictEqual(rights.asked, 2);
    assert.deepStrictEqual(rights.last[0], { id: 'ann', roles: ['guest'] });
    waiting.resolve(['a']);
    for (const { records } of await Promise.all(calls)) assert.strictEqual(records.length, 0);
    await turns();
    assert.deepStrictEqual(told, [{ scopes: ['b'], durable: false }]);
    assert.strictEqual(feed.sids.includes(lost), false);
    assert.strictEqual(feed.ended, 'end', 'the feed of the wider grant is over');
  });

  it('should ask once more where the user changed while the answer was on its way', async (t) => {
    const { link, rights } = await greeted(t);
    const waiting = Promise.withResolvers();
    rights.answer = () => waiting.promise;
    link.identify({ id: 'ann', n: 1 });
    await turns();
    link.identify({ id: 'ann', n: 2 });
    rights.answer = () => ['a'];
    waiting.resolve(['a', 'b']);
    const { records } = await link.call('syncom/snapshot', { scopes: ['a'] });
    assert.deepStrictEqual(records, []);
    assert.strictEqual(rights.last[0].n, 2);
    await assert.rejects(() => link.call('syncom/snapshot', { scopes: ['b'] }), refusalOf(428, 'HELLO_FIRST'));
  });

  it('should ask again at once for the sessions a word is said of, a feed at rest among them, and for no other', async (t) => {
    const { host, link, rights, follow, told, unit } = await greeted(t);
    const feed = follow();
    await waitUntil(() => feed.isIdle);
    const other = new MemoryLink(unit, { principal: { id: 'eve' } });
    await other.call('syncom/hello', { node: 'tablet', version: 1, scopes: ['a', 'b'], scoped: true });
    rights.answer = () => ['a'];
    const asked = rights.asked;
    const seen = [];
    const where = ({ node, principal }) => {
      seen.push([node, principal.id]);
      return principal.id === 'ann';
    };
    assert.strictEqual(host.sync.reauthorize(where), 1);
    assert.deepStrictEqual(seen.toSorted(), [
      ['phone', 'ann'],
      ['tablet', 'eve'],
    ]);
    // From here on nothing goes by the answer before, whoever asks first.
    await assert.rejects(() => link.call('syncom/snapshot', { scopes: ['b'] }), refusalOf(428, 'HELLO_FIRST'));
    assert.deepStrictEqual(told, [{ scopes: ['b'], durable: false }]);
    await waitUntil(() => feed.ended === 'end');
    assert.strictEqual(rights.asked, asked + 1);
    assert.strictEqual(rights.last[0].id, 'ann');
    await other.call('syncom/snapshot', { scopes: ['b'] });
    assert.strictEqual(host.sync.reauthorize(), 2);
    await assert.rejects(() => other.call('syncom/snapshot', { scopes: ['b'] }), refusalOf(428, 'HELLO_FIRST'));
  });

  it('should answer a hello by the rights as they are, where they changed while it was answered', async (t) => {
    const host = await open(t);
    const answers = [Promise.withResolvers(), Promise.withResolvers()];
    let asked = 0;
    const link = new MemoryLink(host.sync.unit({ access: 'public', scopes: () => answers[asked++].promise }));
    const hello = link.call('syncom/hello', { node: 'phone', version: 1, scopes: ['a', 'b'], scoped: true });
    await turns();
    // Nobody has a session yet: nobody is picked, and the answer under way is of before.
    assert.strictEqual(host.sync.reauthorize(), 0);
    answers[0].resolve(['a', 'b']);
    await turns();
    assert.strictEqual(asked, 2);
    answers[1].resolve(['a']);
    assert.deepStrictEqual((await hello).granted, ['a']);
  });

  it('should lend the hello a read carries to nothing else on its connection, a feed opened while the read ran among it', async (t) => {
    const host = await open(t);
    let answer = null;
    const scopes = () => new Promise((resolve) => (answer = resolve));
    const unit = host.sync.unit({ access: 'public', query: true, scopes });
    const link = new MemoryLink(unit, { server: createServer(), principal: ANN });
    const hello = { node: 'phone', version: 1, scopes: ['a'] };
    const reading = link.call('syncom/count', { entity: 'Task', hello });
    await waitUntil(() => answer !== null);
    // In the turns between the hello of the read and the end of it.
    const ended = [];
    const tries = 8;
    answer(['a']);
    for (let i = 0; i < tries; i++) {
      link.subscribe('syncom/changes', {}, { onData: () => ended.push('data'), onError: (error) => ended.push(error) });
      await Promise.resolve();
    }
    assert.deepStrictEqual(await reading, { count: 0, capped: false });
    await waitUntil(() => ended.length === tries);
    for (const error of ended) assert.ok(isRefusal(error, 428, 'HELLO_FIRST'));
    assert.deepStrictEqual([host.sync.hosted(), greetedOn(link)], [[], undefined]);
  });

  it('should ask about so many at once and no more, and wake no feed but those of the sessions that lost something', async (t) => {
    const host = await open(t);
    let answer = ['a', 'b'];
    let asking = 0;
    let most = 0;
    const scopes = async ({ id }) => {
      most = Math.max(most, ++asking);
      await new Promise((resolve) => setImmediate(resolve));
      asking--;
      return id < 100 ? answer : ['a', 'b'];
    };
    const unit = host.sync.unit({ access: 'public', scopes });
    const server = createServer();
    const ended = new Set();
    let idle = 0;
    for (let id = 0; id < 200; id++) {
      const link = new MemoryLink(unit, { server, principal: { id: `${id}` } });
      await link.call('syncom/hello', { node: `n${id}`, version: 1, scopes: ['a', 'b'], scoped: true });
      const onData = (page) => void (page.idle && idle++);
      link.subscribe('syncom/changes', {}, { onData, onEnd: () => ended.add(id) });
    }
    await waitUntil(() => idle === 200);
    await turns();
    let reads = 0;
    const read = host.log.read.bind(host.log);
    host.log.read = (...args) => {
      reads++;
      return read(...args);
    };
    most = 0;
    answer = ['a'];
    assert.strictEqual(host.sync.reauthorize(), 200);
    await waitUntil(() => ended.size === 100);
    await waitUntil(() => asking === 0);
    await turns();
    assert.deepStrictEqual([most, reads, host.sync.hosted().length], [64, 0, 100]);
  });

  it('should not wait for ever for an answer: past half a minute nobody can tell, and the turn is another’s', async (t) => {
    t.mock.timers.enable(APIS);
    const host = await open(t);
    let isStuck = true;
    let asked = 0;
    const scopes = () => {
      asked++;
      return isStuck ? new Promise(() => {}) : ['a'];
    };
    const unit = host.sync.unit({ access: 'public', scopes });
    const greet = (i) =>
      new MemoryLink(unit).call('syncom/hello', { node: `n${i}`, version: 1, scopes: ['a'], scoped: true });
    const stuck = [];
    for (let i = 0; i < 64; i++) stuck.push(greet(i).catch((error) => error));
    await turns();
    // Its own half a minute begins as it asks.
    t.mock.timers.tick(1000);
    const last = greet(64);
    await turns();
    assert.strictEqual(asked, 64, 'its turn has not come');
    isStuck = false;
    t.mock.timers.tick(29_000);
    for (const error of await Promise.all(stuck)) assert.ok(isRefusal(error, 503, 'UNDECIDED') || error.details);
    assert.strictEqual((await last).granted, undefined);
  });

  it('should ask for nobody who is gone, and have who is there wait half a minute and no more, however many ask', async (t) => {
    t.mock.timers.enable(APIS);
    // The gauges' readers, the manager's among them.
    const readers = [];
    const telemetry = { ...DISABLED, enabled: true, gauges: (read) => readers.push(read) };
    const waiting = () => readers.map((read) => read().waiting).find((value) => value !== undefined);
    const host = await open(t, { telemetry });
    let isStuck = true;
    let asked = 0;
    const scopes = () => {
      asked++;
      return isStuck ? new Promise(() => {}) : ['a'];
    };
    const unit = host.sync.unit({ access: 'public', scopes });
    const greet = (i) => {
      const link = new MemoryLink(unit);
      const hello = link.call('syncom/hello', { node: `n${i}`, version: 1, scopes: ['a'], scoped: true });
      return { link, answer: hello.catch((error) => error) };
    };
    const all = [];
    for (let i = 0; i < 300; i++) all.push(greet(i));
    await turns();
    assert.deepStrictEqual([asked, waiting()], [64, 300]);
    // Those that wait for a turn leave, and those that have one: what comes back asks for who is there alone.
    for (const { link } of all) link.disconnect();
    await turns();
    assert.strictEqual(waiting(), 0);
    isStuck = false;
    const live = greet('live');
    assert.deepStrictEqual([(await live.answer).granted, asked], [undefined, 65]);
    isStuck = true;
    const late = [];
    for (let i = 0; i < 200; i++) late.push(greet(`late-${i}`));
    await turns();
    t.mock.timers.tick(30_000);
    for (const { answer } of late) assert.strictEqual((await answer).code, 503);
    assert.strictEqual(waiting(), 0);
  });

  it('should ask nobody again for a while after nobody could tell, however often the peer calls, and at once at a word', async (t) => {
    t.mock.timers.enable(APIS);
    const { host, link, rights } = await greeted(t);
    const count = () => link.call('syncom/snapshot', {});
    rights.answer = () => {
      throw new Error('the database of the rights is down');
    };
    host.sync.reauthorize();
    await turns();
    const undecided = refusalOf(503, 'UNDECIDED', {});
    for (let i = 0; i < 50; i++) await assert.rejects(count, { code: undecided.code });
    assert.strictEqual(rights.asked, 2);
    // Past the pause once more, and the next pause is longer.
    t.mock.timers.tick(1300);
    for (let i = 0; i < 50; i++) await assert.rejects(count, { code: 503 });
    t.mock.timers.tick(1300);
    await assert.rejects(count, { code: 503 });
    assert.strictEqual(rights.asked, 3);
    rights.answer = () => ['a', 'b'];
    host.sync.reauthorize();
    await turns();
    assert.strictEqual(rights.asked, 4);
    await count();
    assert.strictEqual(rights.asked, 4);
  });

  it('should be asked about again at a word that comes at whatever step of an answer, for a peer that calls nobody', async (t) => {
    for (let step = 0; step < 16; step++) {
      const { host, link, rights } = await greeted(t);
      const asks = [];
      rights.answer = () => {
        const { promise, resolve } = Promise.withResolvers();
        asks.push(resolve);
        return promise;
      };
      host.sync.reauthorize();
      await turns(2);
      // The answer of before; the word of what is less comes `step` microtasks behind it.
      asks[0](['a', 'b']);
      for (let i = 0; i < step; i++) await null;
      host.sync.reauthorize();
      await turns(2);
      assert.strictEqual(asks.length, 2, `${step} steps on`);
      asks[1](['b']);
      await turns(2);
      assert.deepStrictEqual(greetedOn(link).scopes, ['b'], `${step} steps on`);
    }
  });

  it('should tell the peers that may have more so a few at a time, however many there are', async (t) => {
    t.mock.timers.enable(APIS);
    let answer = ['a'];
    const host = await open(t);
    const unit = host.sync.unit({ access: 'public', scopes: () => answer });
    const server = createServer();
    let told = 0;
    const greet = async (i) => {
      const link = new MemoryLink(unit, { server, principal: { id: `u${i}` } });
      link.on('syncom/greet', () => told++);
      await link.call('syncom/hello', { node: `n${i}`, version: 1, scopes: ['a', 'b'], scoped: true });
      return link;
    };
    const first = [];
    for (let i = 0; i < 20; i++) first.push(await greet(i));
    answer = ['a', 'b'];
    host.sync.reauthorize();
    await turns();
    assert.strictEqual(told, 20, 'a few hear at once');
    for (const link of first) link.close();
    answer = ['a'];
    told = 0;
    const links = [];
    for (let i = 100; i < 300; i++) links.push(await greet(i));
    answer = ['a', 'b'];
    host.sync.reauthorize();
    await turns();
    // Two hundred sessions, a second of them.
    t.mock.timers.tick(500);
    assert.ok(told > 50 && told < 150, `${told} of 200 halfway`);
    links.at(-1).disconnect();
    t.mock.timers.tick(500);
    assert.ok(told >= 199, `${told}`);
  });

  it('should hold up no hello by a word about others, and answer one whose rights do not come to rest 503', async (t) => {
    const host = await open(t);
    let word = null;
    let asked = 0;
    const scopes = () => {
      asked++;
      // Said while the function is asked.
      host.sync.reauthorize(word);
      return ['a'];
    };
    const unit = host.sync.unit({ access: 'public', scopes });
    const greet = (node) =>
      new MemoryLink(unit, { principal: ANN }).call('syncom/hello', { node, version: 1, scoped: true });
    word = ({ principal }) => principal.id === 'eve';
    assert.deepStrictEqual((await greet('phone')).granted, ['a']);
    assert.strictEqual(asked, 1);
    word = ({ node }) => node === 'desk';
    await assert.rejects(() => greet('desk'), refusalOf(503, 'UNDECIDED'));
    assert.strictEqual(asked, 6);
  });

  it('should ask again where the clock was set back: no answer stands the longer for it', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const { link, rights } = await greeted(t);
    await link.call('syncom/snapshot', {});
    assert.strictEqual(rights.asked, 1);
    t.mock.timers.setTime(1_600_000_000_000);
    await link.call('syncom/snapshot', {});
    assert.strictEqual(rights.asked, 2);
  });

  it('should be told of on the host as it is taken: a session narrowed, refused, over with its user, and whose rights nobody can tell', async (t) => {
    const lines = [];
    const at = (level) => (line) => void (line.event.startsWith('sync.s') && lines.push([level, line]));
    const logger = { debug() {}, info: at('info'), warn: at('warn'), error: at('error') };
    const host = await open(t, { logger });
    const events = [];
    host.sync.on('session', (event) => events.push(event));
    const { link, rights } = await greeted(t, { host });
    rights.answer = () => ['b'];
    host.sync.reauthorize();
    await waitUntil(() => events.length === 1);
    rights.answer = () => {
      throw new Error('down');
    };
    host.sync.reauthorize();
    await waitUntil(() => host.sync.sessions()[0].undecided === 1);
    host.sync.reauthorize();
    await turns();
    rights.answer = () => ['b'];
    host.sync.reauthorize();
    await waitUntil(() => host.sync.sessions()[0].undecided === undefined);
    link.identify(null);
    const { link: other, rights: others } = await greeted(t, { host });
    others.answer = () => null;
    host.sync.reauthorize();
    await waitUntil(() => events.length === 3);
    other.disconnect();
    link.disconnect();
    const cut = [
      { node: 'phone', reason: 'narrowed', scopes: ['a'] },
      { node: 'phone', reason: 'identity', scopes: ['b'] },
      { node: 'phone', reason: 'refused', scopes: ['a', 'b'] },
    ];
    assert.deepStrictEqual(
      events,
      cut.map((event) => ({ ...event, principal: ANN })),
    );
    const told = lines.filter(([, line]) => line.event === 'sync.session.cut');
    assert.deepStrictEqual(
      told.map(([level, { node, reason, scopes, principal }]) => [level, { node, reason, scopes, principal }]),
      cut.map((event) => ['info', { ...event, principal: 'ann' }]),
    );
    const failed = lines.filter(([, line]) => line.event === 'sync.scopes.failed');
    assert.deepStrictEqual(
      failed.map(([level, line]) => [level, line.failures]),
      [['warn', 1]],
      'one line for them all',
    );
  });

  it('should ask nobody where there is nothing to ask, and change nothing by a word that throws', async (t) => {
    const { host, rights } = await greeted(t);
    await new MemoryLink(host.sync.unit({ access: 'public', scopes: '*' })).call('syncom/hello', {
      node: 'open',
      version: 1,
      scoped: true,
    });
    const asked = rights.asked;
    const failing = ({ node }) => {
      if (node === 'open') throw new Error('no');
      return true;
    };
    assert.throws(() => host.sync.reauthorize(failing), /no/);
    assert.throws(() => host.sync.reauthorize('ann'), { code: 'ALX_ERR_INVALID_ARGUMENT' });
    assert.strictEqual(rights.asked, asked);
    assert.strictEqual(host.sync.reauthorize(), 1, 'an open host has no function to ask');
  });

  it('should send nothing of a scope taken back while a hook on the page was awaited', async (t) => {
    const gate = Promise.withResolvers();
    let isArmed = false;
    const beforeSend = async () => {
      if (isArmed) await gate.promise;
    };
    const { host, follow } = await greeted(t, { sync: { hooks: { beforeSend } } });
    const feed = follow();
    await waitUntil(() => feed.isIdle);
    isArmed = true;
    await host.insert({ team: 'b', n: 1 });
    await turns();
    host.sync.revoke('phone', ['b']);
    gate.resolve();
    await waitUntil(() => feed.ended !== null);
    assert.deepStrictEqual(feed.sids, []);
  });

  it('should tell who the user is to the host’s rules and events, and to no peer', async (t) => {
    const seen = [];
    const beforeSend = ({ peer }) => void seen.push(['send', peer.principal]);
    const host = await open(t, { sync: { hooks: { beforeSend } } });
    host.sync.on('hello', ({ principal }) => seen.push(['hello', principal]));
    host.sync.on('refused', ({ principal, reason }) => seen.push([reason, principal]));
    const authorizeWrite = ({ peer, op }) => {
      seen.push(['write', peer.principal]);
      return op.sid !== 'no';
    };
    const { link, follow } = await greeted(t, { host, unit: { authorizeWrite } });
    await link.call('syncom/push', { ops: packOps([write(1, 'no', { team: 'a' })]) });
    const { granted, ...answer } = await link.call('syncom/hello', {
      node: 'phone',
      version: 1,
      scopes: ['a'],
      scoped: true,
    });
    assert.strictEqual(granted, undefined);
    assert.strictEqual(JSON.stringify(answer).includes('ann'), false);
    const feed = follow();
    await host.insert({ team: 'a', n: 1 });
    await waitUntil(() => feed.sids.length === 1);
    assert.deepStrictEqual(
      seen.map(([what, principal]) => [what, principal?.id]),
      [
        ['hello', 'ann'],
        ['write', 'ann'],
        ['rule', 'ann'],
        ['hello', 'ann'],
        ['send', 'ann'],
      ],
    );
    assert.deepStrictEqual(host.sync.sessions(), [{ node: 'phone', connections: 1, principals: ['ann'] }]);
  });

  it('should hold a feed over a shared log to the same: asked before a page, waiting while nobody can tell', async (t) => {
    const hub = await open(t, { sync: { sharedLog: createMemorySharedLog() } });
    const { rights, link, follow } = await greeted(t, { host: hub });
    await hub.insert({ team: 'a', n: 0 });
    const { eventId } = await link.call('syncom/snapshot', { cursor: null });
    const feed = follow(eventId);
    await waitUntil(() => feed.isIdle);
    rights.answer = () => {
      throw new Error('down');
    };
    link.identify(ANN);
    const sids = [await hub.insert({ team: 'a', n: 1 }), await hub.insert({ team: 'a', n: 2 })];
    // Asked as the user was looked at anew, and by the feed with a page in hand.
    await waitUntil(() => rights.asked === 3);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepStrictEqual(feed.sids, []);
    assert.strictEqual(feed.ended, null);
    rights.answer = () => ['a', 'b'];
    // A word that the rights may have changed ends the wait at once.
    link.identify(ANN);
    await waitUntil(() => feed.sids.length === 2, { timeout: 500 });
    assert.deepStrictEqual(feed.sids, sids);
  });
});

describe('A node whose user may have less than it asks for', () => {
  // A host with a record a scope, and a node that dials it as Ann, whose rights are `rights.answer()`.
  const dialing = async (t, { scopes, sync } = {}) => {
    const rights = { answer: () => ['a', 'b'] };
    const host = await open(t);
    const unit = host.sync.unit({ access: 'public', scopes: () => rights.answer() });
    const links = [];
    const server = createServer();
    const connect = async () => {
      const link = new MemoryLink(unit, { server, principal: ANN });
      links.push(link);
      return link;
    };
    const db = await open(t, { path: 'phone', sync: { autoStart: false, connect, ...sync } });
    const errors = [];
    db.sync.on('error', (error) => errors.push(error));
    const sids = {};
    for (const team of ['a', 'b', 'c']) sids[team] = await host.insert({ team, from: 'host' });
    sids.all = await host.insert({ from: 'host' });
    const start = async () => {
      await db.sync.addNode({ url: 'mem://host', ...(scopes === undefined ? {} : { scopes }) });
      await db.sync.start();
      await db.sync.awaitInSync();
    };
    const again = async () => {
      links.at(-1).disconnect();
      await links.at(-1).reconnect();
      await waitUntil(() => db.sync.peers()[0].subscribed);
      await db.sync.awaitInSync();
    };
    const has = (...names) => names.map((name) => db.hasRecord(sids[name]));
    return { host, db, rights, links, errors, sids, start, again, has };
  };

  it('should push and read what it was granted alone, and keep what it wrote of the rest', async (t) => {
    const { host, db, rights, errors, start, has } = await dialing(t, { scopes: ['a', 'b'] });
    rights.answer = () => ['a'];
    const mine = await db.insert({ team: 'a', from: 'phone' });
    const other = await db.insert({ team: 'b', from: 'phone' });
    await start();
    await waitUntil(() => host.hasRecord(mine));
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(has('a', 'b', 'c', 'all'), [true, false, false, true]);
    assert.strictEqual(host.hasRecord(mine), true);
    assert.strictEqual(host.hasRecord(other), false);
    assert.strictEqual(db.hasRecord(other), true, 'its own is no host’s to take');
    assert.deepStrictEqual(db.sync.peers()[0].granted, ['a']);
    const [node] = db.sync.listNodes();
    assert.deepStrictEqual([node.scopes, node.granted], [['a', 'b'], ['a']], 'what it asks for stays');
    assert.strictEqual(db.sync.peers()[0].pending, 0);
  });

  it('should forget the scopes its user lost, the host’s word heard at once, and have them back whole when it may again', async (t) => {
    const { host, db, rights, links, errors, sids, start, again, has } = await dialing(t, { scopes: ['a', 'b'] });
    await start();
    assert.deepStrictEqual(has('a', 'b', 'c', 'all'), [true, true, false, true]);
    rights.answer = () => ['a'];
    links[0].identify(ANN);
    await waitUntil(() => !db.hasRecord(sids.b));
    await waitUntil(() => db.sync.peers()[0].subscribed);
    assert.deepStrictEqual(
      errors.map((error) => [error.code, error.scopes, error.durable]),
      [['ALX_ERR_REVOKED', ['b'], false]],
    );
    assert.deepStrictEqual(db.sync.listNodes()[0].scopes, ['a', 'b']);
    const meanwhile = await host.insert({ team: 'b', from: 'host', n: 2 });
    const mine = await host.insert({ team: 'a', from: 'host', n: 2 });
    await waitUntil(() => db.hasRecord(mine));
    assert.strictEqual(db.hasRecord(meanwhile), false);
    // Heard once more at the next hello: nothing is lost twice.
    await again();
    assert.strictEqual(errors.length, 1);
    rights.answer = () => ['a', 'b'];
    await again();
    await waitUntil(() => db.hasRecord(meanwhile));
    assert.deepStrictEqual(has('a', 'b', 'c', 'all'), [true, true, false, true], 'what it forgot is there again');
    assert.strictEqual(db.sync.peers()[0].granted, null);
    const later = await host.insert({ team: 'b', from: 'host', n: 3 });
    await waitUntil(() => db.hasRecord(later));
  });

  it('should be granted what its user may have where it asks for everything, and lose of it what the user does', async (t) => {
    const revoked = [];
    const hooks = { onRevoke: (event) => void revoked.push(event) };
    const { db, rights, links, sids, start, has } = await dialing(t, { sync: { hooks } });
    await start();
    assert.deepStrictEqual(db.sync.peers()[0].granted, ['a', 'b']);
    assert.deepStrictEqual(has('a', 'b', 'c', 'all'), [true, true, false, true]);
    rights.answer = () => ['b'];
    links[0].identify(ANN);
    await waitUntil(() => revoked.length === 1);
    assert.deepStrictEqual(revoked[0].scopes, ['a']);
    assert.strictEqual(revoked[0].durable, false);
    assert.strictEqual(db.hasRecord(sids.a), true, 'the hook’s to decide');
  });

  it('should lose what it may have no more where it had everything', async (t) => {
    const { db, rights, links, errors, start, has } = await dialing(t);
    rights.answer = () => ['*'];
    await start();
    assert.deepStrictEqual(has('a', 'b', 'c', 'all'), [true, true, true, true]);
    rights.answer = () => ['a'];
    links[0].identify(ANN);
    await waitUntil(() => errors.length > 0);
    await waitUntil(() => db.sync.peers()[0].subscribed);
    assert.deepStrictEqual(errors[0].scopes.toSorted(), ['b', 'c']);
    assert.deepStrictEqual(has('a', 'b', 'c', 'all'), [true, false, false, true]);
  });
});
