'use strict';

// What a host keeps for a greeted peer, and for how long. A hello leaves a STATE on the client of its connection, under
// the unit it was said to (`greetedOn`: the node, its scopes, what `peerOf` reads) and, on a connection that stays, a
// SESSION: the rooms of its scopes under the name of the unit (`unitOf`), the watch of whoever said it, its presence in
// the memory of those rooms. A session goes with its socket, with the
// identity it was given to — a logout, a token run out, another user's sign-in on the connection: what wrpc's
// `context.watch()` tells —, with the next hello of its node, and with the node's goodbye (`bye`); and it narrows where
// scopes are taken back (`sync.revoke`), never widens: a peer that may have more is told to greet again. With a scope
// goes its room, and the peer's state in it, of which the others are told. A connection holds ONE node: another is
// refused until the first is gone (`checkFree`). Requires rules.js, rights.js, protocol.js, grants.js, scope.js, hooks.js,
// symbols.js and argument-errors.js only.

const { coded, grant, refuse, refuseCall } = require('./rules.js');
const { Asker, principalOf, idOf, isDue, renew, touch } = require('./rights.js');
const { proveMessage } = require('../sync/protocol.js');
const { isEverything, isException, lessOf } = require('../grants.js');
const { GLOBAL_SCOPE, isInScope } = require('../scope.js');
const { SIGNER } = require('../symbols.js');
const { ArgumentError } = require('../argument-errors.js');
const { notify } = require('../hooks.js');

// The peers told that they may have more all greet and fetch: past a few, each is told at random within this many ms a
// session of the host's, and MAX_SPREAD at most.
const AT_ONCE = 32;
const SPREAD = 5;
const MAX_SPREAD = 10_000;
// The name this unit is mounted under, as its caller reached it: what is before the slash of the call (wrpc's
// `context.method`), `syncom` where the transport says none. A server may mount several, and what one of them says is
// for the peers it greeted alone: the rooms (`<unit>:<scope>`) and the events (`<unit>/presence`, `<unit>/revoke`,
// `<unit>/greet`) carry it. Under one name for all, a caller of one database heard who was in the other, and a scope
// that one took back was forgotten by a node of the other, records and all. Every hub of a log is called by the same.
const unitOf = (context) => {
  const method = context?.method;
  const end = typeof method === 'string' ? method.indexOf('/') : -1;
  return end > 0 ? method.slice(0, end) : 'syncom';
};

const roomOf = (unit, scope) => `${unit}:${scope}`;

// The state of the hello said to THIS unit (`host`) on the connection of `client`. A server may mount several — two
// databases, or one with two sets of rules — and a connection reaches them all: kept in one place for the connection, what
// a caller was granted by the one with the wider rules was what the other served it by.
const greetedOn = (host, client) => client?.data?.syncom?.get(host);

const greetOn = (host, client, state) => {
  client.data ??= {};
  client.data.syncom ??= new Map();
  client.data.syncom.set(host, state);
};

const forgetOn = (host, client, state) => {
  if (greetedOn(host, client) === state) client.data.syncom.delete(host);
};

const leaveRooms = (client, unit, scopes) => {
  if (typeof client.leave !== 'function') return;
  for (let i = 0; i < scopes.length; i++) client.leave(roomOf(unit, scopes[i]));
};

/**
 * Whose node it is (`unit({ nodes: 'bind' })`), where the transport knows its callers: its first user's, and another's
 * greeting as it is refused. `canBind` false asks alone — a hello a read carries, one whose key is still to be proved —
 * and so does a hub that cannot write: a node nobody has greeted a writer as is not its to give away.
 */
const claimNode = async (host, node, principal, canBind) => {
  if (host.nodes !== 'bind' || principal === null) return;
  const { id } = principal;
  if (typeof id !== 'string' || id.length === 0) {
    const message = `unit({ nodes: 'bind' }): the principal of ${node} has no id (a string) to bind it to`;
    host.logger.error({ event: 'sync.principal.unnamed', node, err: new ArgumentError(message) });
    throw coded('This host cannot tell its callers apart', 500, 'PRINCIPAL_ID');
  }
  // Null past what its user may have.
  let isTheirs = false;
  let isReadOnly = false;
  let isPast = false;
  try {
    const owner = await host.bindings.ownerOf(node);
    if (owner !== null || !canBind) isTheirs = owner === null || owner === id;
    else if (host.storage.readOnly) isReadOnly = true;
    else {
      isTheirs = await host.bindings.claim(node, id, host.limits.nodesPerUser);
      isPast = isTheirs === null;
    }
  } catch (error) {
    host.logger.warn({ event: 'sync.node.unread', node, err: error });
    throw refuse(host, 'This host cannot tell now whose node this is: ask again', 503, 'UNDECIDED', node);
  }
  if (isReadOnly) {
    throw refuse(host, 'This hub is read-only: greet a hub that writes first', 403, 'READ_ONLY', node);
  }
  if (isPast) {
    host.otel.recordLimited('nodes');
    throw refuse(host, 'This user has as many nodes as it may: release one first', 429, 'NODES_PER_USER', node);
  }
  if (!isTheirs) throw refuse(host, 'This node is another user’s', 403, 'NODE_CLAIMED', node);
};

// The rooms of the scopes a persistent peer asked for: where a presence update of a scope is relayed. Joined for as
// long as the caller's identity lasts, where the transport follows one (wrpc's `context.join`), else until left. All
// of them or none: where one is refused (wrpc: 429) the ones joined on the way are left again.
const joinRooms = (context, { unit, scopes }) => {
  const { client } = context;
  const target = typeof context.join === 'function' ? context : client;
  if (typeof target.join !== 'function') return;
  const joined = [];
  try {
    for (let i = 0; i < scopes.length; i++) {
      if (!isException(scopes[i]) && target.join(roomOf(unit, scopes[i])) !== false) joined.push(scopes[i]);
    }
  } catch (error) {
    leaveRooms(client, unit, joined);
    throw error;
  }
};

// Whether a node is in the room of `scope` by another of its connections still: one to this unit, not to another of the
// database's, whose rooms are its own.
const isElsewhere = (host, node, scope, session) => {
  const sessions = host.sessions.get(node);
  if (sessions === undefined) return false;
  const { unit } = session.state;
  for (const other of sessions) {
    if (other !== session && other.state.unit === unit && other.state.scopes.includes(scope)) return true;
  }
  return false;
};

// The peer's states out of the memory of its rooms, and the others in them told that it is gone: `gone`, a host's
// word — the state is the node's own to sign, and a `null` in its name would be a forgery.
const forgetPresence = (host, session, scopes) => {
  const { node, unit } = session.state;
  for (let i = 0; i < scopes.length; i++) {
    const scope = scopes[i];
    const room = host.presence.rooms.get(scope);
    if (room?.has(node) !== true || isElsewhere(host, node, scope, session)) continue;
    room.delete(node);
    if (room.size === 0) host.presence.rooms.delete(scope);
    const update = { p: 1, scope, s: [], gone: [node] };
    const { server } = session;
    if (server && typeof server.to === 'function') server.to(roomOf(unit, scope)).emit(`${unit}/presence`, update);
    host.manager.receivePresence(update, null).catch((error) => {
      host.logger.warn({ event: 'sync.presence.receive', err: error });
    });
  }
};

// Off the manager's Map, and the node's set with its last session.
const dropSession = (host, session) => {
  const { node } = session.state;
  const sessions = host.sessions.get(node);
  if (sessions === undefined || !sessions.delete(session)) return;
  if (sessions.size === 0) host.sessions.delete(node);
};

const helloFirst = (host, node) => refuse(host, 'Say hello first', 428, 'HELLO_FIRST', node);

/**
 * The scopes of a read a peer goes on from, a page of a snapshot or a feed: `grant` — or 428 where it names one its
 * hello granted and its user may have no more, as far as anybody knows now. Served the rest without a word it went on
 * past what it asked for, and where its user had the scope again by the next hello nobody could tell that anything was
 * missing.
 */
const scopesFor = (host, state, asked) => {
  const { greeted, scopes } = state;
  const count = greeted !== scopes && Array.isArray(asked) ? asked.length : 0;
  for (let i = 0; i < count; i++) {
    const scope = asked[i];
    const isOf = scope === GLOBAL_SCOPE ? isEverything : (list) => isInScope(scope, list);
    if (typeof scope === 'string' && isOf(greeted) && !isOf(scopes)) throw helloFirst(host, state.node);
  }
  return grant(asked, scopes);
};

/** What a feed whose hello is over ends with: its user's rights refused for good, or a word to greet again. */
const endOf = (host, state) => state.refusal ?? helloFirst(host, state.node);

/**
 * The last look before what a call read goes to its peer: `standing` is the grant's the read began under, `scopes` what
 * it read (null: every one). Taken back, or refused its user, while it was read, a page was handed over none the less,
 * behind the word that it was. What the peer may still have of it goes; else it is 428, and greets again.
 */
const checkStanding = (host, state, standing, scopes) => {
  if (!standing.signal.aborted) return;
  if (state.isOver) throw endOf(host, state);
  const count = scopes === null || scopes.includes(GLOBAL_SCOPE) ? -1 : scopes.length;
  for (let i = 0; i < count; i++) if (!isInScope(scopes[i], state.scopes)) throw helloFirst(host, state.node);
  if (count === -1) throw helloFirst(host, state.node);
};

/** Under `prove`, whether the peer has shown its key before anything is taken or handed (`procedure`: the call's name). */
const checkProven = (host, state, procedure) => {
  if (!host.prove || state.proven === true) return;
  throw refuseCall(host, procedure, 'Prove the key first (syncom/prove)', 403, 'UNPROVEN', state.node);
};

/**
 * The peer of a call: greeted on this connection by whoever calls now — another user's sign-in is no hello of its own
 * — with its rights asked again where they are due, and, under `prove`, its key shown (`procedure`: the call's name,
 * null for the proof itself).
 */
const peerOf = async (host, context, procedure = null) => {
  const state = greetedOn(host, context?.client);
  if (!state) throw helloFirst(host);
  const principal = principalOf(context);
  if (idOf(principal) !== state.principalId) {
    state.session?.end();
    throw helloFirst(host, state.node);
  }
  if (principal !== null) state.identify(principal);
  if (isDue(host, state)) {
    await renew(host, state);
    if (state.isOver) throw endOf(host, state);
  }
  if (procedure !== null) checkProven(host, state, procedure);
  return state;
};

/**
 * What a hello leaves with the host. `said` is what the rights are asked again with, null for a hello a read carries:
 * its state is the read's alone, on no client, and lasts as long as the read.
 */
const stateOf = (args, { unit, principal, scopes, revoked, schema, kinds, challenge, said, dueAt }) => {
  const ref = { url: null, node: args.node };
  const state = {
    // Who said it: the principal as the transport hands it — a live object, a session's own state under wrpc — and
    // its id, what another caller on the connection is told from it by.
    principal: null,
    principalId: idOf(principal),
    identify(caller) {
      state.principal = caller;
      ref.principal = caller;
    },
    // What the rights are asked again with, when the answer was given and until when it stands, and whether it may be of
    // before a change (src/host/rights.js).
    hello: said,
    askedAt: Date.now(),
    dueAt,
    // Nobody could tell: the pause since, and when somebody is asked again.
    pause: 0,
    askAfter: 0,
    isStale: false,
    isUndecided: false,
    // Out of its rooms until somebody can.
    isMuted: false,
    asking: null,
    waiting: new Set(),
    refusal: null,
    node: args.node,
    // The name the unit was called by, which its rooms and its events carry (`unitOf`).
    unit,
    scopes,
    // What the hello granted, though its user may have less of it since: what the peer goes by (`scopesFor`).
    greeted: scopes,
    // What it lacks of what its user may have, taken back from the node (`sync.revoke`).
    withheld: new Set(revoked),
    // Whether its peer was told that it may have more, once a hello (`widen`).
    isToldMore: false,
    schema,
    kinds,
    // The rates of its pushes and of its presence, filled at the first (a hello said again keeps them: `enter`).
    bucket: undefined,
    presenceBucket: undefined,
    ref,
    challenge,
    proven: false,
    // Said at hello to read alone: its pushes and uploads are refused.
    isPulling: args.direction === 'pull',
    // What the feeds opened under this grant last by: aborted as the grant is narrowed, the identity it was said under
    // is over, or the next hello stands; one opened after a narrowing goes by the next (`Session`).
    standing: new AbortController(),
    // The uploads this session was signed a URL for and has not reported yet (src/host/blobs.js).
    signed: null,
    // Over: with its identity, with the next hello on the connection, or with its node's goodbye.
    isOver: false,
    // Left once nothing of its session is held here any more: what is still asked for it is asked for nobody.
    asker: new Asker(),
    session: null,
  };
  if (principal !== null) state.identify(principal);
  return state;
};

// The socket gone (the client's `close`; wrpc hands a reconnect a new client) is no end of an identity: a node away for a
// moment keeps its state in the room until it times out, as everywhere. Heard once a connection, whatever hello stands on
// it by then: a user that signed in and out on one left a listener each time.
const hearClose = (host, client) => {
  const { heard } = host;
  if (typeof client.once !== 'function' || heard.has(client)) return;
  heard.add(client);
  client.once('close', () => {
    heard.delete(client);
    greetedOn(host, client)?.session?.close();
  });
};

/**
 * A connection is one node's for as long as the node stands on it: what a unit keeps of a hello lies on the client of its
 * connection, and a second node took the place of the first — which heard of nothing any more, its feed ended and its
 * calls answered by what the other had been granted, while the other was told nothing. So the second is refused. Taken:
 * the same node, greeting again; and another user's, since what the one before left ends with its identity.
 */
const checkFree = (host, context, node) => {
  const before = greetedOn(host, context?.client);
  if (!before || before.isOver || before.node === node) return;
  if (before.principalId !== idOf(principalOf(context))) return;
  const message = 'Another node stands on this connection: give each node a connection of its own';
  throw refuse(host, message, 409, 'CONNECTION_TAKEN', node);
};

// `bye`: a node that leaves a connection that stays (a client the application goes on using) says so, and the next node
// is taken on it. Its own word alone: one that was refused here says it too as it closes, and the first stands.
const bye = (host) => async (context, args) => {
  const state = greetedOn(host, context?.client);
  const isLeaving = Boolean(state?.session) && !state.isOver && state.node === args?.node;
  if (isLeaving) state.session.leave();
  return { left: isLeaving };
};

// A hello taken on a connection that stays: what the transport is to hold for it first — a watch of who said it, the
// rooms — since that may be refused (wrpc: 429, past what a connection may hold), and the hello before it on the
// connection then stands as it was; only then its session, the one before let go of.
const enter = (host, context, state) => {
  const { client } = context;
  // Again, now that nothing is awaited any more: of two nodes that greet at once both found it free.
  checkFree(host, context, state.node);
  const before = greetedOn(host, client);
  const previous = before?.session ?? null;
  // Greeting again is no refill of the rates.
  state.bucket = before?.bucket;
  state.presenceBucket = before?.presenceBucket;
  // Every look at the identity that passed is heard: the same user, its rights perhaps not the same.
  const admitted = (principal) => {
    if (principal !== null && principal !== undefined) state.identify(principal);
    touch(host, state);
  };
  const watch = typeof context.watch === 'function' ? context.watch(admitted) : null;
  try {
    // Under `prove` the rooms wait for the proof: nothing is handed before the key is shown.
    if (!host.prove) joinRooms(context, state);
  } catch (error) {
    watch?.release();
    throw error;
  }
  const session = new Session(host, context, state, watch);
  state.session = session;
  greetOn(host, client, state);
  let sessions = host.sessions.get(state.node);
  if (sessions === undefined) host.sessions.set(state.node, (sessions = new Set()));
  sessions.add(session);
  previous?.replace(state);
  hearClose(host, client);
  const signal = watch?.signal;
  const ended = () => {
    if (typeof signal.reason?.code === 'number') session.end();
  };
  if (signal?.aborted === true) ended();
  else signal?.addEventListener('abort', ended, { once: true });
};

// `prove`: the challenge hello handed this peer, signed under its key — the key that is its node id.
const prove = (host) => async (context, args) => {
  const state = await peerOf(host, context);
  const sig = args?.sig;
  if (state.challenge === null || typeof sig !== 'string') {
    throw refuseCall(host, 'prove', 'Nothing to prove, or no signature', 400, 'BAD_PROOF', state.node);
  }
  const signer = host.storage[SIGNER];
  let isOk = false;
  try {
    isOk = await signer.verifyMessage(proveMessage(state.challenge, host.storage.nodeId, state.node), sig, state.node);
  } catch {
    isOk = false;
  }
  if (isOk !== true) {
    throw refuseCall(host, 'prove', 'The signature does not prove the key', 403, 'BAD_PROOF', state.node);
  }
  // The identity over while the signature was read: the hello went with it.
  if (state.isOver) throw endOf(host, state);
  // Its key shown, the node is its user's: bound at hello, whoever named it first would have had it.
  await claimNode(host, state.node, principalOf(context), true);
  if (state.isOver) throw endOf(host, state);
  // Proven: the rooms joined and the presence handed now, what hello withheld.
  joinRooms(context, state);
  state.proven = true;
  state.challenge = null;
  handPresence(host, context, state.scopes);
  return { proven: true };
};

// What a newcomer is handed at hello: the room's states of every scope it asked for.
const handPresence = (host, context, scopes) => {
  const server = context?.server;
  const client = context?.client;
  if (!server || typeof server.sendTo !== 'function' || !client || client.id === undefined) return;
  const floor = Date.now() - host.presence.timeout;
  const self = greetedOn(host, client)?.node;
  const { rooms } = host.presence;
  const event = `${unitOf(context)}/presence`;
  const seen = new Set();
  for (let i = 0; i < scopes.length; i++) {
    const scope = scopes[i];
    if (seen.has(scope)) continue;
    seen.add(scope);
    const room = rooms.get(scope);
    if (room === undefined) continue;
    const states = [];
    for (const entry of room.values()) {
      if (entry[2] >= floor && entry[0] !== self) states.push(entry);
    }
    if (states.length > 0) server.sendTo(client.id, event, { p: 1, scope, s: states });
  }
};

// The signal a feed lasts by: its subscription's, and the grant it was opened under (`standing`).
const lastingBy = (signal, standing) => (signal ? AbortSignal.any([signal, standing.signal]) : standing.signal);

// The session of a hello, by node: what `sync.revoke(node, scopes)` reaches.
class Session {
  #host;
  #context;

  constructor(host, context, state, watch) {
    this.#host = host;
    // The hello's: a room is joined through it for as long as its identity lasts (wrpc's `context.join`), a later one too.
    this.#context = context;
    this.client = context.client;
    this.server = context.server ?? null;
    this.followsRooms = typeof context.join === 'function';
    this.state = state;
    this.watch = watch;
  }

  /** What its user may have may have changed (`sync.reauthorize`): asked now. Whether there is anybody to ask. */
  touch() {
    touch(this.#host, this.state);
    return this.#host.scopes !== null;
  }

  /** Scopes taken back from the node (`sync.revoke`), as a Set: the peer told at once. */
  revoke(taken) {
    const { state } = this;
    // Had again by another hello alone, which the peer is told to say (`unrevoke`): nothing is missed by a read that is
    // served the rest (`scopesFor`).
    state.greeted = lessOf(state.greeted, taken).kept;
    const { kept, gone } = lessOf(state.scopes, taken);
    if (gone.length === 0) return;
    for (let i = 0; i < gone.length; i++) state.withheld.add(gone[i]);
    this.#shrink(kept, gone, { scopes: gone });
  }

  /** What the node lacks is `held` alone from here on (`sync.unrevoke`): its peer told where that is less than it was. */
  unrevoke(held) {
    if (held.has(GLOBAL_SCOPE)) return;
    for (const scope of this.state.withheld) if (!held.has(scope)) return void this.widen();
  }

  /**
   * The peer may have more than its hello was granted: told to greet again, once a hello. The session takes nothing up
   * itself — a feed that took a scope up halfway would begin its streams in the middle.
   */
  widen() {
    const { client, server, state } = this;
    if (state.isToldMore || state.isOver) return;
    state.isToldMore = true;
    if (typeof server?.sendTo !== 'function' || client.id === undefined) return;
    const { size } = this.#host.sessions;
    const tell = () => {
      if (!state.isOver && !state.asker.isGone) server.sendTo(client.id, `${state.unit}/greet`, {});
    };
    if (size <= AT_ONCE) return void tell();
    const timer = setTimeout(tell, Math.random() * Math.min(size * SPREAD, MAX_SPREAD));
    timer.unref?.();
  }

  /**
   * Nobody can tell now what its user may have: it hears no more of who is in its rooms, as nothing else is sent to it.
   * Nobody is told: its own state stays in them until it times out.
   */
  mute() {
    const { client, state } = this;
    if (state.isMuted || state.isOver) return;
    state.isMuted = true;
    leaveRooms(client, state.unit, state.scopes);
  }

  /** Somebody can again: back in the rooms it may have, and handed who is there. */
  unmute() {
    const { state } = this;
    if (!state.isMuted || state.isOver) return;
    state.isMuted = false;
    if (this.#host.prove && !state.proven) return;
    try {
      joinRooms(this.#context, state);
    } catch (error) {
      // Past what the transport holds for a connection (wrpc: 429): the next hello is told so.
      this.#host.logger.warn({ event: 'sync.presence.rooms', node: state.node, err: error });
      return void this.widen();
    }
    handPresence(this.#host, this.#context, state.scopes);
  }

  /** The user behind it may have `gone` no more, as far as anybody knows now: the peer greets again to hear what it has. */
  narrow(kept, gone) {
    this.#shrink(kept, gone, { scopes: gone, durable: false });
    this.#tell('narrowed', gone);
  }

  // What became of it, told on the host: its rights taken in silence, nobody could say why a peer stopped.
  #tell(reason, scopes) {
    const { node, principal, principalId } = this.state;
    const { manager, logger, otel } = this.#host;
    otel.recordSession(reason);
    logger.info({ event: 'sync.session.cut', node, principal: principalId, reason, scopes });
    const event = { node, reason, scopes };
    if (principal !== null) event.principal = principal;
    notify(manager, logger, 'session', event);
  }

  // The grant narrowed: the feeds of the older one end, the rooms are left, the peer is told `said`.
  #shrink(kept, gone, said) {
    const { client, server, state } = this;
    const { standing } = state;
    state.scopes = kept;
    state.standing = new AbortController();
    standing.abort();
    leaveRooms(client, state.unit, gone);
    forgetPresence(this.#host, this, gone);
    if (typeof server?.sendTo === 'function' && client.id !== undefined) {
      server.sendTo(client.id, `${state.unit}/revoke`, said);
    }
  }

  /**
   * The identity it was given to is over, on a connection that stands: nothing of the hello is left on it. `reason`:
   * `'identity'` (signed out, a token run out, another user on the connection), `'refused'` (its user may have nothing
   * here), `'claimed'` (the node is another user's).
   */
  end(reason = 'identity') {
    const { state } = this;
    if (state.isOver) return;
    // Rooms the transport joined for the identity are its to leave, and to tell the peer of (`rooms-left`): left here
    // first, the peer would never hear why it hears of nobody.
    this.#clear(!this.followsRooms);
    this.#tell(reason, state.scopes);
  }

  /** Its node said goodbye: nothing of the hello is left on the connection. No right was taken, so nobody is told of one. */
  leave() {
    this.#clear(true);
  }

  // The feeds, the state, the session and the presence of a hello that is over — and its rooms, where they are left here.
  #clear(isLeavingRooms) {
    const { client, state } = this;
    this.#over();
    forgetOn(this.#host, client, state);
    this.close();
    if (isLeavingRooms) leaveRooms(client, state.unit, state.scopes);
    forgetPresence(this.#host, this, state.scopes);
  }

  // Its feeds end, one that waits for its rights among them.
  #over() {
    this.state.isOver = true;
    this.state.standing.abort();
  }

  /**
   * The next hello stands, `next` its state: what this one had and that one has not goes, and the feeds opened under it
   * end, of the same node too — what is taken back from the node from here on reaches the session that stands, and a
   * feed of this one would be sent it for good.
   */
  replace(next) {
    const { client, state } = this;
    this.#over();
    this.close();
    // Under `prove` the next hello has no room before its key is shown, and leaves those of the one before; so does one
    // that reached the unit by another name, whose rooms are others.
    const kept = new Set(this.#host.prove || state.unit !== next.unit ? [] : next.scopes);
    const left = [];
    const gone = [];
    for (let i = 0; i < state.scopes.length; i++) {
      const scope = state.scopes[i];
      if (!kept.has(scope)) left.push(scope);
      if (state.node !== next.node || !next.scopes.includes(scope)) gone.push(scope);
    }
    leaveRooms(client, state.unit, left);
    forgetPresence(this.#host, this, gone);
  }

  /** The socket closed, or the session ended another way: nothing reaches it any more. Its state times out. */
  close() {
    this.watch?.release();
    this.watch = null;
    this.state.asker.leave();
    dropSession(this.#host, this);
    const { node, principalId } = this.state;
    this.#host.logger.debug({ event: 'sync.session.close', node, principal: principalId });
  }
}

module.exports = {
  unitOf,
  roomOf,
  greetedOn,
  claimNode,
  scopesFor,
  endOf,
  checkStanding,
  checkProven,
  peerOf,
  stateOf,
  checkFree,
  bye,
  enter,
  prove,
  handPresence,
  lastingBy,
};
