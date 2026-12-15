// The `@alexify/syncom/attachments` subpath: bytes beside a record, kept in the engine's blobs store under their
// SHA-256 and named on the record as a register that replicates; the bytes fetched from a peer on demand.
// `createDatabase({ plugins: [attachments()] })` hands the core `db.attachments`.

import type {
  Plugin,
  AttachmentStore,
  AttachmentEntry,
  Attachment,
  AttachmentReading,
  AttachmentLink,
  AttachmentPublicQuery,
  AttachmentSource,
  AttachmentProgress,
  AttachmentPutOptions,
  AttachmentSweep,
  AttachmentStats,
} from '../../index.js';
export type {
  Plugin,
  AttachmentStore,
  AttachmentEntry,
  Attachment,
  AttachmentReading,
  AttachmentLink,
  AttachmentPublicQuery,
  AttachmentSource,
  AttachmentProgress,
  AttachmentPutOptions,
  AttachmentSweep,
  AttachmentStats,
};

export interface AttachmentsOptions {
  /** Store the bytes compressed through CompressionStream (`encoding` on the register); none by default. */
  compression?: 'gzip' | 'deflate' | null;
  /**
   * The node's rule of which attachments are public, over a store that publishes (`s3Blobs({ publicUrl })`): asked
   * wherever THIS node lays or answers a published copy — its own `put`, `publish`, `url` and `sweep`, and a link
   * or an upload of a peer's through a unit that names no rule of its own (`unit({ direct: { isPublic } })`). Only
   * `true` publishes, and a rule that throws publishes nothing (`attachments.public.failed`). Without it the store's
   * own rule decides (`publicAccess`: every attachment, or those marked). A call may name a rule of its own
   * (`url`, `publish`, `sweep`), which is asked in its place.
   */
  isPublic?: ((query: AttachmentPublicQuery) => boolean) | null;
}

/** The plugin: `db.attachments` (`put`, `get`, `stream`, `has`, `list`, `remove`, `sweep`, `stats`). */
export function attachments(options?: AttachmentsOptions): Plugin;
/** The field the names live under on a record: `_attachments`. */
export const FIELD: '_attachments';
/** The class behind `db.attachments`. */
export const Attachments: { readonly prototype: AttachmentStore };
