# tests/CLAUDE.md — Tests

The suites run twice, the mesh, coverage, INVARIANTS.md. what holds for the whole repository is in [CLAUDE.md](../CLAUDE.md).

## Layout

```
tests/                    *.test.js are tests; anything else is a helper
```

## Testing

`node:test` + `node:assert/strict`, as `describe` and `it('should …')` only (CONTRIBUTING.md, Tests): an async
describe body runs at the file's load beside every other one, so a suite's setup is a `before`, its teardown an
`after`, and what ran between two subtests stays in an `it`. A shared suite of `tests/suites/` is a function that
registers its `it`s, called inside each wrapper's `describe`. Browser halves run under Node with the OPFS mock
(`tests/utils/mock-opfs.js`) and `node:crypto`'s `webcrypto` — see
`tests/index.browser.test.js`. `tests/utils/browser-env.js` primes the require cache with the browser halves ONCE,
when a twin calls `prime()` right after requiring it and before its suite (the mesh's link loads `src/utils.js`;
`requireBrowserAll()` primes where no one did), and throws if a shared module was loaded before the priming; the
collections twin asserts `require('../src/utils.js') === require('../src/utils.browser.js')`. `tests/crypto.cross.test.js`
never primes: it holds both halves by their own paths. The browser
half has no async context (`taskScope` of utils.browser.js): a write through the database from inside `transact()`
or `modify()` is not told apart there and would wait for the queue it holds — a suite skips such a case when its
factory carries `createStorage.browser === true`, never runs it blind. The browser half hashes through Web Crypto,
a turn of the event loop per digest — a record read cold is verified against its chain block that way — so a live
query there delivers in turns of the loop where Node's delivers in microtasks: a test waits for the delivery it
means (`waitUntil`), never for a time (`turn(ms)`), which a loaded machine outruns (it did, 2026-12-12: one full run in
three). A mocked clock outruns it too: signatures are checked on the thread pool, in time no mock holds, so a test that
steps a clock steps it until what it waits for is there, held to the wall's clock, never for so many ms of steps
(tests/hub.words.test.js: a minute of them was over before a hub had read its topic, CI on 2026-12-28). Nor does a
test stand on the machine's speed in any other way (a dozen did, found by running the suite ten times slower): what came
first is asserted, never how many ms it took; a window or a bucket is passed by moving `Date`, not by waiting; a cost is
a ratio to the same work without what is measured, the least of a few tries; a lease over a real server is seconds, a
third of it being all a take is given; and a cursor's row has its `_id` once the record landed (16 ms), so it is left out
of a comparison. A record and what is written after it are two ops, on a slow link two pages: a test waits for the one it
reads (`untilAttached` for an attachment), never for the record before it. A loop of promises alone lets no timer run,
`--test-timeout` among them: a test of what might loop ends it itself, or the file hangs for good (one did for an hour).
Cross-platform behaviour goes in `tests/suites/`
and is run against both halves (`schema`, `catalog`, `query`, `search`, `purge`,
`hooks`, `fsi`, `sync-engine`, `signatures`, `signing`, each with a `*.test.js`
and a `*.browser.test.js`
wrapper); `tests/suites/sync-engine.js` runs the
convergence properties (a partition, a seeded fuzz over `set`/`update`/`inc`/
`add`/`remove`/`delete` — a new op kind joins as a branch there — and a late
joiner) over `@alexify/syncom/testing`'s link and mesh (`src/testing/link.js`: an in-process link
that mimics a wrpc client — JSON across the boundary, a reconnect re-opens the
subscription from its last event id against a fresh server-side client; `src/testing/mesh.js`: N storages from an
adjacency list, `settle()`), which `tests/utils/memory-link.js` re-exports and `tests/utils/mesh.js` wraps with the
test context (`createMesh(t, names, edges, createStorage, options)`).
`tests/wrpc.integration.test.js` runs two real wrpc `Server`s and a dialer,
the `onRequest` rate-limit recipe of `docs/guide/server.md` (keep the two in
step), the recipes of `docs/guide/replication-websocket.md` and `docs/guide/replication-nats.md` — a dialer over wrpc's SSE transport
(`@alexify/wrpc/sse`), named and as what a list falls back to where the network kills a WebSocket
(`tests/utils/no-websocket.js`), a worker's node and its tabs on one connection, a thin client over plain HTTP carrying its hello in
`syncom/query`, two hubs over a `MemoryBroker`'s log (`@alexify/wrpc/broker`),
each skipped when its subpath is absent — plus syncom over a fake WebRTC data channel
(`tests/utils/fake-channel.js`) attached to an `RpcServer` and to a
`PeerHost`, and skips when `@alexify/wrpc` (5.x) is not installed. Two things bite there: two nodes'
clocks are independent, so a write is "later" than another node's only once the wall clock is past every stamp
either holds — `later(...nodes)` of `tests/utils/clock.js` between them, never a timer: a node's clock runs ahead of
the wall after a few writes in one millisecond, and a 3 ms `tick()` left a tie the origins decided, one run in two
(review №12; `tests/package/test-hygiene.test.js` refuses a `tick` or `later` of `setTimeout`, and a `skip` that is a
bare comparison with no reason); `turn(ms)` there lets the event loop run, under a name that orders nothing; and
`settle()` ignores `@~` vector keys, because the streams of a joined state never reach the node it came from.

The S3 blobs store runs over the AWS SDK in memory (`tests/utils/fake-aws-sdk.js`: the command classes, the outputs
and the errors in the SDK's shapes — a ranged GetObject's 206 and `ContentRange`, `InvalidRange`, a multipart upload
hidden until it is completed with `EntityTooSmall` for a part under 5 MiB, the upload list's markers, a copy;
`NotImplemented` for a command it lacks, so a call the store adds is added there first; `hold()` keeps a command
waiting, `hide()` leaves a field out of an answer, `bodies` counts the bodies handed out, read to their end and let go of
before it — one that is neither is a connection still held; `presigner` signs as the
SDK's does and `fetch` answers its URLs as the service's HTTP side would — a PUT held to its signed headers, an
unsigned GET only under a prefix `allowPublic(bucket, prefix)` opened, as a bucket policy does — which is what the
examples of the S3 page run on offline), and every blobs store is
held to one contract suite (`tests/suites/blob-store.js`), every keyspace that streams to another
(`tests/suites/blobs.js`, through the wrapper's door for a store — the door is what spares a store its checks). A
multipart test needs a part of S3's 5 MiB: the stream tests cut by `PART`. What the fake says of
the SDK is an assumption until `tests/s3.service.test.js` holds the store to a real S3 API through the real client:
it runs when `S3_BUCKET` is set (`S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` say where and
as whom), in CI against the Versity S3 Gateway (`versity/versitygw`, a `docker run` step: it checks signatures;
MinIO's image was refused by Docker Hub and by Quay on 2026-12-12), under a prefix of its own that it removes.
A session's age cannot be made against a real service — the service says when an upload began, and a request
signed a day ahead is refused — so the stream suite runs there with `ages: 0` and `collect` is held to its age by
one test that moves this process's `Date` on and sets the client's `systemClockOffset` back by as much.
`tests/utils/real-s3.js` makes that client and the bucket where it is absent — two files of one run may both find
it so — and the example of the S3 page (`docs/examples/attachments-s3.mjs`) runs through it under the same variables.
A BUCKET'S POLICY IS ITS OWNER'S: reading a published copy with no signature takes a policy that opens `*/public/*`,
and a policy REPLACES the one before it — so a test and an example set one only where `mayOpen()` says the bucket is
theirs to rule (a loopback endpoint, or `S3_TEST_POLICY=1`, which CI sets) and put back what was there (`openedTo`);
with `S3_ENDPOINT` alone a shared bucket had its policy replaced by `Principal: *` and kept it. A suite over a
service takes its `skip` from `serviceSkip(variable)` (`tests/utils/services.js`): skipped where the variable is
unset, and a FAILURE of the file under `REQUIRE_SERVICES=1`, which CI's test job sets — a typo in a variable's name
there switched a suite off under a green check.

What sync and the attachments plugin do with a store that signs or publishes is tested over
`tests/utils/presign-store.js`: a memory store whose URLs are a server of the test process — a ticket per signed
URL, held to its time, its length and its checksum; a public route for published copies (`publicAccess`) — with
hazards to make it fail (`sign`, `publish`, `lose`, `status`…). The S3 store's own signing and publishing are held
in `tests/s3.test.js` and against a real S3 API.

The blobs have twins of their own, since two of their modules are split by platform (`crypto/hasher`,
`sync/blobs/direct-body`) and no twin ran either: `tests/blobs.browser.test.js` — the store's contract and the stream
suite over `memoryBlobs`, an attachment put and read as a stream, bytes between two nodes, all named by the hasher in
JavaScript — and `tests/sync.direct.browser.test.js`, where an upload's body is a Blob: timed by its size, told once,
sent to a real URL of the test store, and past 64 MiB sent over the link (hollow stores: no byte is held). A twin
calls `prime()` before it requires anything of `src/`; what it asserts first is that it runs over the browser's half.

A blob larger than a test should hold goes through `tests/utils/hollow-store.js`: a blobs store that keeps no bytes
— a session counts what it is handed, a read makes the bytes again from where they stand in the blob — so 256 MiB
cross a chain of nodes (`tests/attachments.large.test.js`) and a real wrpc connection
(`tests/wrpc.integration.test.js`) in under a second, and what is measured is what the path keeps in flight: the
bytes a source handed out less the bytes its target took. A bound on the process's buffers is a sanity check
beside it (garbage not yet collected is among them), never the proof.

Coverage thresholds (95/95/90/95) are enforced in CI. They currently pass with
headroom; do not lower them to land a change.

A file's report arrives whole because `tests/utils/whole-report.js` is preloaded (the scripts of `package.json`; a run
by hand takes the same `--require`). Under `--test-force-exit` Node.js calls `process.exit()` in a test file's process
with up to 64 KB of its report still waiting for the pipe to the runner (24.14.1, 24.22.3 and 26.13.1, 2026-12-27):
the tests ran and the exit code is right, but a green run is short of tests — 4 123 and 4 139 of some 4 150, three jobs
of CI — a red one may not name what failed, and a report cut in the middle of a message left the runner of 24.14.1 at
100% CPU for good (24.22.3 gives such a report up). The preload makes the exit wait; `tests/package/test-hygiene.test.js`
holds it over a runner that reads slowly, the exit code with it: `process.exit(undefined)` takes the code back that the
runner set, and a first version of the preload ended a failed file 0.

A test of a lease, an election or a retry says when time passes: `t.mock.timers` (`setTimeout` or `setInterval`, and
`Date`) and a turn of the loop after each tick. On the wall's clock two such tests went red in CI alone: a listener put
on after the open missed an event the open had been slow enough to let by (`tests/lock.test.js`), and a loop held up for
30 ms let an election move before the test had looked (`tests/shared.test.js`). `node:test` does not fail a run for an
`after` that throws: what must hold at the end is an `it`, the last of its describe.

`INVARIANTS.md` names, for every guarantee (an id `PREFIX-n`, the prefix from the
prefix registry at its top), the tests that hold it; `tests/package/invariants.test.js` fails when an
id names no test, a named title is gone, a prefix is not in the registry or a row is out of
the registry's order. Rename a test and its row together; a new
guarantee gets an id, a test and a row. Only plain-string titles of `describe` and `it` are citable, and a cited
title is spelled as the test spells it — an error code in it keeps the short name the title uses. The
hazard walk in `tests/suites/sync-engine.js` (drops, duplicate pages through
`tests/utils/memory-link.js`'s `duplicate` hook, a reopen) is the one that must stay
green whatever else moves.
