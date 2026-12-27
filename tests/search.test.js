'use strict';

// The trigram index on its own: normalization, the trigrams, what ranks
// above what, and the factory.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createSearch, normalize, trigrams } = require('../src/search/search.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const sids = (hits) => hits.map((hit) => hit.sid);

describe('search: normalize and trigrams', () => {
  it('should normalize: marks off, lower case, letters and digits only, one space between words', () => {
    assert.strictEqual(normalize('  Crème Brûlée — über-QUICK, fox!  '), 'creme brulee uber quick fox');
    assert.strictEqual(normalize('北京 东京'), '北京 东京');
    assert.strictEqual(normalize('a\tb\n\nc'), 'a b c');
    assert.strictEqual(normalize(42), '42');
    assert.strictEqual(normalize(''), '');
    assert.strictEqual(normalize(null), '');
    assert.strictEqual(normalize(undefined), '');
    assert.strictEqual(normalize('---'), '');
  });

  it('should cut trigrams per word, padded, three wide', () => {
    assert.deepStrictEqual(trigrams('quick fox'), [' qu', 'qui', 'uic', 'ick', 'ck ', ' fo', 'fox', 'ox ']);
    assert.deepStrictEqual(trigrams('qiuck'), [' qi', 'qiu', 'iuc', 'uck', 'ck ']);
    assert.deepStrictEqual(trigrams('a'), [' a ']);
    assert.deepStrictEqual(trigrams('ab'), [' ab', 'ab ']);
    assert.deepStrictEqual(trigrams(''), []);
    assert.deepStrictEqual(trigrams(' . '), []);
    assert.deepStrictEqual(trigrams('Crème'), trigrams('creme'));
  });
});

describe('search: the index', () => {
  it('should put, replace, remove and count by size; a fresh array every query', () => {
    const index = createSearch()('Post');
    assert.strictEqual(index.size, 0);
    index.put('a', 'quick fox');
    index.put('b', 'lazy dog');
    assert.strictEqual(index.size, 2);
    assert.deepStrictEqual(sids(index.query('quick')), ['a']);
    index.put('a', 'slow turtle');
    assert.deepStrictEqual(sids(index.query('quick')), [], 'a put replaces: the old trigrams are gone');
    assert.deepStrictEqual(sids(index.query('turtle')), ['a']);
    index.remove('nope');
    index.remove('a');
    assert.strictEqual(index.size, 1);
    assert.deepStrictEqual(sids(index.query('turtle')), []);
    index.put('c', '   ');
    assert.strictEqual(index.size, 1, 'nothing to index is not indexed');
    const first = index.query('dog');
    first.length = 0;
    assert.strictEqual(index.query('dog').length, 1);
    assert.deepStrictEqual(index.query(''), []);
    assert.deepStrictEqual(index.query('...'), []);
    assert.deepStrictEqual(index.query('zzz'), []);
  });

  it('should rank exact over substring, rare over common, short over long, typos tolerated', () => {
    const index = createSearch()('Post');
    index.put('exact', 'fox');
    index.put('longer', 'foxglove');
    assert.deepStrictEqual(sids(index.query('fox')), ['exact', 'longer']);
    const rare = createSearch()('Post');
    for (let i = 0; i < 5; i++) rare.put(`common${i}`, 'alpha beta');
    rare.put('rare', 'alpha zeta');
    assert.strictEqual(sids(rare.query('zeta'))[0], 'rare');
    assert.strictEqual(sids(rare.query('alpha beta zeta'))[0], 'rare', 'the rare word weighs more');
    const length = createSearch()('Post');
    length.put('short', 'quick fox');
    length.put('long', 'quick fox jumps over the lazy dog again and again');
    assert.deepStrictEqual(sids(length.query('quick fox')), ['short', 'long']);
    const typo = createSearch()('Post');
    typo.put('a', 'quick fox');
    assert.deepStrictEqual(sids(typo.query('quikc')), ['a'], 'a typo at the end keeps 2 of 5 trigrams');
    assert.deepStrictEqual(sids(typo.query('quack')), ['a'], 'a substitution keeps 2 of 5');
    assert.deepStrictEqual(sids(typo.query('qiuck')), [], 'a transposition in the middle keeps 1 of 5: below 0.3');
    const strict = createSearch({ minOverlap: 1 })('Post');
    strict.put('a', 'quick fox');
    assert.deepStrictEqual(sids(strict.query('quikc')), []);
    assert.deepStrictEqual(sids(strict.query('quick')), ['a']);
    const loose = createSearch({ minOverlap: 0 })('Post');
    loose.put('a', 'quick fox');
    assert.deepStrictEqual(sids(loose.query('brick')), ['a'], 'one shared trigram is enough at 0');
    // Ties break by sid; a one-record store finds its record (idf never zero).
    const ties = createSearch()('Post');
    ties.put('b', 'same words');
    ties.put('a', 'same words');
    assert.deepStrictEqual(sids(ties.query('same')), ['a', 'b']);
    const one = createSearch()('Post');
    one.put('only', 'hello world');
    assert.deepStrictEqual(sids(one.query('hello')), ['only']);
    assert.ok(one.query('hello')[0].score > 0);
  });

  it('should give a fresh index per createSearch call, the option checked', () => {
    const factory = createSearch();
    const posts = factory('Post');
    const tags = factory('Tag');
    posts.put('p', 'alpha');
    assert.deepStrictEqual(tags.query('alpha'), [], 'independent indexes');
    assert.throws(() => createSearch({ minOverlap: 'high' }), {
      name: 'ArgumentError',
      message: 'createSearch({ minOverlap }): minOverlap must be a number between 0 and 1',
    });
    assert.throws(() => createSearch({ minOverlap: 2 }), INVALID_ARGUMENT);
    assert.throws(() => createSearch({ minOverlap: -0.1 }), INVALID_ARGUMENT);
    assert.throws(() => createSearch({ minOverlap: NaN }), INVALID_ARGUMENT);
  });
});

describe('search: the distances a vector field is searched by', () => {
  it('should measure cosine, euclidean, manhattan, dot: smaller is nearer; a zero vector is as far as cosine goes', () => {
    const { cosine, euclidean, manhattan, dot, isVector } = require('../src/search/search.js');
    assert.strictEqual(cosine([1, 0], [1, 0]), 0);
    assert.strictEqual(cosine([1, 0], [0, 1]), 1);
    assert.strictEqual(cosine([1, 0], [-1, 0]), 2);
    assert.strictEqual(cosine([0, 0], [1, 0]), 1);
    assert.strictEqual(euclidean([0, 0], [3, 4]), 5);
    assert.strictEqual(manhattan([0, 0], [3, -4]), 7);
    assert.strictEqual(dot([1, 2], [3, 4]), -11);
    assert.ok(dot([1, 2], [3, 4]) < dot([1, 2], [1, 1]), 'a larger product is nearer');
    assert.strictEqual(isVector([1, 2.5]), true);
    assert.strictEqual(isVector([]), false);
    assert.strictEqual(isVector([1, 'x']), false);
    assert.strictEqual(isVector([1, NaN]), false);
    assert.strictEqual(isVector('1'), false);
  });
});
