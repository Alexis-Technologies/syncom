'use strict';

// An in-process SyncLink over a host's `unit()` — what the engine's tests, and an application's, run on instead of a
// socket. It mimics what wrpc does at the boundary: arguments and results cross as JSON (no shared references, the
// tracked symbol stripped), `changes` is driven as an async generator with `{ lastEventId, signal }`, a dropped
// connection aborts the generator, and a reconnect re-opens every subscription from the last event id it delivered —
// exactly wrpc's restore — before announcing `reconnect`. Its options are the hazards a transport has: `latency` (ms
// on every call and event), `drop(page)` (a page lost, and the link down with it: a socket never loses one message
// and carries on), `duplicate(page)` (a page delivered twice), `maxMessage` (a call or a chunk past it takes the link
// down, as a socket closed for a message too big); its hooks `disconnect()` and `reconnect()`. With `streams` it is
// a binary transport too — wrpc's streams in process (`pipe`): the host's client and the link each announce one
// (`createStream`) the other end reads (`getStream`, `stream`), so a snapshot page and a blob cross as bytes.

const { Emitter } = require('../utils.js');

const TRACKED = Symbol.for('wrpc.tracked');
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let nextClientId = 1;

// What a writable holds unread before `write` answers false, in chunks: small, so every write of a few chunks waits
// for a `drain` at least once.
const HIGH = 4;
// The watches one connection holds at most: wrpc's `maxSubscriptions`.
const MAX_WATCHES = 256;
// What wrpc's `writeAll` writes at a time.
const CHUNK = 64 * 1024;
const closedError = () => Object.assign(new Error('Connection closed'), { code: 503 });

// What a server says of an error whose words are its own: the status line.
const STATUS = { 500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway', 503: 'Service Unavailable' };
// A handler's error as the caller reads it off wrpc's wire: a numeric `code` of 400 to 599, 500 for any other; the
// message and `details` of a 4xx, or of a 5xx that says `expose`; and no other field of it. A test that read more
// here held for no transport there is.
const wireError = (error) => {
  const code = Number.isInteger(error?.code) && error.code >= 400 && error.code <= 599 ? error.code : 500;
  const isSaid = error !== null && error !== undefined && (code < 500 || error.expose === true);
  const wire = new Error(isSaid ? error.message : (STATUS[code] ?? 'Unknown error'));
  wire.code = code;
  if (isSaid && error.details !== undefined) wire.details = clone(error.details);
  return wire;
};

// wrpc's pair of one binary stream, in process: what `write` takes — a copy — the readable's iteration hands on. A
// writable is an emitter (`drain`, `close`) with `closed`, `error`, `write`, `writeAll`, `end()` and `terminate()`;
// a readable is async-iterable with `size` and `terminate()`, which stops its writer as wrpc does: `closed`, `close`
// announced, `error` with code 499, `write` false. A stream FAILS as wrpc fails one — what was queued is let go of,
// the reader's iteration throws the error with its code, the writer stops with it as its `error`: past the `size`
// it was announced with, or ended short of it (400); let go of by its sender (`terminate()`: 499); its connection
// gone before its end (503); and whatever `fault({ id, received, size })` answers a code for, once that many bytes
// were sent (the link's `failStream`: 408 for a reader that stalled, 413 for a sender too far ahead of it).
// `tooBig(length)` is the link's `maxMessage`: true once it took the link down.
// What the two ends of a pipe share.
const wakeUp = (state) => {
  const resolve = state.wake;
  state.wake = null;
  resolve?.();
};
const drained = (state, writable) => {
  state.isFull = false;
  void writable.emit('drain');
};
// The writer stops: nothing more is taken, and one waiting for `drain` is let go.
const shut = (state, writable) => {
  if (writable.closed) return;
  writable.closed = true;
  drained(state, writable);
  void writable.emit('close');
};
const fail = (state, writable, message, code) => {
  if (state.failed !== null || state.isCut) return;
  state.failed = Object.assign(new Error(message), { code });
  state.queue.length = 0;
  wakeUp(state);
  if (!writable.closed) writable.error = state.failed;
  shut(state, writable);
};

const writableOf = (id, size, tooBig, fault, state) => {
  const writable = Object.assign(new Emitter(), {
    id,
    closed: false,
    error: null,
    write(chunk) {
      if (writable.closed || state.isEnded || tooBig(chunk.length)) return false;
      state.received += chunk.length;
      if (size !== undefined && state.received > size) {
        fail(state, writable, `Stream ${id} exceeds its announced size of ${size} bytes`, 400);
        return false;
      }
      const code = fault?.({ id, received: state.received, size });
      if (typeof code === 'number') {
        fail(state, writable, `Stream ${id} was failed by its transport`, code);
        return false;
      }
      state.queue.push(new Uint8Array(chunk));
      wakeUp(state);
      state.isFull = state.queue.length >= HIGH;
      return !state.isFull;
    },
    // wrpc's: every byte in pieces, each when the writable takes it; false once it closed or was ended under it.
    async writeAll(bytes, piece = CHUNK) {
      for (let at = 0; at < bytes.length; at += piece) {
        if (writable.write(bytes.subarray(at, at + piece))) continue;
        if (writable.closed || state.isEnded) return false;
        await new Promise((resolve) => writable.once('drain', resolve));
        if (writable.closed) return false;
      }
      return true;
    },
    end() {
      if (writable.closed || state.isEnded) return;
      if (size !== undefined && state.received !== size) {
        return void fail(state, writable, `Stream ${id} ended at ${state.received} of ${size} bytes`, 400);
      }
      state.isEnded = true;
      wakeUp(state);
    },
    // The sender's own end before the end: its reader is told, as wrpc tells it.
    terminate() {
      if (writable.closed || state.isEnded) return;
      fail(state, writable, `Stream ${id} was terminated by its sender`, 499);
    },
    // The connection went: a stream that had not ended fails, and a writer waiting for `drain` is let go.
    close() {
      if (state.isEnded) shut(state, writable);
      else fail(state, writable, 'Connection closed', 503);
    },
    // Its reader let go (wrpc's cancel): the writer stops as for a lost connection, `error` saying why — unless it
    // had sent everything already.
    cancel() {
      if (writable.closed || state.isEnded) return;
      writable.error = Object.assign(new Error(`Stream ${id} is no longer read`), { code: 499 });
      shut(state, writable);
    },
  });
  return writable;
};

const readableOf = (id, size, state, writable) => ({
  id,
  size,
  terminate() {
    state.isCut = true;
    state.queue.length = 0;
    wakeUp(state);
    writable.cancel();
  },
  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (state.isCut) return;
      if (state.failed !== null) throw state.failed;
      if (state.queue.length > 0) {
        const chunk = state.queue.shift();
        if (state.isFull && state.queue.length < HIGH) drained(state, writable);
        yield chunk;
      } else if (state.isEnded) return;
      else await new Promise((resolve) => void (state.wake = resolve));
    }
  },
});

const pipe = (id, size, tooBig, fault) => {
  const state = { queue: [], wake: null, isEnded: false, isCut: false, isFull: false, received: 0, failed: null };
  const writable = writableOf(id, size, tooBig, fault, state);
  return { writable, readable: readableOf(id, size, state, writable) };
};

class MemoryLink extends Emitter {
  #unit;
  #subscriptions = new Set();
  #isDown = false;
  #options;
  // The streams announced and not read yet, by id: the link's (read by the host) and the host's (read by the link).
  #up = new Map();
  #streams = new Map();
  #pipes = new Set();
  #nextStream = 1;
  // Whose connection it is: what `context.principal` is, or null for nobody's. What follows it — the watches held, the
  // rooms joined through a call's context — ends with it (`identify`).
  #principal = null;
  #watches = new Set();
  #followed = new Set();
  /** The methods called, in order. */
  calls = [];
  /** The events sent, in order. */
  sent = [];

  constructor(unit, options = {}) {
    super();
    this.#unit = unit;
    this.#options = options;
    // What wrpc's `context.client` looks like from a handler's point of view: an emitter too, whose `close` the
    // host hears when the socket goes (a session let go of with its connection).
    this.client = Object.assign(new Emitter(), {
      id: `c${nextClientId++}`,
      data: {},
      binary: false,
      rooms: new Set(),
      join: (room) => {
        this.#followed.delete(room);
        return this.#enter(room);
      },
      leave: (room) => {
        this.#followed.delete(room);
        return this.client.rooms.delete(room);
      },
    });
    // The host's server (mesh.js): rooms and `sendTo` over the links of one host, so a handler's relay reaches the
    // other links.
    this.context = { client: this.client, server: options.server ?? null };
    this.#principal = options.principal ?? null;
    options.server?.links.add(this);
    if (options.streams !== true) return;
    // A binary transport: what wrpc's `client.createStream`/`getStream` are on either end.
    this.client.binary = true;
    this.client.createStream = (_name, size) => this.#announce(this.#streams, size);
    this.client.getStream = (id) => this.#take(this.#up, id);
    this.stream = (id) => this.#take(this.#streams, id);
    this.createStream = (_name, size) => this.#announce(this.#up, size);
  }

  #enter(room) {
    const isNew = !this.client.rooms.has(room);
    this.client.rooms.add(room);
    return isNew;
  }

  // What a handler is called with, as wrpc makes one a call: who the call runs as, and what is kept for as long as
  // that lasts — `watch(onAdmitted)` and `join(room)`; for good where it is nobody's.
  #contextOf(method) {
    const watch = (onAdmitted = null) => {
      if (this.#watches.size >= MAX_WATCHES) {
        throw Object.assign(new Error('Too many watches'), { code: 429, expose: true });
      }
      const controller = new AbortController();
      const held = { controller, onAdmitted };
      this.#watches.add(held);
      return { signal: controller.signal, release: () => void this.#watches.delete(held) };
    };
    const join = (room) => {
      if (this.#principal !== null && !this.client.rooms.has(room)) this.#followed.add(room);
      return this.#enter(room);
    };
    return { ...this.context, method, principal: this.#principal, watch, join };
  }

  /**
   * Whose connection it is from here on, as a server that authenticates tells it: `principal` (`{ id }`), or null once
   * nobody's. The same `id` is the same user, its rights looked at anew (`watch`'s listener hears it); another, or
   * null, ends what was given to the one before — its watches, its rooms (`rooms-left`), its feeds — with 401 and
   * `reason` (`'revoked'`, `'expired'`).
   */
  identify(principal, { reason = 'revoked' } = {}) {
    const before = this.#principal;
    this.#principal = principal;
    if (before === null || before.id === principal?.id) {
      for (const held of this.#watches) held.onAdmitted?.(principal);
      return;
    }
    const over = Object.assign(new Error('Unauthorized'), { code: 401, details: { reason }, expose: true });
    const rooms = [...this.#followed];
    this.#followed.clear();
    for (const room of rooms) this.client.rooms.delete(room);
    const watches = [...this.#watches];
    this.#watches.clear();
    for (const held of watches) held.controller.abort(over);
    if (rooms.length > 0) this.deliver('rooms-left', { rooms, code: 401, reason });
    const records = [...this.#subscriptions];
    this.#subscriptions.clear();
    for (const record of records) {
      record.controller?.abort(over);
      record.handlers.onError?.(wireError(over));
    }
  }

  // A stream announced on one end, with the size it will be where one is said: its writable handed back, its
  // readable kept for the other end by id.
  #announce(readers, size) {
    if (this.#isDown) throw closedError();
    const id = `s${this.#nextStream++}`;
    const { writable, readable } = pipe(id, size, (length) => this.#tooBig(length), this.#options.failStream);
    this.#pipes.add(writable);
    readers.set(writable.id, readable);
    return writable;
  }

  #take(readers, id) {
    const readable = readers.get(id);
    if (readable === undefined) throw new Error(`Stream ${id} is not initialized`);
    readers.delete(id);
    return readable;
  }

  // `maxMessage`: what a socket does with a message past its limit — it closes.
  #tooBig(length) {
    const { maxMessage } = this.#options;
    if (maxMessage === undefined || length <= maxMessage) return false;
    this.disconnect();
    return true;
  }

  // The streams go with the socket: every writer told (`close`), every reader's iteration ended.
  #cut() {
    const gone = new Error('Client disconnected');
    for (const held of this.#watches) held.controller.abort(gone);
    this.#watches.clear();
    for (const writable of this.#pipes) writable.close();
    this.#pipes.clear();
    this.#up.clear();
    this.#streams.clear();
  }

  /** Whether the socket is down. */
  get down() {
    return this.#isDown;
  }

  /** A fire-and-forget event to the host: the unit's `on` handler, as wrpc would call it. */
  send(event, data) {
    if (this.#isDown) throw closedError();
    const name = event.split('/')[1];
    const handler = this.#unit.on?.[name]?.handler;
    if (!handler) throw Object.assign(new Error(`Unknown event ${event}`), { code: 404 });
    this.sent.push(event);
    const delay = this.#options.latency ? sleep(this.#options.latency) : null;
    Promise.resolve(delay)
      .then(() => handler(this.#contextOf(event), clone(data)))
      .catch(() => {});
  }

  /** The host's event to this client — what wrpc's `client.api.syncom.on` hears. */
  deliver(event, data) {
    if (this.#isDown) return;
    void this.emit(event, clone(data));
  }

  async call(method, args) {
    if (this.#isDown) throw closedError();
    const name = method.split('/')[1];
    const procedure = this.#unit[name];
    if (!procedure) throw Object.assign(new Error(`Unknown method ${method}`), { code: 404 });
    this.calls.push(method);
    const { maxMessage } = this.#options;
    if (maxMessage !== undefined && this.#tooBig(JSON.stringify(args ?? null).length)) throw closedError();
    if (this.#options.latency) await sleep(this.#options.latency);
    let answer = undefined;
    try {
      answer = clone(await procedure.handler(this.#contextOf(method), clone(args)));
    } catch (error) {
      // The socket went while the host worked: its refusal has nowhere to go, as its answer has not.
      throw this.#isDown ? closedError() : wireError(error);
    }
    if (this.#isDown) throw closedError();
    return answer;
  }

  subscribe(method, args, handlers) {
    const record = { method, args: clone(args), handlers, lastEventId: handlers.lastEventId, controller: null };
    this.#subscriptions.add(record);
    // Over a connection that is down nothing goes out: opened as it comes back, and never where it was closed.
    if (!this.#isDown) this.#open(record);
    return {
      get lastEventId() {
        return record.lastEventId;
      },
      unsubscribe: () => {
        this.#subscriptions.delete(record);
        record.controller?.abort();
      },
    };
  }

  #open(record) {
    const controller = new AbortController();
    record.controller = controller;
    const name = record.method.split('/')[1];
    const procedure = this.#unit[name];
    const { onData, onError, onEnd } = record.handlers;
    const run = async () => {
      const iterator = procedure.handler(this.#contextOf(record.method), clone(record.args), {
        lastEventId: record.lastEventId,
        signal: controller.signal,
      });
      for await (const value of iterator) {
        if (controller.signal.aborted) break;
        const isTracked = value && typeof value === 'object' && value[TRACKED] === true;
        const eventId = isTracked ? value.id : undefined;
        const data = clone(isTracked ? value.data : value);
        // A page lost: the socket died with it — nothing after it arrives until `reconnect()`, which resumes from the
        // last page delivered, as wrpc's restore does.
        if (this.#options.drop?.(data)) return void this.disconnect();
        await onData?.(data, eventId);
        if (eventId !== undefined) record.lastEventId = eventId;
        // A page delivered twice, as a flaky transport might: the engine must take the second as the duplicate it is.
        if (this.#options.duplicate?.(data)) await onData?.(clone(data), eventId);
      }
      if (!controller.signal.aborted) {
        this.#subscriptions.delete(record);
        onEnd?.();
      }
    };
    run().catch((error) => {
      if (controller.signal.aborted) return;
      this.#subscriptions.delete(record);
      onError?.(wireError(error));
    });
  }

  // The hazards.

  /** The socket died: live feeds stop, calls fail, `close` is announced — the host's client hears it too. */
  disconnect() {
    this.#isDown = true;
    this.#cut();
    for (const record of this.#subscriptions) record.controller?.abort();
    void this.client.emit('close');
    void this.emit('close');
  }

  /**
   * wrpc's reconnect: a NEW server-side client (its `data` bag is empty, so the host has to be greeted again), every
   * subscription re-opened from the last event id it delivered, then `reconnect` announced.
   */
  async reconnect({ freshClient = true } = {}) {
    this.#isDown = false;
    if (freshClient) {
      this.client.data = {};
      this.client.rooms.clear();
      this.#followed.clear();
    }
    const records = [];
    for (const record of this.#subscriptions) records.push(record);
    for (let i = 0; i < records.length; i++) this.#open(records[i]);
    await this.emit('open');
    await this.emit('reconnect');
  }

  close() {
    this.#isDown = true;
    this.#cut();
    for (const record of this.#subscriptions) record.controller?.abort();
    this.#subscriptions.clear();
    void this.client.emit('close');
  }
}

module.exports = { MemoryLink };
