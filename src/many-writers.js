'use strict';

// The one refusal of what one writer and several cannot share — ALX_ERR_MANY_WRITERS, its `details` the `feature`
// and what it is about — made here by every module that refuses one (six made it by hand), in a module of its own:
// src/concurrent.js would ship whole with every subpath that refuses one for a constructor. Requires
// argument-errors.js only.

const { DataError } = require('./argument-errors.js');

/** ALX_ERR_MANY_WRITERS with `message`: `feature` what is refused, `details` what it is about. */
const manyWritersSaying = (message, feature, details = {}) =>
  new DataError(message, { code: 'ALX_ERR_MANY_WRITERS', details: { feature, ...details } });

/** What several writers cannot do (`writers: 'many'`): ALX_ERR_MANY_WRITERS naming it. */
const manyWriters = (what, feature, details = {}) =>
  manyWritersSaying(`${what} is one writer's: writers: 'many' refuses it`, feature, details);

module.exports = { manyWritersSaying, manyWriters };
