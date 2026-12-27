import { expectAssignable, expectType } from 'tsd';
import * as browser from '../browser.js';
import type {
  CrdtDelta,
  Database,
  RetryOptions,
  StorageOptions,
  WriteConflictInfo,
  WritersOptions,
} from '../browser.js';
import { memory } from '../src/memory/memory.js';

// The split is the files layer; the crypto halves are the subpaths' (signing.browser.d.ts).
expectType<CrdtDelta>(browser.diff({ a: 1 }, { a: 2 }));
expectType<unknown>(browser.merge({ a: 1 }, { a: 2 }));
expectType<Promise<Database>>(browser.createDatabase({ path: 'data' }));
expectType<Promise<Database>>(browser.createDatabase({ path: 'data', getSid: () => 'id' }));
expectType<Promise<Database>>(browser.createDatabase({ path: 'data', telemetry: { api: {} } }));
// The sid generator is not part of the async asymmetry: sync in both halves.
expectType<string>(browser.Database.generateSid());
expectType<Promise<Database>>(browser.createDatabase({ fsi: memory(), durable: true }));
expectType<boolean>(browser.isFsi(memory()));
expectType<'ALX_ERR_VALIDATION_FAILED'>(
  new browser.ValidationError('Post failed validation', { entity: 'Post', issues: [] }).code,
);
declare const browserStorage: Database;
expectType<Promise<unknown>>(browserStorage.check('Post', {}));
expectType<Promise<string>>(browser.read('dir', 'file.json'));

declare const storage: Database;
expectType<Promise<string[]>>(browser.list('dir'));
// OPFS whole: the five functions, none of the three optional ones promised.
expectType<Promise<string>>(browser.defaultFsi.read('dir', 'file.json'));
expectType<((dir: string, filename: string) => Promise<void>) | undefined>(browser.defaultFsi.sync);
expectType<Promise<void>>(storage.inc('id', 'hits'));
expectType<boolean>(browser.isAlive(null));

// hooks and events reach the browser half unchanged
expectAssignable<StorageOptions>({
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
