'use strict';

// An error as JSON carries it between two sides of this package — a follower and its leader (src/shared/channel.js),
// the remote engine and the side that serves it (src/engines/remote.js): `{ name, message, code?, fields }`, the fields
// a data error's own (a SyncomError's, a ValidationError's, a HookError's) and nothing of any other error — a file
// system's `path`, `syscall` or `errno` stays where it was thrown. `unpackError` makes the error again as it was
// thrown: a SyncomError with its code and fields, an ArgumentError, a DataError with its details, a TypeError, an
// Error — never a field that is the error's own or would swap its prototype. Its `cause` crosses as one level of
// `{ name, message, code? }` (it was lost: a served engine's failure said nothing of what failed under it). Requires
// errors.js only.

const { SyncomError, ArgumentError, ArgumentRangeError, DataError } = require('./errors.js');

const RESERVED = new Set(['name', 'message', 'stack', 'cause', 'code']);
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
const DATA_ERRORS = new Set(['SyncomError', 'HookError', 'ValidationError', 'DataError']);

const lay = (target, fields) => {
  for (const key of Object.keys(fields)) {
    if (!RESERVED.has(key) && !UNSAFE.has(key)) target[key] = fields[key];
  }
  return target;
};

// A SyncomError's options: its code and the safe fields, given at construction as the class asks — never laid on it
// after it was made.
const optionsOf = (code, fields) => {
  const options = { code };
  for (const key of Object.keys(fields)) {
    if (!RESERVED.has(key) && !UNSAFE.has(key)) options[key] = fields[key];
  }
  return options;
};

// A cause, one level deep: what failed under the error, by its name, message and code — never its fields or stack.
const packCause = (cause) => {
  if (cause === undefined) return undefined;
  if (cause === null || typeof cause !== 'object') return { name: 'Error', message: String(cause) };
  const out = { name: typeof cause.name === 'string' ? cause.name : 'Error', message: String(cause.message) };
  if (typeof cause.code === 'string' || typeof cause.code === 'number') out.code = cause.code;
  return out;
};

const causeOf = (packed) => {
  if (packed === null || typeof packed !== 'object') return undefined;
  const cause = new Error(`${packed.message}`);
  if (typeof packed.name === 'string') cause.name = packed.name;
  if (packed.code !== undefined) cause.code = packed.code;
  return cause;
};

/** An error as JSON carries it: `{ name, message, code?, fields, cause? }`, the fields a data error's alone. */
const packError = (error) => {
  if (error === null || typeof error !== 'object') return { name: 'Error', message: String(error), fields: {} };
  const out = {
    name: typeof error.name === 'string' ? error.name : 'Error',
    message: String(error.message),
    fields: {},
  };
  if (typeof error.code === 'string' || typeof error.code === 'number') out.code = error.code;
  if (DATA_ERRORS.has(out.name)) {
    for (const key of Object.keys(error)) {
      if (!RESERVED.has(key) && !UNSAFE.has(key)) out.fields[key] = error[key];
    }
  }
  const cause = packCause(error.cause);
  if (cause !== undefined) out.cause = cause;
  return out;
};

/** The error `packError` saw, made again; `fallback` the message where the packed error has none. */
const unpackError = (packed, fallback = 'The other side answered an error') => {
  const fields = packed?.fields !== null && typeof packed?.fields === 'object' ? packed.fields : {};
  const message = `${packed?.message ?? fallback}`;
  const name = packed?.name;
  const cause = causeOf(packed?.cause);
  if (name === 'DataError' && typeof packed.code === 'string') {
    const details = fields.details !== null && typeof fields.details === 'object' ? fields.details : null;
    return new DataError(message, { code: packed.code, details, cause });
  }
  if (DATA_ERRORS.has(name) && typeof packed.code === 'string') {
    return new SyncomError(message, { ...optionsOf(packed.code, fields), cause });
  }
  if (name === 'ArgumentError') return new ArgumentError(message, { cause });
  if (name === 'ArgumentRangeError') return new ArgumentRangeError(message, { cause });
  const error = name === 'TypeError' ? new TypeError(message, { cause }) : new Error(message, { cause });
  if (packed?.code !== undefined) error.code = packed.code;
  return lay(error, fields);
};

module.exports = { packError, unpackError };
