// Several hosts over one shared log as a plugin (@alexify/syncom/hubs): `createDatabase({ plugins: [sync, host, hubs],
// sync: { sharedLog } })` makes a host one of the hubs of a broker's log, so a client resumes on any of them. The
// contract of the log and its options are the core's (index.d.ts); without this plugin `sync.sharedLog` and
// `sync.shared()` are `ALX_ERR_PLUGIN_MISSING`.

import type { Plugin, SharedLog, SharedLogOptions } from '../../index.js';

export type { Plugin, SharedLog, SharedLogOptions };

export { isSharedLog } from '../../index.js';

/** What the plugin adds to a storage: the hub's side of `storage.sync`. */
export interface HubsApi {
  readonly sync: Hubs;
}

/** The plugin, registered after `sync` and `host`. */
export declare const hubs: Plugin<HubsApi>;

/** What one of several hubs has of `storage.sync`, beside the hosting side. */
export interface Hubs {
  /** The shared log as this hub stands to it (`sync.sharedLog`), or null without one. */
  shared(): SharedStats | null;
}

/** `sync.shared()`: the topics, the consumer's cursors, the relay's watermark (the last log position every op at or below which is in the topic) and the counts. */
export interface SharedStats {
  topic: string;
  inbox: string | false;
  running: boolean;
  cursor: { topic: string | null; inbox: string | null };
  /** The watermark: the last position of this node's log every op at or below which is in the topic; null while none is. */
  appended: string | null;
  /** Positions above the watermark known to be in the topic, waiting for the run from it to be whole. */
  covered: number;
  /** An append failed: nothing more goes out until the recovery appends what the log holds above `appended`. */
  behind: boolean;
  /** What this hub has to say to the others beside its ops — scopes taken back, whose a node is, what a host refused — and the topic did not take yet: on disk, said again until it does. */
  words: number;
  /** This hub has no place in the topic, asked the others what they keep of the nodes, and has no answer yet (until 3 s after it read the topic up to its question): it may grant what another took back. Send it clients once it is false. */
  asking: boolean;
  /** A topic whose entry a rule refused three times (a hook that throws, a bug): nothing past it is taken until `stop()` and `start()`. */
  stuck: { topic: boolean; inbox: boolean };
  /** A topic whose entry the engine refused: tried again, backed off, until it lands (`ALX_ERR_SHARED_LOG_FAILED` `apply`, once per run). */
  retrying: { topic: boolean; inbox: boolean };
  /** A read-only hub keeps the vector as the log moved it. */
  shadow: boolean;
  /** Ops this hub appended; entries read from the topic and the inbox; ops applied from them; ops forwarded to the inbox; entries that did not read; holes passed (a number whose entry never came, told as `ALX_ERR_SHARED_LOG_FAILED` `hole`). */
  relayed: number;
  entries: number;
  applied: number;
  forwarded: number;
  malformed: number;
  holes: number;
  appendFailures: number;
}
