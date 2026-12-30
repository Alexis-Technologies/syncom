'use strict';

// The `@alexify/syncom/wrpc` subpath: adapts a wrpc client to the SyncLink
// contract the sync engine dials through. wrpc is INJECTED — the caller
// constructs the WrpcClient and hands it over; nothing here requires
// '@alexify/wrpc', and the shape is checked structurally at the boundary,
// the way wrpc itself takes uws, fastify or a Redis client.
//
//   const { WrpcClient } = require('@alexify/wrpc');
//   const { createWrpcLink } = require('@alexify/syncom/wrpc');
//   const storage = await createDatabase({
//     path: 'data',
//     sync: { connect: async (node) => createWrpcLink(await WrpcClient.connect(node.url, { retry: { attempts: Infinity } })) },
//   });
//
// Everything the engine leaves to the transport — reconnecting with backoff,
// the heartbeat, re-opening the `changes` subscription from its last event id
// — is what a WrpcClient already does; the adapter only translates names. An
// event the engine sends (`send('syncom/presence', update)`) is the client's
// `sendEvent`; one it listens for (`on('syncom/presence', fn)`) is the unit's
// — `client.api.syncom.on('presence', fn)`, the emitter `use()` scaffolds. The
// engine knows one name, `syncom`; a unit mounted under another says its events
// and its rooms under that one, and the adapter tells them by the first; a
// stream it reads or writes (`stream(id)`, `createStream(name, size)`) is the
// client's own `getStream`/`createStream` — wrpc's binary streams.

const { isSyncLink } = require('../sync/link.js');
const { ArgumentError } = require('../argument-errors.js');

const UNIT = 'syncom';

// The introspection `client.use()` scaffolds `client.api.syncom` from, with
// no round trip: the engine calls procedures by name through `client.call`,
// and the one subscription needs a scaffolded handle to be resumable.
const SYNC_INTROSPECTION = Object.freeze({
  [UNIT]: Object.freeze({
    hello: Object.freeze({}),
    push: Object.freeze({}),
    snapshot: Object.freeze({}),
    changes: Object.freeze({ kind: 'subscription' }),
    prove: Object.freeze({}),
    bye: Object.freeze({}),
    query: Object.freeze({}),
    count: Object.freeze({}),
    blob: Object.freeze({}),
    blobPut: Object.freeze({}),
  }),
});

// The calls the engine asks again itself — a push by the vector at the next sign of life, a blob's bytes from the queue
// on disk — and the goodbye, which nobody waits long for: a refusal of theirs is heard at once and answered once: a client told to retry every 503
// (`retry: { attempts: Infinity }`, what a feed, a hello and a snapshot are for) would ask a hub that takes no push
// for ever, and nobody would be told.
const NOT_RETRIED = Object.freeze({ retry: false });
const ASKED_AGAIN = new Set(['push', 'blob', 'blobPut', 'bye']);

// What a unit's rooms and events begin with, under the name the engine knows.
const ROOM = `${UNIT}:`;
const EVENT = `${UNIT}/`;

// The rooms a client was taken out of (`rooms-left`: the client's word, of every unit it reached), as the engine names
// them: those of this unit under `syncom`, and none of another's.
const roomsOf = (left, unit) => {
  const own = `${unit}:`;
  const rooms = [];
  const count = Array.isArray(left?.rooms) ? left.rooms.length : 0;
  for (let i = 0; i < count; i++) {
    const room = left.rooms[i];
    if (typeof room === 'string' && room.startsWith(own)) rooms.push(ROOM + room.slice(own.length));
  }
  return { ...left, rooms };
};

// A procedure's name without the unit the engine calls it under: `syncom/push`, mounted as anything.
const nameOf = (method) => method.slice(method.indexOf('/') + 1);

const isWrpcClient = (client) =>
  Boolean(client) &&
  typeof client.call === 'function' &&
  typeof client.use === 'function' &&
  typeof client.on === 'function' &&
  typeof client.off === 'function' &&
  typeof client.close === 'function';

// What ends with a link or a channel: its client — or nothing, where the client is the application's (`keepOpen`), which
// goes on calling through it and closes it itself.
const closing = (client, keepOpen, from) => {
  if (typeof keepOpen !== 'boolean') throw new ArgumentError(`${from}: keepOpen must be a boolean`);
  return keepOpen ? () => {} : () => client.close();
};

/**
 * Wraps a WrpcClient (or anything shaped like one) into a SyncLink. `unit`
 * renames the router unit when the host mounted it under something other
 * than `syncom`. `keepOpen` leaves the client open as the link closes — one
 * the application calls its server through as well: the engine says goodbye to
 * the host instead (`syncom/bye`), so that the connection is free for the next
 * node.
 */
const createWrpcLink = (client, { unit = UNIT, keepOpen = false } = {}) => {
  if (!isWrpcClient(client)) throw new ArgumentError('createWrpcLink: expected a WrpcClient (call/use/on/off/close)');
  const close = closing(client, keepOpen, 'createWrpcLink');
  client.use({ [unit]: SYNC_INTROSPECTION[UNIT] });
  const target = (method) => `${unit}/${nameOf(method)}`;
  // The unit's own emitter for an event of the host's, the client for its own.
  const emitterOf = (event) => (event.startsWith(EVENT) ? (client.api?.[unit] ?? null) : null);
  // By the listener of the engine's, the one that hears `rooms-left` for it (a unit of another name).
  const translating = new Map();

  const link = {
    // `options` is wrpc's own, a call's `timeout` among them: what an upload's call lifts the client's deadline by.
    call: (method, args, options) => {
      const isOwn = ASKED_AGAIN.has(nameOf(method));
      return client.call(target(method), args, isOwn ? { ...options, ...NOT_RETRIED } : options);
    },

    subscribe(method, args, { lastEventId, onData, onError, onEnd } = {}) {
      const name = target(method).slice(unit.length + 1);
      const procedure = client.api?.[unit]?.[name];
      if (!procedure || typeof procedure.subscribe !== 'function') {
        throw new ArgumentError(`createWrpcLink: ${unit}/${name} is not a subscription on this client`);
      }
      const handle = procedure.subscribe(args, {
        lastEventId,
        // wrpc updates the handle's lastEventId from the packet BEFORE it
        // delivers the value, so the id read here labels this very value.
        onData: (value) => onData?.(value, handle.lastEventId),
        onError,
        onEnd,
      });
      return handle;
    },

    // A WrpcReadable is async-iterable; the engine reads the NDJSON page, or a blob's bytes, from it.
    stream: (id) => client.getStream(id),
    // A WrpcWritable: the engine pumps a blob's bytes into it in pieces (write / 'drain' / end), bytes as bytes.
    createStream: (name, size) => client.createStream(name, size),

    // A fire-and-forget event to the host: presence.
    send: (event, data) => client.sendEvent(target(event), data),
    on: (event, listener) => {
      const emitter = emitterOf(event);
      if (typeof emitter?.on === 'function') return void emitter.on(nameOf(event), listener);
      if (event !== 'rooms-left' || unit === UNIT) return void client.on(event, listener);
      const heard = (left) => listener(roomsOf(left, unit));
      translating.set(listener, heard);
      client.on(event, heard);
    },
    off: (event, listener) => {
      const emitter = emitterOf(event);
      if (typeof emitter?.off === 'function') return void emitter.off(nameOf(event), listener);
      const heard = event === 'rooms-left' ? translating.get(listener) : undefined;
      if (heard === undefined) return void client.off(event, listener);
      translating.delete(listener);
      client.off(event, heard);
    },
    keepOpen,
    close,
    // The wrapped client, for callers that need to reach past the contract.
    client,
  };
  return link;
};

// A call wrpc never sent: its transport refused the packet at once — `ClosedError`, the cause of the 503 the client
// answers with (wrpc 3.1: "A dead transport throws synchronously"). A call cut by a connection that closed UNDER it
// is a 503 with no such cause, and may have reached the other side.
const isUnsent = (error) => error?.code === 503 && error.cause?.name === 'ClosedError';

// The transport's own error, told as unsent: the word a shared database's follower reads (`sent: false`).
const unsent = (error) => {
  try {
    error.sent = false;
  } catch {
    // An error that takes no property says nothing more: read as "may have been sent".
  }
  return error;
};

/**
 * The channel a follower of `@alexify/syncom/shared` carries its writes over: a WrpcClient (or anything with its
 * `call` and `close`) to the leader's server, where `defineRouter({ [unit]: shared.serve() })` mounts the writers —
 * over a worker port (`WrpcClient.connect(url, { transport: ClientEventTransport, worker: port })`, the leader's
 * `rpc.attachPort(port)`), a WebSocket, anything wrpc dials. `unit` is the router unit's name (`syncom-db`).
 * `keepOpen` leaves the client open as the channel closes, which a follower does after every call that failed: a client
 * that carries the application's own calls was gone for good with the first write past its timeout.
 */
const createSharedChannel = (client, { unit = 'syncom-db', keepOpen = false } = {}) => {
  if (!client || typeof client.call !== 'function' || typeof client.close !== 'function') {
    throw new ArgumentError('createSharedChannel: expected a WrpcClient (call/close)');
  }
  if (typeof unit !== 'string' || unit.length === 0) {
    throw new ArgumentError('createSharedChannel: unit must be a name');
  }
  const close = closing(client, keepOpen, 'createSharedChannel');
  return {
    // A call that never left is told so (`sent: false`): the follower took every rejection for a call that may have
    // reached the leader, and a write made after the leader's socket had closed — which went nowhere — ended as
    // ALX_ERR_LEADER_LOST with `maybeApplied`. And it is the follower's to try again, by the call's id and flagged a
    // retry: asked again by the client, word for word, a new leader took a write its predecessor had landed for a new one.
    call: async (method, args) => {
      try {
        return await client.call(`${unit}/${method}`, args, NOT_RETRIED);
      } catch (error) {
        throw isUnsent(error) ? unsent(error) : error;
      }
    },
    close,
    client,
  };
};

module.exports = { isSyncLink, SYNC_INTROSPECTION, createWrpcLink, createSharedChannel };
