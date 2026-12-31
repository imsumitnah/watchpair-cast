const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomInt } = require('crypto');
const { WebSocketServer } = require('ws');

const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const rooms = new Map(); // code -> { phone, viewers }

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page);
});
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 * 1024 });

const tell = (room) => {
  const msg = JSON.stringify({ live: !!room.phone, viewers: room.viewers.size });
  for (const v of room.viewers) v.send(msg);
};

wss.on('connection', (ws, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  let code = /^\d{9}$/.test(q.get('code') || '') ? q.get('code') : null;
  ws.on('error', () => {});
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  let room;

  if (q.get('role') === 'cast') {
    room = rooms.get(code);
    if (!room) return ws.close(4000, 'Code not found. Keep the website open and check the code.');
    if (room.phone) return ws.close(4001, 'Another phone is already sharing with this code.');
    room.phone = ws;
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      for (const v of room.viewers) if (v.bufferedAmount < 600000) v.send(data);
    });
  } else {
    while (!code) {
      const c = String(randomInt(100000000, 1000000000));
      if (!rooms.has(c)) code = c;
    }
    if (!rooms.has(code)) rooms.set(code, { phone: null, viewers: new Set() });
    room = rooms.get(code);
    room.viewers.add(ws);
    ws.send(JSON.stringify({ code }));
  }

  ws.on('close', () => {
    if (room.phone === ws) room.phone = null;
    room.viewers.delete(ws);
    if (!room.phone && room.viewers.size === 0) rooms.delete(code);
    else tell(room);
  });
  tell(room);
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 25000).unref();

server.listen(process.env.PORT || 3000);
