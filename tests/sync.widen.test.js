'use strict';

// A node granted a scope more than it had: its records alone are fetched, and the feed goes on from where it was — with
// nothing twice, nothing missed, and everything again only where the host's log goes back no further.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { SOURCE } = require('../src/symbols.js');
const { createServer } = require('../src/testing/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { waitUntil } = require('./utils/mesh.js');

const URL = 'mem://host';
const scope = (id, data) => data.team ?? '*';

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

// A host whose user may have `rights.may`, and a phone of its that asks for `scopes`: the snapshot calls it made as
// `[scopes, global, records]`, and what it told of itself.
const mesh = async (t, { may, scopes = ['a', 'b'], host: hosting = {}, phone: dialing = {} }) => {
  const rights = { may };
  const host = await open(t, hosting);
  const unit = host.sync.unit({ access: 'public', scopes: () => rights.may, pageSize: 3 });
  const pages = [];
  const { handler } = unit.snapshot;
  unit.snapshot.handler = async (context, args) => {
    const page = await handler(context, args);
    pages.push([args.scopes, args.global, page.records.map(({ sid }) => sid)]);
    return page;
  };
  const server = createServer();
  const links = [];
  const connect = () => {
    links.push(new MemoryLink(unit, { server, principal: { id: 'ann' } }));
    return links.at(-1);
  };
  const phone = await open(t, { path: 'phone', ...dialing, sync: { autoStart: false, connect, ...dialing.sync } });
  const errors = [];
  phone.sync.on('error', (error) => errors.push(error.code));
  if (phone.sync.listNodes().length === 0) await phone.sync.addNode({ url: URL, scopes });
  await phone.sync.start();
  await phone.sync.awaitInSync();
  const widen = (to) => {
    rights.may = to;
    host.sync.reauthorize();
  };
  return { rights, host, unit, pages, links, phone, errors, widen };
};
const stateOf = async (db) => {
  const state = {};
  for (const sid of (await db.list()).toSorted()) {
    const { data, meta } = await db[SOURCE].entry(sid);
    state[sid] = { data, clock: meta.clock, counters: meta.counters };
  }
  return state;
};
const same = async (one, two) => assert.deepStrictEqual(await stateOf(one), await stateOf(two));

describe('A scope more', () => {
  it('should be fetched alone, and the feed go on for the rest from where it was', async (t) => {
    const events = [];
    const hooks = { beforeBootstrap: ({ scopes }) => void events.push(['before', scopes]) };
    const { host, pages, phone, errors, widen } = await mesh(t, { may: ['a'], phone: { sync: { hooks } } });
    phone.sync.on('bootstrap', ({ records, scopes }) => events.push(['joined', scopes, records]));
    for (const team of ['a', 'b']) {
      for (let i = 0; i < 5; i++) await host.set(`${team}${i}`, { team, i });
    }
    await host.set('everyones', { n: 1 });
    await waitUntil(() => phone.hasRecord('a4') && phone.hasRecord('everyones'));
    // Written while the scope is fetched, on either side and of every kind of scope.
    widen(['a', 'b']);
    for (let i = 0; i < 5; i++) {
      await host.inc(`a${i}`, 'hits', 1);
      await host.inc(`b${i}`, 'hits', 1);
      await host.inc('everyones', 'hits', 1);
      await phone.inc('a0', 'taps', 1);
    }
    await waitUntil(() => phone.hasRecord('b4'));
    await host.set('b9', { team: 'b', after: true });
    await waitUntil(async () => phone.hasRecord('b9') && (await host.get('a0')).taps === 5);
    await phone.sync.awaitInSync();
    await same(phone, host);
    assert.deepStrictEqual(
      pages.map(([scopes, global]) => [scopes, global]),
      pages.map(() => [['b'], false]),
    );
    const sids = pages.flatMap(([, , records]) => records);
    assert.ok(sids.every((sid) => sid.startsWith('b')) && sids.length <= 6, `${sids}`);
    assert.deepStrictEqual(events, [
      ['before', ['b']],
      ['joined', ['b'], sids.length],
    ]);
    assert.deepStrictEqual([errors, host.sync.hosted().length], [[], 1]);
    // Its writes of the scope go up, and what comes of it is no gap.
    await phone.inc('b0', 'taps', 1);
    await waitUntil(async () => (await host.get('b0')).taps === 1);
  });

  it('should be fetched by the next process where this one’s link did not live to: that scope alone still', async (t) => {
    const engine = memoryEngine();
    const { host, unit, pages, rights, phone } = await mesh(t, { may: ['a'], phone: { engine } });
    for (const team of ['a', 'b']) await host.set(`${team}1`, { team });
    await waitUntil(() => phone.hasRecord('a1'));
    const { handler } = unit.snapshot;
    unit.snapshot.handler = () => Promise.reject(Object.assign(new Error('gone'), { code: 503 }));
    rights.may = ['a', 'b'];
    host.sync.reauthorize();
    await waitUntil(() => phone.sync.listNodes()[0].unjoined !== undefined);
    assert.deepStrictEqual(phone.sync.listNodes()[0].unjoined, ['b']);
    await phone.close();
    unit.snapshot.handler = handler;
    const connect = () => new MemoryLink(unit, { server: createServer(), principal: { id: 'ann' } });
    const again = await open(t, { path: 'phone', engine, sync: { connect } });
    await waitUntil(() => again.hasRecord('b1'));
    await again.sync.awaitInSync();
    assert.deepStrictEqual(pages, [[['b'], false, ['b1']]]);
    assert.strictEqual(again.sync.listNodes()[0].unjoined, undefined);
  });

  it('should be everything again where the feed cannot go on, and for a grant of every scope', async (t) => {
    const log = { rollAfter: 2 };
    const compacting = { sync: { log, retention: { ops: 4 } } };
    const { host, pages, phone, widen } = await mesh(t, { may: ['a'], scopes: ['*'], host: compacting });
    await host.set('a1', { team: 'a' });
    await host.set('b1', { team: 'b' });
    await waitUntil(() => phone.hasRecord('a1'));
    await phone.sync.awaitInSync();
    await phone.sync.enableNode(URL, false);
    for (let i = 0; i < 40; i++) await host.set(`a${i}`, { team: 'a', i });
    pages.length = 0;
    widen(['a', 'b']);
    await phone.sync.enableNode(URL, true);
    await waitUntil(() => phone.hasRecord('b1') && phone.hasRecord('a39'));
    await phone.sync.awaitInSync();
    await same(phone, host);
    // The scope first, then the host's word that its log goes back no further.
    assert.deepStrictEqual(pages[0], [['b'], false, ['b1']]);
    assert.ok(pages.slice(1).every(([scopes, global]) => scopes.length === 2 && global === undefined));
    pages.length = 0;
    await host.set('c1', { team: 'c' });
    widen(['*']);
    await waitUntil(() => phone.hasRecord('c1'));
    assert.ok(pages.every(([scopes, global]) => scopes[0] === '*' && global === undefined));
  });

  it('should be fetched alone over a shared log too, from whichever hub', async (t) => {
    const sharedLog = { log: createMemorySharedLog(), inbox: false };
    const { pages, phone, errors, widen } = await mesh(t, { may: ['a'], host: { sync: { sharedLog } } });
    const other = await open(t, { path: 'other', sync: { sharedLog } });
    for (const team of ['a', 'b']) await other.set(`${team}1`, { team });
    await waitUntil(() => phone.hasRecord('a1'));
    pages.length = 0;
    widen(['a', 'b']);
    await other.inc('a1', 'hits', 1);
    await waitUntil(() => phone.hasRecord('b1'));
    await other.inc('b1', 'hits', 1);
    await waitUntil(async () => (await phone.get('b1')).hits === 1 && (await phone.get('a1')).hits === 1);
    assert.deepStrictEqual([pages, errors], [[[['b'], false, ['b1']]], []]);
  });

  it('should leave no feed open on a link let go of while its hello was answered', async (t) => {
    const host = await open(t);
    await host.set('a1', { team: 'a' });
    const unit = host.sync.unit({ access: 'public', scopes: '*' });
    const opened = [];
    for (let step = 0; step < 60; step++) {
      const connect = () => {
        const link = new MemoryLink(unit, { server: createServer() });
        const { subscribe } = link;
        link.subscribe = (...args) => {
          if (link.down) opened.push(step);
          return subscribe.apply(link, args);
        };
        return link;
      };
      const phone = await open(t, { path: `phone-${step}`, sync: { autoStart: false, connect } });
      await phone.sync.addNode({ url: URL, scopes: ['a'] });
      await phone.sync.start();
      for (let i = 0; i < step; i++) await null;
      await phone.sync.enableNode(URL, false);
      await phone.close();
    }
    await waitUntil(() => host.sync.hosted().length === 0);
    assert.deepStrictEqual(opened, []);
  });
});
