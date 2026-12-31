const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomInt, randomUUID } = require('crypto');
const { WebSocketServer } = require('ws');

const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
// Optional: set ICE_SERVERS in Render to add a TURN server (JSON array).
let ice = [{ urls: 'stun:stun.l.google.com:19302' }];
try { if (process.env.ICE_SERVERS) ice = JSON.parse(process.env.ICE_SERVERS); }
catch { console.error('ICE_SERVERS is not valid JSON'); }

// Where the group's video is now.
const video = v => v && { video: v.video, playing: v.playing,
  time: v.time + (v.playing ? (Date.now() - v.at) / 1000 : 0) };

const rooms = new Map(); // id -> { id, name, category, max, code, users: Map, phone, timer }
const lobby = new Set();

const clean = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const list = () => ({ type: 'rooms', rooms: [...rooms.values()].map(r => ({
  id: r.id, name: r.name, category: r.category, max: r.max,
  users: [...r.users.values()].map(u => u.name) })) });
const updateLobby = () => { const m = list(); for (const ws of lobby) send(ws, m); };
const toRoom = (room, msg, except) => { for (const u of room.users.values()) if (u.ws !== except) send(u.ws, msg); };
const expire = room => {
  clearTimeout(room.timer);
  room.timer = setTimeout(() => {
    if (room.users.size) return;
    if (room.phone) room.phone.close(4000, 'The group has closed.');
    rooms.delete(room.id);
    updateLobby();
  }, 60000);
};

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page);
});
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 * 1024 });

wss.on('connection', (ws, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  ws.on('error', () => {});
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  const parse = data => { try { return JSON.parse(data) || {}; } catch { return {}; } };

  if (q.get('role') === 'cast') { // the Android app
    const room = [...rooms.values()].find(r => r.code === q.get('code'));
    if (!room) return ws.close(4000, 'Code not found. Stay in the group and check the code.');
    if (room.phone) return ws.close(4001, 'Another phone is already sharing in this group.');
    room.phone = ws;
    toRoom(room, { type: 'phone', live: true });
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      for (const u of room.users.values()) if (u.ws.bufferedAmount < 600000) u.ws.send(data);
    });
    ws.on('close', () => { room.phone = null; toRoom(room, { type: 'phone', live: false }); });
    return;
  }

  if (q.get('role') === 'user') {
    const room = rooms.get(q.get('room'));
    if (!room) return ws.close(4004, 'This group no longer exists.');
    if (room.users.size >= room.max) return ws.close(4005, 'This group is full.');
    const id = randomUUID();
    const user = { ws, name: clean(q.get('name'), 24) || 'Guest' };
    send(ws, { type: 'welcome', id, ice, code: room.code, room: room.name, live: !!room.phone, yt: video(room.yt),
      users: [...room.users].map(([i, u]) => ({ id: i, name: u.name })) });
    room.users.set(id, user);
    clearTimeout(room.timer);
    toRoom(room, { type: 'join', id, name: user.name }, ws);
    updateLobby();
    ws.on('message', data => {
      const m = parse(data);
      if (m.type === 'signal') {
        const to = room.users.get(m.to);
        if (to) send(to.ws, { type: 'signal', from: id, data: m.data });
      } else if (m.type === 'chat' && clean(m.text, 500)) {
        toRoom(room, { type: 'chat', name: user.name, text: clean(m.text, 500) });
      } else if (m.type === 'yt') {
        if (m.video && !/^[\w-]{11}$/.test(m.video)) return;
        room.yt = m.video ? { video: m.video, playing: !!m.playing, time: Math.max(0, +m.time || 0), at: Date.now() } : null;
        toRoom(room, { type: 'yt', yt: video(room.yt) }, ws);
      } else if (m.type === 'state') {
        toRoom(room, { type: 'state', id, sharing: !!m.sharing }, ws);
      }
    });
    ws.on('close', () => {
      room.users.delete(id);
      toRoom(room, { type: 'leave', id });
      if (!room.users.size) expire(room);
      updateLobby();
    });
    return;
  }

  lobby.add(ws);
  send(ws, list());
  ws.on('close', () => lobby.delete(ws));
  ws.on('message', data => {
    const m = parse(data);
    if (m.type !== 'create' || !clean(m.name, 40) || rooms.size >= 200) return;
    let code;
    do code = String(randomInt(100000000, 1000000000)); while ([...rooms.values()].some(r => r.code === code));
    const room = { id: randomUUID().slice(0, 8), name: clean(m.name, 40), category: clean(m.category, 20) || 'Other',
      max: Math.min(8, Math.max(2, parseInt(m.max, 10) || 8)), code, users: new Map(), phone: null };
    rooms.set(room.id, room);
    expire(room);
    send(ws, { type: 'created', id: room.id });
    updateLobby();
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 25000).unref();

server.listen(process.env.PORT || 3000);
