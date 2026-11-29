'use strict';

// Shared by tests/utils.test.js and tests/utils.browser.test.js — the Emitter
// is byte-identical in both halves, so the contract is asserted once.
const { it } = require('node:test');

const runEmitterTests = (assert, Emitter) => {
  it('should not sweep a once listener added during an emit: it fires on the next emit', async () => {
    const emitter = new Emitter();
    const calls = [];
    emitter.once('tick', () => {
      calls.push('first');
      emitter.once('tick', () => calls.push('second'));
    });
    await emitter.emit('tick');
    assert.deepStrictEqual(calls, ['first']);
    await emitter.emit('tick');
    assert.deepStrictEqual(calls, ['first', 'second']);
    assert.strictEqual(emitter.listenerCount('tick'), 0);
    // The contained emit the same way.
    const other = new Emitter();
    const seen = [];
    other.once('tock', () => {
      seen.push(1);
      other.once('tock', () => seen.push(2));
    });
    other.dispatch('tock', [], () => {});
    other.dispatch('tock', [], () => {});
    assert.deepStrictEqual(seen, [1, 2]);
  });

  it('should forward every argument of emit to every listener', async () => {
    const emitter = new Emitter();
    const seen = [];
    emitter.on('update', (data, delta) => void seen.push([data, delta]));
    emitter.on('update', (data, delta) => void seen.push([delta, data]));
    await emitter.emit('update', { a: 1 }, { b: 2 });
    assert.deepStrictEqual(seen, [
      [{ a: 1 }, { b: 2 }],
      [{ b: 2 }, { a: 1 }],
    ]);
  });

  it('should await async listeners in emit', async () => {
    const emitter = new Emitter();
    let done = false;
    emitter.on('x', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      done = true;
    });
    await emitter.emit('x');
    assert.strictEqual(done, true);
  });

  it('should resolve emit on an unknown event', async () => {
    const emitter = new Emitter();
    assert.strictEqual(await emitter.emit('nobody'), undefined);
  });

  it('should throw on emit of an unhandled error: the error itself, anything else wrapped', () => {
    const emitter = new Emitter();
    const boom = new Error('boom');
    assert.throws(
      () => emitter.emit('error', boom),
      (error) => error === boom,
    );
    assert.throws(() => emitter.emit('error', 'text'), { name: 'ArgumentError', cause: 'text' });
    // An error listener taken off leaves no event: unheard again.
    const listener = () => {};
    emitter.on('error', listener);
    emitter.off('error', listener);
    assert.deepStrictEqual(emitter.eventNames(), []);
    assert.throws(
      () => emitter.emit('error', boom),
      (error) => error === boom,
    );
  });

  it('should fire once a single time and sweep it', async () => {
    const emitter = new Emitter();
    let calls = 0;
    emitter.once('tick', () => void calls++);
    await emitter.emit('tick');
    await emitter.emit('tick');
    assert.strictEqual(calls, 1);
    assert.deepStrictEqual(emitter.eventNames(), []);
  });

  it('should keep the persistent listener of on alongside once', async () => {
    const emitter = new Emitter();
    const calls = [];
    emitter.on('tick', () => void calls.push('on'));
    emitter.once('tick', () => void calls.push('once'));
    await emitter.emit('tick');
    await emitter.emit('tick');
    assert.deepStrictEqual(calls, ['on', 'once', 'on']);
    assert.strictEqual(emitter.listenerCount('tick'), 1);
  });

  it('should remove with off one listener, or the whole event', async () => {
    const emitter = new Emitter();
    const listener = () => {};
    emitter.on('a', listener);
    emitter.off('a', listener);
    assert.strictEqual(emitter.listenerCount('a'), 0);
    emitter.off('a', () => {});
    emitter.on('b', listener);
    emitter.off('b');
    assert.deepStrictEqual(emitter.listeners('b'), []);
    emitter.off('missing');
  });

  it('should leave syncom’s own listeners to a bare off() and clear(), counting them against no cap', async () => {
    const { LISTEN } = require('../../src/emitter.js');
    const emitter = new Emitter({ maxListeners: 1 });
    const heard = [];
    emitter[LISTEN]('change', () => void heard.push('core'));
    emitter[LISTEN]('change', () => void heard.push('core 2'));
    emitter.on('change', () => void heard.push('app'));
    emitter.off('change');
    emitter.on('change', () => void heard.push('app again'));
    emitter.clear();
    await emitter.emit('change');
    assert.deepStrictEqual(heard, ['core', 'core 2']);
    assert.strictEqual(emitter.listenerCount('change'), 2);
  });

  it('should take toPromise’s listener off when its signal aborts, rejecting with the reason', async () => {
    const emitter = new Emitter();
    const controller = new AbortController();
    const waiting = emitter.toPromise('ready', { signal: controller.signal });
    assert.strictEqual(emitter.listenerCount('ready'), 1);
    controller.abort(new Error('gave up'));
    await assert.rejects(waiting, /gave up/);
    assert.strictEqual(emitter.listenerCount('ready'), 0);
    await assert.rejects(emitter.toPromise('ready', { signal: controller.signal }), /gave up/);
    const later = emitter.toPromise('ready', { signal: new AbortController().signal });
    await emitter.emit('ready', 7);
    assert.strictEqual(await later, 7);
  });

  it('should drop with clear one event or all of them', () => {
    const emitter = new Emitter();
    emitter.on('a', () => {});
    emitter.on('b', () => {});
    emitter.clear('a');
    assert.deepStrictEqual(emitter.eventNames(), ['b']);
    emitter.clear();
    assert.deepStrictEqual(emitter.eventNames(), []);
  });

  it('should reject duplicate listeners', () => {
    const emitter = new Emitter();
    const listener = () => {};
    emitter.on('a', listener);
    assert.throws(() => emitter.on('a', listener), { name: 'ArgumentError', message: /Duplicate listeners/ });
    assert.throws(() => emitter.on('a', 'no function'), { name: 'ArgumentError' });
  });

  it('should enforce maxListeners', () => {
    const emitter = new Emitter({ maxListeners: 2 });
    emitter.on('a', () => {});
    emitter.on('a', () => {});
    const third = () => {};
    assert.throws(() => emitter.on('a', third), { name: 'ArgumentError', message: /MaxListenersExceededWarning/ });
    assert.strictEqual(emitter.listenerCount('a'), 2, 'the refused listener is not kept');
    emitter.off('a', [...emitter.listeners('a')][0]);
    emitter.on('a', third);
    assert.strictEqual(emitter.listenerCount('a'), 2);
  });

  it('should require an event name in listeners and listenerCount', () => {
    const emitter = new Emitter();
    assert.throws(() => emitter.listeners(), { name: 'ArgumentError', message: /takes an event name/ });
    assert.throws(() => emitter.listenerCount(), { name: 'ArgumentError', message: /takes an event name/ });
    assert.strictEqual(emitter.listenerCount('nothing'), 0);
  });

  it('should call every listener at once in dispatch and hand each failure to onError', async () => {
    const emitter = new Emitter();
    const seen = [];
    const failures = [];
    emitter.on('x', (a, b) => void seen.push(['first', a, b]));
    emitter.on('x', () => {
      throw new Error('thrown');
    });
    emitter.on('x', async () => {
      throw new Error('rejected');
    });
    emitter.once('x', (a) => void seen.push(['once', a]));
    emitter.dispatch('x', [1, 2], (error) => void failures.push(error.message));
    // Called before dispatch returns, in order; the rejection lands a tick later.
    assert.deepStrictEqual(seen, [
      ['first', 1, 2],
      ['once', 1],
    ]);
    assert.deepStrictEqual(failures, ['thrown']);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(failures, ['thrown', 'rejected']);
    assert.strictEqual(emitter.listenerCount('x'), 3, 'the once listener left after its call');
    emitter.dispatch('nobody', [], () => assert.fail('no listener, no call'));
  });

  it('should count a listener added or taken off during an emit from the next one', async () => {
    const emitter = new Emitter();
    const seen = [];
    const late = () => void seen.push('late');
    const second = () => void seen.push('second');
    let changed = false;
    emitter.on('x', () => {
      seen.push('first');
      if (changed) return;
      changed = true;
      emitter.off('x', second);
      emitter.on('x', late);
    });
    emitter.on('x', second);
    emitter.dispatch('x', [], assert.fail);
    assert.deepStrictEqual(seen, ['first', 'second']);
    seen.length = 0;
    await emitter.emit('x');
    assert.deepStrictEqual(seen, ['first', 'late']);
  });

  it('should resolve toPromise on the next emit', async () => {
    const emitter = new Emitter();
    const promise = emitter.toPromise('ready');
    await emitter.emit('ready', 42);
    assert.strictEqual(await promise, 42);
  });
};

module.exports = { runEmitterTests };
