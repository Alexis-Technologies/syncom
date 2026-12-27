// The `@alexify/syncom/connector/mongodb` subpath: the connector's handlers over one collection of the driver's,
// injected — `_rev`, `_deleted` and `_updated` the adapter's fields on every document, a change stream as the signal.

import type { PullHandlers, PushHandlers } from './connector.js';
import type { RecordData } from '../../index.js';

/** What the adapter asks of the driver's collection. */
export interface MongoLikeCollection {
  find(filter: object, options?: object): { toArray(): Promise<any[]> };
  findOne(filter: object): Promise<any>;
  replaceOne(
    filter: object,
    replacement: object,
    options?: object,
  ): Promise<{ matchedCount: number; upsertedCount: number }>;
  watch?(
    pipeline?: object[],
    options?: object,
  ): { on(event: string, listener: (...args: any[]) => void): unknown; close(): unknown };
}

export interface MongodbConnectorOptions {
  collection: MongoLikeCollection;
  /** Whether the deployment has change streams (a replica set): the stream. Default true. */
  changes?: boolean;
  /**
   * How far before its checkpoint a pull run starts, in ms; 0 (none) by default. A pull that resumes after a stamp
   * never sees a document that became visible later with an older one (a writer whose clock runs behind); with a
   * lookback the run reads that much again — what the connector knows of it is passed over, nothing landed or counted
   * — and the late one is pulled. The window is read at every pull: keep it as short as the lateness expected.
   */
  lookback?: number;
  /** The clock `_updated` is stamped by; `Date.now` by default. */
  now?: () => number;
}

/** The position of a pull: the `_updated` stamp of the last document and its `_id` as its sid (the ties at one stamp by sid). */
export interface MongodbCheckpoint {
  at: number;
  sid: string;
  /** Under a `lookback`, while a run is under way: the position its next page reads on after. */
  from?: { at: number; sid: string };
}

export interface MongodbHandlers<T = RecordData> {
  pull: PullHandlers<T, MongodbCheckpoint>;
  push: PushHandlers<T>;
  /** The `_rev` this adapter last saw for a document, or undefined. */
  revisionOf(sid: string): number | undefined;
}

export function mongodb<T = RecordData>(options: MongodbConnectorOptions): MongodbHandlers<T>;
