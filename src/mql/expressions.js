'use strict';

// Aggregation expressions and projections of MongoDB's over JSON documents (@alexify/syncom/mql), in memory: what a
// `$project`, an `$addFields`, a `$group`'s key and accumulators and a `find()` projection read. An expression is a
// field path (`'$a.b'`, through the elements of an array as MongoDB's walk goes), `$$ROOT`/`$$CURRENT`/`$$REMOVE`, a
// literal, an array or an object of expressions, or one operator: `$literal`, `$add`, `$subtract`, `$multiply`,
// `$divide`, `$mod`, `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$cmp`, `$and`, `$or`, `$not`, `$cond`, `$ifNull`,
// `$concat`, `$toLower`, `$toUpper`, `$size`, `$arrayElemAt`, `$in` — anything else an ArgumentError naming it, as
// is an operator over a value of the wrong type. Values compare in the order a query sorts by (src/sorted.js
// `compare`: nothing, booleans, numbers, strings, then the rest) and are equal as JSON is (src/shape.js
// `deepEqual`). A value a stage makes holds `bound.text` letters at most (`boundOf`, `measured`: MongoDB's 16 MiB a
// document, `mql.limits.text` lowers it) — a text's, every key's of an array or an object and one each other value,
// measured once an object — and a text is held to it as it is made (`$concat`, `$toLower`, `$toUpper`): 23 stages of
// `$concat` made 80 million letters of ten, and a stage that named the field the one before it made grew it twice a
// stage while it held one copy. Requires base.js, shape.js, sorted.js and errors.js only.

const { refuse, isDate, isPlainObject, isName, isDotted, isOwnKey, valueOf } = require('./base.js');
const { canonical, deepEqual, nestsWithin } = require('../shape.js');
const { compare } = require('../sorted.js');
const { SyncomError } = require('../errors.js');

const OPERATORS = new Set([
  '$literal',
  '$add',
  '$subtract',
  '$multiply',
  '$divide',
  '$mod',
  '$eq',
  '$ne',
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$cmp',
  '$and',
  '$or',
  '$not',
  '$cond',
  '$ifNull',
  '$concat',
  '$toLower',
  '$toUpper',
  '$size',
  '$arrayElemAt',
  '$in',
]);
// What `$$REMOVE` evaluates to: a field a projection leaves out.
const REMOVE = Symbol('mql.remove');
// How deep an expression may nest: `evaluate` walks one by recursion, and an expression nested by the thousand
// ended it as a RangeError with no code.
const MAX_EXPRESSION_DEPTH = 64;
/** How many letters a value an expression makes holds at most: MongoDB's 16 MiB a document. */
const MAX_TEXT = 16 * 1024 * 1024;

const isNothing = (value) => value === undefined || value === null;

/**
 * What a stage may make (`stage` names it in a refusal): values of `text` letters at most, the sizes of the objects
 * measured kept in `sizes` — one map a pipeline, so a value one stage made is never walked again by the next.
 */
const boundOf = (stage, text = MAX_TEXT, sizes = new WeakMap()) => ({ stage, text, sizes });

const tooLarge = (bound) =>
  new SyncomError(`${bound.stage} makes a value of more than ${bound.text} letters (mql.limits.text)`, {
    code: 'ALX_ERR_STAGE_LIMIT',
    stage: bound.stage,
    max: bound.text,
    limit: 'text',
  });

// How many letters a value holds: a text's own, every key's and one each other value — an object's kept in
// `bound.sizes`, so only what no stage measured yet is walked. Past `bound.text`, refused.
const sizeOf = (value, bound) => {
  if (typeof value === 'string') return value.length;
  if (typeof value !== 'object' || value === null) return 1;
  const known = bound.sizes.get(value);
  if (known !== undefined) return known;
  let size = 1;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length && size <= bound.text; i++) size += sizeOf(value[i], bound);
  } else {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length && size <= bound.text; i++) size += keys[i].length + sizeOf(value[keys[i]], bound);
  }
  if (size > bound.text) throw tooLarge(bound);
  bound.sizes.set(value, size);
  return size;
};

/** `value`, a value a stage lays, held to the letters `bound` allows: ALX_ERR_STAGE_LIMIT past them. */
const measured = (value, bound) => {
  if (sizeOf(value, bound) > bound.text) throw tooLarge(bound);
  return value;
};

// The value at a dotted path of a document, MongoDB's walk: through an object by its key, through an array by each
// element (the values found, an array of them) — undefined where nothing is there.
const pathValue = (value, parts, at = 0) => {
  if (at === parts.length) return value;
  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length; i++) {
      if (!isPlainObject(value[i]) && !Array.isArray(value[i])) continue;
      const found = pathValue(value[i], parts, at);
      if (found !== undefined) out.push(found);
    }
    return out;
  }
  if (!isPlainObject(value) || !Object.hasOwn(value, parts[at])) return undefined;
  return pathValue(value[parts[at]], parts, at + 1);
};

/** The value of `path` (dotted) in `doc`, walking arrays as MongoDB's field paths do. */
const fieldValue = (doc, path) => pathValue(doc, path.split('.'));

// A value's key among others: equal values (JSON's equality, object keys in any order) share it.
const keyOf = (value) => (value === undefined ? 'undefined' : canonical(value));

// MongoDB's truth: false, null, 0 and nothing are false; everything else, an empty array or text too, is true.
const isTruthy = (value) => value !== false && value !== null && value !== undefined && value !== 0;

// The arguments of an operator, an array of them: a lone argument of a one-argument operator in a list of one.
const argsOf = (op, given, counts) => {
  const args = Array.isArray(given) ? given : [given];
  if (counts !== undefined && !counts.includes(args.length)) {
    throw refuse(`${op} takes ${counts.join(' or ')} argument${counts.length === 1 && counts[0] === 1 ? '' : 's'}`);
  }
  return args;
};

const numbersOf = (op, values) => {
  for (let i = 0; i < values.length; i++) {
    if (isNothing(values[i])) return null;
    if (typeof values[i] !== 'number') throw refuse(`${op} takes numbers (${typeOf(values[i])} given)`);
  }
  return values;
};

const typeOf = (value) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
};

const evaluateAll = (args, doc, bound) => {
  const out = [];
  for (let i = 0; i < args.length; i++) out.push(evaluate(args[i], doc, bound));
  return out;
};

const arithmetic = (op, given, doc, bound) => {
  const counts = op === '$add' || op === '$multiply' ? undefined : [2];
  const values = numbersOf(op, evaluateAll(argsOf(op, given, counts), doc, bound));
  if (values === null) return null;
  if (op === '$add') {
    let sum = 0;
    for (let i = 0; i < values.length; i++) sum += values[i];
    return sum;
  }
  if (op === '$multiply') {
    let product = 1;
    for (let i = 0; i < values.length; i++) product *= values[i];
    return product;
  }
  if (op === '$subtract') return values[0] - values[1];
  if (values[1] === 0) throw refuse(`${op} by zero`);
  return op === '$divide' ? values[0] / values[1] : values[0] % values[1];
};

const comparisonOf = (op, given, doc, bound) => {
  const values = evaluateAll(argsOf(op, given, [2]), doc, bound);
  const a = values[0];
  const b = values[1];
  if (op === '$eq') return deepEqual(a, b);
  if (op === '$ne') return !deepEqual(a, b);
  const order = deepEqual(a, b) ? 0 : compare(a, b);
  if (op === '$cmp') return Math.sign(order);
  if (op === '$gt') return order > 0;
  if (op === '$gte') return order >= 0;
  if (op === '$lt') return order < 0;
  return order <= 0;
};

const logical = (op, given, doc, bound) => {
  if (op === '$not') return !isTruthy(evaluate(argsOf(op, given, [1])[0], doc, bound));
  const args = argsOf(op, given);
  for (let i = 0; i < args.length; i++) {
    const truth = isTruthy(evaluate(args[i], doc, bound));
    if (op === '$and' && !truth) return false;
    if (op === '$or' && truth) return true;
  }
  return op === '$and';
};

const condOf = (given, doc, bound) => {
  let branches = given;
  if (isPlainObject(given)) branches = [given.if, given.then, given.else];
  if (!Array.isArray(branches) || branches.length !== 3) {
    throw refuse('$cond takes [if, then, else] or { if, then, else }');
  }
  const branch = isTruthy(evaluate(branches[0], doc, bound)) ? branches[1] : branches[2];
  return evaluate(branch, doc, bound);
};

const ifNullOf = (given, doc, bound) => {
  const args = argsOf('$ifNull', given);
  if (args.length < 2) throw refuse('$ifNull takes two arguments or more');
  for (let i = 0; i < args.length - 1; i++) {
    const value = evaluate(args[i], doc, bound);
    if (!isNothing(value)) return value;
  }
  return evaluate(args[args.length - 1], doc, bound);
};

// A text an expression makes is held to the bound as it is made: one past it is never put together.
const textOf = (op, given, doc, bound) => {
  if (op === '$concat') {
    const values = evaluateAll(argsOf(op, given), doc, bound);
    let out = '';
    for (let i = 0; i < values.length; i++) {
      if (isNothing(values[i])) return null;
      if (typeof values[i] !== 'string') throw refuse(`$concat takes strings (${typeOf(values[i])} given)`);
      if (out.length + values[i].length > bound.text) throw tooLarge(bound);
      out += values[i];
    }
    return out;
  }
  const value = evaluate(argsOf(op, given, [1])[0], doc, bound);
  if (isNothing(value)) return '';
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw refuse(`${op} takes a string (${typeOf(value)} given)`);
  }
  const text = String(value);
  if (text.length > bound.text) throw tooLarge(bound);
  return op === '$toLower' ? text.toLowerCase() : text.toUpperCase();
};

const arrayOf = (op, given, doc, bound) => {
  if (op === '$size') {
    const value = evaluate(argsOf(op, given, [1])[0], doc, bound);
    if (!Array.isArray(value)) throw refuse(`$size takes an array (${typeOf(value)} given)`);
    return value.length;
  }
  const values = evaluateAll(argsOf(op, given, [2]), doc, bound);
  if (op === '$in') {
    if (!Array.isArray(values[1])) {
      throw refuse(`$in takes an array as its second argument (${typeOf(values[1])} given)`);
    }
    for (let i = 0; i < values[1].length; i++) if (deepEqual(values[1][i], values[0])) return true;
    return false;
  }
  if (isNothing(values[0]) || isNothing(values[1])) return null;
  if (!Array.isArray(values[0])) throw refuse(`$arrayElemAt takes an array (${typeOf(values[0])} given)`);
  if (!Number.isInteger(values[1])) throw refuse('$arrayElemAt takes an integer index');
  const at = values[1] < 0 ? values[0].length + values[1] : values[1];
  return at >= 0 && at < values[0].length ? values[0][at] : undefined;
};

const operate = (op, given, doc, bound) => {
  if (op === '$literal') return given;
  if (op === '$add' || op === '$subtract' || op === '$multiply' || op === '$divide' || op === '$mod') {
    return arithmetic(op, given, doc, bound);
  }
  if (op === '$and' || op === '$or' || op === '$not') return logical(op, given, doc, bound);
  if (op === '$cond') return condOf(given, doc, bound);
  if (op === '$ifNull') return ifNullOf(given, doc, bound);
  if (op === '$concat' || op === '$toLower' || op === '$toUpper') return textOf(op, given, doc, bound);
  if (op === '$size' || op === '$arrayElemAt' || op === '$in') return arrayOf(op, given, doc, bound);
  return comparisonOf(op, given, doc, bound);
};

// `$$ROOT`, `$$CURRENT` (the document, a path of it after a dot) and `$$REMOVE`; no other variable.
const variable = (expression, doc) => {
  const dot = expression.indexOf('.');
  const name = dot === -1 ? expression : expression.slice(0, dot);
  if (name === '$$REMOVE' && dot === -1) return REMOVE;
  if (name !== '$$ROOT' && name !== '$$CURRENT') {
    throw refuse(`${name} is not supported (variables: $$ROOT, $$CURRENT, $$REMOVE)`);
  }
  return dot === -1 ? doc : fieldValue(doc, expression.slice(dot + 1));
};

/**
 * The value of an aggregation expression over `doc`, a text it makes held to `bound` (`boundOf`); an ArgumentError
 * names an operator /mql does not take.
 */
const evaluate = (expression, doc, bound) => {
  if (typeof expression === 'string') {
    if (expression.startsWith('$$')) return variable(expression, doc);
    if (expression.startsWith('$')) return fieldValue(doc, expression.slice(1));
    return expression;
  }
  if (Array.isArray(expression)) return evaluateAll(expression, doc, bound);
  // A Date is the ISO text it is stored and compared as (it once read as an object of no fields).
  if (isDate(expression)) return valueOf(expression);
  if (!isPlainObject(expression)) return expression;
  const keys = Object.keys(expression);
  if (keys.length === 1 && keys[0].startsWith('$')) {
    if (!OPERATORS.has(keys[0])) throw refuse(`expression operator ${keys[0]} is not supported`);
    return operate(keys[0], expression[keys[0]], doc, bound);
  }
  const out = {};
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].startsWith('$')) throw refuse(`${keys[i]}: an expression object names one operator, or fields`);
    if (!isName(keys[i])) throw refuse(`${JSON.stringify(keys[i])} is no field name`);
    const value = evaluate(expression[keys[i]], doc, bound);
    if (value !== undefined && value !== REMOVE) out[keys[i]] = value;
  }
  return out;
};

/** `expression` as given, held to its depth before a row is run through it (`what` names it in the refusal). */
const checkExpression = (expression, what) => {
  if (!nestsWithin(expression, MAX_EXPRESSION_DEPTH)) {
    throw refuse(`${what}: an expression nests past ${MAX_EXPRESSION_DEPTH} levels`);
  }
  return expression;
};

// A projection's spec as a tree of what it does by path: `true` kept, `false` dropped, `{ expression }` computed,
// `{ slice }` / `{ elemMatch }` the find projection's array operators, an object a subtree.
const lay = (tree, path, leaf) => {
  const parts = path.split('.');
  let at = tree;
  for (let i = 0; i < parts.length - 1; i++) {
    if (at[parts[i]] === undefined) at[parts[i]] = Object.create(null);
    else if (!isTree(at[parts[i]])) throw refuse(`projection: ${path} collides with another path`);
    at = at[parts[i]];
  }
  const last = parts[parts.length - 1];
  if (at[last] !== undefined) throw refuse(`projection: ${path} is named twice`);
  at[last] = leaf;
};

const isTree = (node) => typeof node === 'object' && node !== null && Object.getPrototypeOf(node) === null;

// What one value of a projection's spec is: kept, dropped, an array operator of `find()`'s, or an expression.
const leafOf = (path, value, matcherOf) => {
  if (value === 1 || value === true) return true;
  if (value === 0 || value === false) return false;
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === '$slice' && matcherOf !== null) return { slice: sliceOf(value.$slice) };
    if (keys.length === 1 && keys[0] === '$elemMatch' && matcherOf !== null) {
      return { elemMatch: matcherOf(value.$elemMatch) };
    }
    if (keys.length === 1 && keys[0] === '$meta') throw refuse(`projection ${path}: $meta is not supported`);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return isTruthy(value);
  return { expression: checkExpression(value, `projection ${path}`) };
};

// `$slice: n` (the first n, the last -n) or `[skip, n]` (from the end where skip is negative): `{ skip, count }`,
// `count` undefined to the end.
const sliceOf = (given) => {
  if (Number.isInteger(given)) return given >= 0 ? { skip: 0, count: given } : { skip: given, count: undefined };
  const isPair = Array.isArray(given) && given.length === 2 && Number.isInteger(given[0]) && Number.isInteger(given[1]);
  if (!isPair || given[1] <= 0) throw refuse('projection $slice takes n or [skip, n] (n above 0)');
  return { skip: given[0], count: given[1] };
};

// The fields of `doc` the inclusion tree keeps, in the document's order, an array's elements each projected.
const include = (value, tree) => {
  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length; i++) {
      if (isPlainObject(value[i]) || Array.isArray(value[i])) out.push(include(value[i], tree));
    }
    return out;
  }
  if (!isPlainObject(value)) return undefined;
  const out = {};
  for (const key of Object.keys(value)) {
    const node = tree[key];
    // A stored value's own `__proto__` key (a peer's, a JSON body's) laid on `out` would be its prototype.
    if (node === undefined || node === false || !isOwnKey(key)) continue;
    if (node === true) out[key] = value[key];
    else if (isTree(node)) {
      const inner = include(value[key], node);
      if (inner !== undefined) out[key] = inner;
    } else if (node.slice !== undefined || node.elemMatch !== undefined) {
      const kept = arrayLeaf(value[key], node);
      if (kept !== undefined) out[key] = kept;
    }
  }
  return out;
};

// The fields of `doc` less what the exclusion tree drops, arrays' elements each projected.
const exclude = (value, tree) => {
  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length; i++) out.push(isPlainObject(value[i]) ? exclude(value[i], tree) : value[i]);
    return out;
  }
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value)) {
    const node = tree[key];
    // A stored value's own `__proto__` key (a peer's, a JSON body's) laid on `out` would be its prototype.
    if (node === false || !isOwnKey(key)) continue;
    if (node === undefined || node === true) out[key] = value[key];
    else if (isTree(node)) out[key] = exclude(value[key], node);
    else {
      const kept = arrayLeaf(value[key], node);
      if (kept !== undefined) out[key] = kept;
    }
  }
  return out;
};

// `$slice` and `$elemMatch` of a find projection over one field's value.
const arrayLeaf = (value, node) => {
  if (!Array.isArray(value)) return node.elemMatch === undefined ? value : undefined;
  if (node.slice !== undefined) {
    const { skip, count } = node.slice;
    const start = skip < 0 ? Math.max(0, value.length + skip) : Math.min(skip, value.length);
    return value.slice(start, count === undefined ? value.length : Math.min(value.length, start + count));
  }
  for (let i = 0; i < value.length; i++) if (node.elemMatch(value[i])) return [value[i]];
  return undefined;
};

// The computed fields of an inclusion projection, laid on `out` by their paths, each held to `bound`.
const compute = (out, doc, tree, bound) => {
  for (const key of Object.keys(tree)) {
    const node = tree[key];
    if (isTree(node)) {
      // An own key of `out` alone: what it inherits is not the document's.
      const held = Object.hasOwn(out, key) ? out[key] : undefined;
      if (!isPlainObject(held)) {
        if (held !== undefined || !hasComputed(node)) continue;
        out[key] = {};
      }
      compute(out[key], doc, node, bound);
    } else if (typeof node === 'object' && node.expression !== undefined) {
      const value = evaluate(node.expression, doc, bound);
      if (value !== undefined && value !== REMOVE) out[key] = measured(value, bound);
    }
  }
};

const hasComputed = (tree) => {
  for (const key of Object.keys(tree)) {
    const node = tree[key];
    if (isTree(node) ? hasComputed(node) : typeof node === 'object' && node.expression !== undefined) return true;
  }
  return false;
};

/**
 * A projection of MongoDB's as a function of a document: inclusion (`{ a: 1 }`, `_id` kept unless 0), exclusion
 * (`{ a: 0 }`) or computed fields (an expression, inclusion's), dotted paths nested — `sid` a field as any other;
 * `matcherOf(condition)` — the element test of a `find()` projection's `$elemMatch`, null for a `$project` stage —
 * admits `$slice` and `$elemMatch`; `text` the letters a computed field makes at most. Answers `{ project, fields }`:
 * `project(doc, bound)` the projected document, `fields` the top-level fields an inclusion reads (the cursor's
 * projection, so a covered query reads the catalog alone), null for all.
 */
const projectionOf = (spec, matcherOf = null, text = MAX_TEXT) => {
  if (spec === undefined || spec === null) return { project: null, fields: null };
  if (!isPlainObject(spec)) throw refuse('a projection is an object');
  const tree = Object.create(null);
  let including = 0;
  let excluding = 0;
  for (const path of Object.keys(spec)) {
    if (path.length === 0 || path.startsWith('$') || path.includes('.$')) {
      throw refuse(`projection: ${path} is not supported (positional and $ fields refused)`);
    }
    if (!isDotted(path)) throw refuse(`projection: ${path} is no field path`);
    const leaf = leafOf(path, spec[path], matcherOf);
    lay(tree, path, leaf);
    // `_id` stays unless dropped: kept alone, it makes an inclusion; dropped, neither.
    if (path === '_id' && leaf !== true) continue;
    if (leaf === false) excluding++;
    else if (leaf === true || leaf.expression !== undefined || leaf.elemMatch !== undefined) including++;
  }
  if (including > 0 && excluding > 0) throw refuse('a projection keeps fields or drops them, not both (_id aside)');
  const isIdKept = tree._id !== false;
  if (including === 0) {
    const isWhole = excluding === 0 && isIdKept && !hasArrayLeaves(tree);
    return { project: isWhole ? null : (doc) => exclude(doc, tree), fields: null };
  }
  if (isIdKept && tree._id === undefined) tree._id = true;
  const fields = [];
  for (const key of Object.keys(tree)) if (key !== '_id' && key !== 'sid') fields.push(key);
  // A `find()` projection is a `$project` of its own row by row; a pipeline's hands its stage's bound.
  const project = (doc, bound = boundOf('$project', text)) => {
    const out = include(doc, tree);
    compute(out, doc, tree, bound);
    return out;
  };
  return { project, fields: hasComputed(tree) ? null : fields };
};

const hasArrayLeaves = (tree) => {
  for (const key of Object.keys(tree)) {
    const node = tree[key];
    if (isTree(node) ? hasArrayLeaves(node) : typeof node === 'object') return true;
  }
  return false;
};

module.exports = {
  REMOVE,
  MAX_TEXT,
  boundOf,
  tooLarge,
  sizeOf,
  measured,
  pathValue,
  fieldValue,
  keyOf,
  evaluate,
  checkExpression,
  projectionOf,
};
