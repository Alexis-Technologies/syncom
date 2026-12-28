import { expectType } from 'tsd';
import { createDatabase } from '../browser.js';
import { defaultFsi, filesEngine, list, read } from '../src/fs/fs.browser.js';
import type { Engine } from '../src/fs/fs.browser.js';

expectType<Engine>(filesEngine());
await createDatabase({ path: 'app', engine: filesEngine() });
expectType<Promise<string>>(read('dir', 'file.json'));
expectType<Promise<string[]>>(list('dir'));
// OPFS whole: the five functions, none of the optional ones promised.
expectType<Promise<string>>(defaultFsi.read('dir', 'file.json'));
expectType<((dir: string, filename: string) => Promise<void>) | undefined>(defaultFsi.sync);
