import { expectError, expectType } from 'tsd';
import { createDatabase } from '../index.js';
import { defaultFsi, exists, filesEngine, isFsi, list, read, remove, write } from '../src/fs/fs.js';
import type { Engine, Fsi } from '../src/fs/fs.js';
import { memory } from '../src/memory/memory.js';

expectType<Engine>(filesEngine());
expectType<Engine>(filesEngine(memory()));
expectError(filesEngine({ read: async () => '' }));
await createDatabase({ path: 'app', engine: filesEngine() });
expectType<boolean>(isFsi(memory()));
expectType<Promise<string>>(read('dir', 'file.json'));
expectType<Promise<void>>(write('dir', 'file.json', '{}'));
expectType<Promise<boolean>>(exists('dir', 'file.json'));
expectType<Promise<void>>(remove('dir', 'file.json'));
expectType<Promise<string[]>>(list('dir'));
// node:fs whole, with what an adapter may add.
expectType<Promise<void>>(defaultFsi.sync('dir', 'file.json'));
const spied: Fsi = { ...defaultFsi, sync: async () => {} };
expectType<Engine>(filesEngine(spied));
