'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { fileExists, isMissing } = require('./utils.js');

const read = (dir, filename) => fs.readFile(path.join(dir, filename), 'utf8');

// Directories this process has written into: `mkdir -p` on every write is a
// syscall the hot path need not pay twice. A directory removed behind our
// back fails the write with ENOENT, which makes it again, once.
const known = new Set();

// `{ atomic: true }`: the write lands whole or not at all — the content goes
// to a temporary file beside the target, then a rename puts it in place, so
// a reader or a crash sees the old file or the new one, never one cut short
// (a plain write truncates first). The files the log does not replay ask for
// it — the log's index and a rewritten segment, node.json, tags.json, the
// catalog, a blob, a key pair; a record file does not (the log's replay mends
// a torn one, and a rename on every landing cost a third of the disk's write
// rate). The temporary names end in TMP and are never listed. With
// `{ durable: true }` beside it (withSync, src/backend.js) the temporary file
// is fsynced before the rename and the directory after it: synced only after
// the rename, a power cut between could leave the new name over an empty file.
const TMP = '.tmp~';
let temporaries = 0;
// What tells this process's own temporary files from the ones a process before it left (`sweep`): its pid and when
// it began, in every temporary name. A pid alone would not do — a container's process is 1 every time.
const SELF = `${process.pid.toString(36)}_${Date.now().toString(36)}`;
const temporary = (filename) => `${filename}.${SELF}-${++temporaries}${TMP}`;

// A directory made once per process, and again where it was removed behind our back (ENOENT, once).
const inDir = async (dir, run) => {
  if (!known.has(dir)) {
    await fs.mkdir(dir, { recursive: true });
    known.add(dir);
  }
  try {
    return await run();
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    await fs.mkdir(dir, { recursive: true });
    return run();
  }
};

// A directory's entry made durable: Windows opens no directory (EISDIR, EPERM), and there the rename is its own.
const syncDir = async (dir) => {
  let handle = null;
  try {
    handle = await fs.open(dir, 'r');
    await handle.sync();
  } catch (error) {
    if (error?.code !== 'EISDIR' && error?.code !== 'EPERM' && error?.code !== 'EINVAL') throw error;
  } finally {
    await handle?.close();
  }
};

const writeSynced = async (file, content, mode) => {
  const handle = await fs.open(file, 'w', mode);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

// `options.mode` is a hint for a backend with file permissions — the
// private key asks for owner-only; adapters without permissions ignore it.
const write = async (dir, filename, content, options) => {
  const mode = options?.mode;
  const target = path.join(dir, filename);
  const fileOptions = mode === undefined ? undefined : { mode };
  if (options?.atomic !== true) return void (await inDir(dir, () => fs.writeFile(target, content, fileOptions)));
  // A descriptor held for appends points at the file the rename replaces.
  await release(target);
  const staged = path.join(dir, temporary(filename));
  const isDurable = options?.durable === true;
  try {
    await inDir(dir, () =>
      isDurable ? writeSynced(staged, content, mode) : fs.writeFile(staged, content, fileOptions),
    );
    await fs.rename(staged, target);
  } catch (error) {
    // A staged write cut short (ENOSPC, EIO) or a rename refused leaves no temporary file behind.
    await fs.unlink(staged).catch(() => {});
    throw error;
  }
  if (isDurable) await syncDir(dir);
};

// Exclusive: the file must not exist, or the write fails with EEXIST. What
// the directory lock uses to make two openers racing for a free lock lose
// deterministically — the optional sixth function of the contract.
// Exclusive AND whole: the text written to a file of its own, then linked in place — `link` fails with EEXIST where
// the name is taken, and the name never names a file half written. An open with `wx` made the file, then wrote it: a
// reader between the two read a lock empty and judged a live holder stale (decision 10 of review №12). A file system
// that links nothing (EPERM, ENOTSUP, ENOSYS, EXDEV) is written as it was.
const LINKLESS = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV', 'EOPNOTSUPP']);
const create = (dir, filename, content) =>
  inDir(dir, async () => {
    const target = path.join(dir, filename);
    const staged = path.join(dir, temporary(filename));
    await fs.writeFile(staged, content, { flag: 'wx' });
    try {
      await fs.link(staged, target);
    } catch (error) {
      if (!LINKLESS.has(error?.code)) throw error;
      await fs.writeFile(target, content, { flag: 'wx' });
    } finally {
      await fs.unlink(staged).catch(() => {});
    }
  });

// Descriptors held open for appends. A log appends to one file for a while,
// and an open, a write and a close per append cost about ten times a write
// on a held descriptor (a new file and its unlink 170 µs, a held write 11 µs
// on an SSD). One is held per directory — a log appends to its newest
// journal alone, so a new file there releases the one before — and at most
// MAX_HELD in all, the least recently used closed first (eight once, shared
// by every storage of the process: nine logs appending took turns reopening
// their files); a remove closes its own first; each has a lane, so a close
// waits for the write before it. A descriptor opened in append mode writes
// at the end of whatever the file holds, so a `write` that rewrites the file
// in place leaves it right.
const MAX_HELD = 64;
const held = new Map();
const heldIn = new Map();

const release = (target) => {
  const entry = held.get(target);
  if (entry === undefined) return Promise.resolve();
  held.delete(target);
  if (heldIn.get(entry.dir) === target) heldIn.delete(entry.dir);
  return entry.lane
    .then(() => entry.handle)
    .then((handle) => handle.close())
    .catch(() => {});
};

const heldFor = (target) => {
  let entry = held.get(target);
  if (entry !== undefined) {
    held.delete(target);
    held.set(target, entry);
    return entry;
  }
  const dir = path.dirname(target);
  const before = heldIn.get(dir);
  if (before !== undefined) void release(before);
  entry = { handle: fs.open(target, 'a'), lane: Promise.resolve(), dir };
  entry.handle.catch(() => {});
  held.set(target, entry);
  heldIn.set(dir, target);
  if (held.size > MAX_HELD) void release(held.keys().next().value);
  return entry;
};

// Appends `content` to the file, made when absent; resolves once it is
// written (as durable as `write`: `sync` makes it more).
const append = async (dir, filename, content) => {
  if (!known.has(dir)) {
    await fs.mkdir(dir, { recursive: true });
    known.add(dir);
  }
  const target = path.join(dir, filename);
  const attempt = () => {
    const entry = heldFor(target);
    const run = entry.lane.then(async () => (await entry.handle).appendFile(content));
    entry.lane = run.catch(() => {});
    return run.catch((error) => {
      // A descriptor that failed is not kept: the next append opens again.
      if (held.get(target) === entry) void release(target);
      throw error;
    });
  };
  try {
    await attempt();
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    await fs.mkdir(dir, { recursive: true });
    await attempt();
  }
};

const exists = (dir, filename) => fileExists(path.join(dir, filename));

// An absent file is what a remove is for; a directory under the name is not a file's (EISDIR on Linux, EPERM on
// macOS), and anything else fails: an unlink, never an exists then an unlink.
const remove = async (dir, filename) => {
  const filePath = path.join(dir, filename);
  await release(filePath);
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (isMissing(error)) return;
    const isDirectory = (error?.code === 'EISDIR' || error?.code === 'EPERM') && !(await fileExists(filePath));
    if (!isDirectory) throw error;
  }
};

// What the process holds for a directory and every one under it let go of — the descriptors held for appends and
// the note that it exists: a closed database's journal is no longer held open (on Windows an open descriptor keeps
// its file from being removed), and the set of directories made does not grow for the life of the process.
const forget = async (dir) => {
  const root = path.join(dir);
  const isUnder = (other) => other === root || other.startsWith(`${root}${path.sep}`);
  const letGo = [];
  for (const entry of held) {
    if (isUnder(entry[1].dir)) letGo.push(release(entry[0]));
  }
  await Promise.all(letGo);
  for (const made of known) {
    if (isUnder(path.join(made))) known.delete(made);
  }
};

// The file names in a directory (no subdirectories); a missing directory is
// an empty listing, not an error — a storage that has never written a record
// simply has no data/ yet.
const list = async (dir) => {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const names = [];
  for (const entry of entries) {
    if (entry.isFile() && !entry.name.endsWith(TMP)) names.push(entry.name);
  }
  names.sort();
  return names;
};

// The temporary files of atomic writes that never reached their name — their process died between the write and
// the rename — taken out of a directory: how many. This process's own are left: one may be on its way to its name.
// Whoever calls says that no other process writes the directory — the files engine does, under the database's lock.
// Read as it is listed (`opendir`), never the whole listing in hand — a chain's directory keeps a file a landed batch
// for good: 200 000 of them cost an open 76 MB and 180 ms — and stopped at `signal` (a close), between two entries.
const sweep = async (dir, { signal = null } = {}) => {
  let listing = null;
  try {
    listing = await fs.opendir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  const own = `.${SELF}-`;
  let removed = 0;
  for await (const entry of listing) {
    if (signal?.aborted) break;
    if (!entry.isFile() || !entry.name.endsWith(TMP) || entry.name.includes(own)) continue;
    // Gone already (another sweep's): nothing to take.
    const isTaken = await fs.unlink(path.join(dir, entry.name)).then(
      () => true,
      (error) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );
    if (isTaken) removed++;
  }
  return removed;
};

// fsync: what `createDatabase({ durable: true })` calls after every write. The OPFS
// half has none — a closed writable is durable there. Opened for writing: Windows flushes a file only through a
// handle that may write it (FlushFileBuffers), and a read-only one fails the fsync with EPERM.
const sync = async (dir, filename) => {
  const handle = await fs.open(path.join(dir, filename), 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

module.exports = { read, write, create, append, exists, remove, forget, list, sweep, sync };
