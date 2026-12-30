'use strict';

// Random walks over what a host may take away at any moment — a user's rights, a node's scopes, the hello a connection
// stands on, the link, the broker between two hubs — and what must hold at the end of every one: a node has the records
// of the scopes it was granted as the host has them, and none of a scope taken back for good. Seeded; SYNC_WALK=200 runs
// as many seeds instead of a few.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createDatabase, memoryEngine } = require('../src/all/all.js');
const { SOURCE } = require('../src/symbols.js');
const { isInScope } = require('../src/scope.js');
const { createServer } = require('../src/testing/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { greetedOn } = require('./utils/greeted.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { waitUntil, prng } = require('./utils/mesh.js');

const SEEDS = Number(process.env.SYNC_WALK ?? 0);
const AT_ONCE = 8;
const URL = 'mem://host';
const NO = { actor: 'no' };
const TEAMS = ['a', 'b', 'c'];

const open = async (t, path, options = {}) => {
  const db = await createDatabase({ engine: memoryEngine(), path, logger: false, defer: 0, ...options });
  db.sync.on('error', () => {});
  t.after(() => db.close().catch(() => {}));
  return db;
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sorted = (value) => {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .toSorted()
      .map(([key, inner]) => [key, sorted(inner)]),
  );
};
// The live records of `teams`, data and metadata, by sid.
const stateOf = async (db, teams) => {
  const state = {};
  for (const sid of await db.list()) {
    const { data, meta } = await db[SOURCE].entry(sid);
    if (teams.includes(data.team)) state[sid] = sorted({ data, meta });
  }
  return state;
};
const walked = async (few, walk) => {
  const seeds = SEEDS > 0 ? Array.from({ length: SEEDS }, (_, i) => i + 1) : few;
  for (let i = 0; i < seeds.length; i += AT_ONCE) await Promise.all(seeds.slice(i, i + AT_ONCE).map(walk));
};

describe('A walk at random', () => {
  it('should leave a node what it is granted as the host has it, and nothing of what was taken back, whatever was taken when', async (t) => {
    const scope = (id, data) => data.team ?? '*';
    const walk = async (seed) => {
      const random = prng(seed);
      const below = (n) => Math.floor(random() * n);
      const host = await open(t, `host-${seed}`, { sync: { scope } });
      const rights = new Map();
      const unit = host.sync.unit({ access: 'public', scopes: ({ id }) => rights.get(id) });
      const server = createServer();
      const phones = [];
      for (let i = 0; i < 3; i++) {
        const id = `u${i}`;
        rights.set(id, TEAMS);
        const phone = { id, link: null, taken: new Map(), isUp: true, asks: i === 0 ? ['*'] : TEAMS };
        const connect = () => (phone.link = new MemoryLink(unit, { server, principal: { id } }));
        phone.db = await open(t, `phone-${seed}-${i}`, { sync: { scope, autoStart: false, connect } });
        await phone.db.sync.addNode({ url: URL, scopes: phone.asks });
        await phone.db.sync.start();
        phones.push(phone);
      }
      await Promise.all(phones.map(({ db }) => db.sync.awaitInitialReplication()));
      const greet = async ({ db, link, asks }) => {
        const hello = { node: db.nodeId, version: 1, scopes: asks, scoped: true };
        await link.call('syncom/hello', hello).catch(() => {});
      };
      const act = [
        // Written at the host or at a phone, in a team of its own choice.
        async (phone, n) => {
          const db = below(2) === 0 ? host : phone.db;
          await db.set(`r${n}`, { team: TEAMS[below(3)], n, by: phone.id });
        },
        // A record it holds: an update of one just forgotten makes a new one, in no team, which the host refuses.
        ({ db }, n) =>
          db.transact(async (tx) => {
            const [sid] = await db.list();
            if (sid !== undefined && (await tx.get(sid)) !== null) await tx.update(sid, { n });
          }),
        async (phone) => {
          rights.set(phone.id, [TEAMS, ['a', 'b'], ['b'], [], ['*']][below(5)]);
          host.sync.reauthorize(below(2) === 0 ? ({ principal }) => principal.id === phone.id : null);
        },
        // Another hello on the connection, as it is or for less.
        (phone) => greet(phone),
        async (phone) => {
          phone.isUp = !phone.isUp;
          await phone.db.sync.enableNode(URL, phone.isUp);
        },
        // Taken back from the node, or given back to it.
        async (phone, n) => {
          const { db, taken } = phone;
          if (taken.size > 0) {
            await host.sync.unrevoke(db.nodeId, below(2) === 0 ? ['*'] : [...taken.keys()]);
            return void taken.clear();
          }
          if (below(3) > 0) return;
          const team = TEAMS[below(3)];
          // At any step of a hello of its.
          const greeting = greet(phone);
          for (let step = below(24); step > 0; step--) await null;
          await host.sync.revoke(db.nodeId, [team]);
          await greeting;
          taken.set(team, n);
        },
      ];
      const odds = [0, 0, 0, 0, 1, 1, 2, 2, 3, 4, 5];
      for (let n = 1; n <= 60; n++) {
        await act[odds[below(odds.length)]](phones[below(3)], n);
        // Whatever hello was being answered meanwhile: no session has a scope once its revoke said it was taken.
        for (const [i, { link, taken }] of phones.entries()) {
          const has = link.down ? [] : (greetedOn(link)?.scopes ?? []);
          const kept = [...taken.keys()].filter((team) => isInScope(team, has));
          assert.deepStrictEqual(kept, [], `seed ${seed}, phone ${i}, step ${n}: granted what was taken back`);
        }
        if (below(4) === 0) await pause(below(4));
      }
      for (const { id } of phones) rights.set(id, TEAMS);
      host.sync.reauthorize();
      // Every other time a node that is connected stays so: what it may have again it hears of.
      const isRelinked = seed % 2 === 0;
      for (const { db, isUp } of phones) if (isUp && isRelinked) await db.sync.enableNode(URL, false);
      for (const { db, isUp } of phones) if (!isUp || isRelinked) await db.sync.enableNode(URL, true);
      for (const [i, { db, taken, id }] of phones.entries()) {
        const granted = TEAMS.filter((team) => !taken.has(team));
        const same = async () => {
          const [here, there] = await Promise.all([stateOf(db, granted), stateOf(host, granted)]);
          return JSON.stringify(sorted(here)) === JSON.stringify(sorted(there));
        };
        // At rest first: a node about to forget what it lost for a while looks right the moment before.
        await db.sync.awaitInSync({ signal: AbortSignal.timeout(4000) }).catch(() => {});
        await waitUntil(same, { timeout: 4000 }).catch(() => {});
        assert.deepStrictEqual(await stateOf(db, granted), await stateOf(host, granted), `seed ${seed}, phone ${i}`);
        // Of a scope taken back it has what it wrote itself since, and nothing anybody else did.
        const kept = Object.entries(await stateOf(db, [...taken.keys()]));
        const others = kept.filter(([, { data }]) => data.by !== id);
        assert.deepStrictEqual(others, [], `seed ${seed}, phone ${i}: taken back at ${[...taken]}`);
      }
      // One feed a node, whatever became of the links and the hellos before.
      const fed = host.sync.hosted().map(({ node }) => node);
      assert.strictEqual(
        new Set(fed).size,
        fed.length,
        `seed ${seed}: ${fed.length} feeds of ${new Set(fed).size} nodes`,
      );
      await Promise.all([host, ...phones.map(({ db }) => db)].map((db) => db.close()));
    };
    await walked([1, 2, 3, 4, 5, 6, 7, 8], walk);
  });

  it('should leave the hubs of a shared log one state, a third of the writes refused by the center, the broker failing at random', async (t) => {
    const walk = async (seed) => {
      const random = prng(seed);
      const below = (n) => Math.floor(random() * n);
      const log = createMemorySharedLog();
      let odds = 0;
      const shaky = {
        ...log,
        append: async (...args) => {
          if (odds > 0 && below(odds) === 0) throw Object.assign(new Error('down'), { code: 503 });
          return log.append(...args);
        },
      };
      const center = await open(t, `center-${seed}`);
      const unit = center.sync.unit({ access: 'public', authorizeWrite: ({ op }) => op.actor !== 'no' });
      await center.set('k', { n: 0 });
      const sharedLog = { log: shaky, inbox: false };
      const one = await open(t, `one-${seed}`, {
        sync: { sharedLog, autoStart: false, connect: async () => new MemoryLink(unit) },
      });
      await one.sync.addNode({ url: 'mem://center' });
      await one.sync.start();
      const two = await open(t, `two-${seed}`, { sync: { sharedLog } });
      const phone = await open(t, `phone-${seed}`, {
        sync: { connect: async () => new MemoryLink(two.sync.unit({ access: 'public' })) },
      });
      await phone.sync.addNode({ url: 'mem://two' });
      const nodes = [center, one, two, phone];
      const has = () => nodes.every((db) => db.hasRecord('k'));
      await waitUntil(has);
      // From here on: a first snapshot the broker fails is asked again by wrpc's client, and by nobody over this link.
      odds = 4;
      for (let n = 1; n <= 40; n++) {
        const at = 1 + below(3);
        const options = below(3) === 0 ? NO : {};
        if (below(2) === 0) await nodes[at].inc('k', 'hits', n, options);
        else await nodes[at].update('k', { [`f${below(4)}`]: n }, options);
        if (below(3) === 0) await pause(below(4));
      }
      odds = 0;
      const states = async () => Promise.all(nodes.map(async (db) => sorted((await db[SOURCE].entry('k')).data)));
      const same = async () => new Set((await states()).map((state) => JSON.stringify(state))).size === 1;
      await waitUntil(same, { timeout: 25_000 }).catch(() => {});
      const [first, ...rest] = await states();
      for (const state of rest) assert.deepStrictEqual(state, first, `seed ${seed}`);
      await Promise.all(nodes.map((db) => db.close()));
    };
    await walked([1, 2, 3, 4], walk);
  });

  it('should hold every hub to what was taken back, one new to the topic and one away for longer than it keeps among them', async (t) => {
    const scope = (id, data) => data.team ?? '*';
    const walk = async (seed) => {
      const random = prng(seed);
      const below = (n) => Math.floor(random() * n);
      const log = createMemorySharedLog();
      let odds = 5;
      const shaky = {
        ...log,
        append: async (...args) => {
          if (odds > 0 && below(odds) === 0) throw Object.assign(new Error('down'), { code: 503 });
          return log.append(...args);
        },
      };
      const sharedLog = { log: shaky, inbox: false };
      const hubs = [];
      const engines = [];
      const join = async (at) => {
        engines[at] ??= memoryEngine();
        hubs[at] = await open(t, `hub-${seed}-${at}`, { engine: engines[at], sync: { scope, sharedLog } });
      };
      await join(0);
      await join(1);
      const nodes = ['p0', 'p1', 'p2'];
      const heldAt = async (hub, node) => {
        // A function that takes its time: what is said meanwhile finds the hello.
        const scopes = async () => {
          await pause(below(3));
          return ['*'];
        };
        const unit = hub.sync.unit({ access: 'public', scopes });
        const link = new MemoryLink(unit, { server: createServer() });
        const answer = await link.call('syncom/hello', { node, version: 1, scopes: TEAMS, scoped: true });
        link.close();
        return (answer.revoked ?? []).toSorted();
      };
      const settledAt = async (hub) => {
        const { words, asking } = hub.sync.shared();
        return words === 0 && !asking;
      };
      for (let n = 0; n < 30; n++) {
        const hub = hubs[below(hubs.length)];
        const node = nodes[below(3)];
        const act = below(8);
        if (act < 4) await hub.sync.revoke(node, [TEAMS[below(3)]]);
        else if (act === 4) await hub.sync.unrevoke(node, [TEAMS[below(3)]]);
        else if (act === 5) await hub.set(`r${n}`, { team: TEAMS[below(3)], n });
        else if (act === 6) await Promise.all([hub.sync.revoke(node, ['a']), heldAt(hub, node)]);
        else await pause(below(5));
        // The topic keeps little, and a hub comes that never read it; another is away meanwhile.
        if (n === 12 || n === 22) {
          odds = 0;
          for (const each of hubs) await waitUntil(() => settledAt(each), { timeout: 8000 });
          if (n === 12) await hubs[1].close();
          log.trim('syncom', 0);
          if (n === 12) await hubs[0].sync.revoke('p1', ['b']);
          if (n === 12) await waitUntil(() => settledAt(hubs[0]));
          if (n === 12) log.trim('syncom', 0);
          await join(n === 12 ? 1 : 2);
          odds = 5;
        }
      }
      odds = 0;
      const last = hubs[below(3)];
      await last.sync.revoke('p2', ['c']);
      const states = () =>
        Promise.all(hubs.map(async (hub) => JSON.stringify(await Promise.all(nodes.map((node) => heldAt(hub, node))))));
      const isSame = async () => new Set(await states()).size === 1;
      for (const each of hubs) await waitUntil(() => settledAt(each), { timeout: 15_000 });
      await waitUntil(isSame, { timeout: 8000 }).catch(() => {});
      const [first, ...rest] = await states();
      for (const state of rest) assert.strictEqual(state, first, `seed ${seed}`);
      assert.ok(JSON.parse(first)[2].includes('c'), `seed ${seed}: the last word stands`);
      await Promise.all(hubs.map((db) => db.close()));
    };
    await walked([1, 2, 3, 4], walk);
  });
});
