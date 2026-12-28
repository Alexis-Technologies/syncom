'use strict';

// The host's rules, what the procedures of src/sync/hosting.js and src/sync/reads.js stand on: a refusal as it goes on
// the wire (`coded`, `refuse`, `refuseCall`), the refusals told (`announceRefused`, `refuseOps`), the push limits
// (`limit`), the scopes a read may cover (`grant`), what a peer's key is asked to sign (`challengeOf`). The unit's
// options are src/sync/options.js, what a host keeps for a greeted peer src/sync/sessions.js. Requires hooks.js,
// scope.js and grants.js only.

const { notify } = require('../hooks.js');
const { GLOBAL_SCOPE, isInScope } = require('../scope.js');
const { isEverything, isException } = require('../grants.js');

// A refusal as it goes on the wire: the numeric `code`, the message, and
// `details` — all that wrpc hands on of an error, any other field stays here.
// `details.check` is the constant naming which check refused, what the dialer
// tells one 503 from another by; `details.reason` is wrpc's own word, there
// for a right the caller lacks: `'forbidden'` keeps its client from renewing a
// credential that is good.
const coded = (message, code, check) => {
  const error = new Error(message);
  error.code = code;
  error.details = code === 403 ? { reason: 'forbidden', check } : { check };
  error.expose = true;
  return error;
};

// The scopes a read may cover: what hello granted, narrowed to what the
// call asks for. No list asked is the grant (`'*'`: everything); an empty
// list asks for no scope, whatever the grant — the global records alone,
// what a peer whose last scope was revoked still reads (its list is empty,
// never a reason to refuse it). A peer granted `'*'` reads what it names;
// one granted a list, or everything but some, reads the intersection —
// naming `'*'` is naming its grant, naming only scopes none of which is
// granted is 403. What a peer leaves out of what it asks for is not asked.
const grant = (asked, granted) => {
  const isWhole = isEverything(granted);
  const scopes = [];
  let named = 0;
  const count = Array.isArray(asked) ? asked.length : 0;
  for (let i = 0; i < count; i++) {
    const scope = asked[i];
    if (typeof scope !== 'string' || isException(scope)) continue;
    named++;
    if (scope === GLOBAL_SCOPE && !isWhole) return granted;
    if (isInScope(scope, granted)) scopes.push(scope);
  }
  if (named === 0) {
    if (Array.isArray(asked)) return [];
    return isWhole ? null : granted;
  }
  if (scopes.length === 0) throw coded('Scopes not granted', 403, 'SCOPES');
  return scopes;
};

// Per-peer push limits, the one place that knows the ops and the bytes:
// a page over `opsPerPush` or `bytesPerPush` is 413, a peer over
// `opsPerSecond` is 429 — a token bucket in its state, refilled at that
// rate, holding one second's worth. Codes, not a hang-up: the dialer
// reports them, marks the host behind and pushes again from the vector at
// the next sign of life on the link (`#recover` in src/sync/manager.js).
const encoder = new TextEncoder();
const limit = (otel, state, args, limits) => {
  const { opsPerPush, bytesPerPush, opsPerSecond } = limits;
  // A row a packed op: counted before one is unpacked (a push that is no list unpacks to none).
  const count = Array.isArray(args?.ops) ? args.ops.length : 0;
  if (opsPerPush !== undefined && count > opsPerPush) {
    otel.recordLimited('ops');
    throw coded(`Push of ${count} ops exceeds opsPerPush ${opsPerPush}`, 413, 'OPS_PER_PUSH');
  }
  if (bytesPerPush !== undefined) {
    // Too deep to measure (JSON.stringify recurses) is past any bound.
    let bytes = Infinity;
    try {
      bytes = encoder.encode(JSON.stringify(args?.ops ?? null)).length;
    } catch {
      // A value nested past the stack: past bytesPerPush, refused below.
    }
    if (bytes > bytesPerPush) {
      otel.recordLimited('bytes');
      throw coded(`Push of ${bytes} bytes exceeds bytesPerPush ${bytesPerPush}`, 413, 'BYTES_PER_PUSH');
    }
  }
  if (opsPerSecond !== undefined) {
    const at = Date.now();
    const bucket = (state.bucket ??= { tokens: opsPerSecond, at });
    bucket.tokens = Math.min(opsPerSecond, bucket.tokens + ((at - bucket.at) / 1000) * opsPerSecond);
    bucket.at = at;
    if (count > bucket.tokens) {
      otel.recordLimited('rate');
      throw coded(`Rate limited: ${count} ops over opsPerSecond ${opsPerSecond}`, 429, 'OPS_PER_SECOND');
    }
    bucket.tokens -= count;
  }
};

// A refusal before the handler: counted by code and reason; 428 is the normal course
// of a wrpc reconnect (a new server-side client) and only counted.
const refuse = (host, message, code, reason, node = null) => {
  host.otel.recordRefusal(code, reason);
  if (code !== 428) host.logger.warn({ event: 'sync.hello.refused', code, reason, node });
  return coded(message, code, reason);
};

// What a hello hands a peer to sign: 32 random bytes as base64url, bound to both node ids in the message.
const challengeOf = () => {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  let text = '';
  for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

// A call this unit does not serve, or cannot: counted, logged under the procedure's event — with what the call
// named where its procedure says so (`fields`: a blob's digest, the record, the name, the size) — refused by code.
const refuseCall = (host, procedure, message, code, reason, node = null, fields = null) => {
  host.otel.recordRefusal(code, reason);
  host.logger.warn({ event: `sync.${procedure}.refused`, code, reason, node, ...fields });
  return coded(message, code, reason);
};

// Why nothing of this peer's is taken, its ops and its bytes alike, or null: the unit's word, or the peer's own at hello.
const pushesBarred = (host, state) => {
  if (!host.allow.push) return 'This host takes no pushes';
  return state.isPulling ? "This peer said at hello that it only pulls (direction: 'pull')" : null;
};

// Something of a peer this host would not take, told: logged, and announced through the `refused` event with who the
// peer is — its node, and its user where the transport knows one.
const tellRefused = (host, state, reason, count) => {
  const event = { node: state?.node ?? null, reason, count };
  if (state?.principal !== null && state?.principal !== undefined) event.principal = state.principal;
  notify(host.manager, host.logger, 'refused', event);
};

// Ops of a peer this host would not take, logged and announced through the
// `refused` event — where the host ties a refusal to the client that pushed.
const announceRefused = (host, state, reason, count) => {
  host.logger.warn({ event: 'sync.op.refused', node: state.node, reason, count });
  tellRefused(host, state, reason, count);
};

// Refused HERE, before anything sees them: counted too — `reason` is what
// the `syncom.ops.rejected` metric carries. (A signature refusal is counted
// per op in applyRemote already, and only announced here.)
const refuseOps = (host, state, reason, count) => {
  for (let i = 0; i < count; i++) host.otel.recordRejected(reason);
  announceRefused(host, state, reason, count);
};

module.exports = {
  coded,
  grant,
  limit,
  refuse,
  challengeOf,
  refuseCall,
  pushesBarred,
  tellRefused,
  announceRefused,
  refuseOps,
};
