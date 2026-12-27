// The `@alexify/syncom/locks` subpath: named locks over the database's medium — one holder of a name at a time among
// every instance over it, a fencing token at every grant. `createDatabase({ plugins: [locks] })` hands the core
// `db.locks`.

import type { Plugin, Locks, HeldLock, LockRequestOptions, LocksSnapshot } from '../../index.js';

export type { Plugin, Locks, HeldLock, LockRequestOptions, LocksSnapshot };

/** The plugin: `db.locks` (`request`, `query`). */
export declare const locks: Plugin;
