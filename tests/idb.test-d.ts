import { expectAssignable, expectError, expectType } from 'tsd';
import { createIdbFsi } from '../src/idb/idb.js';
import type { Fsi } from '../src/idb/idb.js';
import { createDatabase } from '../index.js';

const fsi = createIdbFsi();
expectAssignable<Fsi>(fsi);
expectType<Promise<void>>(fsi.close());
expectType<Promise<string[]>>(fsi.list('data'));
expectAssignable<Fsi>(createIdbFsi({ name: 'app', store: 'files' }));
declare const factory: IDBFactory;
expectAssignable<Fsi>(createIdbFsi({ indexedDB: factory }));
expectError(createIdbFsi({ name: 1 }));
void createDatabase({ fsi: createIdbFsi(), durable: true });

// The engine over object stores.
import { idbEngine } from '../src/idb/idb.js';
import type { Engine, IdbEngine } from '../src/idb/idb.js';
declare const KeyRange: typeof IDBKeyRange;
const engine = idbEngine({ indexedDB: factory, IDBKeyRange: KeyRange, durability: 'relaxed', channel: null });
expectType<IdbEngine>(engine);
expectAssignable<Engine>(engine);
expectType<Promise<void>>(engine.destroy());
// Several writers where there is a channel: a slot's handle, a record's rev, a set's revs.
expectType<boolean>(engine.capabilities.concurrent);
void (async () => {
  const slotted = await idbEngine({ channel: BroadcastChannel }).open('board', { slot: '0' });
  expectType<number | undefined>((await slotted.records.get('a'))?.rev);
  expectType<Map<string, number> | undefined>(
    (await slotted.write({ records: [{ sid: 'a', text: '{}', rev: 0 }] })).revs,
  );
})();
expectError(idbEngine({ durability: 'fast' }));
void createDatabase({ engine: idbEngine() });
