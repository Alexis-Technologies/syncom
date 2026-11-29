'use strict';

// What a wrong argument is, precisely: an ArgumentError with its code. `assert.rejects(p, TypeError)` passed on a
// crash too ("Cannot read properties of undefined"), since ArgumentError extends TypeError.
const INVALID_ARGUMENT = Object.freeze({ name: 'ArgumentError', code: 'ALX_ERR_INVALID_ARGUMENT' });

module.exports = { INVALID_ARGUMENT };
