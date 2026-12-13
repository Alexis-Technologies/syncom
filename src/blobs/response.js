'use strict';

// What a URL to an attachment's bytes says of its response (`db.attachments.url()`, a host's `syncom/blob` link): the
// register's type and, for a compressed attachment, its encoding — a browser inflates what says it is deflated, and
// the stored bytes are — and whether a browser may SHOW it. Only what cannot run in the page that links to it is
// shown as it is: a raster image, sound, video. Anything else — HTML, SVG, a script, a PDF with its own scripting,
// a type nobody knows — is a download (`attachment`): a register's type is its writer's word, and a document shown
// under a URL the application hands out is that writer's code in a reader's browser. For the same reason a type
// that is no media type as a header carries one — `type/subtype`, parameters of plain tokens, 255 characters — is
// not said at all: the response is an octet-stream.
//
// A PUBLISHED COPY says the same of itself for good, so what it says names it: `variantOf(said)` is the copy's
// variant — '' for bytes to download that say nothing else (an octet-stream), else 16 hex digits of the SHA-256 of
// the type, the encoding and the disposition. One copy a digest said whatever the first register that asked for it
// said: two records may name the same bytes as two types, and a peer's register decided what a reader of another's
// was served. No requires.

const MEDIA = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:; ?[a-z0-9-]+=[a-z0-9._-]+)*$/i;
const SHOWN = /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)$/;
const MAX_TYPE = 255;
const BYTES = 'application/octet-stream';
const VARIANT = /^[0-9a-f]{16}$/;
const VARIANT_BYTES = 8;
// The variants worked out, by what was said: a sweep asks for one a register, and there are few things to say.
const MAX_VARIANTS = 1024;
const variants = new Map();
const encoder = new TextEncoder();

/** `{ type, encoding?, disposition? }` for a register `{ type, encoding? }`, or for none. */
const responseOf = (entry) => {
  const named = entry === null ? BYTES : entry.type;
  const said = { type: named.length <= MAX_TYPE && MEDIA.test(named) ? named : BYTES };
  if (entry !== null && entry.encoding !== undefined) said.encoding = entry.encoding;
  if (!SHOWN.test(said.type)) said.disposition = 'attachment';
  return said;
};

/** The variant of a copy that says `said` (`responseOf`'s answer): '' or 16 hex digits. */
const variantOf = async (said) => {
  const { type, encoding = '', disposition = '' } = said;
  if (type === BYTES && encoding === '' && disposition !== '') return '';
  const text = `${type}\n${encoding}\n${disposition}`;
  const known = variants.get(text);
  if (known !== undefined) return known;
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(text)));
  let variant = '';
  for (let i = 0; i < VARIANT_BYTES; i++) variant += hash[i].toString(16).padStart(2, '0');
  if (variants.size >= MAX_VARIANTS) variants.clear();
  variants.set(text, variant);
  return variant;
};

/** Whether `value` is a copy's variant: '' or 16 hex digits. */
const isVariant = (value) => value === '' || (typeof value === 'string' && VARIANT.test(value));

module.exports = { responseOf, variantOf, isVariant };
