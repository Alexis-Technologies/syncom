'use strict';

// Random text for the ids an instance draws (a log's epoch, a writer's or an election's token, a lock's owner): base
// 36 of the platform's own random bytes (`crypto.getRandomValues`, Node.js and every browser, an insecure context
// too), never `Math.random`, whose stream another instance or a peer can follow. No requires: shared by both halves.

const randomText = (length) => {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(length));
  let text = '';
  for (let i = 0; i < length; i++) text += (bytes[i] % 36).toString(36);
  return text;
};

module.exports = { randomText };
