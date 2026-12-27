'use strict';

// A duck-typed logger writer: a Console, a pino-shaped logger, or `false` to
// go silent. Every level is a function, so callers never guard. No requires:
// shared by both halves as it is.

const NOOP = () => {};

// A level of the application's logger, contained: a logger is an observer, and an observer never fails what it
// watches. One that threw at `maintenance.leader` was an unhandled rejection that left the live things unmade, and at
// `storage.slot.held` it failed the open itself (review №12, O-1).
const contained = (target, level) => {
  const write = target[level];
  return (...args) => {
    try {
      write.apply(target, args);
    } catch {
      // The logger's own failure: nothing of syncom's to say it with.
    }
  };
};

// Without a logger the console hears what matters — `warn` and `error` — and nothing routine: `debug` and `info`
// printed two lines at every open and one at every cleanup sweep. A logger given (the console too) hears every level.
const createLogger = (logger) => {
  if (logger === false || logger === null) return { debug: NOOP, info: NOOP, warn: NOOP, error: NOOP };
  const target = logger ?? globalThis.console;
  const bind = (level) => (typeof target[level] === 'function' ? contained(target, level) : NOOP);
  if (logger === undefined) return { debug: NOOP, info: NOOP, warn: bind('warn'), error: bind('error') };
  return { debug: bind('debug'), info: bind('info'), warn: bind('warn'), error: bind('error') };
};

// A logger whose every record carries `fields` (`{ db }`: which database said it, where several share a process) —
// read at each call, so a field set after the logger was made is in every record from there on. A level that hears
// nothing is left as it is.
const withFields = (logger, fields) => {
  const level = (write) =>
    write === NOOP
      ? NOOP
      : (record, ...rest) =>
          write(typeof record === 'object' && record !== null ? { ...fields, ...record } : record, ...rest);
  return { debug: level(logger.debug), info: level(logger.info), warn: level(logger.warn), error: level(logger.error) };
};

module.exports = { createLogger, withFields };
