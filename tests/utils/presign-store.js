'use strict';

// A blobs store that signs URLs, over an HTTP server of this process: what the sync tests of a direct transfer
// (`sync.direct`, `unit({ direct })`) run against, where the S3 store's own tests hold the real presigner. The
// blobs lie in memory (`memoryBlobs`); `presign` hands out URLs of the server, each good for one ticket, and the
// server holds a request to it as a bucket holds a presigned one (probed against a real S3 API, 2026-12-12):
//   PUT  the ticket there and not expired, the length the one signed for, the checksum header and the type as
//        signed (403 otherwise), the body the digest's bytes (400 otherwise); kept under the digest, and its SHA-256
//        told by `check` from then on;
//   GET  the ticket there and not expired (403), the blob there (404); the response's type and disposition as the
//        ticket says, a `Range` honoured.
// `requests` lists what the server was asked; `hazard` bends its next answers. Not a *.test.js: a helper.

const http = require('node:http');
const crypto = require('node:crypto');
const { memoryBlobs } = require('../../src/blobs/blobs.js');

const BINARY = 'application/octet-stream';
const base64Of = (hex) => Buffer.from(hex, 'hex').toString('base64');

/**
 * `createPresignStore(t)` → `{ store, origin, inner, requests, hazard }`; the server closes with the test `t`.
 * `hazard`: `status` (the next request is answered with it), `redirect` (answered 302 to it), `hang` (never
 * answered), `cut` (a GET's body stops halfway and the connection is dropped), `other` (a GET answers other bytes
 * of the same length), `sign` (an error every `presign.put` and `presign.get` rejects with), `lose` (a PUT is
 * answered 200 and nothing of it kept), `publish` (an error every `publication.publish` rejects with).
 */
const createPresignStore = async (t, { publicAccess = null, presigns = true } = {}) => {
  const inner = memoryBlobs();
  // The published copies (`publicAccess`: 'all' or 'marked'; none without it): `<path>\n<digest>` → what the copy
  // says of itself and its bytes, read with no ticket under /public/<path>/<digest>. `copied` is every publish asked.
  const copies = new Map();
  const copied = [];
  const spaces = new Map();
  const tickets = new Map();
  const summed = new Set();
  const requests = [];
  const hazard = {
    status: null,
    redirect: null,
    hang: false,
    cut: false,
    other: false,
    sign: null,
    lose: false,
    publish: null,
  };
  const sockets = new Set();

  const body = async (request) => {
    const parts = [];
    for await (const chunk of request) parts.push(chunk);
    return Buffer.concat(parts);
  };
  const end = (response, seen, status, bytes = null, headers = {}) => {
    seen.status = status;
    response.writeHead(status, headers);
    response.end(bytes);
  };

  const put = async (request, response, ticket, seen) => {
    const { headers } = request;
    const isSigned =
      Number(headers['content-length']) === ticket.length &&
      headers['x-amz-checksum-sha256'] === base64Of(ticket.digest) &&
      headers['content-type'] === BINARY;
    if (!isSigned) {
      request.resume();
      return end(response, seen, 403);
    }
    const bytes = await body(request);
    seen.bytes = bytes.length;
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== ticket.digest) return end(response, seen, 400);
    if (hazard.lose) return end(response, seen, 200);
    const session = await spaces.get(ticket.path).write({ digest: ticket.digest, length: bytes.length });
    await session.write(new Uint8Array(bytes));
    await session.commit(ticket.digest);
    summed.add(`${ticket.path}\n${ticket.digest}`);
    return end(response, seen, 200);
  };

  const get = async (request, response, ticket, seen) => {
    const reading = await spaces.get(ticket.path).read(ticket.digest);
    if (reading === null) return end(response, seen, 404);
    const parts = [];
    for await (const chunk of reading.chunks) parts.push(Buffer.from(chunk));
    let bytes = Buffer.concat(parts);
    if (hazard.other) bytes = Buffer.alloc(bytes.length, 7);
    const headers = { 'content-type': ticket.type ?? BINARY, 'accept-ranges': 'bytes' };
    if (ticket.disposition !== undefined) headers['content-disposition'] = ticket.disposition;
    if (ticket.encoding !== undefined) headers['content-encoding'] = ticket.encoding;
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
    let status = 200;
    if (range !== null) {
      const from = Number(range[1]);
      const to = range[2] === '' ? bytes.length : Math.min(Number(range[2]) + 1, bytes.length);
      headers['content-range'] = `bytes ${from}-${to - 1}/${bytes.length}`;
      bytes = bytes.subarray(from, to);
      status = 206;
    }
    headers['content-length'] = String(bytes.length);
    seen.bytes = bytes.length;
    if (hazard.cut) {
      seen.status = status;
      response.writeHead(status, headers);
      response.write(bytes.subarray(0, Math.floor(bytes.length / 2)), () => request.socket.destroy());
      return undefined;
    }
    return end(response, seen, status, bytes, headers);
  };

  const published = (response, seen, key) => {
    const copy = copies.get(key);
    if (copy === undefined) return end(response, seen, 404);
    const headers = { 'content-type': copy.type, 'cache-control': 'public, max-age=31536000, immutable' };
    if (copy.encoding !== undefined) headers['content-encoding'] = copy.encoding;
    return end(response, seen, 200, copy.bytes, headers);
  };

  const server = http.createServer(async (request, response) => {
    const [, kind, token, digest] = request.url.split('?')[0].split('/');
    if (kind === 'public') {
      const seen = { method: request.method, kind, digest, status: 0, bytes: 0 };
      requests.push(seen);
      return published(response, seen, `${decodeURIComponent(token)}\n${digest}`);
    }
    const seen = { method: request.method, kind, status: 0, bytes: 0, headers: request.headers };
    requests.push(seen);
    try {
      if (hazard.hang) return undefined;
      if (hazard.status !== null) {
        const { status } = hazard;
        hazard.status = null;
        request.resume();
        return end(response, seen, status);
      }
      if (hazard.redirect !== null) {
        request.resume();
        return end(response, seen, 302, null, { location: hazard.redirect });
      }
      const ticket = tickets.get(token);
      const isGood = ticket !== undefined && ticket.kind === kind && Date.now() <= ticket.expires;
      if (!isGood || request.method !== (kind === 'put' ? 'PUT' : 'GET')) {
        request.resume();
        return end(response, seen, 403);
      }
      return await (kind === 'put' ? put : get)(request, response, ticket, seen);
    } catch (error) {
      seen.error = error;
      if (!response.headersSent) end(response, seen, 500);
      return undefined;
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  const ticketFor = (fields, expiresIn) => {
    if (hazard.sign !== null) throw hazard.sign;
    const token = crypto.randomBytes(12).toString('hex');
    tickets.set(token, { ...fields, expires: Date.now() + expiresIn * 1000 });
    return `${origin}/${fields.kind}/${token}?X-Amz-Expires=${expiresIn}`;
  };
  const store = {
    name: 'presigning',
    remove: (path) => inner.remove(path),
    open: async (path) => {
      const blobs = await inner.open(path);
      spaces.set(path, blobs);
      const presign = {
        put: async (digest, { length, expiresIn }) => ({
          url: ticketFor({ kind: 'put', path, digest, length }, expiresIn),
          method: 'PUT',
          headers: { 'content-type': BINARY, 'x-amz-checksum-sha256': base64Of(digest) },
        }),
        get: async (digest, { expiresIn, type, encoding, disposition }) => ({
          url: ticketFor({ kind: 'get', path, digest, type, encoding, disposition }, expiresIn),
        }),
        check: async (digest) => {
          const size = await blobs.size(digest);
          if (size === null) return null;
          return { size, sha256: summed.has(`${path}\n${digest}`) ? digest : null };
        },
      };
      // A copy is named by its blob and, where it says more than "bytes to download", by the variant of what it
      // says: `<digest>` or `<digest>.<variant>` — the name in the URL, and after `<path>\n` the key of `copies`.
      const nameOf = (digest, variant) => (variant === '' ? digest : `${digest}.${variant}`);
      const publication = {
        access: publicAccess,
        url: (digest, variant) => `${origin}/public/${encodeURIComponent(path)}/${nameOf(digest, variant)}`,
        publish: async (digest, { type, encoding, disposition, variant }) => {
          if (hazard.publish !== null) throw hazard.publish;
          const reading = await blobs.read(digest);
          if (reading === null) return null;
          const parts = [];
          for await (const chunk of reading.chunks) parts.push(Buffer.from(chunk));
          copied.push({ path, digest, type, encoding, disposition, variant });
          const said = { bytes: Buffer.concat(parts), type, encoding, disposition };
          copies.set(`${path}\n${nameOf(digest, variant)}`, said);
          return { url: publication.url(digest, variant) };
        },
        unpublish: async (digest, variant) => void copies.delete(`${path}\n${nameOf(digest, variant)}`),
        published: async (digest, variant) => copies.has(`${path}\n${nameOf(digest, variant)}`),
        list: async () => {
          const found = [];
          for (const key of copies.keys()) {
            if (!key.startsWith(`${path}\n`)) continue;
            const name = key.slice(path.length + 1);
            found.push({ digest: name.slice(0, 64), variant: name.slice(65) });
          }
          return found;
        },
      };
      const kept = { ...blobs };
      if (presigns) kept.presign = presign;
      if (publicAccess !== null) kept.publication = publication;
      return kept;
    },
  };
  return { store, origin, inner, requests, hazard, tickets, copies, copied };
};

module.exports = { createPresignStore };
