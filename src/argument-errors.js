'use strict';

// The TypeError family of syncom's errors (src/errors.js has the rest and re-exports these): a wrong argument,
// option, definition or hook result — an ArgumentError, or an ArgumentRangeError where the API always threw a
// RangeError — and a value of data or configuration refused, a DataError with its code and details. No requires:
// a module that throws nothing else requires this file alone, so a small subpath stays small.
//
// Every class takes `(message, options = {})`, as Error does: `options` holds `cause` and the class's own fields
// (an ArgumentError's `details`, a DataError's `code` and `details`), and goes to `super` whole, so `cause` is set
// only when given.

const INVALID_ARGUMENT = 'ALX_ERR_INVALID_ARGUMENT';

// `details` null but where a refusal says more than its message: which setting of the database refused the call
// (`{ setting }`, /mql's).
class ArgumentError extends TypeError {
  constructor(message, options = {}) {
    const { details = null } = options;
    super(message, options);
    this.name = 'ArgumentError';
    this.code = INVALID_ARGUMENT;
    this.details = details;
  }
}

class ArgumentRangeError extends RangeError {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'ArgumentRangeError';
    this.code = INVALID_ARGUMENT;
  }
}

// One shape for every code: `details` is null where the code documents nothing (`{ entity, field }` of a sid a
// collection refused, `{ length, max }` of a blob past the cap).
class DataError extends TypeError {
  constructor(message, options = {}) {
    const { code, details = null } = options;
    super(message, options);
    this.name = 'DataError';
    this.code = code;
    this.details = details;
  }
}

module.exports = { INVALID_ARGUMENT, ArgumentError, ArgumentRangeError, DataError };
