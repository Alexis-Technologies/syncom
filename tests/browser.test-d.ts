import { expectAssignable, expectError, expectType } from 'tsd';
import * as browser from '../browser.js';
import type {
  CrdtDelta,
  Database,
  RetryOptions,
  StorageOptions,
  WriteConflictInfo,
  WritersOptions,
} from '../browser.js';
import { memory, memoryEngine } from '../src/memory/memory.js';

// The split is the engine: a browser database names its own. The crypto halves are the subpaths' (signing.browser.d.ts).
const engine = memoryEngine();
expectType<CrdtDelta>(browser.diff({ a: 1 }, { a: 2 }));
expectType<unknown>(browser.merge({ a: 1 }, { a: 2 }));
expectType<Promise<Database>>(browser.createDatabase({ engine, path: 'data' }));
expectType<Promise<Database>>(browser.createDatabase({ engine, path: 'data', getSid: () => 'id' }));
expectType<Promise<Database>>(browser.createDatabase({ engine, path: 'data', telemetry: { api: {} } }));
// The sid generator is not part of the async asymmetry: sync in both halves.
expectType<string>(browser.Database.generateSid());
expectType<Promise<Database>>(browser.createDatabase({ engine, durable: true }));
expectError(browser.createDatabase({ path: 'data' }));
expectError(browser.createDatabase({ fsi: memory() }));
expectError(browser.createDatabase());
expectType<Promise<void>>(browser.dropDatabase('data', { engine }));
expectType<Promise<void>>(browser.dropDatabase('data', { engine, logger: false }));
expectError(browser.dropDatabase('data'));
expectType<boolean>(browser.isFsi(memory()));
expectType<'ALX_ERR_VALIDATION_FAILED'>(
  new browser.ValidationError('Post failed validation', { entity: 'Post', issues: [] }).code,
);
declare const browserStorage: Database;
expectType<Promise<unknown>>(browserStorage.check('Post', {}));

declare const storage: Database;
expectType<Promise<void>>(storage.inc('id', 'hits'));
expectType<boolean>(browser.isAlive(null));

// hooks and events reach the browser half unchanged
expectAssignable<StorageOptions>({
  engine,
  hooks: { beforeWrite: () => undefined },
  sync: { hooks: { beforeConnect: () => false } },
});
// How a write is made again after a conflict (several writers) reaches the browser half too.
expectAssignable<WritersOptions>({ mode: 'many', backoff: { step: 0, max: 0 }, retryFor: 1000 });
expectAssignable<RetryOptions>({ retries: 1 });
expectAssignable<NonNullable<WritersOptions['onConflict']>>((info: WriteConflictInfo) => info.attempt < 2);
// The types of the CRDT branch reach the browser half too.
expectAssignable<browser.Patch>({ action: 'put', field: 'n', value: 1 });
expectAssignable<browser.Version>({ tag: 'v1' });
expectAssignable<browser.TextSpan>({ type: 'text', text: 'hi', marks: {} });
expectAssignable<browser.CursorSide>('after');
expectAssignable<browser.MarkExpand>('none');
