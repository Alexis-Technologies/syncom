import { expectAssignable, expectError, expectNotAssignable, expectType } from 'tsd';
import * as syncom from '../index.js';
import type {
  RecordData,
  CrdtDelta,
  EntityDefinition,
  Fsi,
  KeyPair,
  Node,
  Reference,
  Schema,
  Database,
  StorageOptions,
  SyncomCollection,
  SyncomError,
  SyncomErrorCode,
  SyncomDocument,
  SyncomTelemetryOptions,
} from '../index.js';
import { memory } from '../src/memory/memory.js';

// The key functions are the signing and encryption subpaths'; the pair shape stays here.
expectAssignable<KeyPair>({ publicKey: 'pub', privateKey: 'priv' });

// backends
expectAssignable<Fsi>(memory());
expectType<number>(memory().size);
expectType<Record<string, string>>(memory().dump());
expectType<boolean>(syncom.isFsi({}));
expectAssignable<StorageOptions>({ fsi: memory(), durable: true });
expectAssignable<Fsi>({
  read: async () => '',
  write: async () => {},
  exists: async () => true,
  remove: async () => {},
  list: async () => [],
});
expectError(syncom.createDatabase({ fsi: {} }));
expectError(syncom.createDatabase({ durable: 'yes' }));
expectAssignable<StorageOptions>({ lock: 'wait' });
expectAssignable<StorageOptions>({ lock: false });
expectAssignable<StorageOptions>({ readOnly: true });
expectError(syncom.createDatabase({ readOnly: 'yes' }));
expectError(syncom.createDatabase({ lock: 'maybe' }));
expectError(syncom.createDatabase({ lock: true }));
expectAssignable<StorageOptions>({ cache: { max: 100 }, integrity: 'lazy', catalog: { flushEvery: 10 } });
expectError(syncom.createDatabase({ integrity: 'trust' }));
expectError(syncom.createDatabase({ cache: { max: 'many' } }));
expectType<Fsi | null>(storage.fsi);
expectType<Promise<syncom.OpLog>>(new syncom.OpLog('base', { fsi: memory() }));

// fsi
expectType<Promise<string>>(syncom.read('dir', 'file.json'));
expectType<Promise<void>>(syncom.write('dir', 'file.json', '{}'));
expectType<Promise<boolean>>(syncom.exists('dir', 'file.json'));
expectType<Promise<void>>(syncom.remove('dir', 'file.json'));
expectType<Promise<string[]>>(syncom.list('dir'));

// crdt
expectType<CrdtDelta>(syncom.diff({ a: 1 }, { a: 2 }));
expectType<unknown>(syncom.merge({ a: 1 }, { a: 2 }));
expectType<unknown>(syncom.apply({}, [{ type: 'inc', key: 'hits', value: 1 }]));
expectError(syncom.apply({}, [{ type: 'nope' }]));

// storage
declare const storage: Database;
expectType<Promise<Database>>(syncom.createDatabase());
expectType<Promise<Database>>(syncom.createDatabase({ path: 'data' }));
// A schema turns entity names into typed collections on the storage object.
syncom.createDatabase({ path: 'data', schema: { entities: { Post: {}, Author: {} } } }).then((typed) => {
  expectType<SyncomCollection>(typed.Post);
  expectType<SyncomCollection>(typed.Author);
  expectError(typed.Nope);
  expectType<Promise<string>>(typed.insert({ a: 1 }));
});
expectAssignable<StorageOptions>({ path: 'data', schema: {} as Schema });
// Entity definitions: a validator of any of the three shapes, the sid key, the indexes.
expectAssignable<StorageOptions>({
  schema: {
    version: 2,
    entities: {
      Project: { schema: {}, sidField: 'projectId', index: ['orgId'], unique: ['slug', ['orgId', 'name']] },
      Fn: { schema: (data: unknown) => data !== null, sidField: false },
      Thin: { schema: { fields: {} }, validate: false, fields: { title: 'string' } },
    },
  },
  validator: { compile: () => (data) => data },
});
expectAssignable<EntityDefinition>({ schema: {}, validate: false });
expectAssignable<EntityDefinition>({});
expectAssignable<StorageOptions>({ schema: { version: 2, snapshot: { any: 'json' } } });
expectAssignable<StorageOptions>({
  schema: {
    version: 3,
    migrations: {
      2: { up: (data) => ({ ...data, two: true }) },
      3: { Post: { up: async (data, ctx) => ({ ...data, entity: ctx.entity, from: ctx.from }) } },
    },
    ahead: 'hold',
    lens: 'migrations',
  },
});
expectError(syncom.createDatabase({ schema: { ahead: 'ignore' } }));
expectError(syncom.createDatabase({ schema: { lens: 'none' } }));
expectError(syncom.createDatabase({ schema: { version: 2, migrations: { 2: { up: 'rename' } } } }));
expectType<Promise<{ migrated: number; counters: number; sets: number; lists: number; texts: number; trees: number }>>(
  storage.migrate({ entities: ['Post'], batch: 10 }),
);
expectType<{ replayed: number } | null>(storage.schemaInfo!.held);
storage.on('schema', (event) => {
  if (event.kind === 'ahead') {
    expectType<boolean>(event.held);
    expectType<syncom.SyncOp>(event.op);
  }
});
expectType<syncom.LogEntry[]>(log.held());
expectType<number | undefined>(log.held()[0].held);
expectType<Promise<syncom.LogEntry[]>>(log.append([], { skipped: null, held: new Map() }));
expectType<syncom.SchemaStatus | null>(storage.schemaInfo);
expectType<syncom.SchemaInfo | null>(storage.schemaInfo!.previous);
storage.on('schema', (event) => {
  if (event.kind === 'drift') {
    expectType<syncom.PeerRef>(event.peer);
    expectType<string>(event.local);
  }
});
expectError(syncom.createDatabase({ schema: { version: '2' } }));
expectError(syncom.createDatabase({ schema: { lenses: {} } }));
expectError(syncom.createDatabase({ schema: { entities: { P: { sidField: 1 } } } }));
expectError(syncom.createDatabase({ schema: { entities: { P: { idField: 'key' } } } }));
expectError(syncom.createDatabase({ schema: { entities: { P: { validate: true } } } }));
expectError(syncom.createDatabase({ schema: { entities: { P: { index: 'orgId' } } } }));
expectError(syncom.createDatabase({ schema: { entities: { P: { uniqe: ['slug'] } } } }));
expectError(syncom.createDatabase({ validator: {} }));
expectType<Promise<unknown>>(storage.check('Project', { title: 'a' }));
const validationError = new syncom.ValidationError('Project failed validation at title: is required', {
  entity: 'Project',
  issues: [{ path: ['title'], message: 'is required', code: 'required' }],
});
expectType<'ALX_ERR_VALIDATION_FAILED'>(validationError.code);
expectType<string | null>(validationError.entity);
expectType<syncom.ValidationIssue[]>(validationError.issues);
expectAssignable<Error>(validationError);
expectAssignable<StorageOptions>({ actor: 'u1' });
expectAssignable<StorageOptions>({ actor: async () => 'u1' });
expectError(syncom.createDatabase({ actor: 42 }));
expectType<Promise<void>>(storage.update('id', { a: 1 }, { actor: 'u2' }));
expectType<Promise<void>>(storage.inc('id', 'hits', 1, { actor: 'u2' }));
expectType<Promise<void>>(storage.unset('id', 'hits'));
expectType<Promise<void>>(storage.unset('id', ['a', 'b'], { actor: 'u2' }));
expectType<-1 | 0 | 1 | undefined>(syncom.compareVectors({ a: 1 }, { a: 2 }));
expectType<Promise<void>>(storage.add('id', 'tags', ['a', 1, { b: 2 }], { actor: 'u2' }));
expectType<Promise<void>>(storage.remove('id', 'tags', ['a'] as const));
expectError(storage.add('id', 'tags', 'a'));
expectError(storage.add('id', 7, ['a']));
expectError(storage.remove('id', 'tags'));
expectAssignable<syncom.SyncOp>({
  origin: 'a',
  seq: 3,
  ts: 3,
  type: 'splice',
  sid: 'r',
  key: 'body',
  value: { at: '^', content: 'hi' },
});
expectAssignable<syncom.SplicePayload>({ cut: [['1:a', 0, 2]], content: '' });
expectType<Promise<number>>(record.updateText('body', 'x'));
expectType<Promise<string | null>>(record.mark('body', 0, 1, 'em', true));
expectType<Promise<syncom.TextSpan[] | null>>(record.spans('body'));
expectAssignable<syncom.SyncOp>({
  origin: 'a',
  seq: 5,
  ts: 5,
  type: 'mark',
  sid: 'r',
  key: 'body',
  value: { start: '^', end: '$', key: 'bold', value: true },
});
expectAssignable<syncom.MarkPayload>({ off: '1:a' });
expectType<Promise<string | null>>(record.cursor('body', 0));
expectType<Promise<number | null>>(record.index('body', '^'));
expectAssignable<syncom.SyncOp>({
  origin: 'a',
  seq: 4,
  ts: 4,
  type: 'assign',
  sid: 'r',
  key: 'items',
  value: { elem: '1:0:a', value: 1 },
});
expectAssignable<syncom.MovePayload>({ elem: '1:0:a', cut: ['1:a', 0, 1], at: '^', value: 1 });
// The op's own origin's, named short: a run by its stamp, an element `ts:offset`.
expectAssignable<syncom.MovePayload>({ elem: '1:0', cut: [1, 0, 1], at: '>1:2', value: 1 });
expectAssignable<syncom.SplicePayload>({ run: 1, from: 4, content: '!' });
expectAssignable<syncom.SplicePayload>({
  cut: [
    [1, 0, 1],
    ['2:b', 0, 3],
  ],
  content: '',
});
expectAssignable<syncom.MarkPayload>({ off: 7 });
expectType<syncom.SequenceBlock | syncom.TreeBlock>(entry.meta.blocks.body);
expectAssignable<syncom.SequenceBlock>({ k: 't', ts: 1, runs: {} });
expectType<Promise<void>>(record.treeMove('outline', 'n1', null, { before: 'n2' }));
expectType<Promise<void>>(record.treeRemove('outline', 'n1'));
expectAssignable<syncom.SyncOp>({
  origin: 'a',
  seq: 6,
  ts: 6,
  type: 'tree',
  sid: 'r',
  key: 'outline',
  value: { node: 'n1', parent: null, fi: 'V' },
});
expectAssignable<syncom.TreePayload>({ node: 'n1', parent: '$trash', fi: 'V' });
expectAssignable<syncom.TreeBlock>({ k: 'tree', ts: 1, moves: {} });
expectError<syncom.TreeBlock>({ ts: 1, moves: {} });
expectAssignable<syncom.TreeNode[]>([{ id: 'n1', children: [] }]);
expectAssignable<syncom.FieldKind>('tree');
expectAssignable<syncom.SyncomErrorCode>('ALX_ERR_CYCLE');
expectType<Promise<void>>(storage.delete('id', { actor: 'u2' }));
expectType<Promise<void>>(storage.purge('id', { actor: 'u2' }));
expectType<Promise<number>>(log.scrub('id'));
expectType<Promise<number>>(log.scrub(['id', 'other']));
expectType<true | undefined>(log.held()[0].scrubbed);
expectAssignable<syncom.SyncOp>({ origin: 'a', seq: 1, ts: 1, type: 'purge', sid: 'r' });
expectAssignable<syncom.SyncOp>({
  origin: 'a',
  seq: 2,
  ts: 2,
  type: 'purge',
  sid: 'r',
  scrubbed: true,
  withheld: true,
});
expectError<syncom.SyncOp>({ origin: 'a', seq: 2, ts: 2, type: 'purge', sid: 'r', withheld: false });
expectType<syncom.ClockStamp | null | undefined>(entry.meta.purged);
expectAssignable<syncom.SyncOp>({ origin: 'a', seq: 1, ts: 1, type: 'add', sid: 'r', key: 't', value: ['x', 1] });
expectAssignable<syncom.SyncOp>({
  origin: 'a',
  seq: 2,
  ts: 2,
  type: 'remove',
  sid: 'r',
  key: 't',
  value: [['x', { a: 1 }]],
});
expectType<{ [elementKey: string]: { [origin: string]: readonly [number, number] } }>(entry.meta.sets.tags);
expectAssignable<syncom.FieldKind>('set');
expectAssignable<syncom.FieldKind>('list');
expectAssignable<syncom.FieldKind>('text');
expectAssignable<syncom.RefusalReason>('bound');
expectAssignable<syncom.RefusalReason>('malformed');
expectAssignable<syncom.RefusalReason>('kind');
expectAssignable<syncom.Refusal>({ field: 'body', reason: 'kind', kind: 'text' });
expectAssignable<syncom.Refusal>({ field: 'body', reason: 'bound', detail: 'pending', count: 1, max: 4096 });
expectAssignable<syncom.Refusal>({ field: 'n', reason: 'bound', detail: 'counter', count: 2 ** 53, max: 2 ** 53 - 1 });
expectAssignable<syncom.Refusal>({ field: 'outline', reason: 'bound', detail: 'moves', count: 65537, max: 65536 });
expectAssignable<syncom.Refusal>({ field: 'x', reason: 'bound', detail: 'paths', count: 4097, max: 4096 });
expectAssignable<syncom.Refusal>({ field: null, reason: 'malformed' });
expectError<syncom.FieldKind>('map');
expectAssignable<syncom.SetRemoval>(['x', { a: 1 }]);
expectAssignable<EntityDefinition>({ search: ['title', 'body'] });
expectError(syncom.createDatabase({ schema: { entities: { P: { search: 'title' } } } }));
expectError(syncom.createDatabase({ search: 'yes' }));
declare const textIndex: syncom.TextIndex;
expectType<void>(textIndex.put('id', 'text'));
expectType<ReadonlyArray<{ sid: string; score: number }>>(textIndex.query('text'));
expectAssignable<StorageOptions>({ search: () => textIndex });
expectAssignable<syncom.MangoQuery>({ $text: 'quick fox', orgId: 'o1' });
expectError<syncom.MangoQuery>({ $text: 1 });
expectType<Promise<boolean>>(storage.swap('id', { a: 2 }, { a: 1 }, { actor: 'u2' }));
expectType<Promise<string>>(storage.insert({ a: 1 }, { actor: 'u2', encrypted: false }));
expectType<Promise<void>>(record.save({ actor: 'u2' }));
expectType<Promise<void>>(record.add('tags', ['x']));
expectType<Promise<void>>(record.remove('tags', ['x'], { actor: 'u2' }));
expectError(record.add('tags', 'x'));
expectType<Promise<void>>(record.splice('body', 0, 1, 'x'));
expectType<Promise<void>>(record.push('items', [1]));
expectType<Promise<void>>(record.setAt('items', 0, 'x'));
expectType<Promise<void>>(record.move('items', 0, 1));
expectAssignable<StorageOptions>({ getSid: () => 'id' });
expectAssignable<StorageOptions>({ getSid: async () => 'id' });
expectType<string>(syncom.Database.generateSid());
expectError(syncom.createDatabase({ path: 1 }));
expectError(syncom.createDatabase({ getSid: 'nope' }));
// The record's id is its `sid`: the names it had before are gone.
expectError(syncom.createDatabase({ getId: () => 'id' }));
expectError(syncom.Database.generateId());
expectType<Promise<string>>(storage.insert({ a: 1 }));
expectType<Promise<string>>(storage.insert({ a: 1 }, { encrypted: true }));
expectType<Promise<void>>(storage.set('id', { a: 1 }, { encrypted: false }));
expectAssignable<StorageOptions>({ encrypted: true });
expectType<Promise<RecordData | null>>(storage.get('id'));
expectType<Promise<boolean>>(storage.has('id'));
expectType<Promise<boolean>>(storage.swap('id', { a: 2 }, { a: 1 }));
expectType<Promise<SyncomDocument>>(storage.document('id'));
expectType<boolean>(storage.hasRecord('id'));

// The record/collection pair reached through the Database namespace.
expectAssignable<syncom.SyncomCollectionConstructor>(syncom.Database.Collection);
declare const record: SyncomDocument;
expectType<string>(record.sid);
expectType<syncom.LocalId | undefined>(record._id);
expectType<Promise<RecordData | null>>(record.data());
expectType<Partial<RecordData>>(record.delta());
record.on('update', (data, delta) => {
  expectType<unknown>(data);
  expectType<unknown>(delta);
});
record.off('update');
expectType<unknown>(record.title);
declare const reference: Reference;
expectType<Promise<SyncomDocument | null>>(reference.document());
expectType<unknown>(syncom.apply({}, [{ type: 'delete', sid: 'r1' }]));
expectType<unknown>(syncom.apply({}, [{ type: 'delete', key: 'a' }]));

// replication model
expectType<string>(storage.nodeId);
expectType<syncom.VersionVector>(storage.vector);
expectType<Promise<void>>(storage.inc('id', 'hits'));
expectType<Promise<void>>(storage.inc('id', 'hits', 2));
expectType<Promise<string[]>>(storage.list());
expectType<Promise<void>>(storage.close());
expectType<Promise<void>>(storage.flush());
expectType<number>(storage.stats().inflight);
expectType<Promise<syncom.ApplyRemoteResult>>(storage.applyRemote([], { via: { url: 'ws://x', node: 'n' } }));
expectType<Promise<syncom.SnapshotPage>>(storage.snapshot({ cursor: null, limit: 10 }));
expectType<Promise<syncom.SnapshotPage>>(storage.snapshot({ scopes: ['a'], global: false }));
expectType<string | undefined>({} as syncom.SnapshotPage['records'][number]['scope']);
expectType<Promise<void>>(storage.mergeSnapshot({} as syncom.SnapshotRecord[], { from: 'n' }));
storage.on('change', (op, via) => {
  expectType<syncom.SyncOp>(op);
  expectType<syncom.PeerRef | null>(via);
  expectType<string | undefined>(op.actor);
});
declare const entry: syncom.Entry;
const applied = syncom.applyOp(null, { origin: 'a', seq: 1, ts: 1, type: 'set', sid: 'r', data: { x: 1 }, v: 2 });
expectType<number | undefined>(applied.entry.meta.v);
// The version is a register of its own: the stamp of the `write` or `version` op that decided it rides beside it.
expectType<syncom.ClockStamp | undefined>(applied.entry.meta.vs);
expectAssignable<syncom.SyncOp>({
  origin: 'a',
  seq: 2,
  ts: 2,
  type: 'version',
  sid: 'r',
  v: 2,
  value: ['title'],
  data: { name: 'x' },
});
expectAssignable<syncom.SyncOp>({ origin: 'a', seq: 3, ts: 3, type: 'version', sid: 'r', v: 2 });
expectAssignable<syncom.SyncOpType>('version');
expectError<syncom.SyncOpType>('migrate');
expectType<syncom.Entry>(applied.entry);
expectType<boolean>(applied.changed);
expectType<syncom.Entry | null>(syncom.mergeEntry(entry, null));
expectType<syncom.Entry | null>(syncom.mergeEntry(entry, null, { plugins: syncom.createPlugins([]) }));
expectType<syncom.Plugins>(syncom.createPlugins([]));
expectType<syncom.ApplyResult>(
  syncom.applyOp(
    null,
    { origin: 'a', seq: 1, ts: 1, type: 'set', sid: 'r', data: {} },
    { pendingMax: 10, plugins: syncom.createPlugins([]) },
  ),
);
expectType<boolean>(syncom.isAlive(entry));
expectError(syncom.applyOp(null, { origin: 'a', seq: 1, ts: 1, type: 'nope', sid: 'r' }));
expectType<Promise<syncom.OpLog>>(new syncom.OpLog('base', { rollAfter: 8, retention: { ops: 100 } }));
declare const log: syncom.OpLog;
expectType<syncom.LogEntry[] | null>(log.since(undefined, { scopes: ['*'], limit: 10 }));
expectType<Promise<syncom.LogEntry[]>>(log.append([]));
expectAssignable<StorageOptions>({ logger: false, sync: { scope: () => 'docs', retention: { ops: 10 } } });
// `'all'` keeps every op (src/log.js reads it as no bound).
expectAssignable<StorageOptions>({ sync: { retention: 'all' } });
expectAssignable<syncom.OpLogOptions>({ retention: 'all' });
expectType<Promise<syncom.OpLog>>(new syncom.OpLog('base', { retention: 'all' }));
expectError(syncom.createDatabase({ sync: { scope: 'docs' } }));

// telemetry — structural, so a real SDK fits without importing @opentelemetry/api.
expectAssignable<StorageOptions>({ telemetry: { api: {} } });
expectAssignable<StorageOptions>({ telemetry: { tracer: { startSpan: () => ({ end() {} }) } } });
expectAssignable<StorageOptions>({
  telemetry: {
    meter: { createCounter: () => ({ add() {} }), createHistogram: () => ({ record() {} }) },
    includeIdentity: false,
  },
});
expectAssignable<SyncomTelemetryOptions>({
  api: { trace: { getTracer: () => ({ startActiveSpan: (_n, _o, fn) => fn({ end() {} }) }) } },
});
expectError(syncom.createDatabase({ telemetry: 'yes' }));
expectError(syncom.createDatabase({ telemetry: { tracer: 'a tracer' } }));
expectType<Promise<syncom.OpLog>>(new syncom.OpLog('p', { telemetry: { api: {} } }));
declare const telemetryStorage: Database;
expectType<unknown>(telemetryStorage.telemetry);

// hooks
const hookError = new syncom.HookError('The beforeWrite hook failed: x', {
  hook: 'beforeWrite',
  cause: new Error('x'),
});
expectType<'ALX_ERR_HOOK_FAILED'>(hookError.code);
expectType<string>(hookError.hook);
expectType<unknown>(hookError.cause);
expectAssignable<SyncomError>(hookError);
expectAssignable<SyncomError>(validationError);

// errors: operational ones carry a code from the union
// every class takes (message, options): the code and the fields in the options, as `cause` is
const coded = new syncom.SyncomError('Record x not found', {
  code: 'ALX_ERR_NOT_FOUND',
  cause: new Error('y'),
  sid: 'x',
});
expectType<SyncomErrorCode>(coded.code);
expectAssignable<Error>(coded);
expectError(new syncom.SyncomError('Record x not found'));
expectError(new syncom.SyncomError('ALX_ERR_NOT_FOUND', 'Record x not found'));
expectAssignable<syncom.SyncomErrorOptions>({ code: 'ALX_ERR_CLOSED', path: 'db' });
expectAssignable<SyncomErrorCode>('ALX_ERR_LOCKED');
expectAssignable<SyncomErrorCode>('ALX_ERR_BLOB_UPLOAD_FAILED');
expectAssignable<SyncomErrorCode>('ALX_ERR_IDENTITY_MISMATCH');
expectAssignable<SyncomErrorCode>('ALX_ERR_BAD_SIGNATURE');
expectAssignable<SyncomErrorCode>('ALX_ERR_UNSIGNED');

// errors: a wrong argument is an ArgumentError, a value of data a DataError — TypeErrors both, with a code
const wrong = new syncom.ArgumentError('createDatabase(): path is a string');
expectAssignable<TypeError>(wrong);
expectType<'ALX_ERR_INVALID_ARGUMENT'>(wrong.code);
expectType<'ArgumentError'>(wrong.name);
expectType<Readonly<Record<string, unknown>> | null>(wrong.details);
const bySetting = new syncom.ArgumentError('mql: $regex is not allowed here', { details: { setting: 'regex' } });
expectType<Readonly<Record<string, unknown>> | null>(bySetting.details);
const outOfRange = new syncom.ArgumentRangeError('between(): the bounds are not in order');
expectAssignable<RangeError>(outOfRange);
expectType<'ALX_ERR_INVALID_ARGUMENT'>(outOfRange.code);
const badSid = new syncom.DataError('Invalid record sid', {
  code: 'ALX_ERR_INVALID_SID',
  details: { entity: 'Task', field: 'key' },
});
expectAssignable<TypeError>(badSid);
expectType<syncom.DataErrorCode>(badSid.code);
expectType<syncom.DataErrorDetails | null>(badSid.details);
expectError(new syncom.DataError('not a data code', { code: 'ALX_ERR_NOT_FOUND' }));
expectAssignable<syncom.DataErrorOptions>({ code: 'ALX_ERR_NO_CHAIN' });
expectAssignable<syncom.ErrorCode>('ALX_ERR_INVALID_ARGUMENT');
expectAssignable<syncom.ErrorCode>('ALX_ERR_INVALID_SID');
expectAssignable<syncom.DataErrorCode>('ALX_ERR_SID_IMMUTABLE');
expectNotAssignable<syncom.ErrorCode>('ALX_ERR_INVALID_ID');
expectNotAssignable<syncom.ErrorCode>('ALX_ERR_ID_IMMUTABLE');
expectAssignable<syncom.ErrorCode>('ALX_ERR_NOT_FOUND');
expectNotAssignable<syncom.ErrorCode>('NOT_FOUND');
expectAssignable<StorageOptions>({ sync: { signatures: 'require' } });
expectAssignable<StorageOptions>({ sync: { signatures: false } });
expectError(syncom.createDatabase({ sync: { signatures: 'yes' } }));
expectAssignable<StorageOptions>({ sync: { rewind: 'report' } });
expectAssignable<StorageOptions>({ sync: { rewind: 'adopt' } });
expectError(syncom.createDatabase({ sync: { rewind: true } }));
expectType<'verify' | 'require' | false>(storage.signatures);
expectAssignable<syncom.SyncOp>({
  origin: 'a',
  seq: 1,
  ts: 1,
  type: 'delete',
  sid: 'r',
  sig: 's',
  digest: 'd',
  nonce: 'n',
});
expectError(new syncom.SyncomError('x', { code: 'NOT_A_CODE' }));
expectAssignable<Error>(hookError);
expectAssignable<StorageOptions>({
  hooks: {
    beforeWrite: async (ctx) => {
      expectType<string>(ctx.sid);
      expectType<Record<string, unknown> | null>(ctx.current);
      expectType<boolean>(ctx.encrypted);
      expectType<number | null>(ctx.v);
      expectType<string | null>(ctx.actor);
      expectType<number>(ctx.attempt);
      return { ...ctx.data };
    },
    afterWrite: (ctx, op) => {
      expectType<syncom.SyncOp | null>(op);
      expectType<SyncomDocument | null>(ctx.source);
    },
    beforeRead: ({ sid }) => {
      expectType<string>(sid);
    },
    afterRead: (_ctx, data) => (data === null ? null : { ...(data as object), redacted: true }),
    beforeApply: ({ op, peer }) => {
      expectType<syncom.SyncOp>(op);
      expectType<syncom.PeerRef | null>(peer);
      return false;
    },
    afterApply: (batch) => {
      expectType<number>(batch.applied);
      expectType<syncom.SyncOp[]>(batch.ops);
    },
  },
});
expectError(syncom.createDatabase({ hooks: { nope: () => {} } }));
expectError(syncom.createDatabase({ hooks: { beforeWrite: 'x' } }));
expectError(syncom.createDatabase({ hooks: { beforeWrite: () => 'not an object' } }));
expectType<Promise<syncom.ApplyRemoteResult>>(storage.applyRemote([], { peer: { url: null, node: 'n' } }));
expectType<Promise<syncom.ApplyRemoteResult>>(storage.applyRemote([], { author: { origin: 'n', actor: 'ann' } }));
expectError(storage.applyRemote([], { author: 'ann' }));
storage.applyRemote([]).then((result) => expectType<number>(result.skipped));
storage
  .applyRemote([])
  .then((result) => expectType<Record<string, { held: number; offered: number }> | undefined>(result.gapped));
// A link's `send` (presence) is optional; the host's events ride on `on`/`off` beside the link's own.
declare const someLink: syncom.SyncLink;
expectType<void | undefined>(someLink.send?.('syncom/presence', { node: 'a' }));
// A call may carry wrpc's per-call deadline — what an upload's call lifts the client's `callTimeout` by.
expectType<Promise<unknown>>(someLink.call('syncom/blobPut', { digest: 'd' }, { timeout: 2 ** 31 - 1 }));
expectAssignable<syncom.SyncCallOptions>({});
expectError(someLink.call('syncom/blobPut', {}, { timeout: '7000' }));
someLink.on('syncom/revoke', () => {});
someLink.off('syncom/presence', () => {});
expectError(someLink.on('message', () => {}));
// A binary link's streams: one read (`stream`), one written in pieces (`createStream`) — both optional.
expectType<AsyncIterable<Uint8Array | string> | undefined>(someLink.stream?.('s1'));
const upload = someLink.createStream?.('syncom/blobPut', 3);
expectType<syncom.SyncLinkWritable | undefined>(upload);
if (upload !== undefined) {
  expectType<Promise<boolean>>(upload.writeAll(new Uint8Array(3)));
  expectType<Promise<boolean>>(upload.writeAll(new Uint8Array(3), 1024));
  expectType<boolean>(upload.closed);
  expectType<string>(upload.id);
  expectError(upload.write(new Uint8Array(3)));
  upload.end();
  upload.terminate();
}
expectAssignable<syncom.SyncLink>({
  call: async () => null,
  subscribe: () => ({ unsubscribe() {} }),
  send: (event: string, data: unknown) => void [event, data],
  on: () => {},
  off: () => {},
  close: () => {},
});
expectAssignable<StorageOptions>({
  sync: {
    connect: async () => ({}) as syncom.SyncLink,
    autoStart: false,
    pageSize: 100,
    hooks: {
      beforeConnect: (node) => {
        expectType<Node>(node);
        return false;
      },
      beforeBootstrap: ({ url, node, scopes }) => {
        expectType<string>(url);
        expectType<string>(node);
        expectType<string[] | null>(scopes);
      },
    },
  },
});
expectError(syncom.createDatabase({ sync: { hooks: { nope: () => {} } } }));
expectError(syncom.createDatabase({ sync: { hooks: { beforeBootstrap: 'nope' } } }));

// events
storage.once('apply', (batch) => {
  expectType<number>(batch.skipped);
  expectType<syncom.SyncOp[]>(batch.ops);
});
storage.on('error', (error) => {
  if (error.code === 'ALX_ERR_UNPERSISTED') return void expectType<string[]>(error.sids);
  if (error.code === 'ALX_ERR_LEASE_LOST' || error.code === 'ALX_ERR_FOLLOW_LOST')
    return void expectType<string>(error.path);
  if (error.code === 'ALX_ERR_EQUIVOCATION') {
    expectType<'seq' | 'chain'>(error.reason);
    expectType<string>(error.held);
    expectType<string | null>(error.received);
    expectType<string | null>(error.scope);
    return void expectType<number>(error.seq);
  }
  expectType<syncom.SyncOp>(error.op);
  expectType<syncom.ValidationIssue[] | undefined>(error.issues);
  expectType<syncom.RefusalReason | undefined>(error.rejected?.[0]?.reason);
  expectType<number | undefined>(error.count);
  if (error.code === 'ALX_ERR_BAD_SIGNATURE' || error.code === 'ALX_ERR_UNSIGNED') expectType<syncom.SyncOp>(error.op);
});
storage.applyRemote([]).then((result) => {
  expectType<number>(result.unsigned);
  expectType<number>(result.forged);
});
syncom.createDatabase({ schema: { entities: { Post: {} } } }).then((typed) => {
  expectType<Promise<void>>(typed.Post.set('id', { title: 'a' }));
  expectType<Promise<void>>(typed.Post.set('id', { title: 'a' }, { encrypted: false }));
  const cursor = typed.Post.select({ orgId: 'o', createdAt: { $gte: 1 }, $or: [{ a: 1 }, { b: { $exists: false } }] });
  expectType<syncom.Cursor>(cursor);
  expectType<Promise<syncom.QueryRow[]>>(cursor.order('name').desc('createdAt').limit(20).offset(0).fetch());
  expectType<Promise<number>>(cursor.count());
  expectType<Promise<syncom.QueryRow | null>>(cursor.one());
  expectType<() => void>(
    cursor
      .filter((row) => row.sid !== 'x')
      .projection(['name'])
      .watch((rows) => rows.length),
  );
  expectType<Promise<number>>(typed.Post.count());
  expectError(cursor.order(1));
  expectError(typed.Post.select('orgId'));
});
storage.on('conflict', (event) => {
  expectType<'unique' | 'register'>(event.kind);
  if (event.kind === 'unique') {
    expectType<string[]>(event.fields);
    expectType<string>(event.other);
    // Null where a key came to be checked by the storage over two records of one value already.
    expectType<syncom.SyncOp | null>(event.op);
  } else {
    expectType<string>(event.field);
    expectType<unknown>(event.winner.value);
    expectType<number>(event.loser.ts);
  }
});
expectType<string | undefined>(validationError.issues[0].conflict);
storage.on('close', () => {});
expectType<number>(storage.listenerCount('change'));
expectType<Promise<void>>(storage.forget('id'));
expectType<Promise<{ usage: number | null; quota: number | null }>>(storage.quota());
expectType<Promise<boolean>>(storage.persist());
expectError(storage.on('nope', () => {}));
expectError(syncom.createDatabase({ sync: { sharedLog: {} } }));
expectType<boolean>(syncom.isSharedLog({}));
const sharedLog: syncom.SharedLog = {
  append: async () => '1.1',
  read: () => ({ ready: Promise.resolve(), [Symbol.asyncIterator]: async function* () {} }),
  parseId: (text) => (typeof text === 'string' ? text : null),
};
expectAssignable<syncom.SharedLog>(sharedLog);
// The log alone, or with its topic and inbox.
expectAssignable<StorageOptions>({ sync: { sharedLog } });
expectAssignable<StorageOptions>({ sync: { sharedLog: { log: sharedLog, topic: 'ops', inbox: 'ops.in' } } });
expectAssignable<StorageOptions>({ sync: { sharedLog: { log: sharedLog, inbox: false } } });
expectAssignable<StorageOptions>({ sync: { sharedLog: { log: sharedLog, stopWait: 200 } } });
expectAssignable<StorageOptions>({
  sync: { authorizeWrite: ({ op, current, after }) => op.type !== 'delete' || (current !== null && after === null) },
});
expectError(syncom.createDatabase({ sync: { authorizeWrite: 'no' } }));
storage.on('change', (op, via, detail) => {
  expectType<number | null>(detail.seq);
});
expectError(syncom.createDatabase({ sync: { sharedLog: { topic: 'ops' } } }));
expectError(syncom.createDatabase({ sync: { sharedLog: { log: sharedLog, inbox: 7 } } }));
expectAssignable<syncom.SharedLogOptions>({ log: sharedLog });
storage.on('change', (_op, via) => {
  expectType<true | undefined>(via!.shared);
  expectType<true | undefined>(via!.inbox);
});

// sids, skew, scopes and codes
expectAssignable<StorageOptions>({ sync: { maxSkew: 60_000 } });
expectAssignable<StorageOptions>({ sync: { maxSkew: Infinity } });
expectError(syncom.createDatabase({ sync: { maxSkew: '1h' } }));
expectAssignable<StorageOptions>({ sync: { pendingMax: 8192 } });
expectError(syncom.createDatabase({ sync: { pendingMax: 'many' } }));
expectType<Promise<{ ops: syncom.SyncOp[]; vector: syncom.VersionVector } | null>>(storage.adoptVector({ a: 1 }));
storage
  .applyRemote([])
  .then(({ refused }) => expectType<'rule' | 'actor' | 'scope' | 'ahead' | undefined>(refused?.[0]?.reason));
expectType<number | undefined>(storage.schemaInfo?.waiting?.ops);
expectAssignable<syncom.Schema>({ version: 2, ahead: 'hold', aheadMax: 3 });
expectError<syncom.Schema>({ version: 2, ahead: 'hold', aheadMax: '3' });
const proof: syncom.StreamProof = [[1, 'a', 1], 'sig'];
storage.adoptVector({ a: 1 }, { from: 'b', proofs: [proof] });
expectError(storage.adoptVector({ a: 1 }, { proofs: ['sig'] }));
storage.applyRemote([], { adoptFrom: 'host' }).then((result) => {
  expectType<syncom.VersionVector | undefined>(result.adopted);
  expectType<number>(result.malformed);
  expectType<number>(result.gaps);
});
storage.applyRemote([], { bound: ['Doc'] }).then((result) => {
  expectType<number>(result.outOfScope);
  expectType<number>(result.equivocations);
});
expectError(storage.applyRemote([], { bound: 'Doc' }));
storage.on('error', (error) => {
  expectAssignable<SyncomError>(error);
  if (error.code === 'ALX_ERR_UNPERSISTED' || error.code === 'ALX_ERR_EQUIVOCATION') return;
  if (error.code === 'ALX_ERR_LEASE_LOST' || error.code === 'ALX_ERR_FOLLOW_LOST') return;
  expectType<
    | 'ALX_ERR_OP_REFUSED'
    | 'ALX_ERR_OP_INVALID'
    | 'ALX_ERR_OP_UNREADABLE'
    | 'ALX_ERR_SKEW'
    | 'ALX_ERR_BAD_SIGNATURE'
    | 'ALX_ERR_UNSIGNED'
  >(error.code);
  expectType<string>(error.op.origin);
});
expectAssignable<Fsi>({
  read: async () => '',
  write: async (_dir: string, _file: string, _content: string, _options?: { mode?: number }) => {},
  exists: async () => true,
  remove: async () => {},
  list: async () => [],
});

// E2: the applied watermark, stuck peers, page failures
expectType<void>(log.applied(3));
expectType<void>(log.applied(2, 4));
expectType<Promise<syncom.OpLog>>(new syncom.OpLog('base', { sealApplied: true }));
expectError(storage.swap('id', 'text', { a: 1 }));

// E3: behind peers, the outbox bound
expectAssignable<StorageOptions>({ sync: { maxOutbox: 500 } });
expectError(syncom.createDatabase({ sync: { maxOutbox: 'lots' } }));
expectAssignable<StorageOptions>({ sync: { maxPageBytes: 1 << 20 } });
expectError(syncom.createDatabase({ sync: { maxPageBytes: 'big' } }));

// E4a: no chain, seqOf
expectAssignable<StorageOptions>({ chain: false });
expectError(syncom.createDatabase({ chain: 'no' }));
expectType<number>(log.seqOf('origin@scope'));
// The per-stream hash chain: fingerprints, heads, the op's link.
expectAssignable<SyncomErrorCode>('ALX_ERR_EQUIVOCATION');
expectType<string | undefined>(log.fingerprintOf('origin@scope', 3));
expectType<[number, string] | undefined>(log.headOf('origin'));
log.adoptHeads({ origin: [3, `${'f'.repeat(42)}A`] });
expectError(log.adoptHeads({ origin: 3 }));
expectType<string | undefined>(({} as syncom.SyncOp).prev);
expectType<string | undefined>(({} as syncom.LogEntry).fp);

// E5b: introspection
expectType<syncom.StorageStats>(storage.stats());
expectType<Promise<{ ops: number; alive: boolean }>>(storage.repair('r1'));
expectAssignable<SyncomErrorCode>('ALX_ERR_UNRECOVERABLE');
expectType<{ entries: syncom.LogEntry[]; last: number | null } | null>(log.read('e.1', { scopes: ['a'], limit: 5 }));
expectType<syncom.LogEntry[] | null>(log.since('e.1'));
expectType<syncom.LogEntry[]>(log.entriesOf('r1'));
expectType<void>(log.retain((entry) => entry.op.type === 'write'));
expectType<void>(log.retain(null));
expectError(log.retain(true));
expectType<number>(storage.stats().cache.pinned);
expectType<number>(storage.stats().collections);
expectType<string>(storage.stats().name);
expectType<string>(storage.name);
expectType<syncom.LocalId | undefined>(storage.localIdOf('t1'));
expectType<Promise<syncom.Database>>(syncom.createDatabase({ name: 'board', closeDuplicates: true }));
expectType<number>(storage.stats().tombstones);
expectType<{ cache: { entries: number; rows: number }; live: number } | null>(storage.stats().query);
expectType<string>(storage.stats().engine.name);
expectType<{
  heard: number;
  failed: number;
  caughtUp: number;
  lost: number;
  recovered: number;
  waiting: number;
} | null>(storage.stats().follow);
expectType<{ retried: number; exhausted: number } | null>(storage.stats().conflicts);
expectType<{ leader: boolean; changes: number; live: number } | null>(storage.stats().maintenance);
expectType<{ held: number; pending: number } | null>(storage.stats().locks);
expectType<{
  storage: number;
  catalog: number;
  duplicates: number;
  reservations: number | null;
  countedAt: number | null;
}>(storage.stats().uniques);
expectType<number>(storage.stats().engine.writes);
expectType<boolean>(storage.stats().engine.capabilities.atomicBatch);
expectType<boolean>(storage.stats().readOnly);
expectType<boolean>(storage.readOnly);
declare const engineDb: syncom.EngineDb;
expectType<(() => void) | undefined>(engineDb.changes?.subscribe((message) => message.records));
// The temporary files a crash left: swept by the engine's database, stopped at a signal; a backend's the same.
expectType<Promise<number> | undefined>(engineDb.sweep?.({ signal: new AbortController().signal }));
expectType<Promise<number> | undefined>(engineDb.sweep?.());
expectError(engineDb.sweep?.({ signal: 'now' }));
declare const backend: Fsi;
expectType<Promise<number> | undefined>(backend.sweep?.('/db/index', { signal: null }));
expectType<Promise<syncom.EngineLease> | undefined>(engineDb.lock?.({ mode: 'wait', onLost: () => {} }));
// A namespace's keys, all of them or those a prefix begins.
expectType<Promise<string[]>>(engineDb.kv.list('waits', { prefix: 'job~' }));
expectType<Promise<string[]>>(engineDb.kv.list('waits'));
expectError(engineDb.kv.list('waits', { prefix: 1 }));
declare const lease: syncom.EngineLease;
expectType<number | undefined>(lease.gen);
expectType<syncom.LockHolder | null | undefined>(lease.replaced);
// A telemetry writer of the application's own: what several writers, the named locks and a follower record.
const writer: syncom.SyncomTelemetryWriter = {
  enabled: true,
  withSpan: (name, attributes, fn) => fn(null),
  recordWriteConflict: (result, path, attempts, reason) => {
    expectType<'retried' | 'exhausted' | 'landed'>(result);
    expectType<'write' | 'transact' | 'page'>(path);
    expectType<number>(attempts);
    expectType<'retries' | 'time' | 'refused' | null | undefined>(reason);
  },
  recordLock: (phase, elapsed, result) => expectType<['wait' | 'held', number, string]>([phase, elapsed, result]),
  recordMaintenance: (isLeader) => expectType<boolean>(isLeader),
  recordFollow: (count) => expectType<number>(count),
};
expectType<boolean>(writer.enabled);
// A write set's row of a record the core read and found none of: `fresh`, never beside an `_id`.
expectAssignable<syncom.EngineWriteRecord>({ sid: 'a', fresh: true, stored: {} as syncom.StoredRecord });
expectError<syncom.EngineWriteRecord>({ sid: 'a', fresh: false });
declare const conflicted: syncom.WriteConflictInfo;
expectType<readonly (readonly [string, string, string, string])[]>(conflicted.uniques);
declare const counted: syncom.StorageStats;
expectType<{ fast: number; queued: number; coalesced: number }>(counted.commits);
expectType<{ open: number; pending: number; extents: number }>(counted.handles);
expectType<number | null | undefined>(lease.expiresAt);
expectType<(() => void) | undefined>(lease.subscribe?.((event) => expectType<'renewed' | 'late'>(event.state)));
expectType<Promise<void>>(lease.release());
expectType<{
  kind: 'kv' | 'native' | 'slot';
  mode: 'fail' | 'wait';
  expiresAt: number | null;
  lost: boolean;
  late: boolean;
} | null>(storage.stats().lock);
expectType<boolean | undefined>(storage.stats().lock?.late);
storage.on('follow', (event) => {
  expectType<'lost' | 'recovered'>(event.state);
  expectType<number>(event.ms);
  expectType<number>(event.records);
});
storage.on('lease', (event) => {
  expectType<'renewed' | 'late' | 'lost'>(event.state);
  expectType<string>(event.path);
});
expectAssignable<syncom.SyncomErrorCode>('ALX_ERR_READ_ONLY');
expectAssignable<syncom.SyncomErrorCode>('ALX_ERR_LEASE_LOST');
expectAssignable<syncom.SyncomErrorCode>('ALX_ERR_FOLLOW_LOST');
engineDb.changes?.subscribe((message) => expectType<Error | undefined>(message.error));
expectType<{ tail: string } | null>(storage.stats().chain);
expectType<{ count: number; corrupt: boolean } | null>(storage.stats().tags);
expectType<number>(storage.stats().deferred);
expectAssignable<StorageOptions>({ defer: 50 });
expectError(syncom.createDatabase({ defer: '50ms' }));
expectType<Promise<number>>(storage.compact('id'));
expectType<Promise<syncom.HistoryResult>>(storage.history('id', { limit: 10, before: 'epoch:1' }));
storage.on('log', (event) => {
  expectType<'roll'>(event.kind);
  expectType<number>(event.floor);
});
storage.on('change', (op, via) => {
  expectType<syncom.PeerRef | null>(via);
});
expectType<number>(log.segments);
expectType<number>(log.retainedOps);
expectType<Promise<syncom.OpLog>>(new syncom.OpLog('base', { onRoll: (roll) => void roll.floor }));

// E6: what existed at runtime but not in the types
expectType<syncom.Logger>(storage.logger);
expectType<number>(log.latestTs);
expectType<number>(log.droppedTs);
expectType<Promise<RecordData | null>>(storage.get('id', { at: 'epoch.5' }));
expectType<Promise<RecordData | null>>(storage.get('id', { at: Date.now() }));
expectType<Promise<RecordData | null>>(storage.get('id', { at: new Date() }));
expectType<Promise<RecordData | null>>(storage.get('id', { at: { vector: storage.vector } }));
expectType<Promise<RecordData | null>>(storage.get('id', { at: { tag: 'v1' } }));
expectError(storage.get('id', { at: true }));
expectType<Promise<syncom.HistoryResult>>(storage.history('id', { limit: 10 }));
declare const posts: SyncomCollection;
expectType<Promise<RecordData | null>>(posts.get('id', { at: 'epoch.5' }));
expectType<Promise<RecordData | null>>(posts.get('id', { at: { tag: 'v1' } }));
expectAssignable<syncom.ReadContext>({ sid: 'x', at: 'epoch.1' });
expectAssignable<syncom.ReadContext>({ sid: 'x', history: true });
expectAssignable<syncom.SyncomErrorCode>('ALX_ERR_HISTORY_GONE');
expectAssignable<syncom.DataErrorCode>('ALX_ERR_INVALID_VERSION');
expectNotAssignable<syncom.SyncomErrorCode>('ALX_ERR_INVALID_VERSION');
expectAssignable<syncom.DataErrorCode>('ALX_ERR_PRESENCE_SIZE');
expectAssignable<syncom.SyncomErrorCode>('ALX_ERR_TAG_EXISTS');
expectAssignable<syncom.SyncomErrorCode>('ALX_ERR_TAG_NOT_FOUND');
declare const version: syncom.HistoryVersion;
expectType<string[]>(version.fields);
expectType<true | undefined>(version.scrubbed);
expectType<Promise<syncom.Tag>>(storage.tag('v1'));
expectType<Promise<void>>(storage.untag('v1'));
expectType<syncom.Tag[]>(storage.tags());
expectType<syncom.TagView>(storage.at('v1'));
expectType<Promise<RecordData | null>>(storage.at('v1').get('id'));
expectType<Promise<boolean>>(storage.at('v1').has('id'));
expectType<string>(storage.at('v1').eventId);
expectType<Promise<string[]>>(storage.at('v1').list());
expectType<syncom.TagCollection>(storage.at('v1').collection('Post'));
expectType<syncom.Cursor>(
  storage
    .at('v1')
    .collection('Post')
    .select({ n: { $gte: 2 } }),
);
expectType<Promise<number>>(storage.at('v1').collection('Post').count());
expectType<Promise<RecordData | null>>(storage.at('v1').collection('Post').get('id'));
expectType<Promise<syncom.SnapshotPage>>(storage.at('v1').snapshot({ limit: 100 }));
expectError(storage.tag(5));
expectType<Promise<syncom.Patch[]>>(storage.diff('id', { tag: 'v1' }));
expectType<Promise<syncom.Patch[]>>(storage.diff('id', 'epoch.1', { vector: storage.vector }));
expectType<Promise<number>>(storage.applyPatches('id', [{ action: 'put', field: 'n', value: 1 }], { source: 'undo' }));
expectType<Promise<number>>(storage.restore('id', { tag: 'v1' }, { actor: 'u2' }));
expectAssignable<syncom.Patch>({ action: 'remove', field: 'tags', removals: [['x', { a: 1 }]] });
expectAssignable<syncom.Patch>({ action: 'remove', field: 'tags', elements: ['x'], own: true });
expectAssignable<syncom.Patch>({ action: 'setAt', field: 'body', index: 0, value: null });
expectType<Promise<string>>(
  storage.transact(
    async (tx) => {
      expectType<Promise<RecordData | null>>(tx.get('id'));
      expectType<Promise<boolean>>(tx.has('id'));
      await tx.update('id', { n: 1 });
      await tx.inc('id', 'hits', 1);
      await tx.splice('id', 'body', 0, 0, 'x');
      await tx.treeMove('id', 'outline', 'n');
      return tx.insert({ n: 1 });
    },
    { message: 'm', source: 'x', actor: 'ada' },
  ),
);
expectType<Promise<number>>(storage.applyPatches('id', [], { message: 'm' }));
expectType<Promise<number>>(storage.transact(() => 1));
storage.on('change', (op, via, detail) => {
  expectType<syncom.SyncOp>(op);
  expectType<syncom.Change[]>(detail.changes);
});
storage.on('transaction', (event) => {
  expectType<syncom.RecordChange[]>(event.changes);
  expectType<string | null>(event.message);
  expectType<boolean>(event.local);
});
expectAssignable<syncom.Change>({ action: 'splice', field: 'body', index: 0, count: 1, content: 'x' });
expectAssignable<syncom.Change>({ action: 'treeMove', field: 'outline', node: 'n', parent: null, after: null });
expectType<number>(({} as syncom.CommitEvent).txn);
const stop = storage.observe('id', 'body', (changes, event) => {
  expectType<syncom.RecordChange[]>(changes);
  expectType<syncom.TransactionEvent>(event);
});
expectType<() => void>(stop);
expectType<() => void>(storage.observe('id', () => {}));
expectType<() => void>(record.observe('body', () => {}));
expectType<Promise<syncom.CursorPosition | null>>(record.position('body', '^'));
expectType<Promise<syncom.Editor | null>>(storage.lastEditorOf('id', 'title'));
expectType<Promise<string[]>>(storage.editorsOf('id'));
expectType<Promise<syncom.Editor | null>>(record.lastEditorOf('title'));
expectType<Promise<string[]>>(record.editorsOf());
expectType<Promise<syncom.Editor | null>>(record.editorOf('body', 0));
const view = storage.atVersion('epoch.1');
if (!('name' in view)) {
  expectType<syncom.VersionVector>(view.vector);
  expectType<Promise<string[]>>(view.list());
}
expectAssignable<syncom.TransactOptions>({ message: 'm' });
expectAssignable<syncom.SyncOp>({ origin: 'a', seq: 1, ts: 1, type: 'set', sid: 'r', msg: 'm' });
expectType<string | null>(({} as syncom.HistoryVersion).message);
expectAssignable<syncom.Patch>({
  action: 'splice',
  field: 'body',
  index: 0,
  content: '\uFFFC',
  vals: [[0, { type: 'p', parents: [], attrs: {}, isEmbed: false }]],
});
expectType<Promise<syncom.BlockMarker | null>>(record.block('body', 0));
expectType<Promise<syncom.TextBlock[] | null>>(record.blocks('body'));
expectAssignable<syncom.Patch>({ action: 'splice', field: 'body', index: 0, count: 2, content: 'hi' });
expectAssignable<syncom.Patch>({ action: 'treeMove', field: 'outline', node: 'n', parent: null, after: 'm' });
expectError(storage.applyPatches('id', [{ action: 'nope' }]));
storage.on('commit', (event) => {
  expectType<syncom.SyncOp>(event.op);
  expectType<number>(event.seq);
  expectType<Record<string, unknown> | null>(event.before);
  expectType<{ [field: string]: syncom.FieldKind }>(event.kinds);
  // The kind `before` held a field as, where the op changed it.
  expectType<{ [field: string]: syncom.FieldKind } | undefined>(event.was);
});
expectType<() => void>(log.pin((entry) => entry.seq > 1));
expectError(log.pin(null));
expectType<number>(storage.stats().log.droppedTs);
expectType<syncom.SyncomCollectionConstructor>(syncom.Database.Collection);
expectType<number>(storage.listenerCount('change'));
expectType<(keyof syncom.StorageEvents)[]>(storage.eventNames());
expectType<Promise<syncom.SyncOp>>(storage.toPromise('change'));
expectType<Promise<syncom.SyncOp>>(storage.toPromise('change', { signal: AbortSignal.timeout(1000) }));
expectError(storage.toPromise('change', { signal: 'soon' }));
storage.clear('change');

// E7a: lock knobs, the listener cap, exclusive create
expectAssignable<StorageOptions>({ lock: { mode: 'wait', timeout: 5000, poll: 50, staleAfter: 60_000 } });
expectAssignable<StorageOptions>({ lock: { mode: 'wait', signal: AbortSignal.timeout(5000) } });
expectError(syncom.createDatabase({ lock: { mode: 'wait', signal: 'soon' } }));
expectError(syncom.createDatabase({ lock: { mode: 'maybe' } }));
expectAssignable<StorageOptions>({ maxListeners: 20 });
expectError(syncom.createDatabase({ maxListeners: 'many' }));
expectAssignable<Fsi>({
  read: async () => '',
  write: async () => {},
  exists: async () => true,
  remove: async () => {},
  list: async () => [],
  create: async (_dir: string, _file: string, _content: string) => {},
});

// The mark patch compact() lays a text's marks again with.
expectAssignable<syncom.Patch>({ action: 'mark', field: 'body', start: 0, end: 5, name: 'bold', value: true });
expectAssignable<syncom.Patch>({
  action: 'mark',
  field: 'body',
  start: 0,
  end: 5,
  name: 'comment',
  value: { by: 'ada' },
  expand: 'none',
  many: true,
});
// What the types now say about the code as it is.
declare const typedLog: syncom.OpLog;
expectType<number>(typedLog.pins);
expectType<syncom.ApplyResult>(syncom.applyOp(null, {} as syncom.SyncOp, { pendingMax: 10 }));
declare const typedStorage: syncom.Database;
typedStorage.on('error', (error) => {
  if (error.code === 'ALX_ERR_UNPERSISTED') expectType<string[]>(error.sids);
  else if (error.code === 'ALX_ERR_LEASE_LOST' || error.code === 'ALX_ERR_FOLLOW_LOST') expectType<string>(error.path);
  else expectType<syncom.SyncOp>(error.op);
});
declare const removal: syncom.WriteContext;
expectType<true | undefined>(removal.own);
expectType<readonly syncom.SetRemoval[] | undefined>(removal.removals);

// The core alone: the kinds a plugin brings are not on its storage.
expectError(storage.splice('id', 'body', 0, 0, 'hi'));
expectError(storage.treeMove('id', 'outline', 'n1'));
expectAssignable<StorageOptions>({ plugins: [] });
declare const somePlugin: syncom.Plugin<{ fly(): Promise<void> }>;
const flown = await syncom.createDatabase({ plugins: [somePlugin] });
expectType<Promise<void>>(flown.fly());
expectType<Promise<string>>(flown.insert({}));
// Several plugins: each one's methods are read on its own, so a plugin that adds none keeps the others'.
declare const bare: syncom.Plugin;
declare const otherPlugin: syncom.Plugin<{ swim(): Promise<void> }>;
const mixed = await syncom.createDatabase({ plugins: [bare, somePlugin, otherPlugin] });
expectType<Promise<void>>(mixed.fly());
expectType<Promise<void>>(mixed.swim());
expectType<Promise<void>>((await new syncom.Database({ plugins: [bare, somePlugin] })).fly());
expectError((await syncom.createDatabase({ plugins: [bare] })).fly());

// E9.3: typed records — from the entity's Standard Schema (`~standard.types`), or from `Schema<Shapes>`.
interface Post {
  title: string;
  likes: number;
  tags: string[];
}
interface PostInput {
  title: string;
  likes?: number;
  tags?: string[];
}
interface PostSchema {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: 'test';
    readonly validate: (value: unknown) => { value: Post } | { issues: { message: string }[] };
    readonly types?: { readonly input: PostInput; readonly output: Post } | undefined;
  };
}
declare const postSchema: PostSchema;
expectType<Post>({} as syncom.SchemaOutput<PostSchema>);
expectType<PostInput>({} as syncom.SchemaInput<PostSchema>);
expectType<RecordData>({} as syncom.SchemaOutput<{ type: 'object' }>);
expectType<RecordData>({} as syncom.SchemaInput<undefined>);
syncom
  .createDatabase({ schema: { entities: { Post: { schema: postSchema, index: ['title'] }, Note: {} } } })
  .then((typed) => {
    expectType<SyncomCollection<Post, PostInput>>(typed.Post);
    expectType<SyncomCollection>(typed.Note);
    expectType<Promise<Post | null>>(typed.Post.get('id'));
    expectType<Promise<Post | null>>(typed.Post.get('id', { at: 'epoch.5' }));
    expectType<Promise<SyncomDocument<Post>>>(typed.Post.insert({ title: 'x' }));
    expectType<Promise<void>>(typed.Post.set('id', { title: 'x', likes: 1 }));
    expectError(typed.Post.insert({ likes: 1 }));
    expectError(typed.Post.set('id', { title: 5 }));
    expectType<Promise<void>>(typed.Post.update('id', { likes: 2 }));
    expectType<Promise<void>>(typed.Post.update('id', { 'meta/views': 2 }));
    expectError(typed.Post.update('id', { nope: 2 }));
    expectError(typed.Post.update('id', { title: 5 }));
    expectType<Promise<syncom.QueryRow<Post>[]>>(
      typed.Post.select({
        title: 'x',
        likes: { $gt: 1 },
        tags: 'a',
        'meta.views': 2,
        sid: 'p1',
        $or: [{ likes: 1 }],
      }).fetch(),
    );
    expectType<Promise<syncom.QueryRow<Post> | null>>(typed.Post.select().order('title').one());
    expectType<Promise<number>>(typed.Post.count({ tags: { $in: ['a'] } }));
    expectType<Promise<number>>(typed.Post.count({}, { sealed: false }));
    expectType<syncom.Cursor<syncom.QueryRow<Post>>>(typed.Post.select({}, { sealed: false }));
    expectError(typed.Post.select({}, { sealed: 'no' }));
    expectError(typed.Post.select({ nope: 1 }));
    expectError(typed.Post.select({ title: 5 }));
    typed.Post.select().filter((row) => {
      expectType<string>(row.sid);
      expectType<syncom.LocalId | undefined>(row._id);
      expectType<number>(row.likes);
      return true;
    });
    typed.Post.document('id').then((record) => {
      expectType<string>(record.title);
      expectType<string[]>(record.tags);
      expectType<Promise<Post | null>>(record.data());
      expectType<Partial<Post>>(record.delta());
      expectError(record.nope);
      expectError(record.id);
    });
    expectType<Promise<Post | null>>(typed.at('v1').collection<Post>('Post').get('id'));
  });
// `Schema<Shapes>`: the record types declared, for an entity whose validator declares none.
interface Author {
  name: string;
}
const shaped: syncom.Schema<{ Post: Post; Author: Author }> = { entities: { Post: { index: ['title'] }, Author: {} } };
syncom.createDatabase({ schema: shaped }).then((typed) => {
  expectType<SyncomCollection<Post>>(typed.Post);
  expectType<SyncomCollection<Author>>(typed.Author);
  expectType<Promise<Author | null>>(typed.Author.get('id'));
  expectError(typed.Nope);
});
expectAssignable<syncom.Shapes>({ Post: {} as Post, Author: {} as Author });
expectNotAssignable<syncom.Shapes>({ Post: 'x' });
// The storage's own readers take the type as an argument — or from the annotation.
expectType<Promise<Post | null>>(storage.get<Post>('id'));
const annotated: Promise<Post | null> = storage.get('id');
expectType<Promise<Post | null>>(annotated);
expectType<Promise<SyncomDocument<Post>>>(storage.document<Post>('id'));
expectType<Post | null>(storage.getCachedData<Post>('id'));
expectType<Promise<Post | null>>(storage.at('v1').get<Post>('id'));
expectType<Promise<Post | null>>(storage.transact((tx) => tx.get<Post>('id')));
storage.document<Post>('id').then((record) => {
  expectType<number>(record.likes);
  record.likes = 3;
  expectType<Promise<void>>(record.save());
});

// Database / Collection / Document — and none of the names before the rename: nothing is published to keep them for.
{
  const db = await syncom.createDatabase({ fsi: memory() });
  expectType<syncom.DatabaseConstructor>(syncom.Database);
  expectAssignable<syncom.Database>(db);
  expectType<Promise<syncom.SyncomDocument<RecordData>>>(db.document('id'));
  expectType<Promise<syncom.Document<{ title: string }>>>(db.document<{ title: string }>('id'));
  const doc = await db.document<{ title: string }>('id');
  expectType<string>(doc.title);
  expectAssignable<syncom.DatabaseOptions>({ fsi: memory() });
  const typed = await syncom.createDatabase({ schema: { entities: { Post: {} } } });
  expectAssignable<syncom.Collection>(typed.Post);
  expectType<Promise<syncom.SyncomDocument<RecordData>>>(typed.Post.document('id'));
  expectError(syncom.open({ fsi: memory() }));
  expectError(typed.Post.record('id'));
}

// Collections defined after the open: `collections`, `addCollections()`, `removeCollection()`.
{
  const db = await syncom.createDatabase({ schema: { entities: { Post: {} } } });
  expectAssignable<syncom.Collection>(db.collections.Post);
  expectType<Promise<void>>(db.addCollections({ Tag: { index: ['n'], unique: ['name'] } }));
  // A key with a check of its own; the database's own option.
  expectType<Promise<void>>(
    db.addCollections({
      Badge: { unique: ['name', { fields: ['org', 'slug'], check: 'storage' }, { fields: 'code' }] },
    }),
  );
  expectError(db.addCollections({ Badge: { unique: [{ fields: 'code', check: 'disk' }] } }));
  expectAssignable<syncom.StorageOptions>({ unique: 'storage' });
  expectError(syncom.createDatabase({ unique: 'disk' }));
  expectType<Promise<void>>(db.addCollections(new Map<string, EntityDefinition>()));
  expectError(db.addCollections({ Tag: { index: 'n' } }));
  expectType<void>(db.removeCollection('Tag'));
  expectError((db.collections.Tag = db.collections.Post));
}

// Named sids, upserts and the bulk writes.
{
  const db = await syncom.createDatabase({
    schema: { entities: { Post: { sid: { fields: ['orgId', 'n'], separator: '-' } }, Tag: {} } },
  });
  expectType<Promise<syncom.SyncomDocument<RecordData>>>(db.Post.upsert({ orgId: 'o', n: 1 }));
  expectType<Promise<syncom.SyncomDocument<RecordData>>>(db.Post.insertIfAbsent({ orgId: 'o', n: 1 }));
  const bulk = await db.Post.bulkInsert([{ orgId: 'o', n: 1 }], { message: 'import' });
  expectType<string[]>(bulk.success);
  expectType<number>(bulk.error[0].index);
  expectType<string | null>(bulk.error[0].sid);
  expectType<Error>(bulk.error[0].error);
  expectType<Promise<syncom.BulkResult<RecordData>>>(db.Tag.bulkUpsert([{ sid: 't1' }]));
  expectType<Promise<syncom.BulkResult<string>>>(db.Tag.bulkRemove(['t1']));
  expectError(db.Tag.bulkRemove([1]));
  expectAssignable<syncom.EntityDefinition>({ sid: { fields: ['a'] } });
  expectError<syncom.EntityDefinition>({ sid: { fields: 'a' } });
  expectError<syncom.EntityDefinition>({ id: { fields: ['a'] } });
  expectType<Promise<RecordData | null>>(db.Tag.modify('t1', (doc) => doc));
  expectType<Promise<RecordData | null>>(db.modify('t1', () => null));
  expectType<Promise<RecordData | null>>(db.modify('t1', async () => undefined, { message: 'm' }));
  await db.transact(async (tx) => {
    expectType<Promise<{ n: number } | null>>(tx.modify<{ n: number }>('t1', (doc) => void (doc.n += 1)));
  });
  expectError(db.modify('t1', 'nope'));
  expectType<Promise<void>>(db.update('t1', { $inc: { n: 1 }, $addToSet: { tags: { $each: ['a'] } } }));
  expectType<Promise<boolean>>(db.update('t1', { $set: { n: 1 } }, { ifMatch: { n: 0 } }));
  expectType<Promise<boolean>>(db.Tag.update('t1', { n: 1 }, { ifMatch: { n: { $lt: 1 } } }));
  expectType<Promise<void>>(db.Tag.update('t1', { $pop: { list: -1 }, $rename: { a: 'b' } }));
  expectAssignable<syncom.UpdateOperators>({ $pop: { list: 1 }, $min: { n: 2 } });
  expectNotAssignable<syncom.UpdateOperators>({ $pop: { list: 2 } });
  expectNotAssignable<syncom.UpdateOperators>({ $inc: { n: 'x' } });
  await db.transact(async (tx) => {
    expectType<Promise<boolean>>(tx.update('t1', { $max: { n: 3 } }, { ifMatch: {} }));
    expectType<Promise<void>>(tx.update('t1', { $unset: ['a'] }));
    expectType<Promise<void>>(tx.delete('t1', { data: { why: 'x' } }));
  });
  expectType<Promise<syncom.WriteByQuery>>(db.Tag.select({ n: 1 }).update({ $inc: { n: 1 } }));
  expectType<Promise<syncom.WriteByQuery>>(db.Tag.select().modify((row) => row));
  expectType<Promise<syncom.WriteByQuery>>(db.Tag.select().delete({ data: { why: 'x' } }));
  expectType<Promise<void>>(db.delete('t1', { data: { why: 'x' } }));
  expectType<Promise<void>>(db.Tag.delete('t1', { data: { why: 'x' }, actor: 'me' }));
  expectError(db.delete('t1', { data: 5 }));
  const change: syncom.Change = { action: 'delete', data: { why: 'x' } };
  expectAssignable<syncom.Change>(change);
  expectAssignable<syncom.EntityDefinition>({ refs: { author: 'Author', tags: ['Tag'] } });
  expectAssignable<syncom.EntityDefinition>({
    methods: {
      shout(this: syncom.SyncomDocument<{ title: string }>) {
        return this.title.toUpperCase();
      },
    },
    statics: {
      latest(this: syncom.SyncomCollection) {
        return this.select().one();
      },
    },
  });
  expectError<syncom.EntityDefinition>({ methods: { x: 1 } });
  db.Tag.on('change', (event) => {
    expectType<string>(event.sid);
    expectType<'insert' | 'update' | 'remove'>(event.action);
  });
  db.Tag.once('remove', (event) => expectType<string>(event.sid));
  expectError(db.Tag.on('nope', () => {}));
  expectType<Promise<{ sid: string }>>(db.Tag.toPromise('insert'));
  expectType<Promise<{ removed: number }>>(db.Tag.remove({ purge: true, actor: 'me' }));
  expectType<Promise<void>>(db.drop());
  expectType<Promise<void>>(syncom.dropDatabase('data'));
  expectType<Promise<void>>(syncom.dropDatabase('data', { fsi: memory() }));
  expectError(syncom.dropDatabase());
  expectError<syncom.EntityDefinition>({ refs: { tags: ['Tag', 'Other'] } });
  const doc = await db.Tag.document('t1');
  expectType<Promise<syncom.SyncomDocument<RecordData> | null | (syncom.SyncomDocument<RecordData> | null)[]>>(
    doc.populate('author'),
  );
  expectType<syncom.Cursor<syncom.QueryRow<RecordData>>>(db.Tag.select().populate(['author']));
  expectType<boolean>(db.Tag.select({ n: { $mod: [2, 1] }, tags: { $all: ['a'], $size: 1 } }).matches({ n: 1 }));
  expectType<() => void>(db.Tag.select().watchCount((count) => expectType<number>(count)));
  const page = await db.Tag.select().order('n').limit(10).page();
  expectType<syncom.QueryRow<RecordData>[]>(page.rows);
  expectType<syncom.PageToken | null>(page.next);
  if (page.next !== null)
    expectType<syncom.Cursor<syncom.QueryRow<RecordData>>>(db.Tag.select().order('n').after(page.next));
  expectType<Promise<unknown[]>>(db.Tag.distinct('n', { k: 1 }));
  expectType<AsyncIterableIterator<syncom.QueryRow<RecordData>>>(db.Tag.select().stream({ batch: 50 }));
  const made = db.Tag.select({ n: 1 }).order('k').explain();
  expectType<'text' | 'index' | 'postings' | 'collection'>(made.scan);
  expectType<string[] | null>(made.index);
  expectType<boolean>(made.sortedByIndex);
  expectType<number>(made.sealed);
  expectType<string[]>(made.uses.equalities);
  expectType<number | null>(made.estimate);
  expectType<{ field: string; values: unknown[] }[]>(made.narrow);
  expectType<Promise<Map<string, RecordData>>>(db.Tag.findBySids(['a', 'b']));
  expectError(db.Tag.findByIds(['a', 'b']));
  expectAssignable<syncom.EntityDefinition>({ index: ['a', ['a', 'b']] });
  expectError<syncom.EntityDefinition>({ index: [['a', 1]] });
  expectType<Promise<{ value: unknown; count: number }[]>>(db.Tag.select().countBy('n'));
  expectType<Promise<{ distance: number; row: syncom.QueryRow<RecordData> }[]>>(
    db.Tag.select().nearest('v', [1, 2], 3, { distance: 'euclidean' }),
  );
  expectError(db.Tag.select().nearest('v', [1, 2], 3, { distance: 'nope' }));
  expectAssignable<syncom.MangoQuery>({
    $nor: [{ a: 1 }],
    v: { $type: 'null' },
    items: { $elemMatch: { k: { $gt: 1 } } },
  });
  expectNotAssignable<syncom.MangoOperators>({ $type: 'date' });
  const reference = null as unknown as Reference;
  expectType<string>(reference.sid);
  expectError(reference.id);
  expectType<Promise<syncom.SyncomDocument<RecordData> | null>>(reference.document());
  const code: syncom.SyncomErrorCode = 'ALX_ERR_EXISTS';
  const inTx: syncom.SyncomErrorCode = 'ALX_ERR_IN_TRANSACTION';
  expectType<'ALX_ERR_EXISTS'>(code);
  expectType<'ALX_ERR_IN_TRANSACTION'>(inTx);
}

// The engine contract: an fsi becomes the files engine.
{
  const engine: syncom.Engine = syncom.filesEngine(memory());
  expectType<boolean>(syncom.isEngine(engine));
  expectType<string>(engine.name);
  expectType<boolean>(engine.capabilities.atomicBatch);
  const db: syncom.EngineDb = await engine.open('app');
  expectType<Promise<string | null>>(db.kv.get('', 'node.json'));
  expectType<Promise<syncom.StoredRecordRead | null>>(db.records.get('id'));
  expectType<Promise<syncom.EngineWriteResult>>(db.write({}));
  expectType<boolean>(engine.capabilities.localId);
  expectType<Promise<string[]>>(db.records.sids({ after: 'a', limit: 10 }));
  expectError(db.records.ids({ after: 'a', limit: 10 }));
  expectAssignable<syncom.EngineWriteSet>({ records: [{ sid: 'a', text: '{}' }], kv: { put: [['', 'k', 'v']] } });
  // Several writers: a slot's handle, a row based on a rev, a claim, the revs answered.
  expectType<boolean>(engine.capabilities.concurrent);
  // The catalog's rows in a write set, listed whole: what several writers open from.
  expectType<boolean>(engine.capabilities.catalogRows);
  expectAssignable<syncom.EngineWriteSet>({
    catalog: {
      put: [
        ['a', { type: 'Task' }],
        ['b', {}, 3],
      ],
      remove: ['c'],
    },
  });
  expectError<syncom.EngineWriteSet>({ catalog: { put: [['a']] } });
  if (db.catalog?.rows !== undefined) expectType<Array<[sid: string, row: unknown]>>((await db.catalog.rows()).rows);
  if (db.catalog?.rows !== undefined) {
    const page = await db.catalog.rows({ after: 'task-1', limit: 500 });
    expectType<string | null | undefined>(page.next);
    expectError(db.catalog.rows({ limit: '500' }));
  }
  expectType<Promise<syncom.EngineDb>>(engine.open('app', { slot: '0' }));
  // A slot's handle opened as the holder of the slot's lock: the medium refuses its writes once the slot is another's.
  expectType<Promise<syncom.EngineDb>>(engine.open('app', { slot: '0', holder: { name: '@slot.0', id: 'x' } }));
  expectError(engine.open('app', { slot: '0', holder: { id: 'x' } }));
  expectAssignable<syncom.EngineWriteSet>({
    records: [{ sid: 'a', text: '{}', rev: 3 }],
    uniques: { claim: [['User', 'email', '"a"', 'a']] },
  });
  expectType<Map<string, number> | undefined>((await db.write({})).revs);
  // A record removed at the rev it was judged at, a reservation taken from the holder judged.
  expectAssignable<syncom.EngineWriteSet>({
    remove: ['a', ['b', 3]],
    uniques: {
      remove: [
        ['User', 'email', '"a"'],
        ['User', 'email', '"b"', 'b'],
      ],
    },
  });
  expectType<number | undefined>((await db.records.get('a'))?.rev);
  expectType<'one' | 'many'>((await syncom.createDatabase({ writers: 'many' })).stats().writers.mode);
  expectError(syncom.createDatabase({ writers: 'some' }));
  // How a write is made again after a conflict: the database's levers, and a call's own over them.
  expectAssignable<syncom.WritersOptions>({ mode: 'many', instance: 'web-1', slots: 8, retries: 4 });
  expectAssignable<StorageOptions>({
    writers: {
      mode: 'many',
      backoff: { step: 2, max: 100 },
      retryFor: 5000,
      onConflict: (info) => {
        expectType<syncom.WriteConflictInfo>(info);
        expectType<'write' | 'transact'>(info.kind);
        expectType<string | null>(info.sid);
        expectType<readonly string[]>(info.sids);
        expectType<number>(info.attempt);
        expectType<number>(info.elapsed);
        return info.attempt < 3;
      },
    },
  });
  expectAssignable<syncom.WritersOptions>({ onConflict: async () => {} });
  expectAssignable<syncom.WritersOptions>({ mode: 'many', relay: 10_000 });
  expectError<syncom.WritersOptions>({ relay: '30s' });
  expectError<syncom.WritersOptions>({ backoff: 4 });
  expectError<syncom.WritersOptions>({ backoff: { nope: 1 } });
  expectError<syncom.WritersOptions>({ onConflict: true });
  expectAssignable<syncom.RetryOptions>({ retries: 1, retryFor: 200 });
  expectAssignable<syncom.WriteOptions>({ actor: 'ada', retries: 1 });
  expectAssignable<syncom.TransactOptions>({ message: 'm', retries: 1, retryFor: 200 });
  expectAssignable<syncom.StorageDataOptions>({ retries: 2 });
  expectAssignable<syncom.DeleteOptions>({ retryFor: 50 });
  expectError<syncom.WriteOptions>({ retries: '1' });
  // Where what writes for the whole database runs.
  const many = await syncom.createDatabase({ writers: 'many' });
  expectType<Promise<void>>(many.update('a', { n: 1 }, { retries: 1 }));
  expectType<Promise<void>>(many.inc('a', 'hits', 1, { retries: 2, retryFor: 100 }));
  expectType<Promise<number>>(many.transact(() => 1, { retries: 1 }));
  // Which slot of the database this instance holds, and the node its ops are stamped as; none of either with one writer,
  // null for a follower of several writers.
  const written = many.stats().writers;
  if (written.mode === 'many') {
    expectType<string | null>(written.slot);
    expectType<string | null>(written.origin);
  }
  expectType<Promise<syncom.Database>>(syncom.createDatabase({ writers: 'many', readOnly: true }));
  expectType<boolean>(many.maintenance.isLeader());
  expectType<() => void>(many.maintenance.live((db) => expectType<syncom.Database>(db)));
  // The unique keys' reservations: a write set's member, a store where the engine keeps them.
  expectType<boolean>(engine.capabilities.uniques);
  expectAssignable<syncom.EngineWriteSet>({
    uniques: { drop: [['User', 'email']], remove: [['User', 'email', '"a"']], put: [['User', 'email', '"b"', 'u1']] },
  });
  expectError<syncom.EngineWriteSet>({ uniques: { put: [['User', 'email', '"b"']] } });
  if (db.uniques !== undefined) {
    expectType<Promise<string | null>>(db.uniques.get('User', 'email', '"a"'));
    expectType<Promise<Array<[value: string, sid: string]>>>(
      db.uniques.list('User', 'email', { after: null, limit: 10 }),
    );
    expectType<Promise<number>>(db.uniques.count());
  }
  expectError(engine.open(42));
  const viaEngine = await syncom.createDatabase({ engine });
  expectType<syncom.Engine>(viaEngine.engine);
  expectType<Fsi | null>(viaEngine.fsi);
  expectError(syncom.createDatabase({ engine: {} }));
  // The platform's backend whole: node:fs, its three optional functions there; a files engine built by hand honours
  // `durable` at open.
  expectType<Promise<void>>(syncom.defaultFsi.sync('dir', 'file'));
  expectType<Promise<void>>(syncom.defaultFsi.create('dir', 'file', 'text'));
  expectType<Promise<void>>(syncom.defaultFsi.append('dir', 'file', 'text'));
  expectType<Promise<void>>(syncom.defaultFsi.forget('dir'));
  // Optional: node:fs stages temporary files and sweeps them, OPFS stages none.
  expectType<((dir: string, options?: { signal?: AbortSignal | null }) => Promise<number>) | undefined>(
    syncom.defaultFsi.sweep,
  );
  expectType<Promise<void>>(
    syncom.defaultFsi.write('dir', 'file', 'text', { atomic: true, durable: true, mode: 0o600 }),
  );
  expectError(syncom.defaultFsi.write('dir', 'file', 'text', { durable: 'yes' }));
  const spied: Fsi = { ...syncom.defaultFsi, sync: async () => {} };
  expectType<Promise<syncom.EngineDb>>(syncom.filesEngine(spied).open('app', { durable: true }));
  expectError((syncom.defaultFsi.read = syncom.read));
}
