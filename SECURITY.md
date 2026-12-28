# Security Policy

## Reporting a vulnerability

Report suspected vulnerabilities **privately** via
[GitHub Security Advisories](https://github.com/Alexis-Technologies/syncom/security/advisories/new)
or by emailing the author (see `package.json`). Do not open public issues or
pull requests for security reports — a fix should ship before the details do.

What to include: the affected surface (see below), a minimal reproduction, and
the impact as you understand it. Reports are acknowledged within **7 days**; a
confirmed vulnerability gets a fix or a mitigation plan within **30 days**, and
coordinated disclosure (an advisory + a patched release) once the fix is out.
Credit is given unless you ask otherwise.

## Threat model

Three parties, three levels of trust:

- **The local process** owns everything under `<path>`: the records, the log,
  the private key. Nothing protects the storage from the process
  that opened it; the chain (the `chain` plugin) makes tampering *evident*,
  not impossible.
- **An authorized peer** — one that passed the transport's own authentication
  (wrpc's `auth`) and the unit's `access` — may write and read every record
  **in the scopes its hello named and its user may have** (your
  `scopes(principal, hello)`, asked again while it is connected), and nothing
  outside them. With the `signing` plugin every op is signed by its origin's
  Ed25519 key, and a node's id is that key, so an op's header (`actor` among
  it) and content are bound to the key that made them through any relay; a
  node without the plugin signs nothing and checks nothing, and its id is what
  `getSid` mints. Where the transport signs its callers in, a node is its
  first user's (`unit({ nodes: 'bind' })`, until `sync.release(node)`), pushes
  its own ops alone unless the unit names it in `relays`, and an op of its
  that names an `actor` names that user. What is still a claim: all of that
  where nobody signs in; the `actor` of an op a relay handed over; that the
  node greeting is the holder of the key it names (unless the host asks for
  proof with `sync.unit({ prove: true })`, on by default under `signatures:
  'require'`: the hello then carries a challenge the node signs before
  anything is handed to it; without it a node that is not the key's holder
  sees its pushes fail as `forged`); and, under the default `sync.signatures:
  'verify'`, that an unsigned op came from a node that does not sign — only
  `'require'` refuses unsigned ops, and so resists a relay stripping
  signatures: `'require'` with the `signing` plugin on every node is the
  configuration that resists it. It cannot move another node's version vector:
  an `advance`, the word that a state a node joined covers the ops of others,
  is taken only from the host a subscription is read from, and only that
  host's own — or, from a push, of a node the unit names in `relays` whose key
  is proved. It cannot move another node's clock more than `sync.maxSkew`
  ahead, cannot make a dialer step over a page it could not apply (the page is
  retried from the saved cursor, then the peer is `stuck`), cannot grow a
  dialer's memory through the outbox (`sync.maxOutbox`), and cannot reach a
  property name, a file name or a type the engine does not index records by.
  What events, hooks and logs say about a peer is `{ url, node }`, and at a host
  that signs its callers in the `principal` as the transport knows it (the logs:
  its `id` alone) — never the link, the client or a credential. The principal
  crosses no wire to a peer; to the hub that lands a forwarded push go its `id`
  and the fields `unit({ forward })` picks, in the shared log.
- **Access taken back** is over at the call: `sync.revoke()`, a narrower answer
  of `scopes()` at `sync.reauthorize()` or wrpc's `recheck`, a user signed out.
  Every feed and room of the node on that host ends with it, on whatever hello
  it was opened, a hello still being answered among them; a page being read, a
  query and a blob on its way go no further (a URL signed before is good until
  it ends). A revocation outlives a restart once its promise resolved, and
  reaches the other hubs of a shared log as soon as the log takes it: until
  then, and at a hub that has just joined (`sync.shared().asking`), another hub
  may still grant what one took back. A hub whose question nobody answered says
  so (`ALX_ERR_SHARED_LOG_FAILED` `unanswered`), and one whose word the log does
  not take keeps saying it (`word`, `words.revoked`): act on both. `sync.unrevoke()` gives back only what its
  hub has heard was taken: a revocation made meanwhile on another hub stands. A
  revocation is of a node, which is a local database: whoever deletes it has a
  new node, so what a person may have is for `scopes()` to say. What a node was sent before is on that
  node: a client is asked to forget it, and cannot be made to.
- **A host this node reads** — one you dial, or name in `unit({ relays })` — is
  trusted with what its state covers, and so is every node behind it: whoever
  takes its word says it again. A word is checked by the signature of the last
  op of each stream it names. Under `'require'` a stream without one is refused,
  and a host can claim no more ops of another node than that node made. Under
  `'verify'` only a false one is, and with no proof the word is believed: a host
  that lies, or was restored wrong, can have another node's later writes dropped
  as duplicates here and at every node that reads this one. It can withhold
  ops under either. It can also say of any op this node holds that it was
  refused, and hand over the record without it: this node takes the op back and
  says so to whoever reads it, whoever wrote the op and whatever signed it. With
  one center that is what makes its rule hold; a node that reads two hosts takes
  the word of either.
- **The broker of a shared log**, and whoever may append to its topics, is one of
  the hubs as far as they can tell: an entry there takes scopes back, says whose
  a node is, and carries ops as a push does. Give its credentials to the hubs
  alone. It holds the ops, records and user ids that go through it in the clear.
- **Anyone else** — a peer that fails `hello` — gets nothing but the refusal.

## Scope

These are the areas where a report matters most, roughly in order:

- **Smart contracts** (`src/contracts/contracts.js`, the `@alexify/syncom/contracts`
  subpath). `SmartContract.load` reconstructs a stored procedure with
  `new Function` and runs it in your process. Anything that can append a
  `smart contract` block to a chain you load from can therefore execute
  arbitrary code. This is the sharpest surface in the library; treat a chain
  as trusted input, and report anything that widens the gap between "can
  write a block" and "can run code". The package root never imports the
  subpath: a node that only stores and replicates — a hub — executes no
  block's code, whatever a peer's chain holds.
- **Chain integrity** (`src/chain/chain.js`, `calculateHash`). The whole tamper-
  evidence claim rests on blocks hashing to what they are filed under and on
  `validate` walking `prev` honestly. A way to mutate a record or block and
  still pass `validate` is a vulnerability.
- **Replication** (`src/sync/`, `src/replication/apply.js`, `src/replication/word.js`, `src/ops.js`,
  `src/log.js`). A peer is
  trusted with everything its scopes cover: anything that passes `hello`
  (the transport's own authentication, the unit's `access`, your
  `scopes(principal, hello)`) can write any record in those scopes. The host holds it to
  them — in `push`, `snapshot` and `changes` — and checks every op's shape
  (`origin`, `seq`, `ts`, `type`, `scope`, the record's sid, the signature
  fields) before reading it, then its signature (`src/signing/sign.js`: the header
  and a salted digest of the payload, verified against the origin, which is
  the key). In scope: a way to make a node apply an op whose header or
  payload differs from what its origin signed, to forge a signature under
  another node's id, to recover a purged payload from a scrubbed op's digest,
  or to pass a stripped op as signed under `'require'`; a relay that
  withholds an op or scrubs its payload is not (delivery is not proved). In
  scope too: a way for a peer to
  write or read outside its scopes, to learn of a scope it was not granted —
  its name, who writes in it, how much — from a `hello`, a snapshot or a feed,
  to make another node apply an op twice
  with a different result (idempotence), to move another node's vector
  through a `merge`/`advance` op — past what a stream's origin signed, under
  `'require'`, whoever the peer is — to move another node's clock past
  `sync.maxSkew`, prototype pollution through op payloads or merge metadata,
  or a malformed op that crashes a node rather than being counted and
  skipped, or one op that makes a host keep its log for good (under
  `schema.ahead: 'hold'` a version past `aheadMax`, unless it is `Infinity`),
  or a feed, a room or a session that goes on after the access it stood on was
  taken back. syncom sends no credential of its own: who calls is the
  transport's to know. Use `wss://`.
- **Crypto** (`src/encryption/rsa.js`, `src/signing/ed25519.js` and their `*.browser.js` halves). RSA-2048 key
  generation, PEM handling, and the hybrid envelope (AES-256-GCM under an
  RSA-OAEP/SHA-256 wrapped key) records stored with `{ encrypted: true }` use,
  identical in both halves; the Ed25519 pair that signs ops, the node id
  derived from its public key (a canonical base64url form, or one key would
  be several ids), and `verify` answering `false` — never anything else, never
  a throw — for a malformed id or signature. Half a key pair of either kind
  is refused (`ALX_ERR_KEYS_INCOMPLETE`), never replaced; a `node.json` naming
  another signing key is refused (`ALX_ERR_IDENTITY_MISMATCH`), never silently
  rekeyed. A *silent* mismatch that produces wrong plaintext rather
  than an error is in scope, as is any way an encrypted record's plaintext
  leaves the node (they are deliberately excluded from replication).
- **Purge** (`storage.purge()`, `OpLog.scrub()`). A purged record must leave
  no payload in this node's `data/` and `log/`, and the purge must reach and
  scrub every peer that holds the sid. A way for purged data to survive here
  or to be resurrected by a later op is in scope; a peer that never
  reconnects, and a chain block (hashes only), are not.
- **Filesystem access** (`src/fsi.js`, `src/fsi.browser.js`, `src/idb/idb.js`).
  Paths are built from record sids and caller-supplied directory names. A
  record sid is checked at every entrance — the local writers, `getSid`, a
  peer's op, a snapshot record — against `[A-Za-z0-9_@-][A-Za-z0-9._@-]{0,127}`
  and refused otherwise. Traversal out of the storage directory through a sid
  that passes that check, or through a name the check does not cover, is in
  scope. (`src/idb/idb.js` keys by `[dir, name]` and has no path semantics.)
- **An engine served over a port** (`serveEngine`, `src/engines/remote.js`). The other side of the port — a
  renderer against Electron's main process, a tab against a worker — is trusted as the process is, no further:
  every call names a store and a method of the contract and every argument is checked before a store sees it — a
  key, a sid, a reservation, a write set (`checkWriteSet`, what the medium does not honour refused), a group's
  append (`{ first, last, sealedTo }` and nothing else: a write set landed with the group, `with`, does not cross),
  a scrub's seqs (positive safe integers: one past 2⁵³ once walked the served thread for good), a subscription id
  (used once), a lease's options; a port holds 1 024 databases at most. A call that reaches a store with an
  argument it did not check, or that makes the served side loop or hold without bound, is a vulnerability.
- **A store for attachments** (`src/blobs/`, `src/s3/`, the
  `@alexify/syncom/blobs` and `/s3` subpaths). A blobs store keeps the bytes of
  attachments by their SHA-256, a keyspace per database. The S3 store asks the
  service only through the AWS SDK client the application hands in: the
  credentials, the region and the endpoint are that client's, and syncom reads
  and stores none of them. In scope: a credential, a request header or a
  signed URL in an error's message or fields (`ALX_ERR_BLOB_STORE_FAILED`), a
  log line or a telemetry event; a path or a digest that makes a key outside
  its database's keyspace (`<prefix>blobs/<path>/`), so that one database
  lists, reads or removes another's objects; and bytes a node keeps or hands
  on under a digest they do not hash to. The SDK's own error rides on the
  failure as its `cause`, as it came: what that object carries is the SDK's.
- **Signed URLs** (`s3Blobs({ presigner })`, `unit({ direct })`,
  `sync.direct`, `db.attachments.url()`). A host signs a URL only after the
  check it makes before serving or taking the bytes themselves, and takes a
  peer's word that an upload went for nothing: it asks its store. In scope: a
  URL signed for a peer that may not read or write that attachment; an
  upload accepted, or another record's blob removed, on a peer's word alone;
  a signed `PUT` that a service which enforces the signed headers takes for
  a body of another length or SHA-256; a URL a host answered that a dialer
  requests or hands on although `sync.direct.origins` names origins and it
  is of none of them, or — none named — although it is not `https:`, or
  under Node.js points at an address written as numbers, a loopback or a
  name of a private network; one it follows through a redirect or sends
  credentials to; an upload it makes with a `content-type` other than
  `application/octet-stream` or a header that is not the store's own; a
  host that learns from what the dialer does next whether its URL answered; a link whose response shows in the reader's page a type
  other than a raster image, audio or video, or carries a header made from a
  register's `type`; a signed URL in a log line, an error or a telemetry
  event.
- **Published copies** (`s3Blobs({ publicUrl })`, `access: 'public'`,
  `unit({ direct: { isPublic } })`). A public attachment is a copy under
  `<prefix>public/`, the only prefix an operator opens; the blob's own object
  is never made readable. Which attachments are public is one rule,
  asked in one order wherever a node lays or answers a copy: a rule of the
  call (`url`, `publish`, `sweep`; a unit's `direct.isPublic` for that
  unit's peers), else the node's (`attachments({ isPublic })`), else the
  store's (`publicAccess`). In scope: a copy laid, or a public URL
  answered, for an attachment the rule in force does not make public, or
  against a rule that said no or threw — by a node's own `url()` as much as
  for a peer; a copy laid outside
  `<prefix>public/<path>/`, or anything syncom does that makes an object
  under `blobs/` or `uploads/` readable without a signature; a copy that a
  browser is told to show although its type is neither a raster image, audio,
  video nor one the operator named in `publicTypes`; a copy, or a signed
  link, that says a type, an encoding or a disposition other than what the
  register it was asked for says, as the rule above reads it — another
  register's words for the same bytes among them; a host that serves, takes
  or publishes bytes for a register that is none (no type, an encoding other
  than `gzip` and `deflate`); a copy that survives a `sweep()` although no
  live register publishes its bytes as what that copy says.

## Not in scope

- A public NAME that resolves to a private address. The dialer's check of a
  direct URL reads the URL, not the network: guarding where a connection is
  made is the `fetch`'s (`sync.direct.fetch`), which the application passes.
  In a browser the URL's host is the browser's to rule.
- The transport itself. wrpc (or whatever `connect(node)` returns) owns the
  connection, its authentication and its encryption in transit; report those
  to the transport's maintainers.
- Node URLs are stored as given, in plaintext, under
  `<path>/remote/`; the RSA private key sits unprotected in `<path>/keys/`.
  Both are documented behaviour, not findings.
- Denial of service by a peer that is allowed to sync below the host's own
  `unit({ limits })` (ops and bytes per push, ops per second, the bytes of a
  blob, the transfers of blobs carried at once, the nodes of one user), or through a huge snapshot:
  those limits are the transport's and the operator's. `limits.blobsAtOnce`
  and `limits.blobsPerPeer` have NO default — a unit that names neither takes
  as many uploads at once as its peers start, each holding a part's buffers
  of the store — so a host open to untrusted peers sets both; that it does
  not by default is documented behaviour.
- A filter, an update, a projection or a pipeline of the driver syntax (`@alexify/syncom/mql`) built from an
  untrusted caller's input. `/mql` is an API for the application's own code, as a collection's `select()` is: a
  name in it cannot reach `Object.prototype`, an array index or a nested value cannot exhaust the process (those
  are in scope: report one that can), but WHAT it reads and writes is the caller's to say — a filter matches any
  record of the collection, an update writes any field, a `$regex` is run as given (a pattern that backtracks
  costs the event loop: `/mcp` and a sync host's `query` gate patterns by default, `/mql` only where the database
  says so), and a pipeline is held to the zone's bounds in every database — 100 stages, 100 000 rows a stage holds
  and it hands out, 16 MiB of letters a value a stage makes — as an update to 1 000 nulls it pads arrays with. An
  application that takes these from a request authorizes and shapes them first, and narrows what `/mql` takes:
  `createDatabase({ mql: { regex: false, limits: { stageRows, text, stages, rowsOut, pattern, batch } } })` refuses
  a pattern anywhere in a filter, an update, a projection or a pipeline and lowers the bounds. A pattern that gets through where `regex` is left on is not in scope.
- Several instances over one medium (`writers: 'many'`, a follower, a shared database's tabs) are ONE trust
  domain: each holds the medium's credentials and may write every record. A slot's lock, the `@maintenance` lock
  and a named lock of `/locks` coordinate instances that cooperate — a named lock is advisory, its fencing token
  is for the application's own resource to check — and none of them is a boundary against an instance that does
  not.
- Record sids and peer urls on telemetry spans while
  `telemetry.includeIdentity` is on (the default): documented behaviour.
- Anything requiring an attacker to already have write access to the storage
  directory, except where it defeats `validate` (see Chain integrity above).
- What an application does with a field's content outside the editor. A text
  field's embeds, links and attributes are the word of every node that may
  write the record. The editor adapters hand an editor only what its own
  formats take (a placeholder otherwise); HTML an editor exports is the
  editor's, and Quill 2.0.3's `getSemanticHTML()` does not escape a
  formula's or a video's value (CVE-2025-15056): sanitize it.
- A bucket's own policy, its encryption and who else may read it. `atRest()`
  over an engine does not reach a blobs store of its own; a store left
  unwrapped holds the attachments in the clear, which is documented behaviour.
  Two databases opened at the same path through one store and prefix share a
  keyspace, and a sweep of either removes the other's blobs: documented too.
- What a signed URL is by design. Whoever holds one reads or writes that one
  object until it ends, and it cannot be revoked earlier; syncom checks
  nothing of the bytes a reader fetches by a link (`db.attachments.url()`).
  A direct upload is held to its bytes by the service: one that does not
  enforce the signed `x-amz-checksum-sha256` header accepts other bytes
  under a digest, which is why `direct.put` is for a service that does. The
  values of the store's `input` that the service takes as headers (a KMS key
  id among them) are sent to the peer that uploads. All documented.
- What a public URL is by design: permanent, unauthenticated access to those
  bytes until the copy is removed — at the next `sweep()` after the mark is
  gone, not at `unpublish()` — and for as long as a cache keeps them after
  that. Under `publicAccess: 'all'` (the default with `publicUrl`) every
  attachment a `url()` is asked for is published. A register's `access` is
  its writer's word; a node that must not trust it decides with
  `attachments({ isPublic })`. A unit's `direct.isPublic` rules that unit's
  peers alone — never the node's own `url()`, `publish()` or `sweep()`.
  The bucket's policy and what else it opens are the operator's.

## Supported versions

Nothing is released yet: `0.0.1` is a development version, and fixes land on
`main`. Once releases exist, only the latest one receives fixes.
