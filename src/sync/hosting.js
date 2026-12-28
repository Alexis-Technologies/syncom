'use strict';

// The HOSTING side of replication: the router unit a wrpc server (or anything
// shaped like one) mounts — a plain object of `{ access, handler }`
// procedures shaped for wrpc's defineRouter, with no import of wrpc.
// `changes` is an async generator, which wrpc treats as a subscription; its
// values are labelled with this node's log position through the `tracked`
// shape (Symbol.for('wrpc.tracked'), part of wrpc's frozen wire protocol),
// so a resuming subscriber replays exactly what it missed.
//
// The dialing side is src/sync/manager.js; `SyncManager.unit()` builds the unit here
// with what the two halves share: the storage, the telemetry writer, the
// wakers every live feed waits on and the set `hosted()` lists. The rules the
// procedures stand on — refusals, the peer of a call, the options, the limits,
// the grant — are src/sync/rules.js, what a host keeps for a greeted peer
// (its session, its proof, its presence) src/sync/sessions.js; the reads a thin
// client makes (`query`, `count`) are src/sync/reads.js, and an attachment's
// bytes both ways (`blob`, `blobPut`) src/sync/blobs/host.js; here are the
// hello, the push, the snapshot, the two feeds, the presence and the unit.

const { packOps, unpackOps } = require('./wire.js');
const { opKey, seqAt } = require('../vector.js');
const { notify } = require('../hooks.js');
const { GLOBAL_SCOPE, isInScope, isOpInScope } = require('../scope.js');
const { isEverything, isException, lessOf } = require('../grants.js');
const { isKeyId, isPlainObject, isStreamName, isWellFormed, VERDICT } = require('../shape.js');
const { SIGNER, SOURCE } = require('../symbols.js');
const { streams, sendLater } = require('./chunks.js');
const { ArgumentError } = require('../argument-errors.js');
const {
  coded,
  refuse,
  refuseCall,
  pushesBarred,
  tellRefused,
  announceRefused,
  refuseOps,
  normalizeAllow,
  normalizeLimits,
  unitDirect,
  limit,
  challengeOf,
} = require('./rules.js');
const {
  MAX_ASKS,
  Asker,
  principalOf,
  idOf,
  scopeListOf,
  grantedOf,
  Asks,
  allowedTo,
  standsUntil,
  settleRights,
} = require('./rights.js');
const {
  claimNode,
  scopesFor,
  endOf,
  checkStanding,
  peerOf,
  stateOf,
  enter,
  prove,
  handPresence,
} = require('./sessions.js');
const { normalizeQuery, query, count } = require('./reads.js');
const { namedBlobs, blob, blobPut } = require('./blobs/host.js');
const { isUpdate: isPresenceUpdate, isEntry: isPresenceEntry, sized } = require('../presence/presence.js');
const {
  PROTOCOL,
  DEFAULT_PAGE_SIZE,
  scopedVector,
  withoutGlobal,
  schemaOf,
  kindsOf,
  refusedFor,
} = require('./protocol.js');
const { parseEntry } = require('./hubs/shared.js');
const { idle } = require('../sleep.js');

// The scopes a hello may ask for: every op of a feed is matched against them.
const MAX_SCOPES = 256;

const DEFAULT_PAGE_BYTES = 4 << 20;

const TRACKED = Symbol.for('wrpc.tracked');

// A feed over a shared log labels a page at least every so many entries it passed without one for its peer.
const PASS_EVERY = 64;

// A feed whose read of the shared log failed waits this long before it reads again, doubling.
const FEED_BACKOFF = 1000;

const MAX_FEED_BACKOFF = 60_000;

// A feed over a shared log that read nothing for this long tells its peer it is caught up (an idle page).
const IDLE_AFTER = 50;

const IDLE = Symbol('syncom.idle');

// The next entry of a shared read, or IDLE after `ms` with none.
const nextOrIdle = (pending, ms) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(IDLE), ms);
    timer.unref?.();
    pending.then(
      (result) => {
        clearTimeout(timer);
        return void resolve(result);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

// How long an answer of the unit's `scopes` function stands before it is asked again.
const REVALIDATE = 60_000;

const NODES = new Set(['bind', 'prove', 'app']);
const DIRECTIONS = new Set(['both', 'pull', 'push']);

// What `unit()` takes: an option it does not know is refused — a rule under another name would be no rule.
const UNIT_OPTIONS = new Set([
  'access',
  'scopes',
  'revalidate',
  'nodes',
  'actor',
  'forward',
  'authorizeWrite',
  'tracked',
  'pageSize',
  'pageBytes',
  'meta',
  'prove',
  'query',
  'presence',
  'relays',
  'limits',
  'allow',
  'direct',
]);

const NOOP = () => {};
const encoder = new TextEncoder();

// Whoever says hello, gone where its client's socket closes between here and `release()`. One heard for good would be a
// listener a hello.
const watchSocket = (client) => {
  const asker = new Asker();
  const onClose = () => asker.leave();
  const canHear = typeof client?.once === 'function' && typeof client.off === 'function';
  if (canHear) client.once('close', onClose);
  return {
    asker,
    release: () => {
      if (canHear) client.off('close', onClose);
    },
  };
};

// The signal a feed lasts by: its subscription's, and the grant it was opened under (src/sync/sessions.js).
const lastingBy = (signal, standing) => (signal ? AbortSignal.any([signal, standing.signal]) : standing.signal);

// Resolves on the next change (or abort). The manager keeps ONE listener on
// the storage and wakes every waiting subscription from it, because a host
// has as many `changes` feeds as it has peers.
const waitFor = (wakers, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return void resolve();
    const done = () => {
      wakers.delete(done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    wakers.add(done);
    signal.addEventListener('abort', done, { once: true });
  });

// A snapshot page as a wrpc stream — NDJSON, serialized first because a
// stream declares its size up front; a page is bounded, so that buffer is
// too. The page itself when the client cannot read streams or the page is
// over `pageBytes`.
const streamed = (host, client, page, pageBytes) => {
  if (!streams(client) || page.records.length === 0) return page;
  let text = '';
  for (const record of page.records) text += `${JSON.stringify(record)}\n`;
  const bytes = encoder.encode(text);
  if (bytes.length > pageBytes) return page;
  const stream = client.createStream('syncom/snapshot', bytes.length);
  // The opening packet is already out; writing in this tick would race the
  // caller's chance to attach a consumer. In pieces, as a blob goes.
  sendLater(stream, bytes, (error) => host.logger.warn({ event: 'sync.snapshot.stream.failed', err: error }));
  const { cursor, eventId, vector, proofs } = page;
  return { id: stream.id, size: bytes.length, cursor, eventId, vector, proofs };
};

// What a dialer that lost part of its log needs to move its streams past
// what this host holds of them (ALX_ERR_REWOUND, src/sync/manager.js `#rewind`): for
// each of its own streams this host is ahead on, the newest op of it held
// here — signed by the dialer's own key, so the claim carries its proof. For
// a dialer whose id is a key (one that signs), only when its hello says it
// holds less, and only what the log still retains: packed like a page, or
// null. One lookup per stream (`log.entryOf`), on a hello behind on its own streams.
const proofOf = (storage, node, claimed, held) => {
  if (!isKeyId(node) || !isPlainObject(claimed)) return null;
  const wanted = new Map();
  for (const key of Object.keys(held)) {
    if (key !== node && !key.startsWith(`${node}@`)) continue;
    const theirs = Object.hasOwn(claimed, key) && Number.isSafeInteger(claimed[key]) ? claimed[key] : 0;
    if (held[key] > theirs) wanted.set(key, held[key]);
  }
  if (wanted.size === 0) return null;
  const ops = [];
  for (const pair of wanted) {
    const key = pair[0];
    const seq = pair[1];
    const entry = storage.log.entryOf(key, seq);
    if (entry !== undefined) ops.push(entry.op);
  }
  return ops.length === 0 ? null : packOps(ops);
};

// The scopes taken back from a node (`sync.revoke`), as a Set: read at every hello. What does not read is no word that
// nothing was.
const takenFrom = async (host, node) => {
  try {
    return await host.revocations.of(node);
  } catch (error) {
    host.logger.warn({ event: 'sync.revoked.unreadable', node, err: error });
    throw refuse(
      host,
      'This host cannot tell now what was taken back from this node: ask again',
      503,
      'UNDECIDED',
      node,
    );
  }
};

// The peer of a hello, checked and granted its scopes: `land` is handed its state (`stateOf`), what it asked for, and the
// scopes of it taken back from the node, and answers for it. `keep` false for a hello a read carries over a stateless
// transport (one request, one client — src/sync/reads.js `greeted`): nothing is bound, the state is asked about never
// again, and `land` is the read. Until a hello has its session, or a read its answer, no word of what the node may have
// finds it but by `host.greetings`: said meanwhile, the hello is met anew. Nothing is awaited between the last look and
// the session — a revoke in between was lost, its promise resolved and the node reading on.
const meet = async (host, context, args, { keep, land, asker = null }) => {
  const { storage } = host;
  // A node id is a stream name (no `@`, no control character, 128 characters at most): it goes into the session,
  // the events, the logs and every op's `via` — a peer's text of any size and shape once went there as it came.
  if (!args || !isStreamName(args.node)) throw refuse(host, 'hello needs a node id', 400, 'BAD_HELLO');
  if (args.version !== undefined && args.version !== PROTOCOL) {
    throw refuse(host, `Unsupported protocol ${args.version}`, 400, 'PROTOCOL', args.node);
  }
  if (args.node === storage.nodeId) {
    throw refuse(host, 'A node cannot sync with itself (copied data directory?)', 409, 'SELF', args.node);
  }
  // Under 'require' a peer whose id is no key could never push: every op of
  // its own would be refused, in silence, at every handshake. Said once,
  // here. (Not a proof of possession — a signed hello challenge would be.)
  if (storage.signatures === 'require' && !isKeyId(args.node)) {
    throw refuse(host, 'This host requires signed ops; hello needs a signing-key node id', 403, 'UNSIGNED', args.node);
  }
  // A client without a scope function mints every op a global one, for every peer to read; it may read here, not write.
  // A read that carries its hello (`keep` false) writes nothing either.
  if (host.isScoped && keep && args.direction !== 'pull' && args.scoped !== true) {
    const message = "This host scopes its records; hello needs sync.scope on the client, or direction 'pull'";
    throw refuse(host, message, 400, 'UNSCOPED', args.node);
  }
  let asked = [GLOBAL_SCOPE];
  if (Array.isArray(args.scopes)) {
    // A scope is a stream name or the global one, each once, MAX_SCOPES at
    // most: every op of a feed is matched against them.
    if (args.scopes.length > MAX_SCOPES) {
      throw refuse(host, `hello asks for more than ${MAX_SCOPES} scopes`, 400, 'BAD_HELLO', args.node);
    }
    asked = scopeListOf(args.scopes);
  }
  const schema = schemaOf(args.schema);
  const kinds = kindsOf(args.kinds);
  // What the user may have of it: asked with who calls, and with what the node said of itself — what a hello has and no
  // more, since it is kept for as long as the session lasts: a peer's words of any size were.
  const principal = principalOf(context);
  const said = { node: args.node };
  if (args.version !== undefined) said.version = PROTOCOL;
  if (Array.isArray(args.scopes)) said.scopes = asked;
  if (typeof args.scoped === 'boolean') said.scoped = args.scoped;
  if (args.schema !== undefined) said.schema = schema;
  if (args.kinds !== undefined) said.kinds = kinds;
  if (DIRECTIONS.has(args.direction)) said.direction = args.direction;
  // No session is there yet to be told that rights changed (`sync.reauthorize`), that a scope was taken back or that the
  // node is another's: this is, and it is asked again.
  // `isStale`: what its user may have is to be asked; `isMoved`: what the host itself keeps of the node is another thing.
  const greeting = { node: args.node, principal, isStale: true, isMoved: false };
  host.greetings.add(greeting);
  try {
    let allowed = asked;
    for (let asks = 0; asks < MAX_ASKS; asks++) {
      if (greeting.isStale) {
        greeting.isStale = false;
        allowed = grantedOf(asked, await allowedTo(host, principal, said, { asker }));
      }
      greeting.isMoved = false;
      // And whose node it says it is. Under `prove` a node is bound once its key is shown, not at its name.
      await claimNode(host, args.node, principal, keep && !host.prove);
      // And what was taken back from it: not granted, and named in the answer.
      const taken = await takenFrom(host, args.node);
      if (greeting.isStale || greeting.isMoved) continue;
      const { kept: scopes, gone: revoked } = lessOf(allowed, taken);
      const challenge = keep && host.prove ? challengeOf() : null;
      const dueAt = standsUntil(host);
      const granting = { principal, scopes, revoked, schema, kinds, challenge, said: keep ? said : null, dueAt };
      const met = { state: stateOf(args, granting), asked, revoked };
      if (keep) return land(met);
      const answer = await land(met);
      if (!greeting.isStale && !greeting.isMoved) return answer;
    }
    throw refuse(host, 'What this user may have changes as it is asked: ask again', 503, 'UNDECIDED', args.node);
  } finally {
    host.greetings.delete(greeting);
  }
};

// A peer greeted, told to the application.
const announceHello = (host, { node, scopes, schema, kinds, principal }) => {
  const greeting = { node, scopes, schema, kinds };
  if (principal !== null) greeting.principal = principal;
  notify(host.manager, host.logger, 'hello', greeting);
  host.drift(schema, { url: null, node });
};

// A hello met: its session on the connection, and what it goes on from. Never awaits (`meet`).
const welcome = (host, context, args, { state, asked, revoked }) => {
  const { storage, shared } = host;
  if (context?.client) enter(host, context, state);
  announceHello(host, state);
  // As they are now: a listener of `hello` may have taken some back.
  const { node, scopes, principal, challenge } = state;
  if (!host.prove) handPresence(host, context, scopes);
  // Over a shared log the epoch is the log's, the same on every hub, so a
  // client moved between hubs keeps its cursor; a hub that cannot write
  // answers the vector as the log moved it, not its own as of its open.
  const whole = (shared === null ? null : shared.vector()) ?? storage.vector;
  const answer = {
    node: storage.nodeId,
    vector: scopedVector(whole, scopes, node),
    epoch: shared === null ? storage.log.epoch : shared.epoch,
    version: PROTOCOL,
    schema: schemaOf(storage.schemaInfo),
    // The kinds this host can hold: a dialer that holds more does not
    // bootstrap from here (ALX_ERR_KINDS_MISMATCH), since a snapshot of this host
    // would lack those fields.
    kinds: storage.kinds,
  };
  // Less than it asked for, said: what it holds of the rest, and pushes of it, is its own to think of.
  const isWhole = asked.includes(GLOBAL_SCOPE) ? isEverything(scopes) : scopes.length === asked.length;
  if (!isWhole) answer.granted = scopes;
  // A user's node speaks for itself: what other nodes made is not taken from it (`push`), so it need not be sent.
  if (principal !== null && !isRelayNode(host, node)) answer.relays = false;
  const proof = proofOf(storage, node, args.vector, answer.vector);
  if (proof !== null) answer.proof = proof;
  if (challenge !== null) answer.challenge = challenge;
  if (revoked.length > 0) answer.revoked = revoked;
  return answer;
};

const hello = (host) => async (context, args) => {
  const socket = watchSocket(context?.client);
  // The socket went while its user's rights were asked: its `close` was heard, and will not be again — a session made
  // now would stay for as long as the database is open. Nobody is there to read an answer either.
  const { asker } = socket;
  const land = (met) => (asker.isGone ? null : welcome(host, context, args, met));
  try {
    return await meet(host, context, args, { keep: true, land, asker });
  } finally {
    socket.release();
  }
};

// The pushers whose word a unit takes of what their state covers (`unit({ relays })`), as a Set, or null for none. A
// node id is a claim until its key is proved, so a unit that names one asks for the proof.
const normalizeRelays = (relays, isProving) => {
  if (relays === undefined || relays === null) return null;
  if (!Array.isArray(relays)) throw new ArgumentError('unit({ relays }): an array of node ids');
  const nodes = new Set();
  for (let i = 0; i < relays.length; i++) {
    if (!isStreamName(relays[i])) throw new ArgumentError('unit({ relays }): an array of node ids');
    nodes.add(relays[i]);
  }
  if (nodes.size === 0) return null;
  if (!isProving) throw new ArgumentError('unit({ relays }): needs prove: true — a node id is a claim until then');
  return nodes;
};

const isRelayNode = (host, node) => host.relays !== null && host.relays.has(node);

// Whether the peer of a session is one this unit takes that word of: named, and its key proved.
const isRelay = (host, state) => state.proven === true && isRelayNode(host, state.node);

// Of a page a user's node pushed, what is its own to push: its own ops, and what this host holds already (a duplicate,
// told as one). An op another node made comes from that node, or by a relay the unit names: its user is known to
// nobody here, and taken into the log — its payload refused, its header alone — it would stand where the real op of
// that seq belongs, and the stream be over for the node it is named after. So it is refused as a forged one is.
const ownOps = (host, state, ops) => {
  if (state.principal === null || isRelay(host, state)) return { ops, foreign: 0 };
  const { storage, shared } = host;
  const seqs = storage.readOnly && shared !== null ? shared.vector() : null;
  const taking = [];
  for (const op of ops) {
    const isOwn = op.origin === state.node || !isWellFormed(op);
    if (isOwn || op.seq <= (seqs === null ? storage.log.seqOf(opKey(op)) : seqAt(seqs, opKey(op)))) taking.push(op);
  }
  return { ops: taking, foreign: ops.length - taking.length };
};

// What a function of the unit's answers of the user behind a peer. One that throws is the host's own fault, said in its
// log by the option's name: the peer is told that much, and nothing of it is taken.
const saysOf = (host, option, state) => {
  try {
    return host[option](state.principal);
  } catch (error) {
    host.logger.error({ event: 'sync.unit.failed', option, node: state.node, err: error });
    throw coded('This host cannot tell what it has to of the caller', 500, 'UNIT_FAILED');
  }
};

// Who the ops of a user's node may name as their author (`unit({ actor })`), or null where it is not held to one.
const authorOf = (host, state) => {
  if (state.principal === null || host.actor === null) return null;
  const actor = saysOf(host, 'actor', state);
  return { origin: state.node, actor: typeof actor === 'string' ? actor : null };
};

// Who is behind a peer, as the hub that lands its push is told: the user's id, and what `unit({ forward })` picks of the
// rest — never the principal whole, a session's own state under wrpc: a log of the broker's is no place for its tokens.
const forwardedOf = (host, state) => {
  if (state.principal === null) return null;
  const picked = host.forward === null ? null : saysOf(host, 'forward', state);
  return { ...(isPlainObject(picked) ? picked : null), id: idOf(state.principal) };
};

// The records of refused ops an answer has no room for: they come down the pusher's feed, with the refusals they belong
// to — this host's log tells those itself (`refusedUpTo`), a shared log has to be told. Of a unit that serves no reads
// nothing comes: `records` null says so, and the pusher goes by its own log.
const tellLater = async (host, result, left, isServing) => {
  if (!isServing) result.records = null;
  else if (host.allow.changes) {
    result.left = left;
    if (host.shared === null) return;
    const sids = new Set(left);
    const refused = [];
    for (const refusal of result.refused) if (sids.has(refusal.sid)) refused.push(refusal);
    await host.shared.tellRefused(refused, sids);
  }
};

// Everything of a page this host would not take, told by what it was refused for.
const tellRefusals = (host, state, result) => {
  for (const reason of ['rule', 'ahead', 'actor']) {
    const refusals = refusedFor(result.refused, reason);
    if (refusals > 0) refuseOps(host, state, reason, refusals);
  }
  if (result.outOfScope > 0) refuseOps(host, state, 'scope', result.outOfScope);
  if (result.forged > 0) announceRefused(host, state, 'forged', result.forged);
  if (result.unsigned > 0) announceRefused(host, state, 'unsigned', result.unsigned);
  if (result.equivocations > 0) announceRefused(host, state, 'equivocation', result.equivocations);
};

// Of the records beside a push's refusals, those its peer may have still: scopes were taken back while the page landed.
const stillReadable = (host, state, { records }) =>
  state.isOver ? [] : host.storage[SOURCE].readableOf(records, state.scopes);

const push = (host) => async (context, args) => {
  const { storage, limits } = host;
  const state = await peerOf(host, context, 'push');
  const { node, scopes } = state;
  const barred = pushesBarred(host, state);
  if (barred !== null) throw refuseCall(host, 'push', barred, 403, 'READ_ONLY', node);
  // The bounds before a row is read: an oversized push is refused at its length, never unpacked first.
  limit(host.otel, state, args, limits);
  const ops = unpackOps(args?.ops);
  // The scopes hello granted bound what a peer writes here, not only what
  // it reads: an op outside them is refused before anything sees it. No
  // stream is harmed — seqs run per scope, and a dialer that honours its
  // registry never sends one. (An op in a granted scope that writes a
  // record outside them is refused inside applyRemote, which reads the
  // record: logged withheld there, so its stream goes on, and named in
  // `refused` with `reason: 'scope'` and no record.)
  const scoped = [];
  let outOfScope = 0;
  for (const op of ops) {
    if (isOpInScope(op, scopes)) scoped.push(op);
    else outOfScope++;
  }
  if (outOfScope > 0) refuseOps(host, state, 'scope', outOfScope);
  const { ops: granted, foreign } = ownOps(host, state, scoped);
  if (foreign > 0) refuseOps(host, state, 'forged', foreign);
  const author = authorOf(host, state);
  // A hub that cannot write — a follower, a writer whose lease was lost —
  // lands nothing: over a shared log with an inbox it forwards the page for a
  // writer to land (held to the vector as the log moved it), else the client
  // is told to push elsewhere.
  if (storage.readOnly) {
    if (host.shared === null || !host.shared.forwards) {
      const message = 'This hub is read-only and forwards nothing: push to another';
      throw refuseCall(host, 'push', message, 503, 'READ_ONLY', node);
    }
    // Verified before it is forwarded, as a writer verifies a push: a forged or an unsigned op stops here, counted
    // and announced — never a writer's to find in its inbox.
    const { verdicts } = await storage[SOURCE].checkOps(granted);
    const taking = [];
    let forged = 0;
    let unsigned = 0;
    for (let i = 0; i < granted.length; i++) {
      if (verdicts[i] === VERDICT.OK) taking.push(granted[i]);
      else if (verdicts[i] === VERDICT.FORGED) forged++;
      else unsigned++;
    }
    if (forged > 0) refuseOps(host, state, 'forged', forged);
    if (unsigned > 0) refuseOps(host, state, 'unsigned', unsigned);
    const from = { node, scopes, isRelay: isRelay(host, state), principal: forwardedOf(host, state), author };
    const result = await host.shared.forward(taking, from);
    // The attachments the page names are the writer's to land yet: their bytes are "not yet" this hub's to take
    // (`blobPut`), rather than unnamed.
    const named = [];
    for (let i = 0; i < taking.length; i++) {
      const op = taking[i];
      if (!isPlainObject(op.data) || typeof op.sid !== 'string') continue;
      named.length = 0;
      namedBlobs(op.data, named);
      for (let j = 0; j < named.length; j++) host.shared.expect(node, `${named[j][1]}/${op.sid}/${named[j][0]}`);
    }
    return {
      ...result,
      forged: result.forged + forged + foreign,
      unsigned: result.unsigned + unsigned,
      outOfScope: outOfScope + result.outOfScope,
    };
  }
  // `url` is null: a host does not dial, so it has no url for the peer.
  const via = state.ref ?? { url: null, node };
  // `bound`: the records the peer writes must be in its scopes too, as this
  // node scopes them — the scope an op declares is only the peer's word.
  const options = { via, scopes, peer: via, bound: scopes };
  if (host.authorizeWrite !== null) options.authorize = host.authorizeWrite;
  if (isRelay(host, state)) options.adoptFrom = node;
  if (author !== null) options.author = author;
  // A unit that serves no reads hands none over beside a refusal either: a sink's records are not its pushers'.
  const isServing = host.allow.snapshot || host.allow.changes;
  options.recordBytes = isServing ? host.pageBytes : 0;
  const { standing } = state;
  const { adopted = null, left = null, ...result } = await storage.applyRemote(granted, options);
  if (standing.signal.aborted && result.records !== undefined) result.records = stillReadable(host, state, result);
  if (left !== null) await tellLater(host, result, left, isServing);
  tellRefusals(host, state, result);
  // The vector the dialer merges in: the keys this page touched, not the
  // whole thing — a hub's has a key per client and scope.
  const vector = {};
  for (const op of granted) {
    const key = opKey(op);
    const seq = storage.log.seqOf(key);
    if (seq > 0) vector[key] = seq;
  }
  // And the streams a relay's word moved: what the pusher may go on from.
  if (adopted !== null) {
    for (const key of Object.keys(adopted)) vector[key] = storage.log.seqOf(key);
  }
  return { vector, ...result, forged: result.forged + foreign, outOfScope: outOfScope + result.outOfScope };
};

// Over a shared log a snapshot is positioned in the log, not in this hub's
// own: a marker appended first (behind every op the hub offered, refused
// while its relay is behind), the first page taken once the consumer passed
// it — so everything the log held before the marker is in the pages, and the
// client resumes after it — and the vector the page carries is what the hub's
// reads reflect (`shared.vector()`), never a position reserved but not landed.
// A hub that cannot write serves none: its shadow runs ahead of its engine,
// and a page of it could lack what the vector claims — a fresh client
// bootstraps from a hub that writes (the load balancer's rule).
const positioned = async (host, node) => {
  const { shared, storage } = host;
  if (storage.readOnly) {
    const message = 'A hub that cannot write serves no snapshot: bootstrap from a hub that writes';
    throw refuseCall(host, 'snapshot', message, 403, 'READ_ONLY', node);
  }
  try {
    const id = await shared.mark();
    await shared.reached(id);
    return id;
  } catch (error) {
    host.logger.warn({ event: 'sync.snapshot.failed', err: error });
    const refused = refuseCall(host, 'snapshot', 'The shared log did not answer', 503, 'SHARED_LOG', node);
    // What of the log: the relay `behind`, the `marker` not reached in time, a `stopped` consumer.
    refused.details.detail = error.reason ?? null;
    throw refused;
  }
};

const snapshot = (host) => async (context, args) => {
  const state = await peerOf(host, context, 'snapshot');
  if (!host.allow.snapshot) {
    throw refuseCall(host, 'snapshot', 'This host serves no snapshots', 403, 'NOT_SERVED', state.node);
  }
  const cursor = args?.cursor ?? null;
  const position = host.shared !== null && cursor === null ? await positioned(host, state.node) : null;
  const { standing } = state;
  const scopes = scopesFor(host, state, args?.scopes);
  // `global: false`: of the scopes alone, for a peer that has the global records.
  const global = args?.global !== false;
  const page = await host.storage.snapshot({ cursor, limit: host.pageSize, scopes, global });
  if (position !== null) {
    page.eventId = position;
    page.vector = host.shared.vector();
  }
  // The vector rides on the first page only: the dialer adopts it as of
  // the start, and a hub's is too large to repeat — with what proves it.
  if (cursor !== null) page.vector = undefined;
  else {
    page.vector = scopedVector(page.vector, scopes);
    if (!global) page.vector = withoutGlobal(page.vector);
    page.proofs = await host.storage[SOURCE].proofsOf(page.vector);
  }
  checkStanding(host, state, standing, scopes);
  return streamed(host, context?.client, page, host.pageBytes);
};

// The ops of a shared entry this peer is sent, pushed to `ops`: in its scopes, neither its own nor relayed from it.
// True where the peer's own op is among the entry's.
const peerOps = (entryOps, node, scopes, ops) => {
  let isEchoed = false;
  for (let i = 0; i < entryOps.length; i++) {
    const op = entryOps[i];
    if (op.origin === node) isEchoed = true;
    else if (isOpInScope(op, scopes) && op.from !== node) ops.push(op);
  }
  return isEchoed;
};

// What a peer of `scopes` is told of a refusal a hub appended, or null for nothing of its.
const undoneFor = (host, { refused, records }, scopes) => {
  const told = [];
  for (let i = 0; i < refused.length; i++) {
    if (isInScope(refused[i].scope ?? GLOBAL_SCOPE, scopes)) told.push(refused[i]);
  }
  if (told.length === 0) return null;
  // No records at all (an entry too large for the topic): the peer goes by its own log.
  return { refused: told, records: records === null ? null : host.storage[SOURCE].readableOf(records, scopes) };
};

// sharedChanges' read of the topic from the feed's cursor, read again after a failure, backed off.
const sharedFeed = async function* (host, state, feed, signal) {
  const { shared } = host;
  const { node, scopes } = feed;
  let cursor = feed.cursor;
  let passed = 0;
  let backoff = 0;
  // Whether the last page told the peer it was caught up: told once per lull.
  let isIdle = false;
  for (;;) {
    if (signal.aborted) return;
    // The read is this feed's own: let go of with it however the feed leaves (its grant over, its consumer's
    // return) — its tail's reader count and change stream once stayed for good, a read in flight unheard.
    const reading = new AbortController();
    const readSignal = AbortSignal.any([signal, reading.signal]);
    let iterator = null;
    let pending = null;
    try {
      iterator = shared.read(cursor, readSignal)[Symbol.asyncIterator]();
      pending = iterator.next();
      for (;;) {
        // A lull in the log — nothing for IDLE_AFTER — is the peer's `caughtUp`: an empty page, labelled
        // with the cursor, says so once; the read goes on.
        const result = isIdle ? await pending : await nextOrIdle(pending, IDLE_AFTER);
        if (signal.aborted) return;
        if (result === IDLE) {
          isIdle = true;
          yield host.track(cursor, { ops: [], eventId: cursor, idle: true });
          continue;
        }
        if (result.done) break;
        const entry = result.value;
        pending = iterator.next();
        backoff = 0;
        const parsed = parseEntry(entry.value);
        // An op a hub took and a host refused it, or its writer did a client's (src/sync/hubs/shared.js `tellRefused`).
        const undone = parsed?.refused === undefined ? null : undoneFor(host, parsed, scopes);
        const ops = [];
        // The peer's own op, landed by a writer: no page for it, but the lull after it is told (an idle
        // page) — what the peer waits for of its own ops, an upload this hub said "not yet" to, is asked again.
        if (parsed !== null && parsed !== undefined && peerOps(parsed.ops, node, scopes, ops)) isIdle = false;
        cursor = entry.id;
        // Nothing for this peer: the position moves without a page, labelled
        // every PASS_EVERY entries so a resume looks at few of these again.
        if (ops.length === 0 && undone === null && ++passed < PASS_EVERY) continue;
        passed = 0;
        isIdle = false;
        feed.cursor = cursor;
        // `beforeSend` rules a hosted page as it rules a push: an op it says no to goes as its header.
        const sent = ops.length === 0 ? ops : await host.manager.sendable(ops, state.ref);
        // Whose word of what a state covers these ops may carry: the hub that appended them — as good as this one's,
        // which takes it itself (src/sync/hubs/shared.js #apply).
        const page = { ops: packOps(sent), eventId: cursor, ...undone };
        if (parsed !== null && parsed !== undefined && parsed.node !== host.storage.nodeId) page.by = parsed.node;
        // The last thing before a page goes: whether its reader may still have it. (A hook was awaited since.)
        await settleRights(host, state, signal);
        if (signal.aborted) return;
        yield host.track(cursor, page);
      }
      // The read ended without an abort — the log closed, a tail that ends: read again from the cursor.
    } catch (error) {
      if (signal.aborted) return;
      if (error?.code === 410 || error?.code === 400) {
        yield { bootstrap: true };
        return;
      }
      host.logger.warn({ event: 'shared.feed.failed', topic: shared.topic, node, err: error });
    } finally {
      reading.abort();
      pending?.catch(NOOP);
      if (iterator !== null) Promise.resolve(iterator.return?.()).catch(NOOP);
    }
    backoff = backoff === 0 ? FEED_BACKOFF : Math.min(backoff * 2, MAX_FEED_BACKOFF);
    // Jittered (±25 %), so feeds that failed together do not read again in step.
    await idle(backoff * (0.75 + Math.random() / 2), signal);
  }
};

// The feed over a shared log: the topic from the client's cursor on, every
// entry's ops narrowed to its scopes and less its own echoes, one page per
// entry, labelled with the entry's id — the same position on every hub. A
// position the log no longer has (another log's, trimmed past) ends the feed
// with `bootstrap`; a fresh subscription (no cursor) too: the snapshot's first
// page is what positions a client in the log. A read that fails is read again
// from the cursor, backed off.
const sharedChanges = async function* (host, context, args, subscription) {
  const { feeds } = host;
  const state = await peerOf(host, context);
  const { node, standing } = state;
  const { lastEventId, signal } = subscription;
  const scopes = scopesFor(host, state, args?.scopes);
  if (lastEventId === undefined || lastEventId === null) {
    yield { bootstrap: true };
    return;
  }
  const feed = { node, scopes, since: Date.now(), cursor: lastEventId };
  feeds.add(feed);
  try {
    yield* sharedFeed(host, state, feed, lastingBy(signal, standing));
    if (state.isOver && !signal?.aborted) throw endOf(host, state);
  } finally {
    feeds.delete(feed);
  }
};

// What a feed tells of refused ops as it goes past `sent`, the ones it told before left out: what a host refused of those
// it handed over and this node undid, and what this one refused of the peer's own pushes (their answer may have been
// lost with the link) — `{ refused, records }` for the peer to undo them by, as the answer to a push has them
// (src/sync/manager.js `#refused`), but for the records, whose sids it names (`withRecords`), or null: at once, since a
// feed that awaited between its read and its wait slept through the op that came meanwhile. `heed`: from which position on, how many undoings it has looked at, which
// it told. It goes with the page that passes the op, or alone, never behind anything past the position it was undone at:
// a feed resumed further on would not hear.
const refusedUpTo = (host, { node, scopes }, heed, sent) => {
  const { log } = host.storage;
  const { undoings } = log;
  if (sent === undefined || (heed.undoings === undoings && heed.sent === sent)) return null;
  const entries = log.undone(heed, sent, node);
  heed.undoings = undoings;
  heed.sent = sent;
  const refused = [];
  const sids = new Set();
  for (let i = 0; i < entries.length; i++) {
    const { op, seq, undone } = entries[i];
    if (heed.told.get(seq) === undone[0]) continue;
    heed.told.set(seq, undone[0]);
    if (!isOpInScope(op, scopes)) continue;
    const { origin, sid, scope = null } = op;
    refused.push({ stream: opKey(op), origin, seq: op.seq, scope, sid, reason: undone[1] });
    // An op of a version too far ahead stands at who made it: no record goes with it, as with the answer to a push.
    if (undone[1] !== 'ahead') sids.add(sid);
  }
  return refused.length === 0 ? null : { refused, sids };
};
// Those refusals in pages of no more bytes of records than the unit's `pageBytes`: `{ refused, records }` each.
const refusedPages = async function* (host, { refused, sids }, scopes) {
  let rest = refused;
  let waiting = sids;
  for (;;) {
    const { records, left } = await host.storage[SOURCE].recordsOf(waiting, scopes, host.pageBytes);
    const page = [];
    const later = [];
    for (let i = 0; i < rest.length; i++) (left.has(rest[i].sid) ? later : page).push(rest[i]);
    yield { refused: page, records };
    if (left.size === 0) return;
    rest = later;
    waiting = left;
  }
};

// Every one of `pages` but the last sent at the position `at`, each while its reader may have it; answers the last, for
// the page it goes with.
const allButLast = async function* (host, state, { pages, at, signal }) {
  let last = null;
  for await (const page of pages) {
    if (last !== null) {
      await settleRights(host, state, signal);
      if (signal.aborted) return null;
      yield host.track(at, { ops: [], eventId: at, ...last });
    }
    last = page;
  }
  return last;
};

const changes = (host) =>
  async function* (context, args, subscription = {}) {
    const { storage, feeds, wakers, pageSize } = host;
    const state = await peerOf(host, context, 'changes');
    const { node, standing } = state;
    if (!host.allow.changes) throw refuseCall(host, 'changes', 'This host serves no feed', 403, 'NOT_SERVED', node);
    if (host.shared !== null) return yield* sharedChanges(host, context, args, subscription);
    const { lastEventId } = subscription;
    const signal = lastingBy(subscription.signal, standing);
    const scopes = scopesFor(host, state, args?.scopes);
    let cursor = lastEventId ?? undefined;
    // What hosted() lists while this feed is live.
    const feed = { node, scopes, since: Date.now(), cursor: cursor ?? null };
    feeds.add(feed);
    try {
      // Whether the last page told the peer it was caught up: told once per lull.
      let isIdle = false;
      const heed = { from: lastEventId, undoings: -1, sent: null, told: new Map() };
      for (;;) {
        // The feed ends when the socket does, and when the storage closes: woken, it ends rather than wait on a
        // database that writes no more. When its hello is over it says so. And when scopes were taken back
        // (`sync.revoke`): the peer opens a feed again under the narrower grant.
        if (subscription.signal?.aborted || host.closing()) return;
        if (state.isOver) throw endOf(host, state);
        if (signal.aborted) return;
        const page = storage.log.read(cursor, { scopes, limit: pageSize });
        if (page === null) {
          // Cannot resume: another epoch, or compacted past the cursor.
          yield { bootstrap: true };
          return;
        }
        const past = refusedUpTo(host, { node, scopes }, heed, cursor);
        if (past !== null) {
          const told = yield* allButLast(host, state, { pages: refusedPages(host, past, scopes), at: cursor, signal });
          await settleRights(host, state, signal);
          if (signal.aborted) continue;
          yield host.track(cursor, { ops: [], eventId: cursor, ...told });
          continue;
        }
        const { entries, last } = page;
        if (entries.length === 0) {
          // Nothing for this peer: what came is another scope's. The cursor
          // moves past it — to a real entry's position, never to
          // `lastEventId`, which runs ahead of the entries while an append
          // is in flight — so the next wake scans only what is new. Not
          // labelled: there is no page to send; a resume from the last page
          // delivered looks at these once more.
          if (last !== null) {
            cursor = storage.log.formatId(last);
            feed.cursor = cursor;
          }
          // Caught up: an empty page labelled with the cursor says so once
          // before the wait (the log's first position when nothing was read
          // yet — never `lastEventId`), so the peer knows it holds everything.
          if (!isIdle) {
            isIdle = true;
            const at = cursor ?? storage.log.formatId(0);
            yield host.track(at, { ops: [], eventId: at, idle: true });
            // Looked at once more before the wait: what landed while the page went out woke nobody.
            continue;
          }
          await waitFor(wakers, signal);
          continue;
        }
        const ops = [];
        for (const { op } of entries) {
          if (op.origin !== node && op.from !== node) ops.push(op);
        }
        const before = cursor ?? storage.log.formatId(0);
        cursor = storage.log.formatId(entries[entries.length - 1].seq);
        feed.cursor = cursor;
        isIdle = false;
        // `beforeSend` rules a hosted page as it rules a push: an op it says no to goes as its header.
        const sent = ops.length === 0 ? ops : await host.manager.sendable(ops, state.ref);
        const due = refusedUpTo(host, { node, scopes }, heed, cursor);
        // All but the last at the position before: a feed resumed at this one would hear no more of them.
        const pages = due === null ? null : refusedPages(host, due, scopes);
        const undone = pages === null ? null : yield* allButLast(host, state, { pages, at: before, signal });
        // The last thing before a page goes: whether its reader may still have it. (A hook was awaited since.)
        await settleRights(host, state, signal);
        if (signal.aborted) continue;
        // Labelled even when every op was the peer's own echo: the position
        // still moves, and a resume must not replay it.
        yield host.track(cursor, { ops: packOps(sent), eventId: cursor, ...undone });
      }
    } finally {
      feeds.delete(feed);
    }
  };

// A peer's presence, the inbound event `syncom/presence`: the update must be
// the peer's own (every entry the node that said hello), of a scope it
// asked for, within the rate, signed when this host requires signatures —
// else refused, counted and announced, never relayed. What passes goes to
// everyone in the scope's room but the sender, to the host's own presence
// when `storage.sync.presence()` registered one, and into the host's memory
// of the room, which a newcomer is handed at hello.
// The `syncom.presence.refused` label of a host's refusal.
const PRESENCE_REASONS = Object.freeze({
  HELLO: 'hello',
  PRESENCE_RATE: 'rate',
  PRESENCE_MALFORMED: 'malformed',
  PRESENCE_SCOPE: 'scope',
  PRESENCE_FORGED: 'forged',
  PRESENCE_UNSIGNED: 'unsigned',
  PRESENCE_UNPROVEN: 'unproven',
  PRESENCE_UNDECIDED: 'undecided',
});

const presence = (host) => async (context, update) => {
  const session = context?.client?.data?.syncom;
  // Refused: counted by reason, logged, announced as `refused`, never relayed.
  const no = (reason) => {
    const node = session?.node ?? null;
    host.otel.recordPresenceRefused(PRESENCE_REASONS[reason], 1);
    host.logger.warn({ event: 'sync.presence.refused', node, reason });
    tellRefused(host, session, reason, 1);
  };
  if (!session) return void no('HELLO');
  try {
    // As a call is: whoever said hello, with its rights asked again where they are due.
    await peerOf(host, context);
  } catch (error) {
    return void no(error.details?.check === 'HELLO_FIRST' ? 'HELLO' : 'PRESENCE_UNDECIDED');
  }
  // Under `prove` nothing is taken before the key is shown — a presence update neither.
  if (host.prove && session.proven !== true) return void no('PRESENCE_UNPROVEN');
  const { node, scopes } = session;
  const { rate, timeout } = host.presence;
  const now = Date.now();
  const bucket = (session.presenceBucket ??= { tokens: rate, at: now });
  bucket.tokens = Math.min(rate, bucket.tokens + ((now - bucket.at) / 1000) * rate);
  bucket.at = now;
  if (bucket.tokens < 1) return void no('PRESENCE_RATE');
  bucket.tokens -= 1;
  // Who is gone is a host's to say, never a peer's of another.
  if (!isPresenceUpdate(update) || update.gone !== undefined) return void no('PRESENCE_MALFORMED');
  if (!scopes.includes(update.scope) || isException(update.scope)) return void no('PRESENCE_SCOPE');
  for (const entry of update.s) {
    // Checked as a receiver checks it — the shape, a stamp not ahead, the
    // bounds — before the host keeps or relays a byte of it.
    if (!isPresenceEntry(entry) || !sized(entry[3])) return void no('PRESENCE_MALFORMED');
    if (entry[0] !== node) return void no('PRESENCE_FORGED');
    if (host.storage.signatures === 'require' && entry.length < 5) return void no('PRESENCE_UNSIGNED');
  }
  // The room's memory: the newest state per node, in the order of the last
  // update — so the stale are at the head, and an update looks at them
  // alone, not the room (one renewal per node per room, every few seconds,
  // made each a walk of every node once). One older than its place says
  // waits until it is at the head; the newcomer's hand drops it anyway.
  let room = host.presence.rooms.get(update.scope);
  if (room === undefined) host.presence.rooms.set(update.scope, (room = new Map()));
  const floor = now - timeout;
  for (const pair of room) {
    const other = pair[0];
    const held = pair[1];
    if (held[2] >= floor) break;
    room.delete(other);
  }
  for (const entry of update.s) {
    const held = room.get(node);
    if (held !== undefined && held[1] >= entry[1]) continue;
    room.delete(node);
    if (entry[3] !== null && room.size < host.presence.max) room.set(node, entry);
  }
  if (room.size === 0) host.presence.rooms.delete(update.scope);
  const server = context?.server;
  if (server && typeof server.to === 'function') {
    const target = server.to(`syncom:${update.scope}`);
    const sent = typeof target.except === 'function' && context.client ? target.except(context.client) : target;
    sent.emit('syncom/presence', update);
  }
  await host.manager.receivePresence(update, { node, url: null });
};

const createUnit = (
  manager,
  options,
  {
    storage,
    otel,
    wakers,
    feeds,
    closing = () => false,
    ending = new AbortController().signal,
    serving = new Set(),
    keeping = { open: 0 },
    asking = { open: 0 },
    drift,
    shared = null,
    sessions = new Map(),
    revocations = null,
    scopeOf = null,
    isScoped = false,
    landed = null,
    bindings = null,
    greetings = new Set(),
  },
) => {
  const {
    access = 'session',
    // What a user may have: a function of who it is and what its node said, or `'*'` for everything, said out loud.
    scopes,
    revalidate = REVALIDATE,
    // The manager's rule (`sync.authorizeWrite`) unless the unit names its own.
    authorizeWrite = manager.authorizeWrite ?? null,
    tracked = null,
    pageSize = DEFAULT_PAGE_SIZE,
    pageBytes = DEFAULT_PAGE_BYTES,
    meta,
    // Whose a node is, where the transport knows its callers: its first user's (`'bind'`), the holder's of its key
    // (`'prove'`), or the application's to say (`'app'`).
    nodes = 'bind',
    prove: proving = nodes === 'prove' || storage.signatures === 'require',
    // Who an op of a user's node may say wrote it: the user, by the principal's `id`; false holds it to nobody.
    actor = (principal) => principal.id,
    // What of the user, beside its `id`, goes with a push this hub cannot land to the one that does.
    forward = null,
  } = options;
  const serveQuery = normalizeQuery(options.query);
  if (authorizeWrite !== null && typeof authorizeWrite !== 'function') {
    throw new ArgumentError('unit({ authorizeWrite }): authorizeWrite must be a function');
  }
  if (typeof proving !== 'boolean') throw new ArgumentError('unit({ prove }): prove must be a boolean');
  if (!NODES.has(nodes)) throw new ArgumentError("unit({ nodes }): 'bind', 'prove' or 'app'");
  if (nodes === 'prove' && !proving) throw new ArgumentError("unit({ nodes: 'prove' }): not with prove: false");
  if (actor !== false && typeof actor !== 'function') {
    throw new ArgumentError('unit({ actor }): a function (principal) => the name its ops carry, or false');
  }
  if (forward !== null && typeof forward !== 'function') {
    throw new ArgumentError('unit({ forward }): a function (principal) => the fields that go with a forwarded push');
  }
  if (proving && storage[SIGNER] === null) {
    throw new ArgumentError('unit({ prove }): a proof of key needs the signing plugin (@alexify/syncom/signing)');
  }
  for (const name of Object.keys(options)) {
    if (!UNIT_OPTIONS.has(name)) throw new ArgumentError(`unit(): unknown option '${name}'`);
  }
  if (scopes !== undefined && scopes !== GLOBAL_SCOPE && typeof scopes !== 'function') {
    throw new ArgumentError("unit({ scopes }): a function (principal, hello) => [scope…], or '*' for everything");
  }
  // Records with scopes and nobody asked who may have which: every node would have what it names.
  if (isScoped && scopes === undefined) {
    throw new ArgumentError(
      "unit(): this database scopes its records (sync.scope) — scopes: (principal, hello) => [scope…] says who may have which, scopes: '*' that everybody may",
    );
  }
  if (!Number.isFinite(revalidate) || revalidate < 0) {
    throw new ArgumentError(
      'unit({ revalidate }): ms between two looks at what a user may have, 0 for one at hello alone',
    );
  }
  const presenceOptions = options.presence ?? {};
  if (typeof presenceOptions !== 'object' || presenceOptions === null) {
    throw new ArgumentError('unit({ presence }): presence must be an object');
  }
  const { timeout: presenceTimeout = 30_000, rate: presenceRate = 20, max: presenceMax = 1024 } = presenceOptions;
  for (const entry of [
    ['timeout', presenceTimeout],
    ['rate', presenceRate],
    ['max', presenceMax],
  ]) {
    const name = entry[0];
    const value = entry[1];
    if (!Number.isFinite(value) || value <= 0) {
      throw new ArgumentError(`unit({ presence: { ${name} } }): a positive number`);
    }
  }
  const relays = normalizeRelays(options.relays, proving);
  const limits = normalizeLimits(options.limits);
  const allow = normalizeAllow(options.allow);
  const direct = unitDirect(options.direct);
  // A URL is the store's to sign or to publish: a host over a store that does neither says so when it is made, not
  // at a peer's call.
  const kept = storage[SOURCE].blobStore();
  if (direct !== null && kept?.presign === undefined && kept?.publication === undefined) {
    throw new ArgumentError(
      'unit({ direct }): the blobs store of this database signs no URLs and publishes none — s3Blobs({ presigner })',
    );
  }
  if (meta !== undefined && (typeof meta !== 'object' || meta === null || Array.isArray(meta))) {
    throw new ArgumentError('unit({ meta }): meta must be an object');
  }
  // What every procedure reaches of the host.
  const host = {
    manager,
    storage,
    otel,
    wakers,
    feeds,
    closing,
    // What ends the transfers of blobs this unit serves (the manager's, aborted at close) and those in flight, each
    // as its promise (blobs/host.js `served`).
    ending,
    serving,
    // The write sessions open for a blob crossing a link, counted for the gauge (the manager's: its fetches too).
    keeping,
    drift,
    shared,
    sessions,
    revocations,
    scopeOf: scopeOf ?? (() => GLOBAL_SCOPE),
    isScoped,
    // Whether a URL is answered in place of the bytes, and for how long one is good (null: never).
    direct,
    // Bytes a peer uploaded, kept: the manager's to send on (src/sync/blobs/transfers.js #blobLanded).
    landed: landed ?? (() => {}),
    // The uploads being checked against the store, by digest: one check a digest at a time (blobs/host.js).
    verifying: new Map(),
    // The digests this unit told `landed` for by a probe it answered `have` (blobs/host.js `heldHere`): once each.
    told: new Set(),
    // Whether the last published copy this unit asked its store for was there: a failure is said once a run of them.
    isPublishing: true,
    // The transfers of a blob's bytes this unit carries now, in all and by node (`limits.blobsAtOnce`,
    // `limits.blobsPerPeer`: blobs/host.js `admitted`).
    transfers: { open: 0, byNode: new Map() },
    scopes: typeof scopes === 'function' ? scopes : null,
    revalidate,
    nodes,
    bindings,
    greetings,
    asks: new Asks(asking),
    actor: actor === false ? null : actor,
    forward,
    authorizeWrite,
    prove: proving,
    relays,
    query: serveQuery,
    limits,
    allow,
    pageSize,
    pageBytes,
    logger: storage.logger,
    track: tracked ?? ((id, data) => ({ [TRACKED]: true, id: `${id}`, data })),
    // What a read that carries its hello greets through (src/sync/reads.js `greeted`): `read(state)`, the state the
    // read's alone — made again where what the node may have changed as it was made.
    greet: (context, args, read) => {
      let isTold = false;
      const land = ({ state }) => {
        if (!isTold) announceHello(host, state);
        isTold = true;
        return read(state);
      };
      return meet(host, context, args, { keep: false, land });
    },
    presence: { timeout: presenceTimeout, rate: presenceRate, max: presenceMax, rooms: new Map() },
  };
  // Read ahead of the first hello that needs it: every row there is. (What fails is asked again by that hello.)
  if ((limits.nodesPerUser ?? Infinity) !== Infinity && !storage.readOnly) bindings?.owned().catch(NOOP);
  // `meta` rides on every procedure: what a wrpc `onRequest` hook reads as
  // `context.procedure.meta` — a hub-wide policy (rate limits, audit) stays
  // the host's, and the unit stays a plain object.
  const procedure = (handler) => (meta === undefined ? { access, handler } : { access, handler, meta });
  const unit = {
    hello: procedure(hello(host)),
    push: procedure(push(host)),
    snapshot: procedure(snapshot(host)),
    changes: procedure(changes(host)),
    prove: procedure(prove(host)),
    blob: procedure(blob(host)),
    blobPut: procedure(blobPut(host)),
    // An inbound event (wrpc's `on` block): fire-and-forget, never answered.
    on: { presence: procedure(presence(host)) },
  };
  if (serveQuery) {
    unit.query = procedure(query(host));
    unit.count = procedure(count(host));
  }
  return unit;
};

module.exports = { createUnit };
