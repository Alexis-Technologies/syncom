'use strict';

// The document model of the Quill adapter (src/quill/quill.js). A Quill document is a delta of inserts: lines, each
// ended by a `\n` whose attributes are the line's formats, and a block embed, a line of its own. The field holds the
// document as the ProseMirror adapter holds one (src/prosemirror/prosemirror.js `docToSpans`) of
// prosemirror-schema-basic and prosemirror-schema-list: a block marker `{ type, parents, attrs, isEmbed: false }` per
// block-level node in document order — a container (a quote, a list, a list item), a textblock (a paragraph, a
// heading, a code block), a leaf — and a textblock's inline content after its marker. One field reads the same in
// either editor, and `blocks()` reads Quill's headings and lists.
//
// A line is a textblock: `header` a `heading`, `code-block` a `code_block` (a run of code lines is one, its lines
// joined by a `\n` of its text), any other a `paragraph`. `blockquote` puts the line in a quote and `list` in an item
// of a bullet or an ordered list, `indent` nesting it; a run of lines shares the quote or the list, an item is a
// line's own. The line's other formats (`align`, `direction`, `indent` outside a list) are its textblock's attrs.
// Inline formats are marks, by ProseMirror's names where it has them (`bold` a `strong`…); an inline embed is an
// embed slot, a block embed a leaf marker. What Quill has no blot for is a placeholder holding the marker
// (`syncom-embed`, `syncom-block`), so the two keep one length; a container it cannot hold is left out.
//
// The layout maps an index of the Quill document to the field's and back: a line's content stands at an offset of
// its own in each — the field holds the markers before it, Quill the `\n` after it. An edit inside lines moves the
// offsets and translates op by op; anything else is the difference of two readings. Requires argument-errors.js only.

const { ArgumentError } = require('../argument-errors.js');

const LISTS = new Set(['bullet_list', 'ordered_list']);
const CONTAINERS = new Set(['blockquote', 'bullet_list', 'ordered_list', 'list_item']);
const TEXTBLOCKS = new Set(['paragraph', 'heading', 'code_block']);
// The formats of a line that make its structure rather than its textblock's attrs.
const STRUCTURE = new Set(['header', 'list', 'blockquote', 'code-block']);
// The placeholders of what Quill has no blot for (src/quill/quill.js registers them): the marker is their value.
const EMBED_BLOT = 'syncom-embed';
const BLOCK_BLOT = 'syncom-block';
// The placeholder's value for a slot whose marker is null: Quill takes an embed of no value for text, its name.
const NOTHING = 'null';
const MAX_LEVEL = 6;
// How deep a list is read: Quill's own `indent` ends at 8, a document handed to `quillToSpans` may say any number.
const MAX_INDENT = 64;
// Quill's value of a code block that names no language.
const PLAIN = 'plain';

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
 * what it holds under the name (without it the formats say) — and `options.shows(name, value)`, whether its blot shows
 * the value as it is. Of a format: `options.scopeOf(name)`, `'block'`, `'inline'`, `'other'` for what is registered
 * and formats nothing, or null, and `options.takes(name, value)`, whether the inline format shows the value as it is.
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
  // Whether Quill shows an embed's value as it is. Quill takes an embed of no value for text: its name, spelled out.
  const holds = (name, value) => {
    if (value === undefined || value === null || excluded.has(name)) return false;
    return shows === null || shows(name, value);
  };
  // A line's format: one the formats list, or one the editor's registry has as a block's (a table's cell).
  const isLine = (name) => lines.has(name) || (scopeOf !== null && scopeOf(name) === 'block');
  // Whether a mark may be handed to Quill under `name`: a block's format would style the line, and a blot that formats
  // nothing (an embed's, the caret's) throws. One Quill does not know it leaves out.
  const isStyle = (name) => {
    if (!isName(name) || lines.has(name)) return false;
    const scope = scopeOf === null ? null : scopeOf(name);
    return scope === null || scope === 'inline';
  };
  // Whether an inline format of Quill's would show a mark's value as another, or not at all.
  const refuses = (name, value) =>
    takes !== null && value !== undefined && value !== null && scopeOf?.(name) === 'inline' && !takes(name, value);
  // Whether Quill shows a mark as it is; without a registry every one.
  const styles = (name, value) => {
    if (scopeOf === null) return true;
    return value !== undefined && value !== null && scopeOf(name) === 'inline' && !refuses(name, value);
  };
  const model = {
    marks,
    embeds,
    quillMarks,
    quillEmbeds,
    embedAttrs,
    kind,
    holds,
    isLine,
    isStyle,
    refuses,
    styles,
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
 * The field's marks as Quill's inline attributes; undefined for none. A value Quill's format would make another (a
 * link's, of a protocol it does not take) is not shown: left out of a document, and of a change (`isChange`, a
 * retain's) the style before it taken off.
 */
const attributesOf = (marks, model, isChange = false) => {
  if (marks === undefined || marks === null) return undefined;
  const out = {};
  let hasAny = false;
  for (const name of Object.keys(marks)) {
    const back = model.quillMarks.get(name);
    const format = back === undefined ? name : back.name;
    if (!model.isStyle(format)) continue;
    const value = back === undefined ? marks[name] : formatValue(back.rule, marks[name]);
    if (model.refuses(format, value)) {
      if (!isChange) continue;
      out[format] = null;
    } else out[format] = value;
    hasAny = true;
  }
  return hasAny ? out : undefined;
};

// Whether a mark of the field is one this Quill shows otherwise, or not at all, wherever it stands.
const isForeign = (name, value, model) => {
  const back = model.quillMarks.get(name);
  if (back === undefined) return !model.styles(name, value);
  return !model.styles(back.name, formatValue(back.rule, value));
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
  // A value the blot would make another (a URL it sanitizes) or would not take is the placeholder's: the field keeps
  // it whole.
  if (!Object.hasOwn(marker.attrs, key) || !model.holds(name, marker.attrs[key])) return placeholder;
  const op = { insert: { [name]: marker.attrs[key] } };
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

// Quill to the field

// The lines of a Quill document: `{ items, attributes, block }` — a block embed's marker as `block`, a line's
// content as `items` (`{ text, attributes }` or `{ embed, attributes }`), its `\n`'s formats as `attributes`.
const linesOf = (ops, model) => {
  const lines = [];
  let items = [];
  for (const op of ops) {
    if (op === null || typeof op !== 'object' || op.insert === undefined) {
      throw new ArgumentError('quillToSpans() takes a document: inserts alone');
    }
    const { insert, attributes } = op;
    if (typeof insert === 'string') {
      let from = 0;
      for (let at = insert.indexOf('\n'); at !== -1; at = insert.indexOf('\n', at + 1)) {
        if (at > from) items.push({ text: insert.slice(from, at), attributes });
        lines.push({ items, attributes: attributes ?? null, block: null });
        items = [];
        from = at + 1;
      }
      if (from < insert.length) items.push({ text: insert.slice(from), attributes });
      continue;
    }
    if (!isObject(insert)) throw new ArgumentError('quillToSpans() takes a document: inserts alone');
    const name = Object.keys(insert)[0];
    if (model.kind(name) !== 'block') {
      items.push({ embed: insert, attributes });
      continue;
    }
    // A block embed ends what stood before it as a line of its own, as Quill would.
    if (items.length > 0) lines.push({ items, attributes: null, block: null });
    items = [];
    lines.push({ items: [], attributes: null, block: markerOfEmbed(insert, attributes, model) });
  }
  if (items.length > 0) lines.push({ items, attributes: null, block: null });
  return lines;
};

const listOf = (value) => (value === 'ordered' ? 'ordered_list' : 'bullet_list');
const containerAttrs = (type) => (type === 'ordered_list' ? { order: 1 } : {});
const itemAttrs = (value) => {
  if (value === 'checked') return { checked: true };
  if (value === 'unchecked') return { checked: false };
  return {};
};

// The containers a line stands in, outermost first: `fresh` where the line opens its own (a list item).
const pathOf = (formats, stack) => {
  const path = [];
  const list = formats.list;
  if (typeof list === 'string') {
    const isNested = Number.isSafeInteger(formats.indent) && formats.indent > 0;
    const depth = isNested ? Math.min(formats.indent, MAX_INDENT) : 0;
    for (let level = 0; level <= depth; level++) {
      const open = stack[2 * level];
      // An item the line nests in keeps its list and itself; the line's own list is of its own kind.
      const isOuter = level < depth && open !== undefined && LISTS.has(open.type);
      const type = isOuter ? open.type : listOf(list);
      path.push({ type, attrs: isOuter ? open.attrs : containerAttrs(type), isFresh: false });
      const item = stack[2 * level + 1];
      const isKept = level < depth && item !== undefined && item.type === 'list_item';
      path.push({
        type: 'list_item',
        attrs: isKept ? item.attrs : itemAttrs(level === depth ? list : null),
        isFresh: level === depth,
      });
    }
  } else if (formats.blockquote === true) path.push({ type: 'blockquote', attrs: {}, isFresh: false });
  return path;
};

const sameJson = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

// The keys of a line's other formats in one order: the same formats are the same attrs whatever Quill's order.
const restOf = (formats, isList) => {
  const out = {};
  const names = Object.keys(formats).toSorted();
  for (const name of names) {
    if (!isName(name) || STRUCTURE.has(name) || (isList && name === 'indent')) continue;
    out[name] = formats[name];
  }
  return out;
};

// The textblock a line is: its type and attrs.
const textblockOf = (formats, isList) => {
  const rest = restOf(formats, isList);
  const code = formats['code-block'];
  if (code !== undefined && code !== null && code !== false) {
    if (typeof code === 'string' && code !== PLAIN) return { type: 'code_block', attrs: { language: code, ...rest } };
    return { type: 'code_block', attrs: rest };
  }
  const header = formats.header;
  if (Number.isSafeInteger(header) && header > 0) return { type: 'heading', attrs: { level: header, ...rest } };
  return { type: 'paragraph', attrs: rest };
};

const lineFormats = (attributes, model) => {
  const out = {};
  if (attributes === null) return out;
  for (const name of Object.keys(attributes)) {
    if (model.isLine(name) && attributes[name] !== null && attributes[name] !== false) out[name] = attributes[name];
  }
  return out;
};

const namesOf = (stack) => {
  const names = [];
  for (let i = 0; i < stack.length; i++) names.push(stack[i].type);
  return names;
};

// Appends text, one span with the one before where both are of one style — as the field reads.
const pushText = (out, text, marks) => {
  const last = out[out.length - 1];
  if (last !== undefined && last.type === 'text' && sameJson(last.marks, marks)) last.text += text;
  else out.push({ type: 'text', text, marks });
};

// A line's content as spans: text with its marks, an inline embed as a slot.
const contentOf = (items, model, out) => {
  for (const item of items) {
    if (item.text !== undefined) {
      pushText(out, item.text, marksOf(item.attributes, model));
      continue;
    }
    const value = markerOfEmbed(item.embed, item.attributes, model);
    const rule = model.embeds.get(Object.keys(item.embed)[0]);
    out.push({ type: 'embed', value, marks: marksOf(item.attributes, model, rule?.attrs ?? null) });
  }
};

/**
 * A Quill document (a delta of inserts) as the field's typed spans: a marker per block-level node — the containers
 * a line opens, its textblock — then its content; a run of code lines one textblock.
 */
const quillToSpans = (ops, options) => {
  if (!Array.isArray(ops)) throw new ArgumentError('quillToSpans() takes a document: inserts alone');
  const model = modelOf(options);
  const out = [];
  const stack = [];
  // The code block a line may go on: its parents and attrs as JSON, or null.
  let code = null;
  for (const line of linesOf(ops, model)) {
    if (line.block !== null) {
      // A leaf: a block embed stands outside every container; a placeholder where its marker says.
      const parents = isObject(line.block) && Array.isArray(line.block.parents) ? line.block.parents : [];
      let keep = 0;
      while (keep < stack.length && keep < parents.length && stack[keep].type === parents[keep]) keep++;
      stack.length = keep;
      out.push({ type: 'block', value: line.block });
      code = null;
      continue;
    }
    const formats = lineFormats(line.attributes, model);
    const path = pathOf(formats, stack);
    let keep = 0;
    while (
      keep < path.length &&
      keep < stack.length &&
      !path[keep].isFresh &&
      stack[keep].type === path[keep].type &&
      sameJson(stack[keep].attrs, path[keep].attrs)
    ) {
      keep++;
    }
    const block = textblockOf(formats, typeof formats.list === 'string');
    const key = block.type === 'code_block' ? JSON.stringify([keep, path.length, block.attrs]) : null;
    if (key !== null && key === code && keep === path.length && keep === stack.length) {
      // The next line of a code block: a `\n` of its text.
      pushText(out, '\n', {});
      contentOf(line.items, model, out);
      continue;
    }
    stack.length = keep;
    for (let i = keep; i < path.length; i++) {
      out.push({
        type: 'block',
        value: { type: path[i].type, parents: namesOf(stack), attrs: path[i].attrs, isEmbed: false },
      });
      stack.push(path[i]);
    }
    out.push({
      type: 'block',
      value: { type: block.type, parents: namesOf(stack), attrs: block.attrs, isEmbed: false },
    });
    code = key;
    contentOf(line.items, model, out);
  }
  return out;
};

// The field to Quill

// The containers a marker's parents name kept open, the rest closed, the ones they name that are not open opened —
// as ProseMirror's adapter reads a field (`spansToDoc`).
const align = (stack, parents) => {
  const names = Array.isArray(parents) ? parents : [];
  let depth = 0;
  while (depth < names.length && depth < stack.length && stack[depth].type === names[depth]) depth++;
  stack.length = depth;
  for (let i = depth; i < names.length; i++) stack.push({ type: names[i], attrs: {} });
};

// A heading's level as Quill has one: past its last it makes an element of no name, and throws at the next edit.
const levelOf = (level) => (Number.isSafeInteger(level) ? Math.min(Math.max(level, 1), MAX_LEVEL) : 1);

// A textblock's line formats from the containers it stands in and its own attrs.
const formatsOf = (marker, stack) => {
  const out = {};
  let depth = -1;
  let list = null;
  let item = null;
  let isQuote = false;
  for (let i = 0; i < stack.length; i++) {
    const frame = stack[i];
    if (LISTS.has(frame.type)) {
      depth++;
      list = frame.type;
    } else if (frame.type === 'list_item') item = frame.attrs;
    else if (frame.type === 'blockquote') isQuote = true;
  }
  if (list !== null) {
    let value = list === 'ordered_list' ? 'ordered' : 'bullet';
    if (item?.checked === true) value = 'checked';
    else if (item?.checked === false) value = 'unchecked';
    out.list = value;
    if (depth > 0) out.indent = depth;
  }
  if (isQuote) out.blockquote = true;
  const attrs = isObject(marker.attrs) ? marker.attrs : {};
  if (marker.type === 'heading') out.header = levelOf(attrs.level);
  if (marker.type === 'code_block') out['code-block'] = typeof attrs.language === 'string' ? attrs.language : PLAIN;
  for (const name of Object.keys(attrs)) {
    if ((marker.type === 'heading' && name === 'level') || (marker.type === 'code_block' && name === 'language')) {
      continue;
    }
    // What makes the line's structure is its marker's type and containers, never an attr named like a format.
    if (!isName(name) || STRUCTURE.has(name) || (list !== null && name === 'indent')) continue;
    out[name] = attrs[name];
  }
  return out;
};

// Appends an insert, one op with the one before where both are text of one style.
const pushInsert = (ops, insert, attributes) => {
  const last = ops[ops.length - 1];
  if (
    typeof insert === 'string' &&
    last !== undefined &&
    typeof last.insert === 'string' &&
    sameJson(last.attributes, attributes)
  ) {
    last.insert += insert;
    return;
  }
  ops.push(attributes === undefined ? { insert } : { insert, attributes });
};

/**
 * The field's typed spans as a Quill document: a textblock a line, its containers its formats, a leaf a block embed
 * (or the placeholder holding its marker), an embed slot Quill's embed (or the placeholder).
 */
const spansToQuill = (spans, options) => {
  if (!Array.isArray(spans)) throw new ArgumentError('spansToQuill() takes spans');
  const model = modelOf(options);
  const ops = [];
  const stack = [];
  // The formats of the line open, or null: text before any textblock opens a line of none.
  let line = null;
  const close = () => {
    if (line === null) return;
    pushInsert(ops, '\n', hasKeys(line) ? line : undefined);
    line = null;
  };
  for (const span of spans) {
    if (span.type === 'block') {
      const marker = isObject(span.value) ? span.value : { type: '', parents: [], attrs: {}, isEmbed: false };
      close();
      align(stack, marker.parents);
      if (CONTAINERS.has(marker.type)) {
        stack.push({ type: marker.type, attrs: isObject(marker.attrs) ? marker.attrs : {} });
      } else if (TEXTBLOCKS.has(marker.type)) line = formatsOf(marker, stack);
      else {
        const embed = embedOfMarker(marker, model);
        ops.push(embed);
      }
      continue;
    }
    line ??= {};
    if (span.type === 'text') {
      const attributes = attributesOf(span.marks, model);
      // A carriage return is a line break to Quill.
      const text = span.text.includes('\r') ? span.text.replace(/\r\n?/g, '\n') : span.text;
      let from = 0;
      for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) {
        if (at > from) pushInsert(ops, text.slice(from, at), attributes);
        // A line break of the text is one of Quill's, with the line's formats: a code block's next line.
        pushInsert(ops, '\n', hasKeys(line) ? line : undefined);
        from = at + 1;
      }
      if (from < text.length) pushInsert(ops, text.slice(from), attributes);
      continue;
    }
    const embed = embedOfMarker(span.value, model);
    const attributes = attributesOf(span.marks, model);
    if (attributes !== undefined) embed.attributes = { ...attributes, ...embed.attributes };
    ops.push(embed);
  }
  close();
  if (ops.length === 0) ops.push({ insert: '\n' });
  return ops;
};

// What is the field's alone

// Two markers of one node whatever their attrs: an embed of one type, a block of one type in the same containers.
const isSameNode = (a, b) =>
  isObject(a) &&
  isObject(b) &&
  a.type === b.type &&
  a.isEmbed === b.isEmbed &&
  (a.isEmbed === true || sameJson(a.parents, b.parents));

// What of a style Quill shows otherwise over `span` is no edit: a mark it has no format for, one whose value it shows in
// a form of its own or makes another (a link of a protocol it does not take), the attrs of a node it shows as the same
// node. A mark it has a format for and leaves out where it stands (in a code block) is a difference like any other.
const keptOf = (span, attributes, model) => {
  const out = {};
  for (const name of Object.keys(attributes)) {
    if (name === 'embed') {
      if (isSameNode(span.value, attributes.embed)) out.embed = attributes.embed;
      continue;
    }
    const value = span.marks?.[name];
    const isShown = attributes[name] !== null;
    if (value !== undefined && (isShown || isForeign(name, value, model))) out[name] = attributes[name];
  }
  return hasKeys(out) ? out : undefined;
};

/**
 * The part of `unfit` — the delta from the field's `spans` to the document Quill shows — that is how Quill shows the
 * field and no one's edit, as a delta of styles; null for none. An adapter takes it into its reading of the field and
 * never sends it: the field keeps the marks and the attrs, as a placeholder keeps an embed.
 */
const keptBy = (spans, unfit, model) => {
  const out = [];
  let hasAny = false;
  // The span the delta stands in, and how far into it.
  let at = 0;
  let offset = 0;
  for (const op of unfit) {
    if (op.insert !== undefined) continue;
    let left = op.delete ?? op.retain;
    while (left > 0) {
      const span = spans[at];
      const length = span.type === 'text' ? span.text.length : 1;
      const count = Math.min(left, length - offset);
      const attributes = op.attributes === undefined ? undefined : keptOf(span, op.attributes, model);
      out.push(attributes === undefined ? { retain: count } : { retain: count, attributes });
      hasAny ||= attributes !== undefined;
      left -= count;
      offset += count;
      if (offset === length) {
        at++;
        offset = 0;
      }
    }
  }
  return hasAny ? out : null;
};

// The layout

/**
 * Where each line of a Quill document stands in it and in the field, read from the field's spans of that document:
 * per line `quill` (its content's first index in Quill; a block embed's own), `field` (the same in the field; a
 * leaf's marker), `size` (its content's length, the same in both), `start` (where the markers before it begin in the
 * field), `isBlock` and `isCode` (a code block's line: Quill takes no embed and no format there).
 */
class Layout {
  lines = [];

  constructor(spans) {
    let field = 0;
    let quill = 0;
    let start = 0;
    let open = null;
    const begin = (isBlock, isCode = false) => {
      const line = { quill, field, size: 0, start, isBlock, isCode };
      this.lines.push(line);
      return line;
    };
    // A line ends at its `\n` in Quill; the field's markers of the next begin there.
    const end = () => {
      if (open === null) return;
      quill += 1;
      start = field;
      open = null;
    };
    for (const span of spans) {
      if (span.type === 'block') {
        end();
        const type = span.value?.type;
        if (CONTAINERS.has(type)) field += 1;
        else if (TEXTBLOCKS.has(type)) {
          field += 1;
          open = begin(false, type === 'code_block');
        } else {
          begin(true);
          field += 1;
          quill += 1;
          start = field;
        }
        continue;
      }
      open ??= begin(false);
      if (span.type !== 'text') {
        open.size += 1;
        field += 1;
        quill += 1;
        continue;
      }
      let from = 0;
      for (let at = span.text.indexOf('\n'); at !== -1; at = span.text.indexOf('\n', at + 1)) {
        open.size += at - from;
        field += at - from + 1;
        quill += at - from + 1;
        start = field;
        open = begin(false, open.isCode);
        from = at + 1;
      }
      open.size += span.text.length - from;
      field += span.text.length - from;
      quill += span.text.length - from;
    }
    if (this.lines.length === 0) begin(false);
  }

  // The last line whose `name` is at most `index`.
  #find(name, index) {
    const lines = this.lines;
    let lo = 0;
    let hi = lines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lines[mid][name] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** The field's index at Quill's `index`. */
  toField(index) {
    const line = this.lines[this.#find('quill', index)];
    const offset = Math.max(0, index - line.quill);
    return line.field + Math.min(offset, line.isBlock ? 1 : line.size);
  }

  /**
   * Quill's index at the field's `index`: the place right after a text line's content is that line's end, before
   * its `\n` (where the next line's markers, or a leaf's, begin); a place among a line's markers is its start.
   */
  toQuill(index) {
    const at = this.#find('start', index);
    const line = this.lines[at];
    const before = at > 0 ? this.lines[at - 1] : null;
    if (index === line.start && before !== null && !before.isBlock && index === before.field + before.size) {
      return before.quill + before.size;
    }
    if (line.isBlock) return line.quill + (index > line.field ? 1 : 0);
    if (index >= line.field) return line.quill + Math.min(index - line.field, line.size);
    return line.quill;
  }

  // The text line whose content holds `[index, index + length]` in `name`'s indices (an insert's place at its end,
  // which in the field is where a leaf after it begins too), or -1.
  #within(name, index, length) {
    let at = this.#find(name, index);
    for (let tries = 0; tries < 2 && at >= 0; tries++) {
      const line = this.lines[at];
      if (!line.isBlock && index >= line[name] && index + length <= line[name] + line.size) return at;
      at--;
    }
    return -1;
  }

  // A delta of one side as the other's, every op inside a line's content (`from` and `to` the sides' names), or
  // null; `check(op, line)` refuses an op that is no such edit there. The sizes it changes go to `moves`, by line.
  #translate(delta, from, to, check, convert, moves) {
    const out = [];
    let index = 0;
    let done = 0;
    for (const op of delta) {
      if (op.retain !== undefined && op.attributes === undefined) {
        if (!Number.isSafeInteger(op.retain)) return null;
        index += op.retain;
        continue;
      }
      const length = op.insert === undefined ? (op.retain ?? op.delete) : 0;
      // A retain or a cut of a count: Quill 2's retain of an embed's own change is no edit of lines.
      if (!Number.isSafeInteger(length) || length < 0) return null;
      const at = this.#within(from, index, length);
      if (at === -1) return null;
      const line = this.lines[at];
      if (!check(op, line)) return null;
      const target = line[to] + (index - line[from]);
      if (target > done) out.push({ retain: target - done });
      const converted = convert(op);
      out.push(converted);
      if (op.delete !== undefined) moves.push(at, -op.delete);
      else if (op.insert !== undefined) moves.push(at, typeof op.insert === 'string' ? op.insert.length : 1);
      index += length;
      done = target + length;
    }
    return out;
  }

  /**
   * A Quill delta inside lines as the field's, or null for one that is not (a line made, joined or formatted, a
   * block embed): the difference of two readings says that one. `convert(op)` maps an op's styles and embeds.
   */
  fromQuill(delta, check, convert) {
    const moves = [];
    const out = this.#translate(delta, 'quill', 'field', check, convert, moves);
    if (out !== null) this.#move(moves);
    return out;
  }

  /** The field's delta inside lines as Quill's, or null. */
  toQuillDelta(delta, check, convert) {
    const moves = [];
    const out = this.#translate(delta, 'field', 'quill', check, convert, moves);
    if (out !== null) this.#move(moves);
    return out;
  }

  // The lines after each changed one moved by its change: [line, by] pairs, in one pass.
  #move(moves) {
    if (moves.length === 0) return;
    const by = new Map();
    for (let i = 0; i < moves.length; i += 2) by.set(moves[i], (by.get(moves[i]) ?? 0) + moves[i + 1]);
    let shift = 0;
    const lines = this.lines;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (shift !== 0) {
        line.quill += shift;
        line.field += shift;
        line.start += shift;
      }
      const change = by.get(i);
      if (change !== undefined) {
        line.size += change;
        shift += change;
      }
    }
  }
}

module.exports = {
  EMBED_BLOT,
  BLOCK_BLOT,
  DEFAULT_FORMATS,
  createModel,
  marksOf,
  attributesOf,
  markerOfEmbed,
  embedOfMarker,
  quillToSpans,
  spansToQuill,
  keptBy,
  Layout,
};
