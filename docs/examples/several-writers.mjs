// The Several writers page (docs/guide/several-writers.md) shows the regions of this file: three instances of one
// database over one SQLite file stand for three server processes (over MongoDB, three servers).
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';

const log = [];
const say = console.log;
console.log = (...args) => {
  log.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  say(...args);
};
const until = async (check) => {
  for (let tries = 0; !(await check()) && tries < 500; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
};

// #region open
import { createDatabase } from '@alexify/syncom/all';
import { sqliteEngine } from '@alexify/syncom/sqlite';

const engine = sqliteEngine({ file: 'board.sqlite' }); // another process opens its own engine over the same file
const open = (instance) => createDatabase({ engine, path: 'board', writers: { mode: 'many', instance, slots: 8 } });

const api = await open('api-1');
const worker = await open('worker-1');

const card = await api.insert({ title: 'Ship it' });
await Promise.all([api.inc(card, 'votes', 1), worker.inc(card, 'votes', 1)]); // both land: neither is lost
// #endregion open
await until(async () => (await api.get(card))?.votes === 2 && (await worker.get(card))?.votes === 2);
assert.equal((await worker.get(card)).votes, 2);
assert.deepEqual([api.stats().writers.slot, worker.stats().writers.slot], ['api-1', 'worker-1']);

// #region conflict
// A write that keeps meeting the others' writes is given up, and says so.
const cautious = await createDatabase({
  engine,
  path: 'board',
  writers: {
    mode: 'many',
    instance: 'report-1',
    retries: 5, // the tries of one write, the first included
    retryFor: 1000, // no try starts a second after the first
    backoff: { step: 4, max: 250 }, // the pause before a try doubles from 4 ms, up to 250
    onConflict: ({ attempt }) => attempt < 4, // false gives the write up at that try
  },
});
try {
  await cautious.update(card, { title: 'Ship it today' }, { retries: 3 }); // this call's own bound
} catch (error) {
  if (error.code !== 'ALX_ERR_WRITE_CONFLICT') throw error;
  console.log(error.reason, error.attempts); // 'retries' 3: nothing of it was written, and it can be made again
}
console.log(cautious.stats().conflicts); // { retried: 0, exhausted: 0 }: nobody else was writing just now
// #endregion conflict
assert.deepEqual(log, [JSON.stringify({ retried: 0, exhausted: 0 })]);
log.length = 0;
await until(async () => (await api.get(card))?.title === 'Ship it today');

// #region maintenance
// What writes for the whole database — a cleanup, a pipeline — runs on one instance at a time.
import { cleanup } from '@alexify/syncom/cleanup';

for (const db of [api, worker]) cleanup(db, { leader: db.maintenance }).start(); // the timer runs where the lead is
// #endregion maintenance
await until(() => api.maintenance.isLeader() !== worker.maintenance.isLeader());
assert.equal(api.maintenance.isLeader() !== worker.maintenance.isLeader(), true);

// #region follow
console.log(worker.stats().follow.waiting); // 0: nothing the others wrote is left to read here
// #endregion follow
assert.deepEqual(log, ['0']);

// #region reader
// A process that only reads: no slot of the pool, nothing written.
const reader = await createDatabase({ engine, path: 'board', readOnly: true });
console.log(reader.stats().writers); // { mode: 'many', slot: null, origin: null }
// #endregion reader
await until(async () => (await reader.get(card))?.votes === 2);
assert.equal((await reader.get(card)).votes, 2);
await worker.update(card, { title: 'Shipped' });
await until(async () => (await reader.get(card))?.title === 'Shipped');
assert.equal((await reader.get(card)).title, 'Shipped');
await reader.close();

await cautious.close();
await worker.close();
await api.close();
await engine.destroy();
console.log = say;
