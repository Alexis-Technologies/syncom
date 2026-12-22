'use strict';

// A write set as the engine contract shapes it (src/write-set.js): every refusal by the member it names, the shapes
// it takes, and what a medium that does not honour a member refuses of it — a removal at a rev, a claim, the
// catalog's rows. A served engine checks a set this way before a value becomes a filter (src/engines/remote.js).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
require('./utils/quiet-sqlite.js');
const { checkWriteSet, checkHonoured } = require('../src/write-set.js');
const { isRecordSid } = require('../src/shape.js');
const { memoryEngine } = require('../src/memory/memory.js');
const { sqliteEngine } = require('../src/sqlite/sqlite.js');

const check = (batch, capabilities = null) => checkWriteSet(batch, isRecordSid, 'test', capabilities);
const stored = { data: {}, meta: {}, timestamp: 1 };

// `[the set, what its refusal says]`, one a member of the contract.
const REFUSED = [
  [null, /a write set is an object/],
  [{ kv: { put: 'x' } }, /kv.put is a list/],
  [{ kv: { put: ['x'] } }, /a kv put is \[ns, key, value, options\]/],
  [{ kv: { put: [['', 'a', 1]] } }, /the value is a text/],
  [{ kv: { put: [['', 'a', 'v', null]] } }, /kv put options/],
  [{ kv: { remove: 'x' } }, /kv.remove is a list/],
  [{ kv: { remove: ['x'] } }, /a kv removal is \[ns, key\]/],
  [{ records: 'x' }, /records is a list/],
  [{ records: [null] }, /a record row is an object/],
  [{ records: [{ sid: '../x', stored }] }, /is not a record sid/],
  [{ records: [{ sid: 'a' }] }, /stored or text, one of them/],
  [{ records: [{ sid: 'a', stored, text: '{}' }] }, /stored or text, one of them/],
  [{ records: [{ sid: 'a', stored: [] }] }, /stored is an object/],
  [{ records: [{ sid: 'a', text: 1 }] }, /text is a text/],
  [{ records: [{ sid: 'a', stored, _id: 'nope' }] }, /_id is a local id/],
  [{ records: [{ sid: 'a', stored, fresh: false }] }, /fresh is true/],
  [{ records: [{ sid: 'a', stored, fresh: true, _id: 7 }] }, /fresh is true, of a row that names no _id/],
  [{ records: [{ sid: 'a', stored, rev: -1 }] }, /rev is a count/],
  [{ records: [{ sid: 'a', stored, pieces: null }] }, /pieces/],
  [{ records: [{ sid: 'a', stored, pieces: { put: 'x' } }] }, /pieces.put is a list/],
  [{ records: [{ sid: 'a', stored, pieces: { put: [['../p', 't']] } }] }, /a piece is \[name, text\]/],
  [{ records: [{ sid: 'a', stored, pieces: { remove: 'x' } }] }, /pieces.remove is a list/],
  [{ records: [{ sid: 'a', stored, pieces: { remove: ['../p'] } }] }, /a piece's name/],
  [{ remove: 'a' }, /remove is a list/],
  [{ remove: ['../x'] }, /is not a record sid, nor \[sid, rev\]/],
  [{ remove: [['a', -1]] }, /is not a record sid, nor \[sid, rev\]/],
  [{ copies: { put: 'x' } }, /copies.put is a list/],
  [{ copies: { put: [['v1', 'a']] } }, /a copy is \[tag, sid, text\]/],
  [{ copies: { remove: 'x' } }, /copies.remove is a list/],
  [{ copies: { remove: [['v1']] } }, /a copy is \[tag, sid\]/],
  [{ uniques: [] }, /uniques is an object/],
  [{ uniques: { put: 'x' } }, /uniques.put is a list/],
  [{ uniques: { drop: [['', 'k']] } }, /uniques.drop: a row is \[entity, key\]/],
  [{ uniques: { remove: [['T', 'k', 1]] } }, /uniques.remove: a row is/],
  [{ uniques: { remove: [['T', 'k', 'v', '../x']] } }, /uniques.remove: a row is/],
  [{ uniques: { put: [['T', 'k', 'v']] } }, /uniques.put: a row is/],
  [{ uniques: { claim: [['T', 'k', 'v', 7]] } }, /uniques.claim: a row is/],
  [{ catalog: [] }, /catalog is an object/],
  [{ catalog: { put: 'x' } }, /catalog.put is a list/],
  [{ catalog: { put: [['a', []]] } }, /catalog.put: a row is \[sid, row\] or \[sid, row, rev\]/],
  [{ catalog: { put: [['a', {}, -1]] } }, /catalog.put: rev is a count/],
  [{ catalog: { remove: 'x' } }, /catalog.remove is a list/],
  [{ catalog: { remove: ['../x'] } }, /catalog.remove: .* is not a record sid/],
];

describe('the write set the engine contract shapes', () => {
  it('should refuse every member of the wrong shape, naming it, as an ArgumentError', () => {
    for (const [batch, message] of REFUSED) {
      assert.throws(() => check(batch), { name: 'ArgumentError', message }, JSON.stringify(batch));
    }
  });

  it('should take every shape the contract names: a removal at a rev, a holder judged, a row laid at a rev', () => {
    const batch = {
      kv: { put: [['', 'a', 'v', { atomic: true }]], remove: [['', 'b']] },
      records: [
        { sid: 'a', stored, rev: 0, fresh: true, pieces: { put: [['p0', 't']], remove: ['p1'] } },
        { sid: 'b', text: '{}', _id: 7, rev: 3 },
      ],
      remove: ['c', ['d', 2]],
      copies: { put: [['v1', 'a', '{}']], remove: [['v1', 'b']] },
      uniques: {
        drop: [['T', 'k']],
        remove: [
          ['T', 'k', 'v'],
          ['T', 'k', 'w', 'a'],
        ],
        put: [['T', 'k', 'x', 'a']],
        claim: [['T', 'k', 'y', 'b']],
      },
      catalog: {
        put: [
          ['a', {}],
          ['b', {}, 3],
        ],
        remove: ['c'],
      },
    };
    assert.strictEqual(check(batch), batch);
    // A medium of several writers that keeps the rows takes it whole.
    assert.strictEqual(check(batch, { concurrent: true, catalogRows: true }), batch);
  });

  it('should refuse what a medium does not honour, never take it as something else: a removal at a rev, a claim, rows', async () => {
    const one = { concurrent: false, catalogRows: false };
    assert.throws(() => check({ remove: [['a', 1]] }, one), { message: /a removal at a rev is several writers'/ });
    assert.throws(() => check({ uniques: { claim: [['T', 'k', 'v', 'a']] } }, one), { message: /uniques.claim/ });
    assert.throws(() => check({ catalog: { remove: ['a'] } }, one), { message: /keeps no rows of it/ });
    assert.doesNotThrow(() => checkHonoured({ remove: ['a'] }, one, 'test'));
    // The memory engine is one writer's: a removal at a rev deleted nothing there, and was taken as done.
    const memory = await memoryEngine().open('one');
    await memory.write({ records: [{ sid: 'a', stored }] });
    await assert.rejects(memory.write({ remove: [['a', 1]] }), { name: 'ArgumentError', message: /memoryEngine/ });
    assert.notStrictEqual(await memory.records.get('a'), null, 'nothing taken');
    await memory.close();
    // SQLite writes several writers' sets: a removal at a rev lands, the row with it.
    const engine = sqliteEngine({ file: ':memory:' });
    const db = await engine.open('many', { slot: 'a' });
    await db.write({ records: [{ sid: 'r', stored }], catalog: { put: [['r', { type: null }]] } });
    const { rev } = await db.records.get('r');
    await db.write({ remove: [['r', rev]], catalog: { remove: ['r'] } });
    assert.strictEqual(await db.records.get('r'), null);
    await engine.close();
  });
});
