'use strict';

// Files land at once here (`defer: 0`): what these tests read of the disk is the engine's, not the window's — the window has tests of its own (storage.defer, storage.group).

// The injected OpenTelemetry writer: what enables it, what it emits, and —
// most of the file — that nothing a hostile tracer, meter, span or
// instrument does can break a write.

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { openLog } = require('./utils/log.js');

const otelApi = require('@opentelemetry/api');
const { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace-base');
const {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} = require('@opentelemetry/sdk-metrics');
const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');

const syncom = require('../src/all/all.js');
const { DISABLED, SCOPE_NAME } = require('../src/telemetry/writer.js');
const { createTelemetry } = require('../src/telemetry/telemetry.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');
const { createMesh, settle, waitUntil } = require('./utils/mesh.js');
const { MemoryLink } = require('./utils/memory-link.js');
const { createMemorySharedLog } = require('./utils/shared-log.js');
const { openShared } = require('../src/shared/shared.js');
const { attachments } = require('../src/attachments/attachments.js');
const { createFakeLocks } = require('./utils/fake-locks.js');
const { createLeaderPort } = require('./utils/fake-port.js');
const { DB } = require('../src/symbols.js');
const { replicate } = require('../src/connector/connector.js');
const { createFakeBackend } = require('./utils/fake-backend.js');
const { createTools } = require('../src/mcp/mcp.js');

// A real SDK, exporting into memory. Anything less would not prove that what
// syncom emits is actually a valid span or a valid metric.
const createTracing = () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  return {
    provider,
    tracer: provider.getTracer(SCOPE_NAME),
    spans: () => exporter.getFinishedSpans(),
    named: (name) => exporter.getFinishedSpans().filter((span) => span.name === name),
  };
};

const createMetrics = () => {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  // A very long interval: the reader is flushed by hand so the assertions
  // are not racing a background timer.
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
  const provider = new MeterProvider({ readers: [reader] });
  const collect = async () => {
    await reader.forceFlush();
    const metrics = [];
    for (const batch of exporter.getMetrics()) {
      for (const scope of batch.scopeMetrics) metrics.push(...scope.metrics);
    }
    return metrics;
  };
  const points = async (name) => {
    const metric = (await collect()).find((m) => m.descriptor.name === name);
    return metric ? metric.dataPoints : [];
  };
  return { provider, meter: provider.getMeter(SCOPE_NAME), collect, points };
};

const useActiveContext = (t) => {
  const manager = new AsyncLocalStorageContextManager().enable();
  otelApi.context.setGlobalContextManager(manager);
  t.after(() => otelApi.context.disable());
};

const openTemp = async (t, options = {}) => {
  const dir = await createTemp();
  t.after(() => cleanupTemp(dir));
  const storage = await syncom.createDatabase({ defer: 0, path: dir, logger: false, ...options });
  t.after(() => storage.close().catch(() => {}));
  return { dir, storage };
};

const remoteOp = (origin, seq, type, id, extra = {}) => ({
  origin,
  seq,
  ts: Date.now() + seq,
  type,
  sid: id,
  ...extra,
});

const sum = (dataPoints, predicate = () => true) =>
  dataPoints.filter(predicate).reduce((total, point) => total + (point.value.sum ?? point.value), 0);
// The total of a metric's points carrying every label given (a histogram's sum, a counter's value), read from the
// newest batch collected: an earlier flush's copy of the metric holds the points of its time alone.
const labelled = async (collect, name, labels) => {
  let metric = null;
  for (const candidate of await collect()) if (candidate.descriptor.name === name) metric = candidate;
  return sum(metric?.dataPoints ?? [], (point) =>
    Object.entries(labels).every(([key, value]) => point.attributes[key] === value),
  );
};

const point = (dataPoints, attributes) =>
  dataPoints.find((candidate) =>
    Object.entries(attributes).every(([key, value]) => candidate.attributes[key] === value),
  );

// Never a metric label: anything that identifies a record, a node or a peer.
const IDENTITY_LABELS = [
  'syncom.record.sid',
  'syncom.op.origin',
  'syncom.peer.url',
  'syncom.peer.node',
  'syncom.scope',
];
const assertNoIdentityLabels = (metrics) => {
  for (const metric of metrics) {
    for (const dataPoint of metric.dataPoints) {
      for (const key of Object.keys(dataPoint.attributes)) {
        assert.ok(!IDENTITY_LABELS.includes(key), `${metric.descriptor.name} carries ${key}`);
      }
    }
  }
};

describe('createTelemetry: what enables it', () => {
  it('should give the frozen DISABLED writer for nothing, a non-object, or an empty bag', () => {
    for (const value of [undefined, null, false, 'otel', 42, {}]) {
      assert.strictEqual(createTelemetry(value), DISABLED, String(value));
    }
    assert.ok(Object.isFrozen(DISABLED));
  });

  it('should disable an api module with neither trace nor metrics', () => {
    assert.strictEqual(createTelemetry({ api: { trace: {}, metrics: {} } }), DISABLED);
  });

  it('should disable a getter that throws rather than be fatal', () => {
    const telemetry = {
      get api() {
        throw new Error('exploded while resolving');
      },
    };
    assert.strictEqual(createTelemetry(telemetry), DISABLED);
  });

  it('should return a writer as-is, so Storage can hand its own down', () => {
    const { tracer } = createTracing();
    const writer = createTelemetry({ tracer });
    assert.strictEqual(createTelemetry(writer), writer);
    assert.strictEqual(createTelemetry(DISABLED), DISABLED);
  });

  it('should take what wrpc’s createTelemetry() answers by the options inside it: one value for both packages', () => {
    // `{ options, client() }`, frozen: the real one crosses a wire in tests/wrpc.integration.test.js.
    const valueOf = (options) => Object.freeze({ options, client: () => ({}) });
    const lines = [];
    const logger = { warn: (line) => lines.push(line) };
    const { tracer, spans } = createTracing();
    const otel = createTelemetry(valueOf({ tracer, includeIdentity: false }), { name: 'board', logger });
    assert.strictEqual(otel.enabled, true);
    otel.withSpan('syncom.commit', { 'syncom.record.sid': 'r', 'syncom.ops.count': 1 }, (span) => otel.endSpan(span));
    assert.deepStrictEqual(spans()[0].attributes, { 'syncom.ops.count': 1 }, 'includeIdentity: false is heard too');
    assert.deepStrictEqual(lines, []);
    // One made of nothing is said to record nothing, as the bare options are.
    for (const options of [{}, undefined, null]) {
      assert.strictEqual(createTelemetry(valueOf(options), { logger }), DISABLED);
    }
    assert.deepStrictEqual(
      lines.map(({ event, what }) => [event, what]),
      [
        ['telemetry.unusable', 'api'],
        ['telemetry.unusable', 'api'],
        ['telemetry.unusable', 'api'],
      ],
    );
    // `options` alone make no such value: what stands beside them is read.
    assert.strictEqual(createTelemetry({ tracer, options: {} }).enabled, true);
  });

  it('should still run the callback and answer everything with the disabled writer', () => {
    let handle = 'untouched';
    const result = DISABLED.withSpan('syncom.commit', {}, (value) => {
      handle = value;
      return 'returned';
    });
    assert.strictEqual(result, 'returned');
    assert.strictEqual(handle, null);
    assert.doesNotThrow(() => {
      DISABLED.recordCommit('write', 'applied', 1);
      DISABLED.recordApply({ applied: 1, duplicates: 0, gaps: 0 }, 1);
      DISABLED.recordError(null, new Error('x'));
      DISABLED.endSpan(null);
    });
  });

  it('should derive a tracer and meter with the syncom scope from { api }', async () => {
    const { provider, spans } = createTracing();
    const metrics = createMetrics();
    const api = {
      trace: { getTracer: (name) => provider.getTracer(name) },
      metrics: { getMeter: (name) => metrics.provider.getMeter(name) },
    };
    const otel = createTelemetry({ api });
    assert.strictEqual(otel.enabled, true);
    otel.withSpan('syncom.commit', {}, (handle) => otel.endSpan(handle));
    otel.recordCommit('write', 'applied', 2);
    assert.strictEqual(spans()[0].instrumentationScope.name, SCOPE_NAME);
    const [commits] = await metrics.collect();
    assert.strictEqual(commits.descriptor.name, 'syncom.commits');
  });

  it('should support both tracer-only and meter-only', async () => {
    const { tracer, spans } = createTracing();
    const traced = createTelemetry({ tracer });
    assert.strictEqual(traced.enabled, true);
    traced.withSpan('syncom.commit', {}, (handle) => traced.endSpan(handle));
    traced.recordCommit('write', 'applied', 1);
    assert.strictEqual(spans().length, 1);

    const { meter, points } = createMetrics();
    const metered = createTelemetry({ meter });
    assert.strictEqual(metered.enabled, true);
    let seen;
    metered.withSpan('syncom.commit', {}, (handle) => {
      seen = handle;
      metered.endSpan(handle);
    });
    assert.deepStrictEqual(seen, { span: null, error: false });
    metered.recordCommit('write', 'applied', 1);
    assert.strictEqual(sum(await points('syncom.commits')), 1);
  });

  it('should record the work of the blocks: the query cache, live changes, plans, bulk rows, pipeline turns, a cleanup sweep, dump pages, named inserts', async (t2) => {
    const { meter, points, collect } = createMetrics();
    const { tracer, spans } = createTracing();
    const schema = { entities: { Post: { index: ['n'] } } };
    const { storage } = await openTemp(t2, { telemetry: { tracer, meter }, schema });
    const countOf = async (name, label, value) => {
      let total = 0;
      for (const dataPoint of await points(name)) if (dataPoint.attributes[label] === value) total += dataPoint.value;
      return total;
    };
    // Named inserts: one ok, one exists.
    await storage.Post.insert({ sid: 'p1', n: 1 });
    await assert.rejects(storage.Post.insert({ sid: 'p1', n: 2 }), { code: 'ALX_ERR_EXISTS' });
    assert.deepStrictEqual(
      [
        await countOf('syncom.insert.named', 'syncom.result', 'ok'),
        await countOf('syncom.insert.named', 'syncom.result', 'exists'),
      ],
      [1, 1],
    );
    // Bulk rows by verdict.
    await storage.Post.bulkInsert([
      { sid: 'p2', n: 2 },
      { sid: 'p1', n: 9 },
      { sid: 'p3', n: 3 },
    ]);
    assert.deepStrictEqual(
      [
        await countOf('syncom.bulk.rows', 'syncom.result', 'success'),
        await countOf('syncom.bulk.rows', 'syncom.result', 'error'),
      ],
      [2, 1],
    );
    // A plan by its scan, the cache missed then hit, a live change reduced.
    const cursor = storage.Post.select({ n: { $gte: 2 } }).order('n');
    await cursor.fetch();
    await cursor.fetch();
    assert.strictEqual(await countOf('syncom.query.plans', 'syncom.scan', 'index'), 1);
    assert.deepStrictEqual(
      [
        await countOf('syncom.query.cache', 'syncom.result', 'miss'),
        await countOf('syncom.query.cache', 'syncom.result', 'hit'),
      ],
      [1, 1],
    );
    const stop = cursor.watch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    await storage.Post.update('p2', { n: 5 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    stop();
    assert.strictEqual(await countOf('syncom.query.live', 'syncom.result', 'reduce'), 1);
    assert.deepStrictEqual(storage.stats().query, { cache: { entries: 1, rows: 2 }, live: 0 });
    assert.strictEqual(storage.stats().collections, 1);
    // A pipeline's turns and its lag; a dump's pages; a cleanup sweep's span and counts.
    const { createPipeline } = require('../src/pipeline/pipeline.js');
    const pipeline = createPipeline(storage, { name: 'p', source: 'Post', handler: () => {} });
    await pipeline.start();
    await pipeline.awaitIdle();
    await storage.Post.update('p3', { n: 7 });
    await pipeline.awaitIdle();
    pipeline.stop();
    assert.ok((await countOf('syncom.pipeline.turns', 'syncom.result', 'handled')) >= 2);
    assert.ok((await points('syncom.pipeline.lag')).length > 0);
    const { exportJSON, importJSON } = require('../src/dump/dump.js');
    for (const mode of ['merge', 'insert']) await importJSON(storage, await exportJSON(storage), { mode });
    assert.ok((await countOf('syncom.dump.pages', 'syncom.kind', 'export')) >= 1);
    assert.strictEqual(await countOf('syncom.dump.pages', 'syncom.kind', 'import'), 2, 'a page a mode');
    const { cleanup } = require('../src/cleanup/cleanup.js');
    await storage.Post.delete('p1');
    // A tombstone is folded once it is older than the clock reads — and its stamp may be a few ms ahead of the clock,
    // where the writes above came faster than a millisecond each (it was swept the very ms it was made, and skipped).
    while (Date.now() <= storage.stats().log.latestTs) await new Promise((resolve) => setTimeout(resolve, 1));
    const sweeper = cleanup(storage, { minimumDeletedTime: 0, awaitSync: false });
    assert.deepStrictEqual(await sweeper.run(), { folded: 1, dropped: 0, skipped: 0 });
    assert.strictEqual(await countOf('syncom.cleanup.tombstones', 'syncom.result', 'folded'), 1);
    assert.strictEqual(storage.stats().tombstones, 1);
    const sweep = spans().find((span) => span.name === 'syncom.cleanup.sweep');
    assert.ok(sweep, 'a span of the sweep');
    assert.strictEqual(sweep.attributes['syncom.cleanup.folded'], 1);
    await collect();
  });

  it("should record the work of the shared log, a revoke, the reads and the blobs: ops relayed and applied with their lag, entries passed, a refusal by reason, a thin client's query and count, a blob served and fetched, a sweep as a span", async (t2) => {
    const { meter, points, collect } = createMetrics();
    const { tracer, spans } = createTracing();
    const engine = syncom.memoryEngine();
    const schema = { entities: { Task: {} } };
    const createStorage = async (t3, name, options = {}) => {
      const storage = await syncom.createDatabase({
        engine,
        path: `${t3.name}/${name}`,
        logger: false,
        defer: 0,
        schema,
        plugins: [attachments()],
        ...options,
      });
      t3.after(() => storage.close().catch(() => {}));
      return storage;
    };
    const sharedLog = createMemorySharedLog();
    const hub = { sync: { sharedLog } };
    // Two hubs over one log; the meter on H1 and C1 (the counters merge; no gauge is read here).
    const mesh = await createMesh(
      t2,
      ['H1', 'H2', 'C1', 'C2'],
      [
        ['C1', 'H1'],
        ['C2', 'H2'],
      ],
      createStorage,
      {
        nodes: { H1: { ...hub, telemetry: { meter } }, H2: hub, C1: { telemetry: { tracer, meter } } },
      },
    );
    const [h1, h2, c1, c2] = ['H1', 'H2', 'C1', 'C2'].map((name) => mesh.get(name));
    await waitUntil(() => [c1, c2].every((s) => s.sync.peers()[0]?.subscribed));
    const first = await c1.insert({ $type: 'Task', title: 'from C1' });
    await c2.insert({ $type: 'Task', title: 'from C2' });
    await settle([h1, h2, c1, c2]);
    assert.deepStrictEqual((await h1.get(first)).title, 'from C1');
    // H1 relayed C1's op to the topic and applied C2's from it; every entry passed, the lag sampled.
    assert.ok((await labelled(collect, 'syncom.shared.ops', { 'syncom.result': 'relayed' })) >= 1, 'relayed');
    assert.ok((await labelled(collect, 'syncom.shared.ops', { 'syncom.result': 'applied' })) >= 1, 'applied');
    assert.ok((await labelled(collect, 'syncom.shared.entries', { 'syncom.result': 'passed' })) >= 2, 'passed');
    assert.ok((await points('syncom.shared.lag'))[0].value.count >= 1, 'the lag sampled');
    // A revoke here, and one folded from the other hub.
    h1.sync.revoke('nobody', ['x']);
    h2.sync.revoke('nobody-else', ['y']);
    await waitUntil(async () => (await labelled(collect, 'syncom.revoke', { 'syncom.via': 'shared' })) === 1);
    assert.strictEqual(await labelled(collect, 'syncom.revoke', { 'syncom.via': 'local' }), 1);
    // A session cut short by its user's rights, and how long those took to ask.
    let rights = ['x'];
    const asked = new MemoryLink(h1.sync.unit({ access: 'public', scopes: () => rights }), {
      principal: { id: 'ann' },
    });
    await asked.call('syncom/hello', { node: 'anns', version: 1, scopes: ['x'], scoped: true });
    rights = [];
    h1.sync.reauthorize(({ node }) => node === 'anns');
    await waitUntil(
      async () => (await labelled(collect, 'syncom.session.changes', { 'syncom.reason': 'narrowed' })) === 1,
    );
    assert.strictEqual((await points('syncom.scopes.duration'))[0].value.count, 2);
    // A thin client's reads, and a $regex refused by reason.
    const link = new MemoryLink(h1.sync.unit({ access: 'public', query: true }));
    await link.call('syncom/hello', { node: 'thin', version: 1 });
    const { rows } = await link.call('syncom/query', { entity: 'Task' });
    assert.strictEqual(rows.length, 2);
    assert.deepStrictEqual(await link.call('syncom/count', { entity: 'Task' }), { count: 2, capped: false });
    await assert.rejects(link.call('syncom/query', { entity: 'Task', query: { title: { $regex: 'C' } } }), {
      code: 400,
    });
    assert.strictEqual(
      await labelled(collect, 'syncom.reads', { 'syncom.procedure': 'query', 'syncom.result': 'ok' }),
      1,
    );
    assert.strictEqual(
      await labelled(collect, 'syncom.reads', { 'syncom.procedure': 'count', 'syncom.result': 'ok' }),
      1,
    );
    assert.strictEqual(await labelled(collect, 'syncom.reads.rows', { 'syncom.procedure': 'query' }), 2);
    assert.strictEqual(
      await labelled(collect, 'syncom.hello.refused', { 'syncom.code': '400', 'syncom.reason': 'REGEX' }),
      1,
    );
    // A blob put on H1, served to the thin client by the record that names it, fetched by C1 on its read.
    const bytes = new TextEncoder().encode('the bytes of a file');
    const entry = await h1.attachments.put(first, 'f.txt', bytes, { type: 'text/plain' });
    await settle([h1, h2, c1, c2]);
    const served = await link.call('syncom/blob', { digest: entry.digest, sid: first, name: 'f.txt' });
    assert.strictEqual(served.size, bytes.length);
    const got = await c1.attachments.get(first, 'f.txt');
    assert.strictEqual(got.length, bytes.length);
    // Served twice: to the thin client, and to C1's fetch.
    for (const [direction, expected] of [
      ['put', 1],
      ['served', 2],
      ['fetched', 1],
      ['get', 1],
    ]) {
      const labels = { 'syncom.direction': direction, 'syncom.result': 'ok' };
      assert.strictEqual(await labelled(collect, 'syncom.blobs', labels), expected, direction);
      const total = await labelled(collect, 'syncom.blob.bytes', { 'syncom.direction': direction });
      assert.strictEqual(total, bytes.length * expected, `${direction} bytes`);
    }
    // A blob that crossed a link is a span of the transfer — its size, how the bytes went, how it ended — and is
    // timed by whoever counts it: C1's fetch, and what H1 served.
    const download = spans().find((span) => span.name === 'syncom.blob.download');
    assert.ok(download, 'a span of the download');
    assert.deepStrictEqual(
      ['syncom.blob.size', 'syncom.via', 'syncom.result'].map((key) => download.attributes[key]),
      [bytes.length, 'link', 'ok'],
    );
    const timed = (await points('syncom.blob.duration')).map((sample) => sample.attributes['syncom.direction']);
    assert.deepStrictEqual(timed.sort(), ['fetched', 'served']);
    // The store's bytes swapped under the register: a mismatch, counted.
    await c1[DB].blobs.remove(entry.digest);
    await c1[DB].blobs.put(entry.digest, new Uint8Array(3));
    await assert.rejects(c1.attachments.get(first, 'f.txt'), { code: 'ALX_ERR_BLOB_MISMATCH' });
    assert.strictEqual(
      await labelled(collect, 'syncom.blobs', { 'syncom.direction': 'get', 'syncom.result': 'mismatch' }),
      1,
    );
    assert.deepStrictEqual(c1.attachments.stats(), {
      puts: 0,
      gets: 1,
      fetched: 1,
      mismatches: 1,
      missing: 0,
      sweeps: 0,
      pending: 0,
    });
    assert.strictEqual(h1.attachments.stats().puts, 1);
    // A sweep is a span with its counts.
    const swept = await c1.attachments.sweep({ dryRun: true });
    const sweep = spans().find((span) => span.name === 'syncom.attachments.sweep');
    assert.ok(sweep, 'a span of the sweep');
    assert.strictEqual(sweep.attributes['syncom.attachments.blobs'], swept.blobs);
    assert.strictEqual(sweep.attributes['syncom.attachments.marked'], swept.marked);
    assert.strictEqual(sweep.attributes['syncom.attachments.removed'], 0);
    assert.strictEqual(sweep.attributes['syncom.attachments.sessions'], swept.sessions);
    assert.strictEqual(c1.attachments.stats().sweeps, 1);
    assertNoIdentityLabels(await collect());
  });

  it('should record the forwards of the tabs and their changes of role, and count them in stats()', async (t2) => {
    const { meter, collect } = createMetrics();
    const engine = syncom.memoryEngine();
    const locks = createFakeLocks();
    const port = createLeaderPort();
    const open = async () => {
      const shared = await openShared({
        createDatabase: syncom.createDatabase,
        engine,
        path: 'tabs',
        logger: false,
        defer: 0,
        schema: { entities: { Task: {} } },
        channel: port.dial,
        election: { locks },
        grace: 20,
        failover: 3000,
        telemetry: { meter },
      });
      const mount = () => port.mount(shared.serve());
      if (shared.leader) mount();
      shared.on('leader', mount);
      t2.after(() => shared.close().catch(() => {}));
      return shared;
    };
    const a = await open();
    const b = await open();
    assert.strictEqual(a.leader, true);
    assert.strictEqual(b.leader, false);
    // A follower's write, carried to the leader and answered.
    await b.set('t1', { title: 'from B' });
    assert.deepStrictEqual(await a.get('t1'), { title: 'from B' });
    assert.strictEqual(await labelled(collect, 'syncom.tabs.calls', { 'syncom.result': 'ok' }), 1);
    // A retry the leader saw: answered from what it kept, not run again.
    const procedures = a.serve();
    const call = { id: `${b.token}:99`, args: ['t2', { title: 'once' }], retry: false };
    const once = await procedures.set.handler({}, call);
    assert.deepStrictEqual(await procedures.set.handler({}, { ...call, retry: true }), once);
    assert.strictEqual(await labelled(collect, 'syncom.tabs.calls', { 'syncom.result': 'answered' }), 1);
    assert.strictEqual(a.stats().answered, 1);
    assert.deepStrictEqual(b.stats(), {
      leader: false,
      generation: 0,
      mode: 'locks',
      forwarded: 1,
      retried: 0,
      lost: 0,
      answered: 0,
      dials: 1,
      promotions: 0,
      demotions: 0,
      yields: 0,
    });
    // The leader goes: B is promoted, a failover counted.
    port.mount(null);
    await a.close();
    await b.waitForLeadership({ signal: AbortSignal.timeout(5000) });
    assert.strictEqual(await labelled(collect, 'syncom.tabs.failovers', { 'syncom.kind': 'promoted' }), 1);
    const stats = b.stats();
    assert.strictEqual(stats.leader, true);
    assert.strictEqual(stats.generation, 1);
    assert.strictEqual(stats.promotions, 1);
    assert.strictEqual(stats.forwarded, 1);
  });

  it("should record the work of the connector and the agent's tools: documents pulled and applied, rows pushed, a probe, a row refused and parked, a conflict, a failure; a tool's calls by verb", async (t2) => {
    const { meter, collect } = createMetrics();
    const { storage } = await openTemp(t2, { telemetry: { meter }, schema: { entities: { Task: {} } } });
    const rows = (direction, result) =>
      labelled(collect, 'syncom.connector.rows', { 'syncom.direction': direction, 'syncom.result': result });
    const backend = createFakeBackend();
    backend.write('t1', { title: 'from the backend' });
    const connect = () => {
      const replication = replicate(storage, {
        name: 'main',
        collection: 'Task',
        ...backend.handlers(),
        retryTime: 20,
      });
      t2.after(() => replication.cancel().catch(() => {}));
      return replication;
    };
    const replication = connect();
    await replication.awaitInitialReplication();
    assert.ok((await rows('pull', 'pulled')) >= 1, 'pulled');
    assert.ok((await rows('pull', 'applied')) >= 1, 'applied');
    // The first push fails and is tried again; then a row the backend refuses by name is parked.
    backend.fail('push', 1);
    await storage.Task.insert({ sid: 't2', title: 'pushed' });
    await replication.awaitInSync();
    assert.strictEqual(await rows('push', 'failed'), 1);
    assert.ok((await rows('push', 'pushed')) >= 1, 'pushed');
    backend.refuse('bad', new Error('refused by name'));
    await storage.Task.insert({ sid: 'bad', title: 'refused' });
    await replication.awaitInSync();
    assert.strictEqual(await rows('push', 'refused'), 1);
    assert.strictEqual(await rows('push', 'parked'), 1);
    // The backend moved behind the connector's back: the edit here is a conflict the backend wins.
    backend.set('t2', { title: 'changed behind' });
    await storage.Task.update('t2', { title: 'edited here' });
    await replication.awaitInSync();
    assert.strictEqual(await rows('push', 'conflict'), 1);
    const stats = replication.stats();
    assert.ok(stats.pulled >= 1 && stats.applied >= 1 && stats.pushed >= 1, JSON.stringify(stats));
    assert.deepStrictEqual([stats.conflicts, stats.refused, stats.parked, stats.probed], [1, 1, 1, 0]);
    // A restart with an edit made offline: the digest is durable, the text is not — the row goes as a probe.
    await replication.cancel();
    await storage.Task.update('t2', { title: 'edited offline' });
    const again = connect();
    await again.awaitInitialReplication();
    await again.awaitInSync();
    assert.ok(again.stats().probed >= 1, JSON.stringify(again.stats()));
    assert.ok((await rows('push', 'probed')) >= 1, 'probed');
    // The agent's tools: a call that ran, one the schema refused, one the collection refused.
    const tools = createTools(storage);
    const named = (name) => tools.find((tool) => tool.name === name);
    await named('Task_query').execute({});
    await assert.rejects(named('Task_query').execute({ bogus: 1 }), { name: 'ArgumentError' });
    await assert.rejects(named('Task_insert').execute({ data: { sid: 't1', title: 'again' } }), {
      code: 'ALX_ERR_EXISTS',
    });
    const calls = (verb, result) =>
      labelled(collect, 'syncom.mcp.calls', { 'syncom.procedure': verb, 'syncom.result': result });
    assert.deepStrictEqual(
      [await calls('query', 'ok'), await calls('query', 'refused'), await calls('insert', 'error')],
      [1, 1, 1],
    );
    assertNoIdentityLabels(await collect());
  });

  it('should leave metrics off, not the writer, for a meter missing a factory', () => {
    const otel = createTelemetry({ meter: { createCounter: () => ({ add() {} }) } });
    assert.strictEqual(otel.enabled, true);
    assert.doesNotThrow(() => otel.recordCommit('write', 'applied', 1));
  });

  it('should leave the writer enabled and silent for a meter whose factories throw', () => {
    const meter = {
      createCounter: () => {
        throw new Error('no instruments today');
      },
      createHistogram: () => ({ record() {} }),
    };
    const otel = createTelemetry({ meter });
    assert.strictEqual(otel.enabled, true);
    assert.doesNotThrow(() => {
      otel.recordCommit('write', 'applied', 1);
      otel.recordApply({ applied: 1, duplicates: 1, gaps: 1 }, 1);
      otel.recordLogRoll(1, 1);
    });
  });

  it('should record through no instrument of a meter that threw halfway, the ones it made before included', () => {
    const recorded = [];
    let made = 0;
    const instrument = (name) => ({
      add: (value) => void recorded.push(name),
      record: (value) => void recorded.push(name),
    });
    // The last instrument refused: every one before it was made, and recorded where the reset left it.
    const meter = {
      createCounter: (name) => {
        made++;
        if (name === 'syncom.follow.records') throw new Error('the meter gave out');
        return instrument(name);
      },
      createHistogram: (name) => {
        made++;
        return instrument(name);
      },
    };
    const otel = createTelemetry({ meter });
    assert.ok(made > 40, `${made} asked for`);
    otel.recordCommit('write', 'applied', 1);
    otel.recordLock('wait', 5, 'granted');
    otel.recordWriteConflict('retried', 'write');
    otel.recordMaintenance(true);
    otel.recordFollow(3);
    assert.deepStrictEqual(recorded, []);
  });
});

describe('spans', () => {
  it('should set status 2 and record the exception on an error', () => {
    const { tracer, spans } = createTracing();
    const otel = createTelemetry({ tracer });
    const boom = new TypeError('bad field');
    otel.withSpan('syncom.commit', { 'syncom.op.type': 'inc' }, (handle) => {
      otel.recordError(handle, boom);
      otel.endSpan(handle, { 'syncom.result': 'error' });
    });
    const [span] = spans();
    assert.strictEqual(span.status.code, 2);
    assert.strictEqual(span.status.message, 'bad field');
    assert.strictEqual(span.attributes['error.type'], 'TypeError');
    assert.strictEqual(span.attributes['syncom.op.type'], 'inc');
    assert.strictEqual(span.attributes['syncom.result'], 'error');
    assert.strictEqual(span.events[0].name, 'exception');
  });

  it('should skip null and undefined end-attributes', () => {
    const { tracer, spans } = createTracing();
    const otel = createTelemetry({ tracer });
    otel.withSpan('syncom.apply', {}, (handle) => otel.endSpan(handle, { a: null, b: undefined, c: 0 }));
    const [span] = spans();
    assert.deepStrictEqual(span.attributes, { c: 0 });
  });

  it('should strip identity attributes when includeIdentity is false', () => {
    const { tracer, spans } = createTracing();
    const otel = createTelemetry({ tracer, includeIdentity: false });
    otel.withSpan(
      'syncom.push',
      { 'syncom.peer.url': 'ws://x', 'syncom.peer.node': 'n', 'syncom.record.sid': 'r', 'syncom.ops.count': 3 },
      (handle) => otel.endSpan(handle),
    );
    const [span] = spans();
    assert.deepStrictEqual(span.attributes, { 'syncom.ops.count': 3 });
  });

  it('should nest spans through startActiveSpan under a context manager', (t2) => {
    useActiveContext(t2);
    const { provider, tracer, spans } = createTracing();
    const otel = createTelemetry({ tracer });
    otel.withSpan('syncom.commit', {}, (handle) => {
      const inner = provider.getTracer('inner').startSpan('host-listener');
      inner.end();
      otel.endSpan(handle);
    });
    const [inner, outer] = spans();
    assert.strictEqual(inner.name, 'host-listener');
    assert.strictEqual(inner.parentSpanContext?.spanId, outer.spanContext().spanId);
  });
});

describe('containment: a hostile tracer never breaks the work', () => {
  const work = (otel) => {
    let runs = 0;
    const result = otel.withSpan('syncom.commit', {}, (handle) => {
      runs++;
      otel.endSpan(handle);
      return 'done';
    });
    return { runs, result };
  };

  it('should run the work once under a tracer that throws before invoking the callback', () => {
    const tracer = {
      startActiveSpan() {
        throw new Error('tracer down');
      },
    };
    assert.deepStrictEqual(work(createTelemetry({ tracer })), { runs: 1, result: 'done' });
  });

  it('should still run the work once under a tracer that never invokes the callback', () => {
    const tracer = { startActiveSpan: () => 'ignored you' };
    assert.deepStrictEqual(work(createTelemetry({ tracer })), { runs: 1, result: 'done' });
  });

  it('should run the work once under a tracer that invokes the callback twice', () => {
    const tracer = {
      startActiveSpan(_name, _options, fn) {
        fn({ end() {} });
        return fn({ end() {} });
      },
    };
    assert.deepStrictEqual(work(createTelemetry({ tracer })), { runs: 1, result: 'done' });
  });

  it("should let the callback's result win over whatever the tracer returns", () => {
    const tracer = {
      startActiveSpan(_name, _options, fn) {
        fn({ end() {} });
        return 'not the result';
      },
    };
    assert.deepStrictEqual(work(createTelemetry({ tracer })), { runs: 1, result: 'done' });
  });

  it('should propagate an error thrown by the work untouched', () => {
    const { tracer } = createTracing();
    const otel = createTelemetry({ tracer });
    const boom = new Error('from the work');
    assert.throws(
      () =>
        otel.withSpan('syncom.commit', {}, () => {
          throw boom;
        }),
      (error) => error === boom,
    );
  });

  it('should open a detached span through a tracer with only startSpan', () => {
    let ended = 0;
    const tracer = { startSpan: () => ({ end: () => ended++ }) };
    assert.deepStrictEqual(work(createTelemetry({ tracer })), { runs: 1, result: 'done' });
    assert.strictEqual(ended, 1);
  });

  it('should run the work once under a tracer whose startSpan throws', () => {
    const tracer = {
      startSpan() {
        throw new Error('no span for you');
      },
    };
    assert.deepStrictEqual(work(createTelemetry({ tracer })), { runs: 1, result: 'done' });
  });

  it('should run the work once under a tracer with neither method', () => {
    const tracer = { getSpan: () => null };
    assert.deepStrictEqual(work(createTelemetry({ tracer })), { runs: 1, result: 'done' });
  });

  it('should return the result of the work under a span whose methods throw', () => {
    const hostile = () => {
      throw new Error('span exploded');
    };
    const span = { end: hostile, setAttribute: hostile, setStatus: hostile, recordException: hostile };
    const tracer = { startActiveSpan: (_n, _o, fn) => fn(span) };
    const otel = createTelemetry({ tracer });
    const result = otel.withSpan('syncom.commit', {}, (handle) => {
      otel.recordError(handle, new Error('x'));
      otel.endSpan(handle, { 'syncom.result': 'error' });
      return 'done';
    });
    assert.strictEqual(result, 'done');
  });

  it('should never throw from a recording through an instrument that throws on use', () => {
    const hostile = () => {
      throw new Error('instrument exploded');
    };
    const meter = { createCounter: () => ({ add: hostile }), createHistogram: () => ({ record: hostile }) };
    const otel = createTelemetry({ meter });
    assert.doesNotThrow(() => {
      otel.recordCommit('write', 'applied', 1);
      otel.recordApply({ applied: 1, duplicates: 1, gaps: 1 }, 1);
      otel.recordMalformed();
      otel.recordRejected('register');
      otel.recordConflict('unique');
      otel.recordLimited('ops');
      otel.recordLag(Date.now());
      otel.recordLag('not a stamp');
      otel.recordReplay(1);
      otel.recordPush('relay', 'ok', 1);
      otel.recordBootstrap('ok');
      otel.recordLogRoll(1, 2);
      otel.recordAppend(1);
    });
  });

  it('should tolerate a null handle in recordError and endSpan', () => {
    const { tracer } = createTracing();
    const otel = createTelemetry({ tracer });
    assert.doesNotThrow(() => {
      otel.recordError(null, new Error('x'));
      otel.endSpan(null);
      otel.endSpan({ span: null });
    });
  });
});

describe('Storage telemetry', () => {
  it('should open a commit span per local write, counted by type and result', async (t2) => {
    const { tracer, named } = createTracing();
    const { meter, points } = createMetrics();
    const { storage } = await openTemp(t2, { telemetry: { tracer, meter } });
    const id = await storage.insert({ title: 'Draft' });
    await storage.inc(id, 'views', 2);
    await storage.delete(id);
    const spans = named('syncom.commit');
    assert.deepStrictEqual(
      spans.map((span) => [
        span.attributes['syncom.op.type'],
        span.attributes['syncom.result'],
        span.attributes['syncom.scope'],
      ]),
      [
        ['write', 'applied', '*'],
        ['inc', 'applied', '*'],
        ['delete', 'applied', '*'],
      ],
    );
    assert.ok(spans.every((span) => span.attributes['syncom.record.sid'] === id));
    assert.ok(spans.every((span) => span.status.code === 0));
    assert.strictEqual(spans[0].instrumentationScope.name, SCOPE_NAME);
    assert.strictEqual(
      sum(await points('syncom.commits'), (p) => p.attributes['syncom.result'] === 'applied'),
      3,
    );
    assert.strictEqual(point(await points('syncom.write.duration'), { 'syncom.path': 'commit' }).value.count, 3);
  });

  it('should span a tag, a history read, a version read and a patch batch, with counts and no identity', async (t2) => {
    const { tracer, named } = createTracing();
    const { storage } = await openTemp(t2, { telemetry: { tracer } });
    const id = await storage.insert({ n: 0 });
    for (let i = 1; i <= 3; i++) await storage.update(id, { n: i });
    await storage.tag('v1');
    await storage.untag('v1');
    const { versions } = await storage.history(id, { limit: 2 });
    await storage.get(id, { at: versions[1].eventId });
    await storage.applyPatches(id, [
      { action: 'put', field: 'n', value: 9 },
      { action: 'inc', field: 'hits', value: 1 },
    ]);
    const [tag] = named('syncom.tag');
    assert.strictEqual(tag.attributes['syncom.records'], 1);
    assert.strictEqual(named('syncom.untag').length, 1);
    const [history] = named('syncom.history');
    const read = (span, keys) => keys.map((key) => span.attributes[key]);
    assert.deepStrictEqual(read(history, ['syncom.ops.count', 'syncom.versions', 'syncom.exact']), [4, 2, true]);
    const [version] = named('syncom.version');
    assert.strictEqual(version.attributes['syncom.ops.count'], 3, 'the entries inside the cut');
    const [patches] = named('syncom.patches');
    assert.deepStrictEqual(read(patches, ['syncom.ops.count', 'syncom.ops.applied']), [2, 2]);
    assert.strictEqual(named('syncom.commit').length, 6, 'the patch ops are commit spans too');
    for (const span of [tag, history, version, patches]) {
      assert.strictEqual('syncom.record.sid' in span.attributes, false, `${span.name} carries no identity`);
    }
  });

  it('should record a refused local write as an error span and an error sample', async (t2) => {
    const { tracer, named } = createTracing();
    const { meter, points } = createMetrics();
    const { storage } = await openTemp(t2, { telemetry: { tracer, meter } });
    const id = await storage.insert({ hits: 'text' });
    await assert.rejects(() => storage.inc(id, 'hits', 1), /register/);
    const span = named('syncom.commit').at(-1);
    assert.strictEqual(span.attributes['syncom.op.type'], 'inc');
    assert.strictEqual(span.status.code, 2);
    assert.strictEqual(span.attributes['error.type'], 'SyncomError');
    assert.strictEqual(span.events[0].name, 'exception');
    assert.strictEqual(
      sum(await points('syncom.commits'), (p) => p.attributes['syncom.result'] === 'error'),
      1,
    );
  });

  it('should keep a write to an encrypted record local: result encrypted, no error', async (t2) => {
    const { tracer, named } = createTracing();
    const { storage } = await openTemp(t2, { telemetry: { tracer } });
    await storage.saveData('s1', { secret: 1 }, { encrypted: true });
    await storage.set('s1', { secret: 2 });
    assert.deepStrictEqual(await storage.get('s1'), { secret: 2 });
    const [span] = named('syncom.commit');
    assert.strictEqual(span.attributes['syncom.result'], 'encrypted');
    assert.strictEqual(span.attributes['syncom.scope'], undefined);
    assert.strictEqual(span.status.code, 0);
  });

  it('should count a merge but not span it; joining what is held already is a noop', async (t2) => {
    const { tracer, named } = createTracing();
    const { meter, points } = createMetrics();
    const { storage } = await openTemp(t2, { telemetry: { tracer, meter } });
    await storage.insert({ a: 1 });
    const page = await storage.snapshot();
    await storage.mergeSnapshot(page.records);
    assert.strictEqual(named('syncom.commit').length, 1, 'only the insert has a span');
    const commits = await points('syncom.commits');
    assert.strictEqual(point(commits, { 'syncom.op.type': 'merge', 'syncom.result': 'noop' }).value, 1);
  });

  it('should count a push a hosted unit refuses by its limits', async (t2) => {
    const { meter, points } = createMetrics();
    const { packOps } = require('../src/sync/wire.js');
    const { storage } = await openTemp(t2, { telemetry: { meter } });
    const link = new MemoryLink(storage.sync.unit({ access: 'public', limits: { opsPerPush: 1 } }));
    await link.call('syncom/hello', { node: 'peer', version: 1 });
    const ops = packOps([
      remoteOp('peer', 1, 'write', 'r1', { data: {} }),
      remoteOp('peer', 2, 'write', 'r2', { data: {} }),
    ]);
    await assert.rejects(() => link.call('syncom/push', { ops }), { code: 413 });
    assert.strictEqual(point(await points('syncom.ops.limited'), { 'syncom.reason': 'ops' }).value, 1);
  });

  it('should count a unique key a peer’s op leaves shared', async (t2) => {
    const { meter, points } = createMetrics();
    const schema = { entities: { Post: { unique: ['slug'] } } };
    const { storage } = await openTemp(t2, { telemetry: { meter }, schema });
    storage.on('conflict', () => {});
    await storage.Post.insert({ slug: 's' });
    await storage.applyRemote([remoteOp('peer', 1, 'write', 'r1', { data: { slug: 's', $type: 'Post' } })]);
    assert.strictEqual(point(await points('syncom.conflicts'), { 'syncom.kind': 'unique' }).value, 1);
  });

  it('should count the batch in an apply span, and sample ops by outcome, rejections and lag', async (t2) => {
    const { tracer, named } = createTracing();
    const { meter, points, collect } = createMetrics();
    const { storage } = await openTemp(t2, { telemetry: { tracer, meter } });
    storage.on('error', () => {});
    const id = await storage.insert({ hits: 'text' });
    const { createSigner, tamper } = require('./utils/signed.js');
    const signer = await createSigner();
    const forged = tamper(await signer.sign({ seq: 1, ts: Date.now(), type: 'write', sid: 'r9', data: { z: 1 } }));
    // The same op twice is a duplicate: one made anew at its seq could carry another stamp, if the clock ticked
    // between the two, and would be another op there (ALX_ERR_EQUIVOCATION).
    const written = remoteOp('peer', 1, 'write', 'r1', { data: { a: 1 } });
    const result = await storage.applyRemote([
      written,
      written,
      remoteOp('peer', 3, 'set', 'r1', { data: { b: 1 } }),
      'garbage',
      remoteOp('peer', 2, 'inc', id, { key: 'hits', value: 1 }),
      forged,
    ]);
    assert.deepStrictEqual(result, {
      applied: 2,
      skipped: 0,
      duplicates: 1,
      gaps: 1,
      malformed: 1,
      unsigned: 0,
      forged: 1,
      outOfScope: 0,
      equivocations: 0,
      gapped: { peer: { held: 1, offered: 3 } },
    });
    const [span] = named('syncom.apply');
    assert.strictEqual(span.attributes['syncom.ops.count'], 6);
    assert.strictEqual(span.attributes['syncom.ops.applied'], 2);
    assert.strictEqual(span.attributes['syncom.ops.duplicates'], 1);
    assert.strictEqual(span.attributes['syncom.ops.gaps'], 1);
    assert.strictEqual(span.attributes['syncom.ops.malformed'], 1);
    assert.strictEqual(span.attributes['syncom.ops.forged'], 1);
    assert.strictEqual(span.attributes['syncom.ops.unsigned'], 0);
    assert.strictEqual(span.status.code, 0);
    const received = await points('syncom.ops.received');
    assert.strictEqual(point(received, { 'syncom.outcome': 'applied' }).value, 2);
    assert.strictEqual(point(received, { 'syncom.outcome': 'duplicate' }).value, 1);
    assert.strictEqual(point(received, { 'syncom.outcome': 'gap' }).value, 1);
    assert.strictEqual(point(received, { 'syncom.outcome': 'malformed' }).value, 1);
    assert.strictEqual(point(received, { 'syncom.outcome': 'refused' }).value, 1);
    const rejected = await points('syncom.ops.rejected');
    assert.strictEqual(point(rejected, { 'syncom.reason': 'register' }).value, 1);
    assert.strictEqual(point(rejected, { 'syncom.reason': 'forged' }).value, 1);
    const [lag] = await points('syncom.replication.lag');
    assert.strictEqual(lag.value.count, 2);
    assert.strictEqual(point(await points('syncom.write.duration'), { 'syncom.path': 'apply' }).value.count, 1);
    assertNoIdentityLabels(await collect());
  });

  it('should span a replayed tail on reopen', async (t2) => {
    const { tracer, named } = createTracing();
    const { meter, points } = createMetrics();
    // Crash between "logged" and "written": the backend fails the record
    // write, so the op is in the log and nothing else — the batch a clean
    // close must not seal.
    const base = require('../src/fsi.js');
    let failing = false;
    const fsi = {
      ...base,
      write: async (dir2, name, content, options) => {
        if (failing && dir2.endsWith('data')) throw new Error('ENOSPC');
        return base.write(dir2, name, content, options);
      },
    };
    const { dir, storage: first } = await openTemp(t2, { fsi });
    const id = 'lost';
    failing = true;
    const errors = [];
    first.on('error', (error) => errors.push(error));
    await first.set(id, { n: 1 });
    assert.strictEqual(errors[0].code, 'ALX_ERR_UNPERSISTED');
    failing = false;
    await first.close();
    const second = await syncom.createDatabase({
      defer: 0,
      path: dir,
      logger: false,
      fsi,
      telemetry: { tracer, meter },
    });
    t2.after(() => second.close().catch(() => {}));
    assert.deepStrictEqual(await second.get(id), { n: 1 });
    const [span] = named('syncom.replay');
    assert.strictEqual(span.attributes['syncom.ops.count'], 1);
    assert.strictEqual(span.attributes['syncom.records'], 1);
    assert.strictEqual(point(await points('syncom.write.duration'), { 'syncom.path': 'replay' }).value.count, 1);
  });

  it('should keep the record id off the span with includeIdentity: false', async (t2) => {
    const { tracer, named } = createTracing();
    const { storage } = await openTemp(t2, { telemetry: { tracer, includeIdentity: false } });
    await storage.insert({ n: 1 });
    const [span] = named('syncom.commit');
    assert.strictEqual(span.attributes['syncom.record.sid'], undefined);
    assert.strictEqual(span.attributes['syncom.op.type'], 'write');
  });

  it('should nest a commit under whatever span is active — a wrpc handler, say', async (t2) => {
    useActiveContext(t2);
    const { provider, tracer, named } = createTracing();
    const { storage } = await openTemp(t2, { telemetry: { tracer } });
    const outer = await provider.getTracer('host').startActiveSpan('request', async (span) => {
      await storage.insert({ n: 1 });
      span.end();
      return span;
    });
    const [commit] = named('syncom.commit');
    assert.strictEqual(commit.parentSpanContext?.spanId, outer.spanContext().spanId);
  });

  it('should record nothing, and measure nothing, when telemetry is off', async (t2) => {
    const { storage } = await openTemp(t2);
    assert.strictEqual(storage.telemetry, DISABLED);
    assert.strictEqual(storage.sync.storage.telemetry.enabled, false);
    await storage.insert({ n: 1 });
  });
});

describe('Sync telemetry', () => {
  const createStorage =
    (telemetryOf) =>
    async (t2, name, options = {}) => {
      const dir = await createTemp();
      t2.after(() => cleanupTemp(dir));
      const storage = await syncom.createDatabase({
        defer: 0,
        path: dir,
        logger: false,
        telemetry: telemetryOf(name),
        ...options,
      });
      t2.after(() => storage.close().catch(() => {}));
      return storage;
    };

  it('should form one trace of a write, its relay push and the peer apply', async (t2) => {
    useActiveContext(t2);
    const tracing = { A: createTracing(), B: createTracing() };
    const mesh = await createMesh(
      t2,
      ['A', 'B'],
      [['A', 'B']],
      createStorage((name) => ({ tracer: tracing[name].tracer })),
    );
    const a = mesh.get('A');
    const b = mesh.get('B');
    // After the handshake: a write that lands before its push is sent along
    // with it as a 'handshake' push, not relayed.
    await waitUntil(() => a.sync.peers()[0]?.subscribed);
    await a.insert({ n: 1 });
    await settle([a, b]);
    const [commit] = tracing.A.named('syncom.commit');
    const [push] = tracing.A.named('syncom.push');
    const [apply] = tracing.B.named('syncom.apply');
    assert.strictEqual(push.attributes['syncom.push.reason'], 'relay');
    assert.strictEqual(push.attributes['syncom.ops.count'], 1);
    assert.strictEqual(push.attributes['syncom.pages'], 1);
    assert.strictEqual(push.attributes['syncom.peer.url'], 'mem://B');
    assert.strictEqual(push.attributes['syncom.peer.node'], b.nodeId);
    assert.strictEqual(push.status.code, 0);
    // The relay was scheduled from inside the commit; the peer applied it
    // inside the push. One trace, three spans, two nodes.
    assert.strictEqual(push.parentSpanContext?.spanId, commit.spanContext().spanId);
    assert.strictEqual(apply.parentSpanContext?.spanId, push.spanContext().spanId);
    assert.strictEqual(apply.spanContext().traceId, commit.spanContext().traceId);
    assert.strictEqual(apply.attributes['syncom.ops.applied'], 1);
  });

  it('should say why for each of a handshake push, a failed relay and a manual retry', async (t2) => {
    const { tracer, named } = createTracing();
    const { meter, points, collect } = createMetrics();
    const { storage: b } = await openTemp(t2);
    const unit = b.sync.unit({ access: 'public' });
    let link = null;
    const connect = () => {
      link = new MemoryLink(unit);
      return link;
    };
    const { storage: a } = await openTemp(t2, { telemetry: { tracer, meter }, sync: { connect, autoStart: false } });
    await a.insert({ first: true });
    await a.sync.addNode({ url: 'mem://B' });
    await a.sync.start();
    await settle([a, b]);
    const [handshake] = named('syncom.push');
    assert.strictEqual(handshake.attributes['syncom.push.reason'], 'handshake');
    assert.strictEqual(handshake.attributes['syncom.ops.count'], 1);

    // The relay of the next write is refused by the link.
    const call = link.call.bind(link);
    let refuse = true;
    link.call = (method, args) =>
      refuse && method === 'syncom/push' ? Promise.reject(new Error('push refused')) : call(method, args);
    await a.insert({ second: true });
    await waitUntil(() => named('syncom.push').length === 2);
    const relay = named('syncom.push')[1];
    assert.strictEqual(relay.attributes['syncom.push.reason'], 'relay');
    assert.strictEqual(relay.status.code, 2);
    assert.strictEqual(relay.status.message, 'push refused');

    refuse = false;
    const [{ pushed }] = await a.sync.sync();
    assert.strictEqual(pushed, 1);
    const manual = named('syncom.push')[2];
    assert.strictEqual(manual.attributes['syncom.push.reason'], 'manual');
    assert.strictEqual(manual.status.code, 0);

    const pushes = await points('syncom.push.ops');
    assert.strictEqual(point(pushes, { 'syncom.push.reason': 'handshake', 'syncom.result': 'ok' }).value.count, 1);
    assert.strictEqual(point(pushes, { 'syncom.push.reason': 'relay', 'syncom.result': 'error' }).value.count, 1);
    assert.strictEqual(point(pushes, { 'syncom.push.reason': 'manual', 'syncom.result': 'ok' }).value.sum, 1);
    assertNoIdentityLabels(await collect());
  });

  it('should record a bootstrap as one span, the host rolling its log under spans of its own', async (t2) => {
    const tracing = { A: createTracing(), B: createTracing() };
    const metrics = { A: createMetrics(), B: createMetrics() };
    const options = { sync: { log: { rollAfter: 2 }, retention: { ops: 4 } } };
    const telemetryOf = (name) => ({ tracer: tracing[name].tracer, meter: metrics[name].meter });
    const mesh = await createMesh(t2, ['A', 'B'], [], createStorage(telemetryOf), options);
    const a = mesh.get('A');
    const id = await a.insert({ n: 0 });
    for (let i = 0; i < 12; i++) await a.inc(id, 'hits', 1);
    await a.insert({ other: true });
    assert.ok(a.log.floor > 1, 'history was compacted');

    const rolls = tracing.A.named('syncom.log.roll');
    assert.ok(rolls.length >= 3);
    // A roll seals the batches before the one just appended (that one is
    // not applied yet): with rollAfter 2, one batch per roll.
    assert.ok(rolls.every((span) => span.attributes['syncom.log.sealed'] === 1));
    assert.ok(rolls.at(-1).attributes['syncom.log.floor'] > 1);
    assert.ok(rolls.some((span) => span.attributes['syncom.log.dropped'] >= 1));
    const segments = await metrics.A.points('syncom.log.segments');
    assert.strictEqual(point(segments, { 'syncom.log.event': 'sealed' }).value, rolls.length);
    assert.ok(point(segments, { 'syncom.log.event': 'dropped' }).value >= 1);
    assert.strictEqual((await metrics.A.points('syncom.log.append.duration'))[0].value.count, 14);

    const b = mesh.get('B');
    await b.sync.addNode({ url: 'mem://A' });
    await settle([a, b]);
    assert.strictEqual((await b.get(id)).hits, 12);
    const [bootstrap] = tracing.B.named('syncom.bootstrap');
    assert.strictEqual(bootstrap.attributes['syncom.peer.url'], 'mem://A');
    assert.strictEqual(bootstrap.attributes['syncom.peer.node'], a.nodeId);
    assert.ok(bootstrap.attributes['syncom.pages'] >= 1);
    assert.strictEqual(bootstrap.attributes['syncom.records'], 2);
    assert.strictEqual(bootstrap.status.code, 0);
    assert.strictEqual(point(await metrics.B.points('syncom.bootstraps'), { 'syncom.result': 'ok' }).value, 1);
    // The joined records were merges: counted, never spanned.
    const merges = point(await metrics.B.points('syncom.commits'), {
      'syncom.op.type': 'merge',
      'syncom.result': 'applied',
    });
    assert.strictEqual(merges.value, 2);
    assert.ok(tracing.B.named('syncom.commit').every((span) => span.attributes['syncom.op.type'] !== 'merge'));
  });

  it('should record a failed bootstrap as an error span and an error sample', async (t2) => {
    const { tracer, named } = createTracing();
    const { meter, points } = createMetrics();
    const options = { sync: { log: { rollAfter: 2 }, retention: { ops: 4 } } };
    const { storage: a } = await openTemp(t2, options);
    const id = await a.insert({ n: 0 });
    for (let i = 0; i < 12; i++) await a.inc(id, 'hits', 1);
    assert.ok(a.log.floor > 1);
    const unit = a.sync.unit({ access: 'public' });
    const connect = () => {
      const link = new MemoryLink(unit);
      const call = link.call.bind(link);
      link.call = (method, args) =>
        method === 'syncom/snapshot' ? Promise.reject(new Error('no snapshots')) : call(method, args);
      return link;
    };
    const { storage: b } = await openTemp(t2, { telemetry: { tracer, meter }, sync: { connect, autoStart: false } });
    b.sync.on('error', () => {});
    await b.sync.addNode({ url: 'mem://A' });
    await b.sync.start();
    await waitUntil(() => named('syncom.bootstrap').length === 1);
    const [span] = named('syncom.bootstrap');
    assert.strictEqual(span.status.code, 2);
    assert.strictEqual(span.status.message, 'no snapshots');
    assert.strictEqual(point(await points('syncom.bootstraps'), { 'syncom.result': 'error' }).value, 1);
  });
});

describe('OpLog telemetry', () => {
  it('should take the option on a bare log too', async (t2) => {
    const dir = await createTemp();
    t2.after(() => cleanupTemp(dir));
    const { tracer, named } = createTracing();
    const { meter, points } = createMetrics();
    // A log on its own takes a writer — the adapter is the plugin's.
    const telemetry = createTelemetry({ tracer, meter });
    const log = await openLog(dir, { telemetry, rollAfter: 2, retention: { ops: 4 } });
    for (let seq = 1; seq <= 8; seq++) {
      await log.append([{ origin: 'n', seq, ts: seq, type: 'write', sid: 'r', data: {} }]);
    }
    await log.close();
    const rolls = named('syncom.log.roll');
    assert.strictEqual(rolls.length, 4);
    assert.ok(rolls.every((span) => span.attributes['syncom.log.sealed'] === 2));
    assert.strictEqual(rolls[0].attributes['syncom.log.dropped'], 0);
    assert.strictEqual(rolls.at(-1).attributes['syncom.log.dropped'], 1);
    assert.strictEqual(rolls.at(-1).attributes['syncom.log.floor'], log.floor);
    const segments = await points('syncom.log.segments');
    assert.strictEqual(point(segments, { 'syncom.log.event': 'sealed' }).value, 4);
    assert.strictEqual(point(segments, { 'syncom.log.event': 'dropped' }).value, 2);
    assert.strictEqual((await points('syncom.log.append.duration'))[0].value.count, 8);
    const groups = (await points('syncom.log.group.ops'))[0].value;
    assert.deepStrictEqual([groups.count, groups.sum], [8, 8], 'one op a group, each its own');
  });

  it('should neither measure nor span an empty append', async (t2) => {
    const dir = await createTemp();
    t2.after(() => cleanupTemp(dir));
    const { tracer, spans } = createTracing();
    const { meter, collect } = createMetrics();
    const log = await openLog(dir, { telemetry: { tracer, meter } });
    assert.deepStrictEqual(await log.append([]), []);
    await log.close();
    assert.strictEqual(spans().length, 0);
    assert.strictEqual((await collect()).length, 0);
  });
});

describe('What the engine adds beyond the write path', () => {
  it('should record hook durations, the lock wait, host refusals and the gauges', async (t2) => {
    const { meter, points } = createMetrics();
    const { dir, storage } = await openTemp(t2, {
      telemetry: { meter },
      hooks: { beforeWrite: async () => void (await new Promise((resolve) => setTimeout(resolve, 2))) },
    });
    const id = await storage.insert({ n: 1 });
    await storage.update(id, { n: 2 });
    const hooks = await points('syncom.hook.duration');
    assert.strictEqual(point(hooks, { 'syncom.hook': 'beforeWrite' }).value.count, 2);
    assert.ok(point(hooks, { 'syncom.hook': 'beforeWrite' }).value.sum >= 2);
    assert.strictEqual((await points('syncom.open.lock.wait'))[0].value.count, 1);
    // Refusals before the handler, by code.
    const unit = storage.sync.unit({
      access: 'public',
      scopes: (principal, hello) => (hello.node === 'p' ? null : ['*']),
    });
    const link = new MemoryLink(unit);
    await assert.rejects(() => link.call('syncom/push', { ops: [] }), { code: 428 });
    await assert.rejects(() => link.call('syncom/hello', {}), { code: 400 });
    await assert.rejects(() => link.call('syncom/hello', { node: 'p' }), { code: 403 });
    await assert.rejects(() => link.call('syncom/hello', { node: storage.nodeId }), { code: 409 });
    const refused = await points('syncom.hello.refused');
    for (const code of ['428', '400', '403', '409']) {
      assert.strictEqual(point(refused, { 'syncom.code': code }).value, 1, code);
    }
    // The gauges read the storage when the SDK collects.
    assert.strictEqual((await points('syncom.cache.size'))[0].value, 1);
    assert.strictEqual((await points('syncom.catalog.size'))[0].value, 1);
    assert.strictEqual((await points('syncom.log.length'))[0].value, 2);
    assert.strictEqual((await points('syncom.queue.depth'))[0].value, 0);
    assert.strictEqual((await points('syncom.outbox.size'))[0].value, 0);
    for (const name of ['syncom.inflight', 'syncom.deferred', 'syncom.held']) {
      assert.strictEqual((await points(name))[0].value, 0, name);
    }
    assertNoIdentityLabels(
      await (async () => {
        const { collect } = createMetrics();
        return collect();
      })(),
    );
    assert.ok(dir);
  });

  it('should span a snapshot, a scrub and a catalog rebuild; skipped ops are their own outcome', async (t2) => {
    const { tracer, named } = createTracing();
    const { meter, points } = createMetrics();
    const { dir, storage } = await openTemp(t2, {
      telemetry: { tracer, meter },
      hooks: { beforeApply: ({ op }) => op.sid !== 'skip' },
    });
    storage.on('error', () => {});
    await storage.insert({ n: 1 });
    await storage.insert({ n: 2 });
    const page = await storage.snapshot({ limit: 10 });
    assert.strictEqual(page.records.length, 2);
    const [snapshot] = named('syncom.snapshot');
    assert.strictEqual(snapshot.attributes['syncom.limit'], 10);
    assert.strictEqual(snapshot.attributes['syncom.records'], 2);
    assert.strictEqual(snapshot.attributes['syncom.done'], true);
    const gone = await storage.insert({ secret: 's' });
    await storage.purge(gone);
    const [scrub] = named('syncom.log.scrub');
    assert.strictEqual(scrub.attributes['syncom.log.scrubbed'], 2, 'the write and the purge op itself');
    await storage.applyRemote([
      remoteOp('peer', 1, 'write', 'skip', { data: { a: 1 } }),
      remoteOp('peer', 2, 'write', 'keep', { data: { a: 1 } }),
    ]);
    const received = await points('syncom.ops.received');
    assert.strictEqual(point(received, { 'syncom.outcome': 'applied' }).value, 1);
    assert.strictEqual(point(received, { 'syncom.outcome': 'skipped' }).value, 1);
    // A rebuild: the catalog file gone, the next open scans data/ under a span.
    await storage.close();
    await require('node:fs/promises').rm(require('node:path').join(dir, 'index', 'catalog.json'));
    const second = await syncom.createDatabase({ defer: 0, path: dir, logger: false, telemetry: { tracer, meter } });
    t2.after(() => second.close().catch(() => {}));
    // The first open rebuilt an empty directory too; the last span is this one.
    const rebuild = named('syncom.catalog.rebuild').at(-1);
    assert.strictEqual(rebuild.attributes['syncom.records'], 4, 'every entry with a file, the tombstone included');
  });

  it('should keep the scope and the exception text off a span too with includeIdentity: false', async (t2) => {
    const { tracer, spans } = createTracing();
    const otel = createTelemetry({ tracer, includeIdentity: false });
    otel.withSpan('syncom.commit', { 'syncom.op.type': 'write' }, (handle) => {
      otel.recordError(handle, Object.assign(new Error('Record r-123 is invalid'), { code: 'ALX_ERR_OP_INVALID' }));
      otel.endSpan(handle, { 'syncom.scope': 'tenant-7', 'syncom.result': 'error' });
    });
    const [span] = spans();
    assert.deepStrictEqual(span.attributes, {
      'syncom.op.type': 'write',
      'syncom.result': 'error',
      'error.type': 'Error',
    });
    assert.strictEqual(span.status.message, 'ALX_ERR_OP_INVALID');
    assert.strictEqual(span.events.length, 0, 'no exception event: its message names the record');
    const { storage } = await openTemp(t2, { telemetry: { tracer, includeIdentity: false } });
    await storage.insert({ n: 1 });
    const commit = spans().find((s) => s.name === 'syncom.commit' && s.attributes['syncom.result'] === 'applied');
    assert.strictEqual('syncom.scope' in commit.attributes, false);
    assert.strictEqual('syncom.record.sid' in commit.attributes, false);
  });

  it('should contain a hostile observable gauge; a meter without the factory keeps the rest', async () => {
    const hostile = () => {
      throw new Error('gauge boom');
    };
    const noGauge = { createCounter: () => ({ add() {} }), createHistogram: () => ({ record() {} }) };
    const without = createTelemetry({ meter: noGauge });
    assert.strictEqual(without.enabled, true);
    without.gauges(() => ({ cache: 1 }));
    const throwingFactory = { ...noGauge, createObservableGauge: hostile };
    const partial = createTelemetry({ meter: throwingFactory });
    assert.strictEqual(partial.enabled, true, 'the writer survives; the instruments are off');
    partial.gauges(() => ({ cache: 1 }));
    const throwingCallback = { ...noGauge, createObservableGauge: () => ({ addCallback: hostile }) };
    createTelemetry({ meter: throwingCallback }).gauges(() => ({ cache: 1 }));
    let observed = null;
    const observing = {
      ...noGauge,
      createObservableGauge: () => ({
        addCallback: (callback) => {
          observed = callback;
        },
      }),
    };
    createTelemetry({ meter: observing }).gauges(() => {
      throw new Error('read boom');
    });
    assert.doesNotThrow(() => observed({ observe: hostile }), 'a reader that throws is contained');
    // The last gauge registered reads whether a hub waits for an answer of the others (the sync plugin's own reader
    // hands that key among a few, and no other); a key that is no number is observed by none.
    createTelemetry({ meter: observing }).gauges(() => ({ uploads: 3, words: 1, asking: 2, cache: 'not a number' }));
    const seen = [];
    observed({ observe: (value) => seen.push(value) });
    assert.deepStrictEqual(seen, [2]);
    observed({ observe: hostile });
  });
});

describe("containment: an application's writer that lacks a method or throws never breaks or holds up a write", () => {
  // Closed when the whole group is done, as the parent test's teardown did.
  const opened = [];
  after(async () => {
    for (const storage of opened) await storage.close().catch(() => {});
  });
  const createDatabase = (telemetry) =>
    syncom.createDatabase({ fsi: require('../src/memory/memory.js').memory(), lock: false, defer: 0, telemetry });
  const within = (promise, label) =>
    Promise.race([
      promise,
      new Promise((resolve, reject) => setTimeout(() => reject(new Error(`${label}: still pending`)), 2000).unref()),
    ]);

  it('should neither break nor hold up a write through a writer with only enabled and withSpan', async () => {
    const storage = await createDatabase({ enabled: true, withSpan: (_name, _attributes, fn) => fn(null) });
    opened.push(storage);
    const id = await within(storage.insert({ n: 1 }), 'insert');
    await within(storage.update(id, { n: 2 }), 'update');
    assert.strictEqual((await storage.get(id)).n, 2);
  });

  it('should neither break nor hold up a write through a writer whose every recording method throws', async () => {
    const thrower = () => {
      throw new Error('writer down');
    };
    const writer = { enabled: true, withSpan: (_name, _attributes, fn) => fn(null) };
    for (const name of require('../src/telemetry/writer.js').METHODS) writer[name] = thrower;
    const storage = await createDatabase(writer);
    opened.push(storage);
    const id = await within(storage.insert({ n: 1 }), 'insert');
    await within(storage.flush(), 'flush');
    assert.strictEqual((await storage.get(id)).n, 1);
  });

  it('should run the work once and return its result when withSpan throws, never calls, or calls twice', () => {
    const { writerOf } = require('../src/telemetry/writer.js');
    const run = (withSpan) => {
      let runs = 0;
      const result = writerOf({ enabled: true, withSpan }).withSpan('syncom.commit', {}, () => {
        runs++;
        return 'done';
      });
      return { runs, result };
    };
    const thrown = () => {
      throw new Error('down');
    };
    assert.deepStrictEqual(run(thrown), { runs: 1, result: 'done' });
    assert.deepStrictEqual(
      run(() => 'ignored'),
      { runs: 1, result: 'done' },
    );
    assert.deepStrictEqual(
      run((_n, _a, fn) => {
        fn(null);
        return fn(null);
      }),
      { runs: 1, result: 'done' },
    );
    assert.deepStrictEqual(
      run((_n, _a, fn) => {
        fn(null);
        throw new Error('after the work');
      }),
      { runs: 1, result: 'done' },
    );
    const failing = writerOf({ enabled: true, withSpan: (_n, _a, fn) => fn(null) });
    assert.throws(
      () =>
        failing.withSpan('x', {}, () => {
          throw new Error('the work failed');
        }),
      /the work failed/,
    );
    assert.strictEqual(writerOf(failing), failing, 'a contained writer is not wrapped twice');
  });
});
