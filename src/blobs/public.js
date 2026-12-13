'use strict';

// Whether an attachment is public, and its published copy: the one rule of whoever publishes. The attachments
// plugin goes by it for this node's own application (`put`, `publish`, `url`, `sweep`) and a sync host for a peer
// (src/sync/blobs/host.js: a link asked for, an upload it took) — two callers that once decided each for itself,
// so a host whose unit published nothing still laid a copy for its own `url()`. Who is asked comes first to last: a
// rule of the call, the node's (`attachments({ isPublic })`; a unit's `direct.isPublic` in its place for a peer),
// the store's own. No requires.

// What a register's `access` says where it says anything: a reader needs no signature.
const PUBLIC = 'public';

/**
 * Whether the register `given.entry` is public. By `rule` where there is one — a function asked with `given`,
 * `{ id, name, entry, data, node }`: only `true` publishes, and a rule that throws publishes nothing, its error
 * handed to `onError` — else by the publishing store's own: every attachment (`access: 'all'`) or those marked.
 */
const isPublic = (publication, rule, given, onError) => {
  if (rule === null) return publication.access === 'all' || given.entry.access === PUBLIC;
  try {
    return rule(given) === true;
  } catch (error) {
    onError(error);
    return false;
  }
};

/**
 * The URL of the published copy of the register's bytes: the copy that is there, else laid now — `again`: laid
 * anew whatever is there, with what the register says now. Null where the publishing store holds no such blob.
 */
const copyUrl = async (publication, entry, again = false) => {
  const { digest } = entry;
  if (!again && (await publication.published(digest))) return publication.url(digest);
  return (await publication.publish(digest, entry)) === null ? null : publication.url(digest);
};

module.exports = { PUBLIC, isPublic, copyUrl };
