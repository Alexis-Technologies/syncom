// The `@alexify/syncom/pipeline` subpath: a handler run over every change of
// a collection, in order, at least once, with a checkpoint — a derived collection.

import type { Database, RecordChange, Transaction } from '../../index.js';

/**
 * What a handler gets of one turn: the records of the source that changed, their changes (null on a replay, and
 * always with several writers: the handler reads the records), the turn's position.
 */
export interface PipelineBatch {
  sids: string[];
  changes: RecordChange[] | null;
  /** Replayed from the log at a start, not heard live. */
  replay: boolean;
  /** Every record of the source, handed over once: no checkpoint to resume from. */
  rebuilt: boolean;
  /**
   * The turn's position: of this database's log — or, with several writers, of the shared log's topic (null on a
   * rebuild taken before the topic had an entry).
   */
  eventId: string | null;
}

export interface PipelineOptions {
  name: string;
  /** The collection whose changes are handled. */
  source: string;
  /**
   * Runs inside one transaction per turn; its writes land whole, or not at all. A throw stops the pipeline
   * before the turn (the database's `error` event carries `ALX_ERR_PIPELINE_FAILED`); `start()` hands the turn over again.
   */
  handler: (batch: PipelineBatch, tx: Transaction) => unknown;
  /**
   * What `openShared()` answers, its `db` the database given: the pipeline runs on the instance that leads — started
   * from the checkpoint in the shared engine on the instance a failover makes the leader, let go on the one that
   * loses the lead. Without it, on `db`. With several writers (`writers: 'many'`) it is `db.maintenance`, and the
   * turns are the entries of the shared log (`sync.sharedLog`; without one `ALX_ERR_MANY_WRITERS`,
   * `details.feature: 'pipeline'`): every instance's writes in one order, the checkpoint a position of the topic
   * the next leader reads on from.
   */
  leader?: LeaderHandle;
}

/** What `openShared()` answers, as far as a pipeline or a cleanup reads it: duck-typed, nothing of `/shared` bundled. */
export interface LeaderHandle {
  readonly db: Database;
  isLeader(): boolean;
  live(make: (db: Database) => (() => void) | void | Promise<(() => void) | void>): () => void;
}

export interface Pipeline {
  readonly name: string;
  readonly source: string;
  /** The position handled last — of the log, or with several writers of the shared log's topic — or null. */
  readonly checkpoint: string | null;
  readonly rebuilt: boolean;
  /** Whether the pipeline follows nothing now: not started, stopped, or a handler that threw (started under `leader` on an instance that follows, it waits for the lead: not stopped). */
  readonly stopped: boolean;
  /** What the handler threw, in order — the newest twenty. */
  readonly errors: Error[];
  /** Reads the checkpoint, replays the turns since it (or rebuilds), then follows the turns — under `leader`, where this instance leads. */
  start(): Promise<void>;
  stop(): void;
  idle(): boolean;
  awaitIdle(): Promise<void>;
}

export function createPipeline(db: Database, options: PipelineOptions): Pipeline;
