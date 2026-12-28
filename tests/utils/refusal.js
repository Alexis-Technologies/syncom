'use strict';

// What a dialer reads of a host's refusal (src/host/rules.js `coded`), as wrpc carries it: the numeric code, and
// `details` — the constant naming the check, and wrpc's word where the caller lacks a right.

/** What `assert.rejects` holds a refusal to: its code, its check, and what `more` adds. */
const refusalOf = (code, check, more = {}) => ({
  code,
  details: code === 403 ? { reason: 'forbidden', check } : { check },
  ...more,
});

/** Whether `error` is that refusal. */
const isRefusal = (error, code, check) => error?.code === code && error.details?.check === check;

module.exports = { refusalOf, isRefusal };
