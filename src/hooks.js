'use strict';

const { SyncomError, ArgumentError } = require('./errors.js');
// Hooks and the contained event path. No requires beyond ./errors.js: this
// file is reached from the browser bundle, and scripts/size.js fails on any
// import that is not a relative file.
//
// A hook is one function per name, configured up front (`createDatabase({ hooks })`)
// and awaited INSIDE the operation it belongs to: it can alter the operation
// or abort it by throwing. An event is what `on()` subscribes to from the
// outside: many listeners, none of which can affect the operation — a
// listener that throws is logged and forgotten.

// `hook` names the hook, `cause` is what it threw.
const normalizeHooks = (hooks, allowed, label) => {
  const result = {};
  for (const name of allowed) result[name] = null;
  if (hooks === undefined || hooks === null) return result;
  if (typeof hooks !== 'object' || Array.isArray(hooks)) throw new ArgumentError(`${label}: hooks must be an object`);
  const known = new Set(allowed);
  for (const key of Object.keys(hooks)) {
    if (!known.has(key)) throw new ArgumentError(`${label}: unknown hook '${key}'`);
    const fn = hooks[key];
    if (fn === undefined || fn === null) continue;
    if (typeof fn !== 'function') throw new ArgumentError(`${label}: hooks.${key} must be a function`);
    result[key] = fn;
  }
  return result;
};

const runHook = async (hooks, name, ...args) => {
  const fn = hooks[name];
  if (!fn) return undefined;
  try {
    return await fn(...args);
  } catch (error) {
    throw new HookError(`The ${name} hook failed: ${String(error?.message ?? error)}`, { hook: name, cause: error });
  }
};

const notify = (emitter, logger, event, ...args) => {
  if (emitter.listenerCount(event) === 0) return;
  emitter.dispatch(event, args, (error) => {
    logger.warn({ event: 'listener.error', name: event, err: error });
  });
};

class HookError extends SyncomError {
  constructor(message, options = {}) {
    const { hook = null } = options;
    super(message, options);
    this.name = 'HookError';
    this.code = 'ALX_ERR_HOOK_FAILED';
    this.hook = hook;
  }
}

// Unknown names throw: a hook with a typo that silently never runs is a
// validation that silently never runs. One function per name — a return
// value (a replacement, a verdict) could not be chained across a list.
// Returns what the hook returns; a throw becomes a HookError naming the hook,
// with the original as `cause`. An absent hook is a no-op.
// The one way an event leaves the engine. Listeners run at once, in order
// (Emitter#dispatch), and are never awaited, so a slow listener does not hold
// the mutation queue and one that writes back to the storage queues behind
// the write it heard about instead of deadlocking it. A throw or a rejection
// is contained: logged as a warning, once per listener that failed (it is the
// application's bug, and the application should see it), never surfaced to
// the caller. The count check is what keeps an unhandled `error` from
// throwing; no promise is made for a listener that returns none.
module.exports = { normalizeHooks, runHook, notify, HookError };
