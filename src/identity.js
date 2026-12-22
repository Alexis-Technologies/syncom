'use strict';

// Which node a directory is, read from and written to `node.json`: the
// signing plugin's key id where it runs (the id IS the Ed25519 public key),
// else what node.json names, else what `getSid` mints for a fresh directory
// (a UUID by default). The node's own sequence numbers live in the log's
// vector, which survives compaction, so a seq is durable the moment its op
// is appended. A directory from before signing (a UUID in node.json) is
// rekeyed once, with a warning, when the plugin arrives; node.json naming
// ANOTHER key is refused (ALX_ERR_IDENTITY_MISMATCH): an id that changed in silence
// would break SELF detection and every peer's echo filter. node.json also
// names the kind plugins the directory ran with: a reopen without one of
// them would hold fields it cannot apply and lose them at the next write,
// so it is refused (ALX_ERR_PLUGIN_MISSING, naming the plugin); more plugins than
// before is fine and is recorded. A directory whose database was moved by
// `rotateAtRest` (src/encryption) carries `moved.json` naming where: it is
// refused (ALX_ERR_MOVED) until `dropDatabase` takes it — the same node never writes
// in two places. `store` is the database's root namespace (node.json a key
// of it). Requires errors.js and shape.js only.

const { SyncomError, ArgumentError, DataError } = require('./errors.js');
const { isStreamName, isKeyId } = require('./shape.js');

const NODE_FILE = 'node.json';
const MOVED_FILE = 'moved.json';

// The fence a rotated source carries: `{ to: { path, engine }, at }`, read for the refusal alone.
const moved = async (store) => {
  const text = await store.get(MOVED_FILE);
  if (text === null) return;
  let to = null;
  try {
    to = JSON.parse(text)?.to ?? null;
  } catch {
    // A fence that does not read is a fence still.
  }
  const where = to === null ? '' : ` to ${to.path} on the ${to.engine} engine`;
  throw new SyncomError(`This database was moved${where} (rotateAtRest): open it there, and dropDatabase this one`, {
    code: 'ALX_ERR_MOVED',
    to,
  });
};

// A service file a storage wrote itself and cannot read any more.
const corruptFile = (file, cause) =>
  new SyncomError(`${file} is unreadable (${cause?.message ?? cause}); restore it or remove the directory`, {
    code: 'ALX_ERR_CORRUPT',
    cause,
  });

/**
 * The node id of the storage at `path`: `keyId` the signing plugin's key
 * (null without it), `kinds` the kind plugins it runs, `getSid()` what mints
 * a fresh id. Writes node.json when it changed — never where `readOnly` (a
 * follower: of several writers, whose root may name no node, an id of its own
 * minted for the while, written nowhere).
 */
const loadIdentity = async ({ store, keyId, kinds, getSid, logger, readOnly = false }) => {
  await moved(store);
  let nodeId = null;
  const text = await store.get(NODE_FILE);
  if (text !== null) {
    let stored = null;
    try {
      stored = JSON.parse(text);
    } catch (error) {
      throw corruptFile(NODE_FILE, error);
    }
    const { id } = stored;
    if (!isStreamName(id)) throw corruptFile(NODE_FILE, 'no node id in it');
    // Every plugin it ran with is here (the first one missing is refused);
    // the same set when it names as many.
    const known = new Set(kinds);
    const ran = Array.isArray(stored.plugins) ? stored.plugins : [];
    let count = 0;
    for (let i = 0; i < ran.length; i++) {
      const name = ran[i];
      if (typeof name !== 'string') continue;
      if (!known.has(name)) {
        const message = `${NODE_FILE} says this storage runs with the ${name} plugin: createDatabase({ plugins }) with it from '@alexify/syncom/${name}'`;
        throw new DataError(message, { code: 'ALX_ERR_PLUGIN_MISSING' });
      }
      count++;
    }
    const isSame = count === kinds.length;
    if (keyId === null || id === keyId) {
      nodeId = id;
      if (isSame) return nodeId;
    } else if (isKeyId(id)) {
      const message = `${NODE_FILE} names node ${id}, but keys/sign-public.pem is ${keyId}`;
      throw new SyncomError(message, { code: 'ALX_ERR_IDENTITY_MISMATCH', id, key: keyId });
    } else {
      logger.warn({ event: 'identity.rekeyed', from: id, to: keyId });
      nodeId = keyId;
    }
  } else if (keyId !== null) {
    nodeId = keyId;
  } else {
    const minted = await getSid();
    if (!isStreamName(minted)) {
      throw new ArgumentError(
        `createDatabase({ getSid }): ${JSON.stringify(minted)} cannot be a node id (a short name without '@')`,
      );
    }
    nodeId = minted;
  }
  if (!readOnly) await store.put(NODE_FILE, JSON.stringify({ id: nodeId, plugins: kinds }), { atomic: true });
  return nodeId;
};

module.exports = { NODE_FILE, MOVED_FILE, corruptFile, loadIdentity };
