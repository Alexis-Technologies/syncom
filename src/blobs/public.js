'use strict';

// Whether an attachment is public, and its published copy: the one rule of whoever publishes. The attachments
// plugin goes by it for this node's own application (`put`, `publish`, `url`, `sweep`) and a sync host for a peer
// (src/sync/blobs/host.js: a link asked for, an upload it took) — two callers that once decided each for itself,
// so a host whose unit published nothing still laid a copy for its own `url()`. Who is asked comes first to last: a
// rule of the call, the node's (`attachments({ isPublic })`; a unit's `direct.isPublic` in its place for a peer),
// the store's own. A copy is named by its blob AND by what it says (`variantOf` of response.js): the copy asked
// for is the one of this register's words. Requires register.js and response.js only.

const { PUBLIC } = require('./register.js');
const { responseOf, variantOf } = require('./response.js');

/**
 * Whether the register `given.entry` is public. By `rule` where there is one — a function asked with `given`,
 * `{ sid, name, entry, data, node }`: only `true` publishes, and a rule that throws publishes nothing, its error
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
 * The URL of the published copy of the register's bytes that says what the register says: the copy that is there,
 * else laid now — `again`: laid anew whatever is there. Null where the publishing store holds no such blob.
 * `onCopy(digest, variant)` is told which copy it is before anything is asked of the store.
 */
const copyUrl = async (publication, entry, onCopy, again = false) => {
  const { digest } = entry;
  const variant = await variantOf(responseOf(entry));
  onCopy(digest, variant);
  if (!again && (await publication.published(digest, variant))) return publication.url(digest, variant);
  return (await publication.publish(digest, entry)) === null ? null : publication.url(digest, variant);
};

module.exports = { isPublic, copyUrl };
