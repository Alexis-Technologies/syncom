'use strict';

// The formats of the Quill adapter (src/quill/quill.js): what a Quill names and the field names otherwise — a line's
// formats, marks, embeds — as the model src/quill/model.js reads and writes a document by, over what one editor's
// registry holds (src/quill/registry.js). Inline formats are marks, by ProseMirror's names where it has them (`bold` a
// `strong`…); an inline embed is an embed slot, a block embed a leaf marker. What an editor has no blot for is a
// placeholder holding the marker (`syncom-embed`, `syncom-block`), so the field and the document keep one length.
// Requires argument-errors.js only.

const { ArgumentError } = require('../argument-errors.js');

const CONTAINERS = new Set(['blockquote', 'bullet_list', 'ordered_list', 'list_item']);
const TEXTBLOCKS = new Set(['paragraph', 'heading', 'code_block']);
// The placeholders of what Quill has no blot for (src/quill/registry.js makes them): the marker is their value.
const EMBED_BLOT = 'syncom-embed';
const BLOCK_BLOT = 'syncom-block';
// The placeholder's value for a slot whose marker is null: Quill takes an embed of no value for text, its name.
const NOTHING = 'null';

/**
 * What the model maps by default. `lines` are Quill's line formats (a `\n`'s attributes). `marks` are the inline
 * formats the field names otherwise: `mark` ProseMirror's name, `key` its attribute where the format's value is one
 * (a link's URL is `href`), `attrs` its other attributes with their values when absent. `embeds` are Quill's embeds:
 * a marker of `type`, the embed's value its attribute `key` (`value` by default), `attrs` taken from the embed op's
 * own attributes (an image's alt and title), `block` a block embed where no Quill says which.
 */
const DEFAULT_FORMATS = Object.freeze({
  lines: Object.freeze(['header', 'list', 'blockquote', 'code-block', 'indent', 'align', 'direction']),
  marks: Object.freeze({
    bold: Object.freeze({ mark: 'strong' }),
    italic: Object.freeze({ mark: 'em' }),
    code: Object.freeze({ mark: 'code' }),
    link: Object.freeze({ mark: 'link', key: 'href', attrs: Object.freeze({ title: null }) }),
  }),
  embeds: Object.freeze({
    image: Object.freeze({ type: 'image', key: 'src', attrs: Object.freeze({ alt: null, title: null }) }),
    video: Object.freeze({ type: 'video', key: 'src', block: true }),
    formula: Object.freeze({ type: 'formula' }),
  }),
});

// A key of a peer's data that is no name of a format: an object's own it would set is its prototype.
const isName = (name) => name !== '__proto__';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNone = (value) => value === undefined || value === null;
const hasKeys = (object) => {
  for (const key in object) if (Object.hasOwn(object, key)) return true;
  return false;
};

// The rules of one kind, the defaults first and the caller's over them by name (null takes a default out).
const rulesOf = (defaults, given, name, check) => {
  if (given !== undefined && !isObject(given)) {
    throw new ArgumentError(`createQuill() takes formats.${name} as an object`);
  }
  const out = new Map();
  for (const key of Object.keys(defaults)) out.set(key, defaults[key]);
  if (given === undefined) return out;
  for (const key of Object.keys(given)) {
    const rule = given[key];
    if (rule === null) {
      out.delete(key);
      continue;
    }
    check(key, rule);
    out.set(key, rule);
  }
  return out;
};

const checkMark = (key, rule) => {
  if (!isObject(rule) || typeof rule.mark !== 'string' || rule.mark.length === 0) {
    throw new ArgumentError(`createQuill() takes formats.marks.${key} as { mark, key?, attrs? }`);
  }
};

const checkEmbed = (key, rule) => {
  if (!isObject(rule) || typeof rule.type !== 'string' || rule.type.length === 0) {
    throw new ArgumentError(`createQuill() takes formats.embeds.${key} as { type, key?, attrs?, block? }`);
  }
};

// The embeds `formats.embeds` takes out with a null, by name and by the marker's type: no marker makes one of them.
const takenOut = (given) => {
  const out = new Set();
  if (given === undefined) return out;
  for (const name of Object.keys(given)) {
    if (given[name] !== null) continue;
    out.add(name);
    if (Object.hasOwn(DEFAULT_FORMATS.embeds, name)) out.add(DEFAULT_FORMATS.embeds[name].type);
  }
  return out;
};

/**
 * The model of a set of formats: `options.formats` (`{ lines, marks, embeds }`, over `DEFAULT_FORMATS`) and what one
 * editor's registry says, where there is one. Of an embed: `options.kindOf(name)`, `'block'`, `'inline'` or null —
 * what it holds under the name (without it the formats say) — and `options.shows(name, value)`, the value its blot
 * shows of one, undefined for one it does not take. Of a format: `options.scopeOf(name)`, `'block'`, `'inline'`,
 * `'other'` for what is registered and formats nothing, or null, and `options.takes(name, value)`, as `shows`.
 */
const createModel = (options = {}) => {
  if (!isObject(options)) throw new ArgumentError('createQuill() takes options as an object');
  const { formats = {}, kindOf = null, shows = null, scopeOf = null, takes = null } = options;
  if (!isObject(formats)) throw new ArgumentError('createQuill() takes formats as an object');
  for (const name of ['kindOf', 'shows', 'scopeOf', 'takes']) {
    const given = options[name];
    if (given !== undefined && given !== null && typeof given !== 'function') {
      throw new ArgumentError(`createQuill() takes ${name} as a function`);
    }
  }
  const lines = new Set(DEFAULT_FORMATS.lines);
  if (formats.lines !== undefined) {
    if (!Array.isArray(formats.lines)) throw new ArgumentError('createQuill() takes formats.lines as a list of names');
    for (let i = 0; i < formats.lines.length; i++) {
      if (typeof formats.lines[i] !== 'string') throw new ArgumentError('createQuill() takes formats.lines as names');
      lines.add(formats.lines[i]);
    }
  }
  const marks = rulesOf(DEFAULT_FORMATS.marks, formats.marks, 'marks', checkMark);
  const embeds = rulesOf(DEFAULT_FORMATS.embeds, formats.embeds, 'embeds', checkEmbed);
  // Back from the field: a mark by its name, an embed by its marker's type.
  const quillMarks = new Map();
  for (const entry of marks) quillMarks.set(entry[1].mark, { name: entry[0], rule: entry[1] });
  const quillEmbeds = new Map();
  for (const entry of embeds) quillEmbeds.set(entry[1].type, { name: entry[0], rule: entry[1] });
  const kind = (name) => {
    if (name === EMBED_BLOT) return 'inline';
    if (name === BLOCK_BLOT) return 'block';
    if (kindOf !== null) return kindOf(name);
    const rule = embeds.get(name);
    if (rule === undefined) return null;
    return rule.block === true ? 'block' : 'inline';
  };
  // The attributes an embed's op carries into its marker (an image's alt): a retain that sets one changes a marker.
  const embedAttrs = new Set();
  for (const entry of embeds) {
    if (entry[1].attrs !== undefined) for (const key of Object.keys(entry[1].attrs)) embedAttrs.add(key);
  }
  // Nor does a marker make a placeholder by its type: the placeholder that holds it is whole.
  const excluded = takenOut(formats.embeds).add(EMBED_BLOT).add(BLOCK_BLOT);
  // A value as Quill shows it, undefined for one it does not: an embed's (Quill takes one of no value for text, its
  // name spelled out), a mark's, a line's attr. Without a registry every one as it is.
  const embedShown = (name, value) => {
    if (isNone(value) || excluded.has(name)) return undefined;
    return shows === null ? value : shows(name, value);
  };
  const shownIn = (scope, name, value) => {
    if (isNone(value)) return undefined;
    if (scopeOf === null) return value;
    if (scopeOf(name) !== scope) return undefined;
    return takes === null ? value : takes(name, value);
  };
  const styleShown = (name, value) => shownIn('inline', name, value);
  const lineShown = (name, value) => (value === false ? undefined : shownIn('block', name, value));
  // A line's format: one the formats list, or one the editor's registry has as a block's (a table's cell).
  const isLine = (name) => lines.has(name) || scopeOf?.(name) === 'block';
  // Whether a mark may be handed to Quill under `name`: a block's format would style the line, and a blot that formats
  // nothing (an embed's, the caret's) throws.
  const isStyle = (name) => {
    if (!isName(name) || lines.has(name)) return false;
    const scope = scopeOf === null ? null : scopeOf(name);
    return scope === null || scope === 'inline';
  };
  // Whether the registry has no format of the name: one only an embed's own blot may have (an image's width).
  const isUnknown = (name) => scopeOf !== null && scopeOf(name) === null;
  const model = {
    marks,
    embeds,
    quillMarks,
    quillEmbeds,
    embedAttrs,
    kind,
    embedShown,
    styleShown,
    lineShown,
    isLine,
    isStyle,
    isUnknown,
  };
  MODELS.add(model);
  return model;
};

// The models createModel() made: what modelOf() hands back as it is.
const MODELS = new WeakSet();
const DEFAULT_MODEL = createModel();

const modelOf = (options) => {
  if (options === undefined) return DEFAULT_MODEL;
  return MODELS.has(options) ? options : createModel(options);
};

// Marks and attributes

// A value as a mark: the rule's attribute where it names one, the others as their defaults.
const markValue = (rule, value) => {
  if (value === null || rule.key === undefined) return value;
  return { [rule.key]: value, ...rule.attrs };
};

// A mark's value as the format's: its attribute where the rule names one.
const formatValue = (rule, value) => {
  if (value === null || rule.key === undefined) return value;
  return isObject(value) ? (value[rule.key] ?? null) : value;
};

/** Quill's name of a mark of the field's. */
const formatOf = (mark, model) => model.quillMarks.get(mark)?.name ?? mark;

/** Quill's inline attributes as the field's marks: a line format and an embed's own attributes are not marks. */
const marksOf = (attributes, model, skip = null) => {
  const out = {};
  if (attributes === undefined || attributes === null) return out;
  for (const name of Object.keys(attributes)) {
    if (!isName(name) || model.isLine(name) || (skip !== null && Object.hasOwn(skip, name))) continue;
    const rule = model.marks.get(name);
    if (rule === undefined) out[name] = attributes[name];
    else out[rule.mark] = markValue(rule, attributes[name]);
  }
  return out;
};

/**
 * The field's marks as Quill's inline attributes over a `'text'`, an `'embed'` or a `'change'` (a retain); undefined
 * for none. A text takes the marks Quill has formats for; an embed those of its own blot too (an image's width), which
 * no registry names. A value Quill's format would make another (a link's, of a protocol it does not take) is not
 * shown: left out, and of a change the style before it taken off.
 */
const attributesOf = (marks, model, over) => {
  if (marks === undefined || marks === null) return undefined;
  const out = {};
  let hasAny = false;
  for (const name of Object.keys(marks)) {
    const back = model.quillMarks.get(name);
    const format = back === undefined ? name : back.name;
    if (!model.isStyle(format)) continue;
    const value = back === undefined ? marks[name] : formatValue(back.rule, marks[name]);
    const shown = over !== 'text' && model.isUnknown(format) ? value : model.styleShown(format, value);
    if (shown === undefined && over !== 'change') continue;
    out[format] = shown ?? null;
    hasAny = true;
  }
  return hasAny ? out : undefined;
};

/** The field's marks as they read back from a Quill that shows them at its best, over a text or an embed. */
const marksShown = (marks, model, isEmbed) => {
  const out = {};
  for (const name of Object.keys(marks)) {
    const back = model.quillMarks.get(name);
    const format = back === undefined ? name : back.name;
    if (!model.isStyle(format)) continue;
    if (isEmbed && model.isUnknown(format)) {
      out[name] = marks[name];
      continue;
    }
    const shown = model.styleShown(format, back === undefined ? marks[name] : formatValue(back.rule, marks[name]));
    if (shown !== undefined) out[name] = back === undefined ? shown : markValue(back.rule, shown);
  }
  return out;
};

// Embeds

// The marker a placeholder holds; null for one that holds none (its HTML may be pasted from anywhere).
const markerHeld = (value, isEmbed) => {
  if (!isObject(value) || typeof value.type !== 'string' || value.type.length === 0) return null;
  return value.isEmbed === isEmbed ? value : { ...value, isEmbed };
};

/** An embed of Quill (`{ [name]: value }` and its op's attributes) as a marker; a placeholder's is its value. */
const markerOfEmbed = (insert, attributes, model) => {
  const name = Object.keys(insert)[0];
  const value = insert[name];
  if (name === EMBED_BLOT || name === BLOCK_BLOT) return markerHeld(value, name === EMBED_BLOT);
  const rule = model.embeds.get(name);
  const isBlock = model.kind(name) === 'block';
  const attrs = { [rule?.key ?? 'value']: value };
  if (rule?.attrs !== undefined) {
    for (const key of Object.keys(rule.attrs)) {
      const given = attributes?.[key];
      attrs[key] = given === undefined ? rule.attrs[key] : given;
    }
  }
  if (isBlock && attributes !== undefined && attributes !== null) {
    // A leaf's formats are its attrs, as a line's are its textblock's: a slot of a block takes no marks.
    const names = Object.keys(attributes).toSorted();
    for (const key of names) if (isName(key) && !Object.hasOwn(attrs, key)) attrs[key] = attributes[key];
  }
  return { type: rule === undefined ? name : rule.type, parents: [], attrs, isEmbed: !isBlock };
};

/** A marker as Quill's embed `{ insert, attributes? }`: by the rule of its type where a Quill has it, else a placeholder. */
const embedOfMarker = (marker, model) => {
  const isBlock = isObject(marker) && marker.isEmbed === false;
  const placeholder = { insert: { [isBlock ? BLOCK_BLOT : EMBED_BLOT]: marker ?? NOTHING } };
  if (!isObject(marker) || typeof marker.type !== 'string' || !isObject(marker.attrs)) return placeholder;
  const back = model.quillEmbeds.get(marker.type);
  const name = back === undefined ? marker.type : back.name;
  if (model.kind(name) !== (isBlock ? 'block' : 'inline')) return placeholder;
  const key = back?.rule.key ?? 'value';
  // A value the blot would not take (a URL it sanitizes) is the placeholder's: the field keeps it whole.
  const shown = Object.hasOwn(marker.attrs, key) ? model.embedShown(name, marker.attrs[key]) : undefined;
  if (shown === undefined) return placeholder;
  const op = { insert: { [name]: shown } };
  // An inline embed's op takes the attributes its rule names, a block embed's every attr of the marker.
  const own = isBlock ? marker.attrs : (back?.rule.attrs ?? {});
  const attributes = {};
  for (const attr of Object.keys(own)) {
    const value = marker.attrs[attr];
    if (attr !== key && isName(attr) && value !== undefined && value !== null) attributes[attr] = value;
  }
  if (hasKeys(attributes)) op.attributes = attributes;
  return op;
};

module.exports = {
  CONTAINERS,
  TEXTBLOCKS,
  EMBED_BLOT,
  BLOCK_BLOT,
  DEFAULT_FORMATS,
  isName,
  isObject,
  hasKeys,
  createModel,
  modelOf,
  formatOf,
  marksOf,
  attributesOf,
  marksShown,
  markerOfEmbed,
  embedOfMarker,
};
