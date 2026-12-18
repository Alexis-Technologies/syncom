// The Named locks page (docs/guide/locks.md) shows the regions of this file: two instances of one database over one
// memory engine stand for two servers over one MongoDB database (or two tabs over one IndexedDB), and the lean core
// runs over the files engine in the working directory.
// tests/package/docs-examples.test.js runs it from an empty temporary directory.
import assert from 'node:assert/strict';

const log = [];
const say = console.log;
console.log = (...args) => {
  log.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  say(...args);
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// #region request
import { createDatabase, memoryEngine } from '@alexify/syncom/all'; // the locks plugin is in /all

const engine = memoryEngine(); // on a server: mongoEngine({ client }), opened by every server
const server = await createDatabase({ engine, path: 'board' });

const sent = await server.locks.request('nightly-report', async (lock) => {
  console.log(lock.name, lock.token); // nightly-report 1
  return 'sent'; // the lock is let go of once this function settles
});
console.log(sent); // sent
// #endregion request
assert.deepEqual(log, ['nightly-report 1', 'sent']);
log.length = 0;

// #region plugin
import { createDatabase as createCore } from '@alexify/syncom';
import { locks } from '@alexify/syncom/locks';

const lean = await createCore({ path: 'lean', plugins: [locks] }); // the files engine, under ./lean
await lean.locks.request('compaction', (lock) => console.log(lock.token)); // 1
// #endregion plugin
assert.deepEqual(log, ['1']);
assert.equal(await lean.locks.request('compaction', (lock) => lock.token), 2, 'one up at every grant');
await lean.close();
log.length = 0;

// #region instances
const replica = await createDatabase({ engine, path: 'board', readOnly: true }); // a second server

const first = server.locks.request('nightly-report', async (lock) => {
  await pause(200); // the report takes a while
  return lock.token;
});
const second = replica.locks.request('nightly-report', (lock) => lock.token); // waits for the first to end
console.log(await first, await second); // 2 3
// #endregion instances
assert.deepEqual(log, ['2 3']);
log.length = 0;

// #region fencing
// What the lock guards keeps the newest token it took, and refuses an older one.
const mailbox = { newest: 0, sent: [] };
const sendReport = (token, report) => {
  if (token < mailbox.newest) throw new Error(`token ${token} is older than ${mailbox.newest}: a stale holder`);
  mailbox.newest = token;
  mailbox.sent.push(report);
};

const kept = await server.locks.request('nightly-report', (lock) => {
  sendReport(lock.token, 'Monday');
  return lock.token; // kept past the lock, as a holder that paused past its lease would
});
await replica.locks.request('nightly-report', (lock) => sendReport(lock.token, 'Tuesday'));
try {
  sendReport(kept, 'Monday, again');
} catch (error) {
  console.log(error.message); // token 4 is older than 5: a stale holder
}
// #endregion fencing
assert.deepEqual(mailbox, { newest: 5, sent: ['Monday', 'Tuesday'] });
assert.deepEqual(log, ['token 4 is older than 5: a stale holder']);
log.length = 0;

// #region queue
const order = [];
const importing = server.locks.request('import', async () => {
  order.push('first starts');
  await pause(50);
  order.push('first ends');
});
const after = server.locks.request('import', () => order.push('second starts'));
await pause(10);
console.log(server.locks.query()); // { held: [ { name: 'import', token: 1 } ], pending: [ { name: 'import' } ] }
await Promise.all([importing, after]);
console.log(order); // [ 'first starts', 'first ends', 'second starts' ]
// #endregion queue
assert.deepEqual(log, [
  JSON.stringify({ held: [{ name: 'import', token: 1 }], pending: [{ name: 'import' }] }),
  JSON.stringify(['first starts', 'first ends', 'second starts']),
]);
assert.deepEqual(server.locks.query(), { held: [], pending: [] });
log.length = 0;

// #region ifAvailable
await server.locks.request('nightly-report', async () => {
  // The other server's timer fires meanwhile: it skips the run instead of waiting for this one.
  await replica.locks.request('nightly-report', { ifAvailable: true }, (lock) => {
    console.log(lock); // null: the name is held, so this run is skipped
  });
});
// #endregion ifAvailable
assert.deepEqual(log, ['null']);
log.length = 0;

// #region timeout
const busy = server.locks.request('nightly-report', () => pause(300));

const late = await replica.locks.request('nightly-report', { timeout: 100 }, () => 'ran').catch((error) => error);
console.log(late.code, late.lock); // ALX_ERR_LOCKED nightly-report

const shutdown = new AbortController();
const asked = replica.locks.request('nightly-report', { signal: shutdown.signal }, () => 'ran');
shutdown.abort(new Error('shutting down'));
console.log(await asked.catch((error) => error.message)); // shutting down
await busy;
// #endregion timeout
assert.deepEqual(log, ['ALX_ERR_LOCKED nightly-report', 'shutting down']);
assert.equal(late.message, 'Lock nightly-report of board is still held after 100 ms');
log.length = 0;

// #region lost
const reindexed = [];
const reindex = async (batch, token) => reindexed.push(`${batch} under ${token}`); // your work, the token with it

const outcome = await server.locks
  .request('reindex', async (lock) => {
    for (const batch of ['a', 'b', 'c']) {
      lock.signal.throwIfAborted(); // the lock is gone: stop before the next batch
      await reindex(batch, lock.token);
    }
    return 'reindexed';
  })
  .catch((error) => {
    if (error.code === 'ALX_ERR_LOCK_LOST') return 'lost the lock: try again later';
    throw error;
  });
console.log(outcome); // reindexed
// #endregion lost
assert.deepEqual(log, ['reindexed']);
assert.deepEqual(reindexed, ['a under 1', 'b under 1', 'c under 1']);
log.length = 0;

// What the page says of a loss, made happen: the lock's key taken away behind the holder's back (another instance
// that judged it stale), heard at the holder's next beat — a third of a short `staleAfter`.
{
  const medium = memoryEngine();
  const holder = await createDatabase({ engine: medium, path: 'jobs', logger: false, lock: { staleAfter: 300 } });
  const raw = await medium.open('jobs');
  const keepAlive = setInterval(() => {}, 1000); // a beat's timer keeps no process alive
  let reason = null;
  const lost = await holder.locks
    .request('reindex', async (lock) => {
      await raw.kv.remove('locks', 'reindex');
      await new Promise((resolve) => lock.signal.addEventListener('abort', resolve));
      reason = lock.signal.reason;
      return 'finished anyway';
    })
    .catch((error) => error);
  clearInterval(keepAlive);
  assert.equal(lost.code, 'ALX_ERR_LOCK_LOST', 'rejects with the loss whatever fn answered');
  assert.deepEqual([lost.path, lost.lock, lost.reason], ['jobs', 'reindex', 'taken']);
  assert.equal(reason, lost);
  // close(): what waits is refused, what is held is aborted and let go of.
  const held = holder.locks.request(
    'sync',
    (lock) => new Promise((resolve) => lock.signal.addEventListener('abort', resolve)),
  );
  const queued = holder.locks.request('sync', () => 'never');
  await pause(10);
  await holder.close();
  await assert.rejects(held, { code: 'ALX_ERR_CLOSED' });
  await assert.rejects(queued, { code: 'ALX_ERR_CLOSED' });
  await assert.rejects(
    holder.locks.request('sync', () => 1),
    { code: 'ALX_ERR_CLOSED' },
  );
  await raw.close();
}

// What the page says of a request from inside its own fn, and of a name.
await assert.rejects(
  server.locks.request('import', () => server.locks.request('import', () => 1)),
  { code: 'ALX_ERR_INVALID_ARGUMENT' },
);
await assert.rejects(
  server.locks.request('jobs:nightly', () => 1),
  { code: 'ALX_ERR_INVALID_ARGUMENT' },
);

// #region shared
import { openShared } from '@alexify/syncom/shared';

const tabs = memoryEngine(); // in a browser: idbEngine({ name: 'board' })
const tab = await openShared({ createDatabase, engine: tabs, path: 'board' }); // shared.locks needs `engine`
await tab.locks.request('contacts-import', (lock) => console.log(lock.token)); // 1, whichever role the tab has
// #endregion shared
assert.deepEqual(log, ['1']);
await tab.close();

await replica.close();
await server.close();
console.log = say;
