'use strict';

// The layout of a Quill document (src/quill/document.js): an index of it as the field's and back. A line's content
// stands at an offset of its own in each — the field holds the markers before it, Quill the `\n` after it. An edit
// inside lines moves the offsets and translates op by op; anything else is the difference of two readings. Requires
// quill/formats.js only.

const { CONTAINERS, TEXTBLOCKS } = require('./formats.js');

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

module.exports = { Layout };
