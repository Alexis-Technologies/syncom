import { expectType, expectError } from 'tsd';
import { locks } from '../src/locks/locks.js';
import type { Plugin, Locks, HeldLock, LocksSnapshot } from '../src/locks/locks.js';
import { createDatabase } from '../index.js';
import type { EngineDb, EngineHolder, EngineMutex, LockHolder } from '../index.js';

expectType<Plugin>(locks);
const db = await createDatabase({ plugins: [locks] });
expectType<Locks>(db.locks);
// fn's value is the request's; the lock carries its name, its fencing token and the signal of its loss.
expectType<Promise<number>>(
  db.locks.request('nightly', (lock) => {
    expectType<HeldLock>(lock);
    expectType<number>(lock.token);
    expectType<AbortSignal>(lock.signal);
    return 1;
  }),
);
expectType<Promise<string>>(db.locks.request('nightly', { timeout: 5_000 }, async (lock) => lock.name));
// Under ifAvailable the lock may be null.
expectType<Promise<boolean>>(db.locks.request('nightly', { ifAvailable: true }, (lock) => lock === null));
expectError(db.locks.request('nightly', { ifAvailable: true }, (lock: HeldLock) => lock.token));
expectError(db.locks.request('nightly', { wait: true }, () => 1));
declare const maybe: boolean;
expectType<Promise<boolean>>(db.locks.request('nightly', { ifAvailable: maybe }, (lock) => lock === null));
expectType<LocksSnapshot>(db.locks.query());
expectType<Array<{ name: string; token: number; since: number; expiresAt: number | null }>>(db.locks.query().held);
expectType<Array<{ name: string; since: number }>>(db.locks.query().pending);
expectType<{ held: number; pending: number } | null>(db.stats().locks);

// An engine that holds named locks itself.
declare const engineDb: EngineDb;
if (engineDb.mutex !== undefined) {
  const held = await engineDb.mutex('nightly', { mode: 'wait', timeout: 1_000, onLost: (error) => void error });
  // Past the line of the name's waiters: a slot's try.
  expectType<EngineMutex>(await engineDb.mutex('@slot.0', { mode: 'fail', queue: false }));
  expectType<EngineMutex>(await engineDb.mutex('@maintenance', { mode: 'wait', poll: 100, maxPoll: 2_000 }));
  expectError(engineDb.mutex('nightly', { queue: 'no' }));
  expectType<EngineMutex>(held);
  expectType<number>(held.token);
  expectType<EngineHolder | undefined>(held.holder);
  // Whose it was, where a lapsed lock was taken over.
  expectType<LockHolder | null | undefined>(held.replaced);
  if (held.replaced)
    expectType<[number, string | null, number | null]>([held.replaced.pid, held.replaced.host, held.replaced.ttl]);
  // What is leased now, read and never taken.
  if (engineDb.held !== undefined) expectType<{ lock: boolean; names: string[] }>(await engineDb.held('@slot.'));
  expectType<Promise<void>>(held.release());
}
