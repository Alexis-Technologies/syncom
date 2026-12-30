'use strict';

// The adapter against a wrpc-SHAPED client, so `src/wrpc.js` is covered with
// or without @alexify/wrpc installed; the real thing runs in
// tests/wrpc.integration.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createSharedChannel, createWrpcLink, isSyncLink, SYNC_INTROSPECTION } = require('../src/wrpc/wrpc.js');
const { Emitter } = require('../src/utils.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

class FakeWrpcClient extends Emitter {
  calls = [];
  used = null;
  api = {};
  closed = false;
  streams = new Map();

  async call(method, args) {
    this.calls.push([method, args]);
    return { echoed: method };
  }

  use(introspection) {
    this.used = introspection;
    for (const unit in introspection) {
      this.api[unit] = {};
      for (const name in introspection[unit]) {
        const info = introspection[unit][name];
        if (info.kind !== 'subscription') continue;
        this.api[unit][name] = {
          kind: 'subscription',
          subscribe: (args, options) => {
            const record = { args, lastEventId: options.lastEventId, options, closed: false };
            this.last = record;
            return {
              get lastEventId() {
                return record.lastEventId;
              },
              unsubscribe: () => {
                record.closed = true;
              },
            };
          },
        };
      }
    }
    return this;
  }

  // Emulates a `data` packet: the id moves BEFORE the value is delivered.
  deliver(eventId, value) {
    if (eventId !== undefined) this.last.lastEventId = eventId;
    this.last.options.onData(value);
  }

  getStream(id) {
    return this.streams.get(id);
  }

  close() {
    this.closed = true;
  }
}

describe('createWrpcLink', () => {
  it('should refuse anything not shaped like a WrpcClient', () => {
    assert.throws(() => createWrpcLink({}), /expected a WrpcClient/);
    assert.throws(() => createWrpcLink(null), INVALID_ARGUMENT);
    assert.strictEqual(isSyncLink(createWrpcLink(new FakeWrpcClient())), true);
    assert.strictEqual(isSyncLink({ call() {} }), false);
  });

  it('should scaffold the unit with use() and route calls by method name', async () => {
    const client = new FakeWrpcClient();
    const link = createWrpcLink(client);
    assert.deepStrictEqual(client.used, { syncom: SYNC_INTROSPECTION.syncom });
    assert.deepStrictEqual(await link.call('syncom/hello', { node: 'a' }), { echoed: 'syncom/hello' });
    assert.deepStrictEqual(client.calls, [['syncom/hello', { node: 'a' }]]);
    assert.strictEqual(link.client, client);
  });

  it('should honour a renamed unit on calls and subscriptions', async () => {
    const client = new FakeWrpcClient();
    const link = createWrpcLink(client, { unit: 'replication' });
    await link.call('syncom/push', { ops: [] });
    assert.deepStrictEqual(client.calls[0][0], 'replication/push');
    assert.ok(client.api.replication.changes);
    link.subscribe('syncom/changes', { scopes: ['*'] }, {});
    assert.deepStrictEqual(client.last.args, { scopes: ['*'] });
  });

  it('should pass lastEventId in on subscribe and label every value with the current one', () => {
    const client = new FakeWrpcClient();
    const link = createWrpcLink(client);
    const received = [];
    const ended = [];
    const handle = link.subscribe(
      'syncom/changes',
      { scopes: ['*'] },
      {
        lastEventId: 'ep.5',
        onData: (value, eventId) => received.push([value, eventId]),
        onEnd: () => ended.push('end'),
      },
    );
    assert.strictEqual(client.last.lastEventId, 'ep.5');
    client.deliver('ep.6', { ops: [] });
    client.deliver(undefined, { bootstrap: true });
    assert.deepStrictEqual(received, [
      [{ ops: [] }, 'ep.6'],
      [{ bootstrap: true }, 'ep.6'],
    ]);
    assert.strictEqual(handle.lastEventId, 'ep.6');
    client.last.options.onEnd();
    assert.deepStrictEqual(ended, ['end']);
    handle.unsubscribe();
    assert.strictEqual(client.last.closed, true);
    assert.throws(() => link.subscribe('syncom/push', {}, {}), /not a subscription/);
  });

  it('should let streams, events and close reach the client', async () => {
    const client = new FakeWrpcClient();
    client.streams.set(
      's1',
      (async function* () {
        yield new Uint8Array([1]);
      })(),
    );
    const link = createWrpcLink(client);
    const chunks = [];
    for await (const chunk of link.stream('s1')) chunks.push(chunk);
    assert.strictEqual(chunks.length, 1);

    const seen = [];
    const listener = () => seen.push('reconnect');
    link.on('reconnect', listener);
    await client.emit('reconnect');
    link.off('reconnect', listener);
    await client.emit('reconnect');
    assert.deepStrictEqual(seen, ['reconnect']);
    link.close();
    assert.strictEqual(client.closed, true);
  });
});

describe('A unit of another name', () => {
  const unitOf = (unit) => {
    const client = new FakeWrpcClient();
    client.use = (introspection) => {
      client.api[unit] = new Emitter();
      return introspection;
    };
    return { client, link: createWrpcLink(client, { unit }) };
  };

  it('should tell the engine a host’s events under the one name it knows, and let go of a listener as it took it', async () => {
    for (const unit of ['archive', 'syncom']) {
      const { client, link } = unitOf(unit);
      const heard = [];
      const listeners = new Map();
      for (const event of ['syncom/presence', 'syncom/revoke', 'syncom/greet', 'rooms-left', 'close']) {
        listeners.set(event, (value) => heard.push([event, value]));
        link.on(event, listeners.get(event));
      }
      const say = async () => {
        await client.api[unit].emit('presence', 1);
        await client.api[unit].emit('revoke', 2);
        await client.api[unit].emit('greet', 3);
        await client.emit('close', 4);
        await client.emit('rooms-left', { rooms: [`${unit}:design`, 'other:ops', 7], code: 401 });
        // Another unit's word on the same client is not this link's.
        await client.emit('syncom/revoke', 5);
      };
      await say();
      const left = heard.pop();
      assert.deepStrictEqual(
        heard,
        [
          ['syncom/presence', 1],
          ['syncom/revoke', 2],
          ['syncom/greet', 3],
          ['close', 4],
        ],
        unit,
      );
      assert.strictEqual(left[0], 'rooms-left');
      assert.strictEqual(left[1].code, 401);
      assert.ok(left[1].rooms.includes('syncom:design'), 'the room under the name the engine knows');
      if (unit !== 'syncom') assert.deepStrictEqual(left[1].rooms, ['syncom:design']);
      heard.length = 0;
      for (const [event, listener] of listeners) link.off(event, listener);
      await say();
      assert.deepStrictEqual(heard, [], unit);
    }
    // Nothing readable in it is no room.
    const { client, link } = unitOf('archive');
    const rooms = [];
    link.on('rooms-left', (left) => rooms.push(left.rooms));
    await client.emit('rooms-left', undefined);
    await client.emit('rooms-left', { rooms: 'archive:design' });
    assert.deepStrictEqual(rooms, [[], []]);
    link.off('rooms-left', () => {});
  });
});

describe('keepOpen: a client the application owns', () => {
  it('should leave the client open as the link or the channel closes, and close it without the option', () => {
    for (const make of [createWrpcLink, createSharedChannel]) {
      const kept = new FakeWrpcClient();
      make(kept, { keepOpen: true }).close();
      assert.strictEqual(kept.closed, false, make.name);
      for (const options of [undefined, {}, { keepOpen: false }]) {
        const client = new FakeWrpcClient();
        make(client, options).close();
        assert.strictEqual(client.closed, true, make.name);
      }
      assert.throws(() => make(new FakeWrpcClient(), { keepOpen: 1 }), /keepOpen must be a boolean/);
    }
    // What the engine reads: whether a goodbye is to be said in place of the end of the connection.
    assert.strictEqual(createWrpcLink(new FakeWrpcClient(), { keepOpen: true }).keepOpen, true);
    assert.strictEqual(createWrpcLink(new FakeWrpcClient()).keepOpen, false);
  });
});
