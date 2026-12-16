'use strict';

// What one Quill editor shows, read from its own registry (src/quill/quill.js, at `attach`): an editor made with
// Quill's `formats` has one of its own, which holds those and nothing else. And the placeholders of the rest, put into
// that registry: a blot holding the field's marker as it is. Requires quill/formats.js only.

const { EMBED_BLOT, BLOCK_BLOT } = require('./formats.js');

// A placeholder blot over `Base` (Quill's inline or block embed): the marker its value, a `data-type` to style it by.
const placeholder = (Base, name, tagName) => {
  class Placeholder extends Base {
    static create(value) {
      const node = super.create(value);
      node.setAttribute('data-marker', JSON.stringify(value ?? null));
      if (typeof value?.type === 'string') node.setAttribute('data-type', value.type);
      return node;
    }

    static value(node) {
      try {
        return JSON.parse(node.getAttribute('data-marker'));
      } catch {
        return null;
      }
    }
  }
  Placeholder.blotName = name;
  Placeholder.tagName = tagName;
  Placeholder.className = name;
  return Placeholder;
};

// The placeholders of what an editor has no blot for, put into its own registry once: an inline one for an embed slot,
// a block one for a leaf. An editor made with Quill's `formats` has a registry of its own, which holds nothing else.
const REGISTERED = new WeakSet();
const registerPlaceholders = (Quill, registry) => {
  if (REGISTERED.has(registry)) return;
  registry.register(
    placeholder(Quill.import('blots/embed'), EMBED_BLOT, 'SPAN'),
    placeholder(Quill.import('blots/block/embed'), BLOCK_BLOT, 'DIV'),
  );
  REGISTERED.add(registry);
};

// Quill's own embed blots that are no embed of a document: the caret's, an empty line's, the bases.
const CORE_BLOTS = ['blots/break', 'blots/cursor', 'blots/embed', 'blots/block/embed'];
// How many characters of values are remembered before they are asked about again.
const MAX_KNOWN = 1_000_000;

const isClean = (blot, value) => typeof blot.sanitize !== 'function' || blot.sanitize(value) === value;

// What an editor's registry holds and shows, asked apart from the document: a blot that throws in the midst of a change
// of Quill's leaves the editor apart from the field, and failures in a row stop the binding. `shows(name, value)` is
// the value an embed's blot makes of one and `takes(name, value)` a format's, undefined for one it does not take — an
// image's or a link's `sanitize` makes a URL of another protocol its own, a formula throws where the page has no KaTeX.
const registryOf = (Quill, scroll) => {
  const { EmbedBlot, InlineBlot, Scope } = Quill.import('parchment');
  const BlockEmbed = Quill.import('blots/block/embed');
  const Inline = Quill.import('blots/inline');
  const core = new Set();
  for (const name of CORE_BLOTS) core.add(Quill.import(name));
  const blotOf = (name) => {
    const blot = scroll.query(name);
    return typeof blot === 'function' && blot.prototype instanceof EmbedBlot && !core.has(blot) ? blot : null;
  };
  const kindOf = (name) => {
    const blot = blotOf(name);
    if (blot === null) return null;
    return blot.prototype instanceof BlockEmbed ? 'block' : 'inline';
  };
  // What a name formats: a line, the text in it, nothing (`other`: an embed's or a core blot's name), null for a name
  // the registry has not.
  const scopeOf = (name) => {
    const definition = scroll.query(name);
    if (definition === null) return null;
    const isBlock = scroll.query(name, Scope.BLOCK) !== null;
    if (typeof definition !== 'function') return isBlock ? 'block' : 'inline';
    if (definition !== Inline && definition.prototype instanceof InlineBlot) return 'inline';
    return isBlock && !core.has(definition) ? 'block' : 'other';
  };
  // Each value made once: a formula renders, an image loads, a link is parsed. One that is refused is asked again:
  // KaTeX may load after the editor.
  const known = new Map();
  let size = 0;
  const once = (name, value, make) => {
    const key = JSON.stringify([name, value]);
    if (known.has(key)) return known.get(key);
    let shown;
    try {
      shown = make(value);
    } catch {
      return undefined;
    }
    if (shown === undefined || shown === null || shown === false || shown === '') return undefined;
    if (size > MAX_KNOWN) {
      known.clear();
      size = 0;
    }
    known.set(key, shown);
    size += key.length;
    return shown;
  };
  const shows = (name, value) => {
    const blot = blotOf(name);
    if (blot === null) return undefined;
    return once(name, value, () => (isClean(blot, value) ? blot.value(blot.create(value)) : undefined));
  };
  const takes = (name, value) => {
    const definition = scroll.query(name);
    if (typeof definition !== 'function') {
      return once(name, value, () => {
        const node = scroll.domNode.ownerDocument.createElement('span');
        return definition.add(node, value) ? definition.value(node) : undefined;
      });
    }
    if (!(definition.prototype instanceof InlineBlot)) return value;
    return once(name, value, () =>
      isClean(definition, value) ? definition.formats(definition.create(value), scroll) : undefined,
    );
  };
  return { kindOf, shows, scopeOf, takes };
};

module.exports = { registerPlaceholders, registryOf };
