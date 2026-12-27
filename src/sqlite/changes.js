'use strict';

// What the handles of the SQLite engine (src/sqlite/sqlite.js) hear of each other: a slot's write set noted as a row
// of `changes` in its own transaction (`noteSet`), and the hub that reads those rows for every subscription of an
// engine — by polling `PRAGMA data_version`, on one timer that rests (`changesHub`). The rule is
// src/sqlite/CLAUDE.md's "A slot's set is noted; the others poll for it". The hub runs its statements through the
// engine's lane and its prepared statements (`serial`, `statement`), handed in: it opens nothing.
// Requires errors.js only.

const { SyncomError } = require('../errors.js');

// How many polls apart an idle reader comes to ask (twice as far after every poll that found nothing): the most a
// write of another process waits to be heard after a quiet spell, ten polls — half a second.
const IDLE_POLLS = 10;
// A change row is kept a minute — a reader that did not read for as long reads every record again (the row it
// needed trimmed: ALX_ERR_FOLLOW_LOST) — and trimmed by a handle at its first note and every 256th after.
const CHANGES_KEEP = 60 * 1000;
const TRIM_EVERY = 256;
// The change rows a reader reads in one statement.
const CHANGES_PAGE = 500;
const SQL = {
  // A slot's set noted: one up from the path's last row (the set holds the file's write lock: no other is counting).
  changeAdd:
    'INSERT INTO changes (p, n, w, sids, at) SELECT ?, COALESCE(MAX(n), 0) + 1, ?, ?, ? FROM changes WHERE p = ?',
  changeHead: 'SELECT COALESCE(MAX(n), 0) AS n FROM changes WHERE p = ?',
  changesAfter: 'SELECT n, w, sids FROM changes WHERE p = ? AND n > ? ORDER BY n LIMIT ?',
  // The rows before the first of the window, the path's last kept: the next row is counted from it, never from 1
  // again. By the primary key alone: `at` has no index, and a trim read every row of the path for it; the first row
  // of the window is found walking `n` up from the oldest, through the rows the trim takes.
  changeTrim:
    'DELETE FROM changes WHERE p = ? AND n < COALESCE((SELECT n FROM changes WHERE p = ? AND at >= ? ORDER BY n LIMIT 1), (SELECT MAX(n) FROM changes WHERE p = ?))',
  dataVersion: 'PRAGMA data_version',
};

// A driver's row for "none": `undefined` (node:sqlite, better-sqlite3) or `null`.
const isMissingRow = (row) => row === undefined || row === null;

// A reader of the changes whose next row was trimmed before it read it: what landed there is not known.
const changesLost = (path) =>
  new SyncomError(`The changes of ${path} were trimmed past this reader`, {
    code: 'ALX_ERR_FOLLOW_LOST',
    path,
    reason: 'trimmed',
  });

// The sids a change row names, added to `sids`: false where the row reads as no list.
const addNamed = (sids, text) => {
  let named = null;
  try {
    named = JSON.parse(text);
  } catch {
    return false;
  }
  if (!Array.isArray(named)) return false;
  for (let i = 0; i < named.length; i++) {
    if (typeof named[i] === 'string') sids.add(named[i]);
  }
  return true;
};

// A listener of the changes told: its failure is its own.
const tell = (subscription, message) => {
  try {
    subscription.listener(message);
  } catch {
    // Nothing of the engine's waits on it.
  }
};

// The change rows past a subscription's cursor, in order, its cursor moved over them: the sids the others' sets
// name, or null where a row is missing (a trim the reader fell behind) or does not read.
const readPast = async (statement, subscription) => {
  const sids = new Set();
  for (;;) {
    const rows = await (await statement(SQL.changesAfter)).all(subscription.path, subscription.cursor, CHANGES_PAGE);
    for (let i = 0; i < rows.length; i++) {
      const position = Number(rows[i].n);
      if (position !== subscription.cursor + 1) return null;
      subscription.cursor = position;
      if (rows[i].w !== subscription.writer && !addNamed(sids, rows[i].sids)) return null;
    }
    if (rows.length < CHANGES_PAGE) return sids;
  }
};

// What one poll read: every subscription whose cursor is set, with the sids past it (null: it fell behind).
const readEvery = async (statement, listening) => {
  const out = [];
  for (const subscription of listening) {
    if (subscription.cursor !== null) out.push([subscription, await readPast(statement, subscription)]);
  }
  return out;
};

// What one poll read, told to the subscriptions still listening: a reader behind a trim ended (`end`), the sids
// another writer's sets named in one message.
const tellEvery = (found, listening, end) => {
  for (let i = 0; i < found.length; i++) {
    const subscription = found[i][0];
    const sids = found[i][1];
    if (!listening.has(subscription)) continue;
    if (sids === null) end(subscription, changesLost(subscription.path));
    else if (sids.size > 0) tell(subscription, { p: subscription.path, records: [...sids] });
  }
};

// A set noted for the other handles: a row of `changes` naming the sids it wrote and removed, in the set's own
// transaction (`tx`) — the rows older than the window trimmed first at a handle's first note (`count` 0) and every
// TRIM_EVERY after.
const noteSet = async (tx, path, writer, sids, count) => {
  const at = Date.now();
  if (count % TRIM_EVERY === 0) await tx.run(SQL.changeTrim, [path, path, at - CHANGES_KEEP, path]);
  await tx.run(SQL.changeAdd, [path, writer, JSON.stringify(sids), at, path]);
};

// Where a subscription's cursor begins: the path's last row of `changes`.
const cursorOf = async (statement, subscription) => {
  const row = await (await statement(SQL.changeHead)).get(subscription.path);
  subscription.cursor = isMissingRow(row) ? 0 : Number(row.n);
};

// Whether a handle other than `writer`'s listens: the only ones a set of `writer`'s is news to.
const isHeardBeside = (listening, writer) => {
  for (const subscription of listening) {
    if (subscription.writer !== writer) return true;
  }
  return false;
};

// A timer that rests: `run` every `poll` ms while there is news, twice as far apart after every turn that found
// none, up to `IDLE_POLLS` polls; unref'd, armed by its owner.
const restingTimer = (poll, run) => {
  let timer = null;
  let apart = poll;
  const disarm = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return {
    disarm,
    // Stopped, and as quick as at first when it is armed again.
    reset() {
      disarm();
      apart = poll;
    },
    arm() {
      disarm();
      timer = setTimeout(run, apart);
      timer.unref?.();
    },
    paced(isNews) {
      apart = isNews ? poll : Math.min(apart * 2, poll * IDLE_POLLS);
    },
  };
};

// The changes another handle landed, heard by polling: where `PRAGMA data_version` moved (another connection
// committed) or a set of this connection's noted one (`kick`), a subscription reads the rows of `changes` past its
// cursor — one step of the lane — and hears the sids of every row another writer's token wrote, in one message,
// `{ p, records }`. A row missing past the cursor is a trim the reader fell behind (`{ error }`,
// ALX_ERR_FOLLOW_LOST), and so is a poll that fails: the subscription is over. One timer an engine, unref'd, while
// anything listens — and one that RESTS: `poll` ms apart while there is news, twice as far after every poll that
// found none, up to `IDLE_POLLS` polls (an engine nobody wrote beside asked the file twenty times a second for
// good), back to `poll` at the first news.
const changesHub = ({ serial, statement, poll }) => {
  const listening = new Set();
  let version = null;
  let isMoved = false;
  let isPolling = false;
  let isAgain = false;
  const pace = restingTimer(poll, () => tick());

  const stopIfIdle = () => {
    if (listening.size > 0) return;
    pace.reset();
    version = null;
  };
  // A subscription over: its listener hears `{ error }` once, and nothing after.
  const end = (subscription, error) => {
    if (!listening.delete(subscription)) return;
    stopIfIdle();
    tell(subscription, { p: subscription.path, error });
  };
  // One poll: read on the lane, told after it. Answers whether there was news.
  const pollOnce = async () => {
    let isNews = false;
    const found = await serial(async () => {
      const out = [];
      if (listening.size === 0) return out;
      const row = await (await statement(SQL.dataVersion)).get();
      const now = isMissingRow(row) ? null : Number(row.data_version);
      isNews = isMoved || now === null || now !== version;
      isMoved = false;
      version = now;
      return isNews ? readEvery(statement, listening) : out;
    });
    tellEvery(found, listening, end);
    return isNews;
  };
  // A poll that failed ends every subscription (the readers subscribe again and read whole); one asked for while a
  // poll ran runs after it; the next is as far away as the news says.
  const settled = (error, isNews) => {
    isPolling = false;
    if (error !== null) {
      version = null;
      const ended = [...listening];
      for (let i = 0; i < ended.length; i++) end(ended[i], error);
    }
    pace.paced(isNews);
    const isAsked = isAgain;
    isAgain = false;
    if (isAsked) tick();
    else if (listening.size > 0) pace.arm();
  };
  const failed = (error) => settled(error, false);
  const polled = (isNews) => settled(null, isNews);
  const tick = () => {
    if (listening.size === 0) return;
    // A poll asked for while one runs: run once more after it.
    isAgain = isPolling;
    if (isPolling) return;
    isPolling = true;
    pace.disarm();
    pollOnce().then(polled, failed);
  };

  return {
    // A subscription of `writer`'s handle over `path`, its cursor the path's last row — taken on the lane at once,
    // ahead of anything the subscriber reads after it.
    follow(path, writer, listener) {
      const subscription = { path, writer, listener, cursor: null };
      listening.add(subscription);
      serial(() => cursorOf(statement, subscription)).catch((error) => end(subscription, error));
      // A new listener is asked for soon, however far apart the polls had grown.
      pace.paced(true);
      if (!isPolling) pace.arm();
      return subscription;
    },
    stop(subscription) {
      listening.delete(subscription);
      stopIfIdle();
    },
    // A set of `writer`'s handle noted a change: data_version does not move for this connection's own, so the poll
    // is asked for now — where another handle of the engine listens. A handle's own rows are passed over by its
    // own subscription: a writer alone on its connection once read its own row back at every write.
    kick(writer) {
      if (!isHeardBeside(listening, writer)) return;
      isMoved = true;
      pace.paced(true);
      queueMicrotask(tick);
    },
    close() {
      listening.clear();
      stopIfIdle();
    },
  };
};

module.exports = { isMissingRow, noteSet, changesHub };
