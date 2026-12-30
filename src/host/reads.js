'use strict';

// The host's reads — `query` and `count` (`unit({ query })`: a thin client's door through the query plugin, in its
// scopes, never a sealed record) — over the rules of src/host/rules.js and the `[CURSOR]`/`[SOURCE]` seams; what a thin
// client's call carries as its hello is taken as a hello is, for the call alone (`greeted`). An attachment's bytes
// (`blob`) are src/host/blobs.js. Requires rules.js, sessions.js, safe-regex.js, scope.js, shape.js, symbols.js
// and argument-errors.js only.

const { refuseCall, grant } = require('./rules.js');
const { greetedOn, peerOf, checkStanding, checkProven } = require('./sessions.js');
const { safeRegex, boundRegex } = require('../query/safe-regex.js');
const { isInScope } = require('../scope.js');
const { isPlainObject } = require('../shape.js');
const { CURSOR, SOURCE } = require('../symbols.js');
const { ArgumentError, ArgumentRangeError, DataError } = require('../argument-errors.js');

// `unit({ query })`: false (the default: no `query`, no `count` mounted), true, or `{ regex }` — whether a `$regex`
// is taken from the wire: false (the default under true: refused, 400 REGEX), 'safe' (one `safeRegex` passes), or
// true (any; a pattern is a denial of the host's event loop — a trusted mesh's).
const REGEX_MODES = new Set([false, true, 'safe']);

const normalizeQuery = (query) => {
  if (query === undefined || query === false) return false;
  if (query === true) return { regex: false };
  if (!isPlainObject(query)) {
    throw new ArgumentError("unit({ query }): query must be a boolean or { regex: false | true | 'safe' }");
  }
  for (const key of Object.keys(query)) {
    if (key !== 'regex') throw new ArgumentError(`unit({ query }): unknown key '${key}'`);
  }
  const { regex = false } = query;
  if (!REGEX_MODES.has(regex)) throw new ArgumentError("unit({ query }): regex must be false, true or 'safe'");
  return { regex };
};

// Every `$regex` a query carries, down every branch and nest, judged by the unit's `regex` mode: refused where
// off, where unsafe under 'safe'. An iterative walk — a query is a peer's — bounded as the cursor bounds it.
const MAX_QUERY_NODES = 4096;

const regexRefusal = (query, mode) => {
  if (mode === true) return null;
  const stack = [query];
  let seen = 0;
  while (stack.length > 0) {
    const value = stack.pop();
    if (++seen > MAX_QUERY_NODES) return 'a query too large to read';
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (typeof value[i] === 'object' && value[i] !== null) stack.push(value[i]);
      }
      continue;
    }
    if (!isPlainObject(value)) continue;
    for (const key of Object.keys(value)) {
      const inner = value[key];
      if (key === '$regex' || key === '$options') {
        if (mode === false) return 'this host takes no $regex';
        if (key === '$regex' && !safeRegex(inner)) {
          return 'the $regex is not safe to run here (a nested quantifier, a backreference, a lookaround)';
        }
        continue;
      }
      if (typeof inner === 'object' && inner !== null) stack.push(inner);
    }
  }
  return null;
};

// A query whose every `$regex` (a string, with its `$options`) is compiled under the bound of src/query/safe-regex.js:
// matched over a value's first characters alone. A copy, the peer's query left as it is; called once
// `regexRefusal` has bounded its size (a recursion at most MAX_QUERY_NODES deep). A malformed `$options` is left for
// the cursor to refuse.
const boundOf = (source, flags) => {
  try {
    return boundRegex(source, flags);
  } catch (error) {
    throw new ArgumentError(`$regex is invalid — ${error.message}`, { cause: error });
  }
};
const boundRegexes = (value) => {
  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length; i++) out.push(boundRegexes(value[i]));
    return out;
  }
  if (!isPlainObject(value)) return value;
  const options = value.$options;
  const isPattern = typeof value.$regex === 'string' && (options === undefined || typeof options === 'string');
  const out = {};
  for (const key of Object.keys(value)) {
    if (isPattern && key === '$options') continue;
    out[key] = isPattern && key === '$regex' ? boundOf(value.$regex, options ?? '') : boundRegexes(value[key]);
  }
  return out;
};

// `query` and `count` (`unit({ query: true })`): a thin client's read of this host's records through the query
// plugin — `{ entity, query, order, limit, offset }` — the rows narrowed to the peer's scopes (as the host scopes a
// record, the scope function reading the row; one it throws on is left out) and capped by `limits.rowsPerQuery`.
const BAD_QUERY = 'BAD_QUERY';

// What a read that failed is answered with: what the caller asked wrong, in the cursor's words (400); anything else is
// the host's own — a medium down, a bug — and stays in its log: its message named a file of the host's to every client.
const refusalOf = (host, procedure, state, error) => {
  const isAsked = error instanceof ArgumentError || error instanceof ArgumentRangeError || error instanceof DataError;
  if (isAsked) return refuseCall(host, procedure, error.message, 400, BAD_QUERY, state.node);
  host.logger.error({ event: 'sync.read.failed', procedure, node: state.node, err: error });
  return refuseCall(host, procedure, 'This host could not read', 500, 'READ_FAILED', state.node);
};

const cursorOf = (host, args, procedure, state) => {
  if (!host.query) throw refuseCall(host, procedure, 'This host answers no queries', 403, 'QUERY_DISABLED', state.node);
  if (!isPlainObject(args) || typeof args.entity !== 'string') {
    throw refuseCall(host, procedure, `${procedure} needs an entity`, 400, BAD_QUERY, state.node);
  }
  const query = args.query === undefined || args.query === null ? {} : args.query;
  if (!isPlainObject(query)) throw refuseCall(host, procedure, 'query must be an object', 400, BAD_QUERY, state.node);
  // A pattern from the wire runs on this host's event loop: refused unless the unit takes them (REGEX).
  const refused = regexRefusal(query, host.query.regex);
  if (refused !== null) throw refuseCall(host, procedure, refused, 400, 'REGEX', state.node);
  let cursor = null;
  try {
    // A safe pattern is at worst quadratic in what it reads: it reads a value's first characters alone.
    const asked = host.query.regex === 'safe' ? boundRegexes(query) : query;
    // Through the seam as it is: the collection's sealed records are the key holder's and never a peer's.
    cursor = host.storage[CURSOR](args.entity, asked);
    if (Array.isArray(args.order)) {
      for (let i = 0; i < args.order.length; i++) {
        const key = args.order[i];
        if (typeof key === 'string') cursor = cursor.order(key);
        else if (isPlainObject(key) && typeof key.field === 'string') {
          cursor = key.desc === true ? cursor.desc(key.field) : cursor.order(key.field);
        } else throw new ArgumentError('order: a field name or { field, desc }');
      }
    }
  } catch (error) {
    throw refusalOf(host, procedure, state, error);
  }
  return cursor;
};

// `read(state)` for the peer of it: greeted before, or — a thin client over a stateless transport, where one request is
// one client and no hello can come first — greeting with the call itself, `args.hello` the hello's own arguments, taken
// as a hello is (the scopes its user may have, the revocations). Its state is this read's alone and never laid on the
// client: a feed opened on that connection while the read ran took it for its own, and no revoke could reach it.
const greeted = async (host, context, args, procedure, read) => {
  const isGreeted = greetedOn(host, context?.client) !== undefined;
  if (isGreeted || !isPlainObject(args?.hello)) return read(await peerOf(host, context, procedure));
  return host.greet(context, args.hello, (state) => {
    checkProven(host, state, procedure);
    return read(state);
  });
};

// A scoped read walks the cursor — in its order, `batch` rows a page — until the window is full or the read budget
// (`limits.rowsPerQuery`: the rows READ, not answered) is spent: a peer whose rows lie past the first ones reads
// them all the same, and `capped` says when the budget ended the walk before the window was full. A sealed row is
// never a peer's (the seam leaves them out; the catalog's row is asked once more, belt and braces).
const SCOPED_BATCH = 100;

const walkScoped = async (host, cursor, scopes, { limit, offset, budget }) => {
  const { row } = host.storage[SOURCE];
  const rows = [];
  let read = 0;
  let skipped = 0;
  const bounded = budget === Infinity ? cursor : cursor.limit(budget);
  for await (const candidate of bounded.stream({ batch: SCOPED_BATCH })) {
    read++;
    if (row(candidate.sid)?.encrypted === true) continue;
    let scope = undefined;
    try {
      scope = host.scopeOf(candidate.sid, candidate);
    } catch (error) {
      host.logger.warn({ event: 'sync.query.scope', sid: candidate.sid, err: error });
      continue;
    }
    if (!isInScope(scope, scopes)) continue;
    if (skipped < offset) {
      skipped++;
      continue;
    }
    rows.push(candidate);
    if (rows.length >= limit) break;
  }
  return { rows, capped: read >= budget && rows.length < limit };
};

const queryFor = async (host, args, state) => {
  let cursor = cursorOf(host, args, 'query', state);
  const cap = host.limits.rowsPerQuery;
  const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, cap) : cap;
  const offset = Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 0;
  const { standing } = state;
  const scopes = grant(args.scopes, state.scopes);
  let answer = null;
  try {
    // A grant of everything: the window is the cursor's, the cap the rows answered. A scoped peer: the cap bounds
    // what is read, the window what goes out.
    if (scopes !== null) answer = await walkScoped(host, cursor, scopes, { limit, offset, budget: cap });
    else {
      if (limit !== Infinity) cursor = cursor.limit(limit);
      if (offset > 0) cursor = cursor.offset(offset);
      answer = { rows: await cursor.fetch(), capped: false };
    }
  } catch (error) {
    throw refusalOf(host, 'query', state, error);
  }
  checkStanding(host, state, standing, scopes);
  host.otel.recordRead('query', answer.capped ? 'capped' : 'ok', answer.rows.length);
  return answer;
};

const query = (host) => (context, args) =>
  greeted(host, context, args, 'query', (state) => queryFor(host, args, state));

const countFor = async (host, args, state) => {
  const cursor = cursorOf(host, args, 'count', state);
  const { standing } = state;
  const scopes = grant(args.scopes, state.scopes);
  let answer = null;
  try {
    if (scopes === null) answer = { count: await cursor.count(), capped: false };
    else {
      // A scoped count reads the rows (the catalog knows no scopes), as many as the budget allows: `capped` says
      // when it ended the count.
      const budget = host.limits.rowsPerQuery;
      const { rows, capped } = await walkScoped(host, cursor, scopes, { limit: Infinity, offset: 0, budget });
      answer = { count: rows.length, capped };
    }
  } catch (error) {
    throw refusalOf(host, 'count', state, error);
  }
  checkStanding(host, state, standing, scopes);
  host.otel.recordRead('count', answer.capped ? 'capped' : 'ok', answer.count);
  return answer;
};

const count = (host) => (context, args) =>
  greeted(host, context, args, 'count', (state) => countFor(host, args, state));

module.exports = { normalizeQuery, query, count };
