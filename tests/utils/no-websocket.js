'use strict';

const net = require('node:net');

/**
 * A network that lets HTTP through and kills every WebSocket upgrade, as a proxy that knows none does: a server in front
 * of `port`. `upgrades()` counts what it killed.
 */
const withoutWebSocket = async (t, port) => {
  let killed = 0;
  const proxy = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (head) => {
      if (/^upgrade: *websocket/im.test(head.toString('latin1'))) {
        killed++;
        return void socket.destroy();
      }
      const upstream = net.connect(port, '127.0.0.1');
      upstream.on('error', () => socket.destroy());
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
      socket.on('close', () => upstream.destroy());
    });
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  return { port: proxy.address().port, upgrades: () => killed };
};

module.exports = { withoutWebSocket };
