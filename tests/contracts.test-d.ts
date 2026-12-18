import { expectError, expectType } from 'tsd';
import { DataReader, SmartContract } from '../src/contracts/contracts.js';
import type { Database, RecordData } from '../index.js';
import type { Blockchain } from '../src/chain/chain.js';

declare const storage: Database;
declare const chain: Blockchain;

const reader = new DataReader(storage);
expectType<Promise<RecordData | null>>(reader.get('id'));
expectType<Promise<{ n: number } | null>>(reader.get<{ n: number }>('id'));
expectType<Promise<string>>(SmartContract.save('name', chain, async () => 1));
expectType<Promise<SmartContract>>(SmartContract.load('hash', { storage, chain }));
const contract = new SmartContract('publish', async (r, args) => ({ sid: args.sid, seen: await r.get(args.sid) }), {
  storage,
  chain,
});
expectType<string>(contract.name);
expectType<Promise<unknown>>(contract.execute({ sid: 'r1', extra: true }));
expectError(contract.execute({ extra: true }));
