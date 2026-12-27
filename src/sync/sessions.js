'use strict';

// What a host keeps for a greeted peer, and for how long. A hello leaves a STATE on the client of its connection (the
// node, its scopes, what `peerOf` reads) and, on a connection that stays, a SESSION: the rooms of its scopes, the
// watch of whoever said it, its presence in the memory of those rooms. A session goes with its socket, with the
// identity it was given to — a logout, a token run out, another user's sign-in on the connection: what wrpc's
// `context.watch()` tells — and with the next hello; and it narrows where scopes are taken back (`sync.revoke`). With
// a scope goes its room, and the peer's state in it, of which the others are told. Requires rules.js, rights.js,
// protocol.js, symbols.js and argument-errors.js only.

const { coded, refuse, refuseCall } = require('./rules.js');
const { principalOf, idOf, isDue, renew, touch } = require('./rights.js');
const { proveMessage } = require('./protocol.js');
const { SIGNER } = require('../symbols.js');
const { ArgumentError } = require('../argument-errors.js');

const PRESENCE = 'syncom/presence';
const roomOf = (scope) => `syncom:${scope}`;

const leaveRooms = (client, scopes) => {
  if (typeof client.leave !== 'function') return;
  for (let i = 0; i < scopes.length; i++) client.leave(roomOf(scopes[i]));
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
  let isTheirs = false;
  let isReadOnly = false;
  try {
    const owner = await host.bindings.ownerOf(node);
    if (owner !== null || !canBind) isTheirs = owner === null || owner === id;
    else if (host.storage.readOnly) isReadOnly = true;
    else isTheirs = await host.bindings.claim(node, id);
  } catch (error) {
    host.logger.warn({ event: 'sync.node.unread', node, err: error });
    throw refuse(host, 'This host cannot tell now whose node this is: ask again', 503, 'UNDECIDED', node);
  }
  if (isReadOnly) {
    throw refuse(host, 'This hub is read-only: greet a hub that writes first', 403, 'READ_ONLY', node);
  }
  if (!isTheirs) throw refuse(host, 'This node is another user’s', 403, 'NODE_CLAIMED', node);
};

// The rooms of the scopes a persistent peer asked for: where a presence update of a scope is relayed. Joined for as
// long as the caller's identity lasts, where the transport follows one (wrpc's `context.join`), else until left. All
// of them or none: where one is refused (wrpc: 429) the ones joined on the way are left again.
const joinRooms = (context, scopes) => {
  const { client } = context;
  const target = typeof context.join === 'function' ? context : client;
  if (typeof target.join !== 'function') return;
  const joined = [];
  try {
    for (let i = 0; i < scopes.length; i++) {
      if (target.join(roomOf(scopes[i])) !== false) joined.push(scopes[i]);
    }
  } catch (error) {
    leaveRooms(client, joined);
    throw error;
  }
};

// Whether a node is in `scope` by another of its connections still.
const isElsewhere = (host, node, scope, session) => {
  const sessions = host.sessions.get(node);
  if (sessions === undefined) return false;
  for (const other of sessions) {
    if (other !== session && other.state.scopes.includes(scope)) return true;
  }
  return false;
};

// The peer's states out of the memory of its rooms, and the others in them told that it is gone: `gone`, a host's
// word — the state is the node's own to sign, and a `null` in its name would be a forgery.
const forgetPresence = (host, session, scopes) => {
  const { node } = session.state;
  for (let i = 0; i < scopes.length; i++) {
    const scope = scopes[i];
    const room = host.presence.rooms.get(scope);
    if (room?.has(node) !== true || isElsewhere(host, node, scope, session)) continue;
    room.delete(node);
    if (room.size === 0) host.presence.rooms.delete(scope);
    const update = { p: 1, scope, s: [], gone: [node] };
    const { server } = session;
    if (server && typeof server.to === 'function') server.to(roomOf(scope)).emit(PRESENCE, update);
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

// Every live feed looks again: the one this is about ends. A copy — a waker called leaves the set.
const wake = (host) => {
  const wakers = [...host.wakers];
  for (let i = 0; i < wakers.length; i++) wakers[i]();
};

const helloFirst = (host, node) => refuse(host, 'Say hello first', 428, 'HELLO_FIRST', node);

/** What a feed whose hello is over ends with: its user's rights refused for good, or a word to greet again. */
const endOf = (host, state) => state.refusal ?? helloFirst(host, state.node);

/**
 * The peer of a call: greeted on this connection by whoever calls now — another user's sign-in is no hello of its own
 * — with its rights asked again where they are due, and, under `prove`, its key shown before anything is taken or
 * handed (`procedure`: the call's name, null for the proof itself).
 */
const peerOf = async (host, context, procedure = null) => {
  const state = context?.client?.data?.syncom;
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
  if (procedure !== null && host.prove && state.proven !== true) {
    throw refuseCall(host, procedure, 'Prove the key first (syncom/prove)', 403, 'UNPROVEN', state.node);
  }
  return state;
};

// A hello taken on a connection that stays: what the transport is to hold for it first — a watch of who said it, the
// rooms — since that may be refused (wrpc: 429, past what a connection may hold), and the hello before it on the
// connection then stands as it was; only then its session, the one before let go of.
const enter = (host, context, state) => {
  const { client } = context;
  const previous = client.data.syncom?.session ?? null;
  // Every look at the identity that passed is heard: the same user, its rights perhaps not the same.
  const admitted = (principal) => {
    if (principal !== null && principal !== undefined) state.identify(principal);
    touch(host, state);
  };
  const watch = typeof context.watch === 'function' ? context.watch(admitted) : null;
  try {
    // Under `prove` the rooms wait for the proof: nothing is handed before the key is shown.
    if (!host.prove) joinRooms(context, state.scopes);
  } catch (error) {
    watch?.release();
    throw error;
  }
  const session = new Session(host, context, state, watch);
  state.session = session;
  client.data.syncom = state;
  let sessions = host.sessions.get(state.node);
  if (sessions === undefined) host.sessions.set(state.node, (sessions = new Set()));
  sessions.add(session);
  previous?.replace(state);
  // The socket gone (the client's `close`; wrpc hands a reconnect a new client) is no end of an identity: a node away
  // for a moment keeps its state in the room until it times out, as everywhere.
  // Heard once a connection, whatever hello stands on it by then.
  if (previous === null && typeof client.once === 'function') {
    client.once('close', () => client.data.syncom?.session?.close());
  }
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
  await claimNode(host, state.node, principalOf(context), state.keep === true);
  if (state.isOver) throw endOf(host, state);
  // Proven: the rooms joined and the presence handed now, what hello withheld.
  if (state.keep === true) joinRooms(context, state.scopes);
  state.proven = true;
  state.challenge = null;
  if (state.keep === true) handPresence(host, context, state.scopes);
  return { proven: true };
};

// What a newcomer is handed at hello: the room's states of every scope it asked for.
const handPresence = (host, context, scopes) => {
  const server = context?.server;
  const client = context?.client;
  if (!server || typeof server.sendTo !== 'function' || !client || client.id === undefined) return;
  const floor = Date.now() - host.presence.timeout;
  const self = client.data?.syncom?.node;
  const { rooms } = host.presence;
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
    if (states.length > 0) server.sendTo(client.id, PRESENCE, { p: 1, scope, s: states });
  }
};

// The session of a hello, by node: what `sync.revoke(node, scopes)` reaches.
class Session {
  #host;

  constructor(host, context, state, watch) {
    this.#host = host;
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

  /** Scopes taken back from the node for good (`sync.revoke`): the peer told at once. */
  revoke(scopes) {
    const taken = new Set(scopes);
    const kept = [];
    const gone = [];
    const held = this.state.scopes;
    for (let i = 0; i < held.length; i++) (taken.has(held[i]) ? gone : kept).push(held[i]);
    this.#shrink(kept, gone, { scopes: scopes.slice() });
  }

  /** The user behind it may have `gone` no more, as far as anybody knows now: the peer greets again to hear what it has. */
  narrow(kept, gone) {
    this.#shrink(kept, gone, { scopes: gone, durable: false });
    wake(this.#host);
  }

  // The grant narrowed: the feeds of the older one end at their next look, the rooms are left, the peer is told `said`.
  #shrink(kept, gone, said) {
    const { client, server, state } = this;
    state.scopes = kept;
    state.generation++;
    leaveRooms(client, gone);
    forgetPresence(this.#host, this, gone);
    if (typeof server?.sendTo === 'function' && client.id !== undefined) {
      server.sendTo(client.id, 'syncom/revoke', said);
    }
  }

  /** The identity it was given to is over, on a connection that stands: nothing of the hello is left on it. */
  end() {
    const { client, state } = this;
    if (state.isOver) return;
    state.isOver = true;
    for (const waiting of state.waiting) waiting.abort();
    if (client.data?.syncom === state) delete client.data.syncom;
    this.close();
    // Rooms the transport joined for the identity are its to leave, and to tell the peer of (`rooms-left`): left here
    // first, the peer would never hear why it hears of nobody.
    if (!this.followsRooms) leaveRooms(client, state.scopes);
    forgetPresence(this.#host, this, state.scopes);
    wake(this.#host);
  }

  /** The next hello stands, `next` its state: what this one had and that one has not goes. */
  replace(next) {
    const { client, state } = this;
    // Another node on the connection: a feed of the one before is nobody's now.
    if (state.node !== next.node) state.isOver = true;
    this.close();
    // Under `prove` the next hello has no room before its key is shown, and leaves those of the one before.
    const kept = new Set(this.#host.prove ? [] : next.scopes);
    const left = [];
    const gone = [];
    for (let i = 0; i < state.scopes.length; i++) {
      const scope = state.scopes[i];
      if (!kept.has(scope)) left.push(scope);
      if (state.node !== next.node || !next.scopes.includes(scope)) gone.push(scope);
    }
    leaveRooms(client, left);
    forgetPresence(this.#host, this, gone);
    if (state.isOver) wake(this.#host);
  }

  /** The socket closed, or the session ended another way: nothing reaches it any more. Its state times out. */
  close() {
    this.watch?.release();
    this.watch = null;
    dropSession(this.#host, this);
  }
}

module.exports = { claimNode, endOf, peerOf, enter, prove, handPresence };
