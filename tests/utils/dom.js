'use strict';

// A DOM for a test that drives a real editor — Quill — under Node: jsdom's window laid on the globals, ONCE, before
// the editor's module is required (Quill's emitter listens on `document` as it loads). What jsdom lacks and the
// editors read is stubbed: a range's rectangles (Quill's scroll into view, quill-cursors' carets) and ResizeObserver
// (quill-cursors 6). A function, not a side-effect import: a test calls it where it means to, and the lint's
// `import/no-unassigned-import` stays as it is.

const { optional } = require('./optional.js');

let installed = null;

/**
 * jsdom's window as the globals — `window`, `document`, `navigator` and every name the window has that Node lacks —
 * or null where jsdom is not installed. Answers the same window every time.
 */
const installDom = () => {
  if (installed !== null) return installed;
  const jsdom = optional(['jsdom'], () => require('jsdom'));
  if (jsdom === null) return null;
  const { JSDOM } = jsdom;
  const { window } = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
  for (const name of Object.getOwnPropertyNames(window)) {
    if (name in globalThis) continue;
    try {
      Object.defineProperty(globalThis, name, { value: window[name], configurable: true, writable: true });
    } catch {
      // A name the global object will not take: the editors read none of them.
    }
  }
  globalThis.window = window;
  globalThis.document = window.document;
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
  const none = () => ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, x: 0, y: 0 });
  window.Range.prototype.getBoundingClientRect = none;
  window.Range.prototype.getClientRects = () => [];
  window.Element.prototype.scrollIntoView = () => {};
  if (typeof window.ResizeObserver !== 'function') {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    globalThis.ResizeObserver = window.ResizeObserver;
  }
  installed = window;
  return installed;
};

/**
 * An IME over the text node `node`, as a browser runs one: `compositionstart`, the node's text changed in the DOM
 * (`type`), and `compositionend` (`end`) — what the editor hears of the typing comes with the end alone. Each settles
 * once the editor's MutationObserver has run.
 */
const composeIn = (window, node) => {
  const fire = (name) => node.dispatchEvent(new window.CompositionEvent(name, { bubbles: true }));
  const observed = () => new Promise((resolve) => setTimeout(resolve, 3));
  fire('compositionstart');
  return {
    type: async (text) => {
      node.data += text;
      await observed();
    },
    end: async () => {
      fire('compositionend');
      await observed();
    },
  };
};

module.exports = { installDom, composeIn };
