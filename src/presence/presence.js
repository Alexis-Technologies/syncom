'use strict';

// Presence — the `@alexify/syncom/presence` subpath: who is here, what they
// are doing, where their cursor is. Ephemeral state per node, never logged,
// never replicated as ops: `createPresence(storage, { scope, timeout })` is
// an emitter that holds this node's state (`set`, `delete`) and the states
// it heard of (`states`, `get`, `nodes`), hands out what a transport
// carries (`update` events, `encode()`) and takes what one brings
// (`apply()`). A state is a JSON object (at most MAX_STATE_BYTES as JSON,
// MAX_KEYS keys, MAX_DEPTH deep); per node the newest wins by its own
// clock, and a state not renewed within `timeout` is gone — this node's is
// renewed on its own, a third of the timeout at a time. A node with the
// signing plugin signs each state it sends (`[1, node, clock, ts, state]`
// in canonical JSON, Ed25519) and checks the ones it takes: a signature
// that does not verify is forged, and under `sync.signatures: 'require'`
// an unsigned state is refused. The sync plugin carries updates to and
// from a host (`storage.sync.presence(instance)`); any transport of the
// application's own can carry `encode()` and feed `apply()` instead. No
// requires beyond the emitter, the shapes, the symbols and the errors.

const { Emitter } = require('../emitter.js');
const { isPlainObject, isStreamName, isKeyId, canonical } = require('../shape.js');
const { SIGNER } = require('../symbols.js');
const { ArgumentError, DataError } = require('../argument-errors.js');
const { GLOBAL_SCOPE } = require('../scope.js');

const FORMAT = 1;
const MAX_STATE_BYTES = 16 * 1024;
const MAX_KEYS = 64;
const MAX_DEPTH = 8;
const MAX_STATES = 1024;
const DEFAULT_TIMEOUT = 30_000;
// How far ahead of this node's clock a state's stamp may be: past it, the
// state would outlive its timeout — pinned in every room it reached.
const MAX_AHEAD = 60_000;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;

// Whether `value` nests within MAX_DEPTH, walked with a stack of its own —
// a state nested thousands deep would overflow a recursive walk — and no
// further than a state within MAX_STATE_BYTES could hold (every value is two
// bytes of JSON at least).
const shallow = (value) => {
  const stack = [value, 1];
  let seen = 0;
  while (stack.length > 0) {
    const depth = stack.pop();
    const item = stack.pop();
    if (item === null || typeof item !== 'object') continue;
    if (depth > MAX_DEPTH || ++seen > MAX_STATE_BYTES / 2) return false;
    const keys = Object.keys(item);
    for (let i = 0; i < keys.length; i++) stack.push(item[keys[i]], depth + 1);
  }
  return true;
};

// A state's JSON when its size, keys and depth are within the bounds, else null.
const boundedJson = (state) => {
  if (!isPlainObject(state) || Object.keys(state).length > MAX_KEYS) return null;
  if (!shallow(state)) return null;
  const text = JSON.stringify(state);
  return typeof text === 'string' && text.length <= MAX_STATE_BYTES ? text : null;
};

// A state's size, keys and depth within the bounds; null is a leave.
const sized = (state) => state === null || boundedJson(state) !== null;

// What a signature covers: the format, the node, its clock and stamp, the
// state in canonical JSON — positional, so key order plays no part.
const message = (node, clock, ts, state) => JSON.stringify([FORMAT, node, clock, ts, canonical(state) ?? null]);

const isUpdate = (update) =>
  isPlainObject(update) &&
  update.p === FORMAT &&
  typeof update.scope === 'string' &&
  Array.isArray(update.s) &&
  update.s.length <= MAX_STATES &&
  (update.gone === undefined || (Array.isArray(update.gone) && update.gone.length <= MAX_STATES));

const isEntry = (entry) =>
  Array.isArray(entry) &&
  (entry.length === 4 || entry.length === 5) &&
  isStreamName(entry[0]) &&
  Number.isSafeInteger(entry[1]) &&
  entry[1] >= 1 &&
  Number.isSafeInteger(entry[2]) &&
  entry[2] > 0 &&
  entry[2] <= Date.now() + MAX_AHEAD &&
  (entry[3] === null || isPlainObject(entry[3])) &&
  (entry.length === 4 || (typeof entry[4] === 'string' && SIGNATURE.test(entry[4])));

const createPresence = (storage, { scope = GLOBAL_SCOPE, timeout = DEFAULT_TIMEOUT } = {}) => {
  if (!storage || typeof storage.nodeId !== 'string') throw new ArgumentError('createPresence() takes a storage');
  if (typeof scope !== 'string' || !isStreamName(scope)) {
    throw new ArgumentError('createPresence(): scope is a stream name');
  }
  // Its sweep runs every half of it: a timer takes 2^31 − 1 ms at most, past it Node fires after 1 ms.
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2 ** 32 - 2) {
    throw new ArgumentError('createPresence(): timeout is ms > 0, 2^32 − 2 at most');
  }
  return new Presence(storage, { scope, timeout });
};

class Presence extends Emitter {
  #node;
  #scope;
  #timeoutMs;
  #signer;
  #require;
  #logger;
  #clock = 0;
  // Per node: `{ clock, ts, state, sig? }`; this node's among them while it is set.
  #states = new Map();
  #renew = null;
  #sweep = null;
  #isDestroyed = false;
  #destroying = null;

  constructor(storage, { scope, timeout }) {
    super();
    this.#node = storage.nodeId;
    this.#scope = scope;
    this.#timeoutMs = timeout;
    this.#signer = storage[SIGNER] ?? null;
    this.#require = storage.signatures === 'require';
    this.#logger = storage.logger ?? null;
    this.#sweep = setInterval(() => this.#expire(), Math.max(50, Math.floor(timeout / 2)));
    if (typeof this.#sweep.unref === 'function') this.#sweep.unref();
  }

  /** This node's id. */
  get node() {
    return this.#node;
  }

  /** The scope the states are of. */
  get scope() {
    return this.#scope;
  }

  /** How long a state lives without a renewal, in ms. */
  get timeout() {
    return this.#timeoutMs;
  }

  /** This node's state, or null. */
  get local() {
    return this.#states.get(this.#node)?.state ?? null;
  }

  /** The state of `node`, or undefined. */
  get(node) {
    return this.#states.get(node)?.state ?? undefined;
  }

  /** Every state by node, this node's included. */
  states() {
    const out = new Map();
    for (const pair of this.#states) {
      const node = pair[0];
      const held = pair[1];
      if (held.state !== null) out.set(node, held.state);
    }
    return out;
  }

  /** The nodes with a state, this one included. */
  nodes() {
    const out = [];
    for (const pair of this.#states) {
      const node = pair[0];
      const held = pair[1];
      if (held.state !== null) out.push(node);
    }
    return out;
  }

  /**
   * Sets this node's state (a JSON object; `null` leaves): newer than the
   * last by this node's clock, signed when the node can sign, announced as
   * an `update` event for the transport, and renewed on its own until
   * `delete()` or `destroy()`. Resolves to the update sent.
   */
  async set(state) {
    if (this.#isDestroyed) throw new ArgumentError('presence was destroyed');
    const text = state === null ? null : boundedJson(state);
    if (state !== null && text === null) {
      throw new DataError(
        `A presence state is a JSON object of at most ${MAX_KEYS} keys, ${MAX_DEPTH} deep, ${MAX_STATE_BYTES} bytes`,
        { code: 'ALX_ERR_PRESENCE_SIZE' },
      );
    }
    const copy = text === null ? null : JSON.parse(text);
    const update = await this.#announce(copy);
    if (copy === null) this.#stopRenewing();
    else if (this.#renew === null) {
      // A renewal that fails (the signer, say) is said, never a rejection left unheard in a timer: that ended Node.
      const every = Math.max(50, Math.floor(this.#timeoutMs / 3));
      this.#renew = setInterval(() => void this.#renewLocal().catch((error) => this.#renewFailed(error)), every);
      if (typeof this.#renew.unref === 'function') this.#renew.unref();
    }
    return update;
  }

  /** Leaves: this node's state is null for everyone. */
  delete() {
    return this.set(null);
  }

  async #announce(state) {
    const clock = ++this.#clock;
    const ts = Date.now();
    const entry = [this.#node, clock, ts, state];
    if (this.#signer !== null) entry.push(await this.#signer.signMessage(message(this.#node, clock, ts, state)));
    const was = this.#states.get(this.#node)?.state ?? null;
    // A leave stays as a tombstone until it expires: an older state of
    // this node arriving late cannot bring it back.
    this.#states.set(this.#node, { clock, ts, state, sig: entry[4] });
    const update = { p: FORMAT, scope: this.#scope, s: [entry] };
    this.#changed(
      was === null && state !== null ? [this.#node] : [],
      was !== null && state !== null ? [this.#node] : [],
      was !== null && state === null ? [this.#node] : [],
    );
    // Contained like `change`: a listener that throws (a closed socket's send) is logged, never this call's failure
    // — nor, from the renewal's timer, an unhandled rejection.
    this.#notify('update', update);
    return update;
  }

  async #renewLocal() {
    const held = this.#states.get(this.#node);
    if (held === undefined || held.state === null || this.#isDestroyed) return;
    await this.#announce(held.state);
  }

  #stopRenewing() {
    if (this.#renew !== null) clearInterval(this.#renew);
    this.#renew = null;
  }

  #changed(added, updated, removed) {
    if (added.length + updated.length + removed.length === 0) return;
    this.#notify('change', { added, updated, removed });
  }

  #renewFailed(error) {
    this.#logger?.warn?.({ event: 'presence.renew.failed', err: error });
  }

  // A listener that throws is the listener's: logged, never a rejection left unheard.
  #notify(name, event) {
    this.emit(name, event).catch((error) => {
      this.#logger?.warn?.({ event: 'listener.error', name: 'presence', err: error });
    });
  }

  // A state not renewed within the timeout is gone — not this node's,
  // which renews itself.
  #expire() {
    const floor = Date.now() - this.#timeoutMs;
    const removed = [];
    for (const pair of this.#states) {
      const node = pair[0];
      const held = pair[1];
      if (held.ts >= floor || (node === this.#node && held.state !== null)) continue;
      this.#states.delete(node);
      if (held.state !== null) removed.push(node);
    }
    this.#changed([], [], removed);
  }

  /**
   * Every state known here, this node's included, as one update — what a
   * newcomer is handed; `nodes` narrows it.
   */
  encode(nodes = null) {
    const wanted = nodes === null ? null : new Set(nodes);
    const states = [];
    for (const pair of this.#states) {
      const node = pair[0];
      const held = pair[1];
      if (held.state === null || (wanted !== null && !wanted.has(node))) continue;
      const entry = [node, held.clock, held.ts, held.state];
      if (held.sig !== undefined) entry.push(held.sig);
      states.push(entry);
    }
    return { p: FORMAT, scope: this.#scope, s: states };
  }

  /**
   * Takes an update a transport brought: per node the newest by clock
   * wins, a state older than the timeout is stale, one past the bounds is
   * refused, a signature that does not verify is forged, an unsigned one
   * under 'require' refused — this node's own entries, and another scope's
   * update, are ignored. `from`, when given, must be the node of every
   * entry: a peer speaks for itself. `gone` in it, a host's word (never a
   * peer's: `from`), names the nodes that are in its room no more — a scope
   * taken back, an identity over: their states go as with a leave. Resolves
   * to the counts.
   */
  async apply(update, { from = null } = {}) {
    const out = { applied: 0, stale: 0, forged: 0, unsigned: 0, refused: 0 };
    if (this.#isDestroyed || !isUpdate(update) || update.scope !== this.#scope) return out;
    const added = [];
    const updated = [];
    const removed = [];
    const floor = Date.now() - this.#timeoutMs;
    for (const entry of update.s) {
      if (!isEntry(entry) || !sized(entry[3]) || (from !== null && entry[0] !== from)) {
        out.refused++;
        continue;
      }
      const node = entry[0];
      const clock = entry[1];
      const ts = entry[2];
      const state = entry[3];
      const sig = entry[4];
      if (node === this.#node) continue;
      if (sig === undefined) {
        if (this.#require) {
          out.unsigned++;
          continue;
        }
      } else if (
        !isKeyId(node) ||
        this.#signer === null ||
        !(await this.#signer.verifyMessage(message(node, clock, ts, state), sig, node))
      ) {
        out.forged++;
        continue;
      }
      const held = this.#states.get(node);
      if (held !== undefined && (held.clock > clock || (held.clock === clock && held.ts >= ts))) {
        out.stale++;
        continue;
      }
      if (ts < floor) {
        out.stale++;
        continue;
      }
      if (state === null) {
        // A leave: kept as a tombstone until it expires.
        this.#states.set(node, { clock, ts, state: null, sig });
        if (held !== undefined && held.state !== null) removed.push(node);
      } else if (held === undefined && this.#states.size >= MAX_STATES) {
        out.refused++;
        continue;
      } else {
        this.#states.set(node, { clock, ts, state, sig });
        (held === undefined || held.state === null ? added : updated).push(node);
      }
      out.applied++;
    }
    if (from === null && update.gone !== undefined) this.#leave(update.gone, removed);
    this.#changed(added, updated, removed);
    if (out.forged + out.unsigned + out.refused > 0) {
      this.#notify('refused', { from, forged: out.forged, unsigned: out.unsigned, refused: out.refused });
    }
    return out;
  }

  // The states of `nodes` gone, but for this node's own: a tombstone at the clock held, so what is on its way still
  // brings nobody back, and a newer state does.
  #leave(nodes, removed) {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const held = this.#states.get(node);
      if (node === this.#node || held === undefined || held.state === null) continue;
      this.#states.set(node, { clock: held.clock, ts: held.ts, state: null, sig: undefined });
      removed.push(node);
    }
  }

  /** Leaves and stops: the timers cleared, every state forgotten; a last `update` says this node is gone. */
  destroy() {
    // The same destroy when called again: two once both announced the leave.
    this.#destroying ??= this.#destroy();
    return this.#destroying;
  }

  async #destroy() {
    if (this.local !== null) await this.#announce(null);
    this.#isDestroyed = true;
    this.#stopRenewing();
    clearInterval(this.#sweep);
    const removed = this.nodes();
    this.#states.clear();
    this.#changed([], [], removed);
  }
}

/**
 * Presence over `storage`'s identity: `scope` (the global one by default)
 * is the sync scope the states are of — a host relays them to the peers
 * of that scope — and `timeout` (30 000 ms) how long a state lives without
 * a renewal.
 */
module.exports = {
  MAX_STATE_BYTES,
  MAX_KEYS,
  MAX_DEPTH,
  MAX_STATES,
  MAX_AHEAD,
  sized,
  isUpdate,
  isEntry,
  createPresence,
  Presence,
};
