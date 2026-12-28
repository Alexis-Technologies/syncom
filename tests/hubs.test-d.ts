import { expectType } from 'tsd';
import { sync as syncPlugin } from '../src/sync/sync.js';
import { host } from '../src/host/host.js';
import { hubs, isSharedLog } from '../src/hubs/hubs.js';
import type { HubsApi, Plugin, SharedLog, SharedStats } from '../src/hubs/hubs.js';
import { createDatabase } from '../index.js';

expectType<Plugin<HubsApi>>(hubs);
expectType<boolean>(isSharedLog({}));
declare const log: SharedLog;
const storage = await createDatabase({ plugins: [syncPlugin, host, hubs], sync: { sharedLog: log } });
const sync = storage.sync;
// The three halves together.
expectType<Promise<string[]>>(sync.unrevoke('node-id', ['a']));
expectType<boolean>(sync.started);
// The shared log as this hub stands to it, or null without one.
expectType<SharedStats | null>(sync.shared());
const shared = sync.shared()!;
expectType<string>(shared.topic);
expectType<string | false>(shared.inbox);
expectType<string | null>(shared.appended);
expectType<number>(shared.covered);
expectType<number>(shared.holes);
expectType<{ topic: boolean; inbox: boolean }>(shared.retrying);
expectType<string | null>(shared.cursor.topic);
expectType<string | null>(shared.appended);
expectType<boolean>(shared.behind);
expectType<boolean>(shared.stuck.inbox);
expectType<number>(shared.relayed);
expectType<number | undefined>(storage.sync.shared()?.words);
expectType<boolean | undefined>(storage.sync.shared()?.asking);
