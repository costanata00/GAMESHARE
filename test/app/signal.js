// A matchmaking server for tests, on this PC only, so they don't depend on the
// public one. It speaks just enough of the PeerJS server's protocol for
// GameShare: hand out IDs, refuse one that's taken, pass messages on.
'use strict';
const crypto = require('node:crypto');
const http = require('node:http');

const TEXT = 1, CLOSE = 8, PING = 9, PONG = 10;

function sendFrame(socket, kind, data) {
  if (socket.destroyed) return;
  const size = data.length < 126 ? Buffer.from([data.length])
    : data.length < 65536 ? Buffer.from([126, data.length >> 8, data.length & 255])
    : Buffer.concat([Buffer.from([127]), u64(data.length)]);
  socket.write(Buffer.concat([Buffer.from([0x80 | kind]), size, data]));
}
function u64(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}
const sendJson = (socket, msg) => sendFrame(socket, TEXT, Buffer.from(JSON.stringify(msg)));

// Calls onText with each whole message; answers pings and goodbyes itself.
function readFrames(socket, onText) {
  let buf = Buffer.alloc(0);
  let parts = []; // a long message can come in several frames
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const last = buf[0] & 0x80, kind = buf[0] & 15;
      let length = buf[1] & 127, at = 2;
      if (length === 126) {
        if (buf.length < 4) return;
        length = buf.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (buf.length < 10) return;
        length = Number(buf.readBigUInt64BE(2));
        at = 10;
      }
      const end = at + 4 + length;
      if (buf.length < end) return;
      const mask = buf.subarray(at, at + 4);
      const data = Buffer.from(buf.subarray(at + 4, end));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(end);
      if (kind === CLOSE) { socket.end(); return; }
      if (kind === PING) sendFrame(socket, PONG, data);
      if (kind > 2) continue;
      parts.push(data);
      if (last) { onText(Buffer.concat(parts).toString()); parts = []; }
    }
  });
}

// -> { url, close() }; url goes in GAMESHARE_SIGNAL.
async function startSignal() {
  const clients = new Map(); // id -> { socket, token }
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    // The page comes from a file, so every answer is a cross-origin one to it.
    const wantsId = new URL(req.url, 'http://x').pathname.endsWith('/peerjs/id');
    res.writeHead(wantsId ? 200 : 404, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain' });
    res.end(wantsId ? crypto.randomUUID() : '');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket, head) => {
    const query = new URL(req.url, 'http://x').searchParams;
    const id = query.get('id'), token = query.get('token');
    socket.on('error', () => {}); // an app that was closed
    socket.on('end', () => socket.end());
    const accept = crypto.createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);

    const taken = clients.get(id);
    if (taken && taken.token !== token) { // the same token is the same app, reconnecting
      sendJson(socket, { type: 'ID-TAKEN', payload: { msg: 'ID is taken' } });
      socket.end();
      return;
    }
    clients.set(id, { socket, token });
    socket.on('close', () => { if (clients.get(id)?.socket === socket) clients.delete(id); });
    readFrames(socket, (text) => {
      const msg = JSON.parse(text);
      if (!msg.dst) return; // a heartbeat
      const to = clients.get(msg.dst);
      if (to) sendJson(to.socket, { ...msg, src: id });
      else if (msg.type === 'OFFER') sendJson(socket, { type: 'EXPIRE', src: msg.dst, dst: id });
    });
    if (head.length) socket.unshift(head);
    sendJson(socket, { type: 'OPEN' });
  });

  await new Promise((done, failed) => server.once('error', failed).listen(0, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${server.address().port}/gs`,
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

module.exports = { startSignal };
