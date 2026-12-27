'use strict';

// The holder a test stops for longer than its lease (tests/utils/pause.js): one instance of a database several
// write, the slot it holds named (`writers: { instance }`) so that the process taking the slot over is the same
// node. It says `{ ready, origin }` once open, then does what its parent tells: `{ write: sid }` answers
// `{ wrote: { ok, code } }` — the code of the refusal, where the write was refused — and `{ stop }` closes it.

const { createDatabase } = require('../../src/all/all.js');
const { engineOf } = require('./child-engine.js');

const attempt = async (db, sid) => {
  try {
    await db.set(sid, { by: 'holder' });
    return { ok: true, code: null };
  } catch (error) {
    return { ok: false, code: error?.code ?? error?.name ?? null };
  }
};

const main = async () => {
  const options = JSON.parse(process.argv[2]);
  const { engine, done } = await engineOf(options);
  const db = await createDatabase({
    engine,
    path: options.path,
    logger: false,
    writers: { mode: 'many', instance: options.instance },
    lock: { mode: 'wait', staleAfter: options.staleAfter, poll: 25 },
  });
  process.on('message', async (message) => {
    if (message.write !== undefined) return void process.send({ wrote: await attempt(db, message.write) });
    // Its slot may be another's by now: a close that fails so is the test's subject, not this process's.
    await db.close().catch(() => {});
    await done();
    process.disconnect();
  });
  process.send({ ready: true, origin: db.stats().writers.origin });
};

main().catch((error) => {
  process.send({ error: String(error?.stack ?? error) });
  process.exitCode = 1;
});
