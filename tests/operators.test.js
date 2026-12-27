'use strict';

// The update operators as a pure expansion (src/operators.js): every operator
// against the calls it means over a record, by the kind of each field.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { isOperators, expand } = require('../src/operators.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const kinds = {
  hits: 'counter',
  tags: 'set',
  list: 'list',
  body: 'text',
  arr: 'register',
  n: 'register',
  s: 'register',
};
const kindAt = (field) => kinds[field];
const view = { hits: 3, tags: ['a'], list: [1, 2, 3], body: 'ab', arr: [1, 2], n: 5, s: 'm', nested: { a: 1 } };

describe('update operators', () => {
  it('should answer isOperators() for every key an operator or none, mixed being a TypeError', () => {
    assert.strictEqual(isOperators({ $set: { a: 1 }, $inc: { b: 1 } }), true);
    assert.strictEqual(isOperators({ a: 1, 'b/c': 2 }), false);
    assert.strictEqual(isOperators({}), false);
    assert.throws(() => isOperators({ $set: { a: 1 }, b: 2 }), INVALID_ARGUMENT);
    assert.throws(() => expand({ $nope: {} }, view, kindAt), /unknown operator/);
  });

  it('should apply each operator by the kind of its field, the rest a rewrite of a register', () => {
    assert.deepStrictEqual(expand({ $inc: { hits: 2, fresh: 1 } }, view, kindAt), [
      ['inc', 'hits', 2],
      ['inc', 'fresh', 1],
    ]);
    // A set, an absent field: add()/remove(); a register's array: rewritten whole, as a set would read.
    assert.deepStrictEqual(
      expand({ $addToSet: { tags: 'b', fresh: { $each: [1, 2] }, arr: { $each: [2, 3] } } }, view, kindAt),
      [
        ['add', 'tags', ['b']],
        ['add', 'fresh', [1, 2]],
        ['update', { arr: [1, 2, 3] }],
      ],
    );
    assert.deepStrictEqual(expand({ $pull: { tags: 'a', arr: { $in: [1, 9] } } }, view, kindAt), [
      ['remove', 'tags', ['a']],
      ['update', { arr: [2] }],
    ]);
    assert.deepStrictEqual(expand({ $addToSet: { arr: 1 } }, view, kindAt), [], 'nothing to change');
    // One operator per field: two that name one field are refused, as MongoDB refuses a conflicting update.
    assert.throws(() => expand({ $addToSet: { arr: 1 }, $pull: { arr: 9 } }, view, kindAt), /one operator per field/);
    assert.throws(
      () => expand({ $set: { hits: 1 }, $inc: { hits: 1 } }, view, kindAt),
      /\$set and \$inc both name hits/,
    );
    assert.throws(
      () => expand({ $rename: { tags: 'labels' } }, view, kindAt),
      /\$rename takes a register \(tags holds a set\)/,
    );
    assert.throws(() => expand({ $rename: { arr: 'n' }, $set: { n: 1 } }, view, kindAt), /one operator per field/);
    // Object elements are held equal whatever their key order, as deepEqual holds them.
    assert.deepStrictEqual(
      expand({ $addToSet: { arr: { $each: [{ b: 2, a: 1 }] } } }, { ...view, arr: [{ a: 1, b: 2 }] }, kindAt),
      [],
      'held already',
    );
    assert.deepStrictEqual(expand({ $pull: { arr: { b: 2, a: 1 } } }, { ...view, arr: [{ a: 1, b: 2 }, 3] }, kindAt), [
      ['update', { arr: [3] }],
    ]);
    // A list and a text take push(); a register's array or an absent field is written as an array.
    assert.deepStrictEqual(expand({ $push: { list: 9, body: 'c', arr: { $each: [3, 4] }, fresh: 5 } }, view, kindAt), [
      ['push', 'list', [9]],
      ['push', 'body', 'c'],
      ['update', { arr: [1, 2, 3, 4], fresh: [5] }],
    ]);
    assert.deepStrictEqual(expand({ $pop: { list: 1, arr: -1, fresh: 1 } }, view, kindAt), [
      ['splice', 'list', 2, 1],
      ['update', { arr: [2] }],
    ]);
    assert.throws(() => expand({ $pop: { list: 2 } }, view, kindAt), INVALID_ARGUMENT);
    // $min/$max write only where the comparison holds; a type apart is a TypeError.
    assert.deepStrictEqual(expand({ $min: { s: 'a' }, $max: { n: 7, fresh: 1 } }, view, kindAt), [
      ['update', { s: 'a', n: 7, fresh: 1 }],
    ]);
    assert.deepStrictEqual(expand({ $min: { n: 7 } }, view, kindAt), []);
    assert.deepStrictEqual(expand({ $min: { n: 5 } }, view, kindAt), []);
    assert.deepStrictEqual(expand({ $max: { n: 5 } }, view, kindAt), []);
    assert.throws(() => expand({ $min: { n: 'x' } }, view, kindAt), INVALID_ARGUMENT);
    assert.throws(() => expand({ $max: { nested: 1 } }, view, kindAt), INVALID_ARGUMENT);
    // $rename is an unset and a set; a field that is not there renames nothing; $unset takes names or an object.
    assert.deepStrictEqual(expand({ $rename: { s: 't', nope: 'x' } }, view, kindAt), [
      ['unset', ['s']],
      ['update', { t: 'm' }],
    ]);
    assert.deepStrictEqual(expand({ $unset: { n: '', s: 1 } }, view, kindAt), [['unset', ['n', 's']]]);
    assert.deepStrictEqual(expand({ $unset: 'n' }, view, kindAt), [['unset', ['n']]]);
    assert.deepStrictEqual(expand({ $set: { 'nested/b': 2, z: null } }, null, kindAt), [
      ['update', { 'nested/b': 2, z: null }],
    ]);
    // The arguments are checked as the methods check them.
    assert.throws(() => expand({ $set: 5 }, view, kindAt), INVALID_ARGUMENT);
    assert.throws(() => expand({ $inc: { n: 'x' } }, view, kindAt), INVALID_ARGUMENT);
    assert.throws(() => expand({ $set: JSON.parse('{"__proto__":1}') }, view, kindAt), INVALID_ARGUMENT);
    assert.throws(() => expand({ $addToSet: { tags: { $each: 'x' } } }, view, kindAt), INVALID_ARGUMENT);
    assert.throws(() => expand({ $set: { a: () => 1 } }, view, kindAt), INVALID_ARGUMENT);
  });

  it('should lay $mul over a register’s number, nothing there 0, and refuse another kind or a value that is no number', () => {
    assert.deepStrictEqual(expand({ $mul: { n: 3, fresh: 2 } }, view, kindAt), [['update', { n: 15, fresh: 0 }]]);
    assert.throws(() => expand({ $mul: { hits: 2 } }, view, kindAt), {
      ...INVALID_ARGUMENT,
      message: /holds a counter/,
    });
    assert.throws(() => expand({ $mul: { s: 2 } }, view, kindAt), { ...INVALID_ARGUMENT, message: /holds none/ });
    assert.throws(() => expand({ $mul: { n: Infinity } }, view, kindAt), /finite numbers/);
    assert.throws(() => expand({ $mul: { n: 2 }, $set: { n: 1 } }, view, kindAt), /one operator per field/);
  });

  it('should lay $push’s $each, $position, $slice and $sort as MongoDB does, on a list the first three', () => {
    const rewrite = (value, field = 'arr') => expand({ $push: { [field]: value } }, view, kindAt)[0][1][field];
    assert.deepStrictEqual(rewrite({ $each: [9], $position: 0 }), [9, 1, 2]);
    assert.deepStrictEqual(rewrite({ $each: [9], $position: -1 }), [1, 9, 2]);
    assert.deepStrictEqual(rewrite({ $each: [9], $position: 7 }), [1, 2, 9]);
    assert.deepStrictEqual(rewrite({ $each: [9, 0], $sort: 1, $slice: 3 }), [0, 1, 2]);
    assert.deepStrictEqual(rewrite({ $each: [9, 0], $sort: -1, $slice: -2 }), [1, 0]);
    assert.deepStrictEqual(rewrite({ $each: [], $slice: 0 }), []);
    assert.deepStrictEqual(rewrite({ $each: [{ k: 2 }, { k: 1, s: { t: 3 } }], $sort: { k: 1 } }, 'fresh'), [
      { k: 1, s: { t: 3 } },
      { k: 2 },
    ]);
    assert.deepStrictEqual(rewrite({ $each: [{ s: { t: 2 } }, { s: { t: 1 } }], $sort: { 's/t': -1 } }, 'fresh'), [
      { s: { t: 2 } },
      { s: { t: 1 } },
    ]);
    // A list: a push at its end, a splice at its position, the cuts of a slice after — from the end, then the start.
    assert.deepStrictEqual(expand({ $push: { list: { $each: [4], $slice: 2 } } }, view, kindAt), [
      ['push', 'list', [4]],
      ['splice', 'list', 2, 2],
    ]);
    assert.deepStrictEqual(expand({ $push: { list: { $each: [0], $position: 0, $slice: -2 } } }, view, kindAt), [
      ['splice', 'list', 0, 0, [0]],
      ['splice', 'list', 0, 2],
    ]);
    assert.deepStrictEqual(expand({ $push: { list: { $each: [5], $slice: 9 } } }, view, kindAt), [
      ['push', 'list', [5]],
    ]);
    assert.throws(() => expand({ $push: { list: { $each: [1], $sort: 1 } } }, view, kindAt), /kept in its order/);
    assert.throws(() => expand({ $push: { tags: { $each: [1], $slice: 1 } } }, view, kindAt), /holds a set/);
    assert.deepStrictEqual(expand({ $push: { tags: { $each: ['z'] } } }, view, kindAt), [['push', 'tags', ['z']]]);
    assert.throws(() => expand({ $push: { body: { $each: ['x'] } } }, view, kindAt), /takes a string/);
    assert.throws(() => expand({ $push: { arr: { $slice: 1 } } }, view, kindAt), /\$slice needs \$each/);
    assert.throws(() => expand({ $push: { arr: { $each: [1], $at: 0 } } }, view, kindAt), /takes \$each, \$position/);
    assert.throws(() => expand({ $push: { arr: { $each: [1], $position: 0.5 } } }, view, kindAt), /\$position takes/);
    assert.throws(() => expand({ $push: { arr: { $each: [1], $slice: '1' } } }, view, kindAt), /\$slice takes/);
    assert.throws(() => expand({ $push: { arr: { $each: [1], $sort: 2 } } }, view, kindAt), /\$sort takes/);
    assert.throws(() => expand({ $push: { arr: { $each: [1], $sort: { k: 0 } } } }, view, kindAt), /\$sort takes/);
    assert.throws(() => expand({ $push: { arr: { $each: [1], $sort: {} } } }, view, kindAt), /\$sort takes/);
  });
});
