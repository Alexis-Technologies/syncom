'use strict';

const { ArgumentError } = require('./argument-errors.js');

// The event emitter every syncom object extends. Requires argument-errors.js
// only: this file is reached from the browser bundle and is shared by both
// halves as it is.
//
// `emit` takes `...args` rather than metautil's single `value`: Record and
// Storage both emit `('update', data, delta)`, and index.d.ts types the
// listener as `(data, delta) => void`. A single-value emit silently drops the
// delta, which is exactly the contract consumers read from the types.
// The listener cap is a leak detector, not a quota: a hundred `change`
// listeners on one storage is a bug worth a throw, ten was a bug worth
// avoiding in tests. `createDatabase({ maxListeners })` tunes the storage's.
const DEFAULT_MAX_LISTENERS = 100;

// A listener of syncom's own on an emitter it hands out — the replication relay on `change`, the observers and
// text handles on `transaction`, a connector, a pipeline, undo, cleanup: `emitter[LISTEN](name, listener)`. The
// application's bare `off(name)` or `clear()` ("take my listeners off") once took these too, and replication
// stopped in silence; it leaves them now, and they count against no cap. `off(name, listener)` takes one off.
const LISTEN = Symbol.for('syncom.listen');

// A listener's call as a promise: a throw becomes a rejection.
const invoke = async (fn, args) => fn(...args);

const isThenable = (value) => value !== null && typeof value === 'object' && typeof value.then === 'function';

// The listeners of an event are a list never changed in place — `on` and
// `off` make a new one — so an emit walks the list it found without a copy,
// and a listener added or taken off meanwhile counts from the next emit.

class Emitter {
  #events = new Map();
  #maxListeners = DEFAULT_MAX_LISTENERS;

  constructor(options = {}) {
    this.#maxListeners = options.maxListeners ?? DEFAULT_MAX_LISTENERS;
  }

  emit(eventName, ...args) {
    const event = this.#events.get(eventName);
    if (!event) {
      if (eventName !== 'error') return Promise.resolve();
      // An unheard error is thrown as itself, as node:events does; anything else that is no Error, wrapped.
      const error = args[0];
      throw error instanceof Error ? error : new ArgumentError('Unhandled error event', { cause: error });
    }
    const listeners = event.on;
    const promises = [];
    for (let i = 0; i < listeners.length; i++) promises.push(invoke(listeners[i], args));
    if (event.once.size > 0) this.#dropOnce(eventName, event, listeners);
    return Promise.all(promises).then(() => undefined);
  }

  /**
   * The contained emit (src/hooks.js `notify`): every listener called at
   * once, in order, with `args`; a throw, or the rejection of a promise one
   * returns, goes to `onError(error)` — one call per listener that failed —
   * and nothing is returned or awaited. No promise is made unless a listener
   * makes one, which is what keeps an event off a write's path.
   */
  dispatch(eventName, args, onError) {
    const event = this.#events.get(eventName);
    if (event === undefined) return;
    const listeners = event.on;
    for (let i = 0; i < listeners.length; i++) {
      try {
        const result = listeners[i](...args);
        if (isThenable(result)) result.then(undefined, onError);
      } catch (error) {
        onError(error);
      }
    }
    if (event.once.size > 0) this.#dropOnce(eventName, event, listeners);
  }

  // The `once` listeners the emit CALLED leave; one added during it (by a
  // listener: `toPromise` inside a `change` listener) was not called and
  // stays for the next emit.
  #dropOnce(eventName, event, called) {
    const remaining = [];
    for (let i = 0; i < event.on.length; i++) {
      const listener = event.on[i];
      if (event.once.has(listener) && called.includes(listener)) {
        event.once.delete(listener);
        continue;
      }
      remaining.push(listener);
    }
    if (remaining.length === 0) this.#events.delete(eventName);
    else event.on = remaining;
  }

  // Checked before the listener is kept: one the cap refuses is not left
  // registered behind the throw.
  #addListener(eventName, listener, once, isInternal) {
    if (typeof listener !== 'function') throw new ArgumentError('on() takes an event name and a function');
    let event = this.#events.get(eventName);
    if (event && event.on.includes(listener)) throw new ArgumentError('Duplicate listeners detected');
    const mine = event ? event.on.length - event.internal.size : 0;
    if (!isInternal && mine + 1 > this.#maxListeners) {
      throw new ArgumentError(
        `MaxListenersExceededWarning: Possible memory leak. Current maxListeners is ${this.#maxListeners}.`,
      );
    }
    if (!event) {
      event = { on: [listener], once: new Set(), internal: new Set() };
      this.#events.set(eventName, event);
    } else {
      const on = event.on.slice();
      on.push(listener);
      event.on = on;
    }
    if (once) event.once.add(listener);
    if (isInternal) event.internal.add(listener);
  }

  on(eventName, listener) {
    this.#addListener(eventName, listener, false, false);
  }

  once(eventName, listener) {
    this.#addListener(eventName, listener, true, false);
  }

  [LISTEN](eventName, listener) {
    this.#addListener(eventName, listener, false, true);
  }

  // Without a listener: every listener of the application's on the event, syncom's own left (LISTEN). An event left
  // with none is no event (`eventNames()`, and an unheard `error` throws again).
  off(eventName, listener) {
    const event = this.#events.get(eventName);
    if (!event) return;
    const on = [];
    for (let i = 0; i < event.on.length; i++) {
      const held = event.on[i];
      const isTaken = listener ? held === listener : !event.internal.has(held);
      if (isTaken) {
        event.once.delete(held);
        event.internal.delete(held);
      } else on.push(held);
    }
    if (on.length === 0) this.#events.delete(eventName);
    else event.on = on;
  }

  // The next `eventName` as a promise: rejected with `signal.reason` where the signal aborts first, the listener
  // taken off either way.
  toPromise(eventName, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const { promise, resolve, reject } = Promise.withResolvers();
    const onAbort = () => {
      this.off(eventName, heard);
      reject(signal.reason);
    };
    const heard = (value) => {
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    this.once(eventName, heard);
    signal?.addEventListener('abort', onAbort, { once: true });
    return promise;
  }

  // The application's listeners of one event or of every one; syncom's own stay (LISTEN).
  clear(eventName) {
    if (eventName) return void this.off(eventName);
    // A Map walked while it loses entries: each key is visited once, the deleted ones not again.
    for (const name of this.#events.keys()) this.off(name);
  }

  listeners(eventName) {
    if (!eventName) throw new ArgumentError('listeners() takes an event name');
    const event = this.#events.get(eventName);
    // A copy: the list handed out is the one an emit walks without copying.
    return event ? event.on.slice() : [];
  }

  listenerCount(eventName) {
    if (!eventName) throw new ArgumentError('listenerCount() takes an event name');
    const event = this.#events.get(eventName);
    return event ? event.on.length : 0;
  }

  eventNames() {
    return [...this.#events.keys()];
  }
}

module.exports = { Emitter, DEFAULT_MAX_LISTENERS, LISTEN };
