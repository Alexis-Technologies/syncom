'use strict';

// What a URL to an attachment's bytes says of its response (`db.attachments.url()`, a host's `syncom/blob` link): the
// register's type and, for a compressed attachment, its encoding — a browser inflates what says it is deflated, and
// the stored bytes are — and whether a browser may SHOW it. Only what cannot run in the page that links to it is
// shown as it is: a raster image, sound, video. Anything else — HTML, SVG, a script, a PDF with its own scripting,
// a type nobody knows — is a download (`attachment`): a register's type is its writer's word, and a document shown
// under a URL the application hands out is that writer's code in a reader's browser. For the same reason a type
// that is no media type as a header carries one — `type/subtype`, parameters of plain tokens, 255 characters — is
// not said at all: the response is an octet-stream. No requires.

const MEDIA = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:; ?[a-z0-9-]+=[a-z0-9._-]+)*$/i;
const SHOWN = /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)$/;
const MAX_TYPE = 255;
const BYTES = 'application/octet-stream';

/** `{ type, encoding?, disposition? }` for a register `{ type, encoding? }`, or for none. */
const responseOf = (entry) => {
  const named = entry === null ? BYTES : entry.type;
  const said = { type: named.length <= MAX_TYPE && MEDIA.test(named) ? named : BYTES };
  if (entry !== null && entry.encoding !== undefined) said.encoding = entry.encoding;
  if (!SHOWN.test(said.type)) said.disposition = 'attachment';
  return said;
};

module.exports = { responseOf };
