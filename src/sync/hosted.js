'use strict';

// What a host keeps of the nodes that greeted it, over every unit of its manager: their live sessions, the hellos being
// answered, whose each node is and what was taken back from it — and what is done to them from outside a call: scopes
// taken back and given back, rights said to have changed, a node released, what another hub of a shared log says of
// one. The session itself is src/sync/sessions.js. Requires nodes.js, revocations.js, rights.js, scope.js, shape.js,
// hooks.js and errors.js only.

const { NodeBindings } = require('./nodes.js');
const { Revocations } = require('./revocations.js');
const { idOf } = require('./rights.js');
const { GLOBAL_SCOPE } = require('../scope.js');
const { isStreamName } = require('../shape.js');
const { notify } = require('../hooks.js');
const { SyncomError, ArgumentError } = require('../errors.js');

class HostedNodes {
  #storage;
  #otel;
  #manager;
  #shared;
  // The sessions by node, a Set each: what the units greeted.
  sessions = new Map();
  // The hellos being answered, `{ node, principal, isStale, isMoved }`: one whose user's rights changed meanwhile
  // (`isStale`), or what is kept here of its node (`isMoved`), is met anew.
  greetings = new Set();
  // Whose the nodes are, where a host knows its users (src/sync/nodes.js).
  bindings;
  // The scopes taken back from the nodes (src/sync/revocations.js), and over a shared log told to every hub.
  revocations;

  /** `shared()`: the hub of a shared log this host is, or null. */
  constructor({ storage, otel, manager, shared }) {
    this.#storage = storage;
    this.#otel = otel;
    this.#manager = manager;
    this.#shared = shared;
    this.bindings = new NodeBindings(storage, (row) => {
      this.#endOthers(row.node, row.principal);
      shared()?.tellBinding(row);
    });
    this.revocations = new Revocations(storage);
  }

  // Every live session of the node held to what is held back of it, a Set: `isAll` that nothing else is, so that what a
  // session lacks and the Set does not name was given back.
  #holdTo(node, held, isAll) {
    // A copy: a session that ends leaves the set.
    const sessions = [...(this.sessions.get(node) ?? [])];
    for (let i = 0; i < sessions.length; i++) {
      sessions[i].revoke(held);
      if (isAll) sessions[i].unrevoke(held);
    }
  }

  // What the node may have is another thing now — taken back, given back, another user's: a hello of it that is being
  // answered may have read what was before, and has no session to be told by. `but`: the user whose it is, whose own
  // hello bound it.
  #meetAnew(node, but = null) {
    for (const greeting of this.greetings) {
      const isTheirs = but !== null && idOf(greeting.principal) === but;
      if (greeting.node === node && !isTheirs) greeting.isMoved = true;
    }
  }

  // Scopes taken back from a node, or given back to it (`name`), told on this hub: `via` who made it so.
  #tell(name, node, scopes, via) {
    if (name === 'revoke') this.#otel.recordRevoke(via);
    else this.#otel.recordUnrevoke(via);
    this.#storage.logger.info({ event: `sync.${name}`, node, scopes, via });
    const event = { node, scopes: scopes.slice() };
    if (via === 'shared') event.via = via;
    notify(this.#manager, this.#storage.logger, name, event);
  }

  /**
   * What another hub of the shared log keeps of what was taken back from a node (src/sync/hubs/shared.js), its marks
   * (src/sync/revocations.js): folded here, never appended again.
   */
  async adoptRevocation(node, marks) {
    const { held, taken, given } = await this.revocations.adopt(node, marks);
    this.#holdTo(node, held, true);
    if (taken.length > 0 || given.length > 0) this.#meetAnew(node);
    if (taken.length > 0) this.#tell('revoke', node, taken, 'shared');
    if (given.length > 0) this.#tell('unrevoke', node, given, 'shared');
    // No news here, and yet perhaps not on the medium: it failed the time before.
    if (!this.#storage.readOnly) await this.revocations.save(node);
  }

  /**
   * what users may have changed — a role taken, a team left: the unit's `scopes` is asked again now for
   * the sessions `where({ node, principal })` picks (every one without it), and from here on nothing goes by the
   * answer before. What a user may have no more is over at once: its feeds, its rooms, its peer told. On this hub: the
   * servers of an application are told by the transport (wrpc's `recheck`). Answers how many sessions were asked.
   */
  reauthorize(where = null) {
    if (where !== null && typeof where !== 'function') {
      throw new ArgumentError('reauthorize(where): a function ({ node, principal }) => boolean');
    }
    // Every one picked before one is asked: a `where` that throws changed nothing.
    const picked = [];
    const greeted = [];
    for (const greeting of this.greetings) {
      const { node, principal } = greeting;
      if (where === null || where({ node, principal }) === true) greeted.push(greeting);
    }
    for (const held of this.sessions.values()) {
      for (const session of held) {
        const { node, principal } = session.state;
        if (where === null || where({ node, principal }) === true) picked.push(session);
      }
    }
    for (let i = 0; i < greeted.length; i++) greeted[i].isStale = true;
    let asked = 0;
    for (let i = 0; i < picked.length; i++) if (picked[i].touch()) asked++;
    return asked;
  }

  /**
   * a node nobody's again (`unit({ nodes: 'bind' })`): the next user that greets as it has it — a device
   * handed on, a database moved to another account. Resolves to whether it was somebody's.
   */
  async release(node) {
    if (typeof node !== 'string' || node.length === 0) throw new ArgumentError('release(node): node must be a string');
    this.#checkWrites('release the node');
    return this.bindings.release(node);
  }

  // What a hub keeps of a node goes to its medium: one that cannot write says so, not nothing.
  #checkWrites(what) {
    if (!this.#storage.readOnly) return;
    const { path } = this.#storage;
    const message = `Database at ${path} is read-only: ${what} on a hub that writes`;
    throw new SyncomError(message, { code: 'ALX_ERR_READ_ONLY', path, lease: this.#storage.stats().lock !== null });
  }

  /**
   * What this hub keeps of the nodes — what was taken back from them, whose they are — in pages of `size` rows, for a
   * hub that asks (src/sync/hubs/shared.js): `{ tables: { revoked, nodes }, isLast }`, one page at least.
   */
  async *tables(size) {
    let tables = { revoked: [], nodes: [] };
    let count = 0;
    const kept = { revoked: this.revocations, nodes: this.bindings };
    for (const name of Object.keys(kept)) {
      for await (const row of kept[name].rows()) {
        tables[name].push(row);
        if (++count < size) continue;
        yield { tables, isLast: false };
        tables = { revoked: [], nodes: [] };
        count = 0;
      }
    }
    yield { tables, isLast: true };
  }

  /** Whose a node is as another hub of the shared log says it (src/sync/hubs/shared.js): a hub that writes keeps it too. */
  async adoptBinding(row) {
    if (!this.#storage.readOnly) this.#endOthers(row.node, await this.bindings.adopt(row));
  }

  // A node its user's from now on: what another greeted as it before — its user until a release, or one that came
  // second at another hub — is over. Nobody's, whoever has it open goes on until it greets again.
  #endOthers(node, owner) {
    if (owner === null) return;
    this.#meetAnew(node, owner);
    const sessions = [...(this.sessions.get(node) ?? [])];
    for (let i = 0; i < sessions.length; i++) {
      const { principalId } = sessions[i].state;
      if (principalId !== null && principalId !== owner) sessions[i].end('claimed');
    }
  }

  /** The sessions nobody can tell the rights of now: nothing goes by them until somebody can. */
  undecided() {
    let count = 0;
    for (const held of this.sessions.values()) for (const { state } of held) if (state.isUndecided) count++;
    return count;
  }

  /** The peers greeted here with a live session, and how many connections each holds. */
  list() {
    const out = [];
    for (const pair of this.sessions) {
      const node = pair[0];
      const held = pair[1];
      // Whose they are: the ids of the principals behind them, where the transport knows its callers.
      const principals = new Set();
      let undecided = 0;
      for (const { state } of held) {
        if (state.principalId !== null) principals.add(state.principalId);
        if (state.isUndecided) undecided++;
      }
      const session = { node, connections: held.size };
      if (principals.size > 0) session.principals = [...principals];
      // Of these connections, the ones nobody can tell the rights of now.
      if (undecided > 0) session.undecided = undecided;
      out.push(session);
    }
    return out;
  }

  /**
   * takes `scopes` back from the peer `node` on every unit of this manager — its live feeds end,
   * it is told at once (`syncom/revoke`), its grant is narrower from here on and its next hello says so
   * (`revoked`). Of a grant of everything (`'*'`) the rest is left. All of that at the call; it resolves once the
   * scopes are on the medium too, so that a restart grants them no more, and rejects where they are not
   * (`ALX_ERR_UNPERSISTED`): held back for as long as this process lasts, and to be said again.
   */
  async revoke(node, scopes) {
    this.#check('revoke', node, scopes);
    const taken = scopes.slice();
    this.revocations.hold(node, taken);
    this.#holdTo(node, new Set(taken), false);
    this.#meetAnew(node);
    this.#tell('revoke', node, taken, 'local');
    // Over a shared log every hub takes the scopes back: said to them at once, whatever this one's medium does.
    const shared = this.#shared();
    const told = shared?.tellRevocation(node, this.revocations.marksOf(node));
    try {
      const saved = this.revocations.save(node);
      await Promise.all([saved, told]);
      if (await saved) await shared?.tellRevocation(node, this.revocations.marksOf(node));
    } catch (error) {
      this.#storage.logger.warn({ event: 'sync.revoked.failed', node, err: error });
      const message = `What was taken back from ${node} is not on the medium: a restart would grant it again`;
      throw new SyncomError(message, { code: 'ALX_ERR_UNPERSISTED', node, scopes: taken, cause: error });
    }
  }

  /**
   * gives `scopes` back to the node `node` that `revoke()` took, every one it lacks for `['*']`: what its user may have
   * of them it is granted again, at once where it is connected — it is told to greet again, and fetches their records
   * anew. On every hub of a shared log, but for a revocation of another hub this one has not heard of yet: that one
   * stands. Resolves to the scopes the node lacks no more; rejects where that is not on the medium
   * (`ALX_ERR_UNPERSISTED`), and nothing was given back.
   */
  async unrevoke(node, scopes) {
    this.#check('unrevoke', node, scopes);
    let given = null;
    try {
      given = await this.revocations.giveBack(node, scopes.slice());
    } catch (error) {
      this.#storage.logger.warn({ event: 'sync.revoked.failed', node, err: error });
      const message = `Nothing was given back to ${node}: what was taken from it cannot be read or written now`;
      throw new SyncomError(message, { code: 'ALX_ERR_UNPERSISTED', node, scopes: scopes.slice(), cause: error });
    }
    const { back, held, marks } = given;
    this.#holdTo(node, held, true);
    if (back.length > 0) {
      this.#meetAnew(node);
      this.#tell('unrevoke', node, back, 'local');
    }
    // Where nothing was given back too: said again to the hubs that may not have heard.
    if (marks.length > 0) await this.#shared()?.tellGivenBack(node, marks);
    return back;
  }

  #check(name, node, scopes) {
    const call = `${name}(node, scopes)`;
    if (typeof node !== 'string' || node.length === 0) throw new ArgumentError(`${call}: node must be a string`);
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new ArgumentError(`${call}: scopes must be a non-empty array`);
    }
    for (let i = 0; i < scopes.length; i++) {
      if (scopes[i] !== GLOBAL_SCOPE && !isStreamName(scopes[i])) {
        throw new ArgumentError(`${call}: each a scope's name, or '*'`);
      }
    }
    this.#checkWrites(name);
  }
}

module.exports = { HostedNodes };
