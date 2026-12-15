'use strict';

// What a blobs store over a service says when the service does not do as asked: ALX_ERR_BLOB_STORE_FAILED, made
// here and nowhere else. `reason` is the service's own word for the failure — an AWS SDK error's `name`
// (`AccessDenied`, `NoSuchBucket`, `SlowDown`…) — or the store's where the answer itself was wrong (`response`);
// `statusCode` the HTTP status where one came; `operation` and `key` what was asked; `retry` whether asking again
// may help (no answer at all, a 5xx, a 429, what the client marks retryable); `attempts` how often the client
// asked. The service's error is the `cause`, as it came. Nothing of a credential or of a signed URL is put into the
// message or a field: the key and the bucket's answer are all it names. Requires errors.js only.

const { SyncomError } = require('../errors.js');

const TOO_MANY_REQUESTS = 429;
const SERVER_ERRORS = 500;

const storeFailed = (operation, key, cause, said = null) => {
  const statusCode = cause?.$metadata?.httpStatusCode;
  const attempts = cause?.$metadata?.attempts;
  const hasStatus = Number.isInteger(statusCode);
  let reason = said;
  if (reason === null) reason = typeof cause?.name === 'string' && cause.name.length > 0 ? cause.name : 'unknown';
  const fields = { reason, operation, key, cause };
  // An answer that was wrong is wrong again; a service that did not answer, or said "later", may answer next time.
  fields.retry =
    said === null &&
    (!hasStatus ||
      statusCode >= SERVER_ERRORS ||
      statusCode === TOO_MANY_REQUESTS ||
      (cause?.$retryable !== undefined && cause.$retryable !== null));
  if (hasStatus) fields.statusCode = statusCode;
  if (Number.isInteger(attempts)) fields.attempts = attempts;
  const status = hasStatus ? `, ${statusCode}` : '';
  return new SyncomError(`The blobs store could not ${operation} ${key} (${reason}${status})`, {
    code: 'ALX_ERR_BLOB_STORE_FAILED',
    ...fields,
  });
};

module.exports = { storeFailed };
