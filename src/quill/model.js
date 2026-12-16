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
// An inline format is a mark, an embed a slot or a leaf (src/quill/formats.js); a container Quill cannot hold is left
// out. Requires quill/formats.js and argument-errors.js only.

const {
  CONTAINERS,
  TEXTBLOCKS,
  isName,
  isObject,
  hasKeys,
  modelOf,
  marksOf,
  formatOf,
  attributesOf,
  marksShown,
  markerOfEmbed,
  embedOfMarker,
} = require('./formats.js');
const { ArgumentError } = require('../argument-errors.js');

const LISTS = new Set(['bullet_list', 'ordered_list']);
// The formats of a line that make its structure rather than its textblock's attrs.
const STRUCTURE = new Set(['header', 'list', 'blockquote', 'code-block']);
// The attr a textblock's own format is.
const OWN_ATTR = new Map([
  ['heading', 'level'],
  ['code_block', 'language'],
]);
const MAX_LEVEL = 6;
// How deep a list is read: Quill's own `indent` ends at 8, a document handed to `quillToSpans` may say any number.
const MAX_INDENT = 64;
// Quill's value of a code block that names no language.
const PLAIN = 'plain';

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

// A list line's formats: the kind of the list it stands in, how deep.
const listFormats = (stack) => {
  let depth = -1;
  let list = null;
  let item = null;
  for (let i = 0; i < stack.length; i++) {
    const frame = stack[i];
    if (LISTS.has(frame.type)) {
      depth++;
      list = frame.type;
    } else if (frame.type === 'list_item') item = frame.attrs;
  }
  let value = list === 'ordered_list' ? 'ordered' : 'bullet';
  if (item?.checked === true) value = 'checked';
  else if (item?.checked === false) value = 'unchecked';
  return depth > 0 ? { list: value, indent: depth } : { list: value };
};

// The container that makes a line of `stack` its own: the innermost quote or list; null for none.
const containerOf = (stack) => {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (LISTS.has(stack[i].type)) return 'list';
    if (stack[i].type === 'blockquote') return 'blockquote';
  }
  return null;
};

// A textblock's line formats: one block of Quill's, as a line is one — a heading or a code block, else the container
// it stands in innermost; asked for two, Quill makes the one it comes to last — and the attrs Quill has formats for.
const formatsOf = (marker, stack, model) => {
  const attrs = isObject(marker.attrs) ? marker.attrs : {};
  let out = {};
  if (marker.type === 'heading') out.header = levelOf(attrs.level);
  else if (marker.type === 'code_block') {
    out['code-block'] = typeof attrs.language === 'string' ? attrs.language : PLAIN;
  } else {
    const container = containerOf(stack);
    if (container === 'list') out = listFormats(stack);
    else if (container === 'blockquote') out.blockquote = true;
  }
  const own = OWN_ATTR.get(marker.type);
  const isList = out.list !== undefined;
  for (const name of Object.keys(attrs)) {
    // What makes the line's structure is its marker's type and containers, never an attr named like a format.
    if (name === own || !isName(name) || STRUCTURE.has(name) || (isList && name === 'indent')) continue;
    const shown = model.lineShown(name, attrs[name]);
    if (shown !== undefined) out[name] = shown;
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
      } else if (TEXTBLOCKS.has(marker.type)) line = formatsOf(marker, stack, model);
      else {
        const embed = embedOfMarker(marker, model);
        ops.push(embed);
      }
      continue;
    }
    line ??= {};
    if (span.type === 'text') {
      const attributes = attributesOf(span.marks, model, 'text');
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
    const attributes = attributesOf(span.marks, model, 'embed');
    if (attributes !== undefined) embed.attributes = { ...attributes, ...embed.attributes };
    ops.push(embed);
  }
  close();
  if (ops.length === 0) ops.push({ insert: '\n' });
  return ops;
};

// The field as Quill shows it

const textblockShown = (marker, attrs, model) => {
  const out = {};
  const own = OWN_ATTR.get(marker.type);
  if (own === 'level') out.level = levelOf(attrs.level);
  else if (own === 'language' && typeof attrs.language === 'string' && attrs.language !== PLAIN) {
    out.language = attrs.language;
  }
  const names = Object.keys(attrs).toSorted();
  for (const name of names) {
    if (name === own || !isName(name) || STRUCTURE.has(name)) continue;
    const shown = model.lineShown(name, attrs[name]);
    if (shown !== undefined) out[name] = shown;
  }
  return out;
};

// A marker as it reads back from a Quill that shows it at its best: the attrs it has formats for, in the form it shows
// them; a block's containers as they are, since a block that left them is another place, never another look.
const markerShown = (marker, model) => {
  if (!isObject(marker)) return marker;
  const { type, isEmbed } = marker;
  const parents = Array.isArray(marker.parents) ? marker.parents : [];
  const attrs = isObject(marker.attrs) ? marker.attrs : {};
  if (isEmbed === false && TEXTBLOCKS.has(type)) {
    return { type, parents, attrs: textblockShown(marker, attrs, model), isEmbed };
  }
  if (isEmbed === false && CONTAINERS.has(type)) {
    const isItem = type === 'list_item' && typeof attrs.checked === 'boolean';
    return { type, parents, attrs: isItem ? { checked: attrs.checked } : containerAttrs(type), isEmbed };
  }
  const { insert, attributes } = embedOfMarker(marker, model);
  const shown = markerOfEmbed(insert, attributes, model);
  return isEmbed === false ? { ...shown, parents } : shown;
};

/**
 * The field's `spans` as they would read back from this Quill, had it shown them at its best: a mark it has no format
 * for left out, as an attr of a node it shows as the same node, a value in the form it shows it. What its document
 * differs from THIS by is a difference; what this differs from the field by is the field's alone, and no edit says it.
 */
const shownOf = (spans, model) => {
  const out = [];
  for (const span of spans) {
    if (span.type === 'block') out.push({ type: 'block', value: markerShown(span.value, model) });
    else if (span.type === 'text') {
      out.push({ type: 'text', text: span.text, marks: marksShown(span.marks, model, false) });
    } else {
      out.push({ type: 'embed', value: markerShown(span.value, model), marks: marksShown(span.marks, model, true) });
    }
  }
  return out;
};

// Two values alike but for their form: a blot keeps its attributes as text.
const isAlike = (a, b) => {
  if (sameJson(a, b)) return true;
  return typeof a !== 'object' && typeof b !== 'object' && String(a) === String(b);
};

// Whether `shown` is the embed `held` but for what its blot keeps no attribute for (an image's title).
const isDropped = (held, shown) => {
  if (!isObject(held) || !isObject(shown)) return false;
  const isPlace = held.isEmbed === shown.isEmbed && sameJson(held.parents, shown.parents);
  if (held.type !== shown.type || !isPlace) return false;
  for (const name of Object.keys(shown.attrs)) {
    if (shown.attrs[name] !== null && !isAlike(held.attrs[name], shown.attrs[name])) return false;
  }
  return true;
};

/**
 * The part of `unfit` — the delta from `spans` (`shownOf`'s) to the document Quill shows — that an embed's blot left
 * out, as a delta of styles; null for none. What a blot has attributes for no registry says: it shows in the document.
 */
const droppedBy = (spans, unfit, model) => {
  const out = [];
  let hasAny = false;
  // The span the delta stands in, and how far into it.
  let at = 0;
  let offset = 0;
  const droppedOf = (span, attributes) => {
    if (span.type === 'text') return undefined;
    const styles = {};
    for (const name of Object.keys(attributes)) {
      const value = attributes[name];
      if (name === 'embed') {
        if (isDropped(span.value, value)) styles.embed = value;
      } else if (model.isUnknown(formatOf(name, model)) && (value === null || isAlike(span.marks?.[name], value))) {
        styles[name] = value;
      }
    }
    return hasKeys(styles) ? styles : undefined;
  };
  for (const op of unfit) {
    if (op.insert !== undefined) continue;
    let left = op.delete ?? op.retain;
    while (left > 0) {
      const span = spans[at];
      const length = span.type === 'text' ? span.text.length : 1;
      const count = Math.min(left, length - offset);
      const attributes = op.attributes === undefined ? undefined : droppedOf(span, op.attributes);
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

module.exports = { quillToSpans, spansToQuill, shownOf, droppedBy };
