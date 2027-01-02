const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomInt, randomUUID, randomBytes, createHmac, createHash, timingSafeEqual } = require('crypto');
const { WebSocketServer } = require('ws');

const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
// Optional: set ICE_SERVERS in Render to add a TURN server (JSON array).
let ice = [{ urls: 'stun:stun.l.google.com:19302' }];
try { if (process.env.ICE_SERVERS) ice = JSON.parse(process.env.ICE_SERVERS); }
catch { console.error('ICE_SERVERS is not valid JSON'); }

// Where the group's video is now.
const video = v => v && { video: v.video, by: v.by, playing: v.playing,
  time: v.time + (v.playing ? (Date.now() - v.at) / 1000 : 0) };

const rooms = new Map(); // id -> { id, name, category, max, code, users: Map, phone, timer }
const lobby = new Set();
const reports = []; // newest last, kept until the server restarts
// Follows are kept in memory, keyed by public ID, and reset when the server restarts.
const follows = new Map(); // follower -> Set of followed
const publicId = key => createHash('sha256').update(key).digest('base64url').replace(/[-_]/g, '').slice(0, 12).toUpperCase();
function social(uid) {
  const mine = [...(follows.get(uid) || [])];
  const followers = [...follows].filter(([, set]) => set.has(uid)).map(([id]) => id);
  return { type: 'social', followers: followers.length, following: mine.length,
    friends: mine.filter(id => followers.includes(id)).length, list: mine };
}

const names = new Map(); // public ID -> last seen name, for follower lists
// Looks a plan holder may choose. Anything not on these lists is ignored.
function styleFor(level, raw) {
  let s = {};
  try { s = (typeof raw === 'string' ? JSON.parse(raw) : raw) || {}; } catch {}
  const pick = (value, allowed) => allowed.includes(value) ? value : '';
  if (level < 1) return {};
  return { anim: pick(s.anim, ['float', 'pulse', 'swing']), deco: pick(s.deco, ['crown', 'flower', 'music', 'cap', 'spark']),
    plate: pick(s.plate, ['rose', 'sky', 'mint', 'sun', 'violet']), bio: clean(s.bio, 100),
    ...(level >= 2 ? { group: pick(s.group, ['music', 'movie', 'love', 'nature']), icon: s.icon !== false } : {}) };
}
const clean = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const pinned = r => r.tier >= 2 && Date.now() - r.created < 5 * 60000;
const list = () => ({ type: 'rooms', rooms: [...rooms.values()].sort((a, b) => pinned(b) - pinned(a)).map(r => ({
  pinned: pinned(r), group: r.group || '', icon: r.icon || null,
  id: r.id, name: r.name, category: r.category, max: r.max, locked: r.locked, tier: r.tier || 0, language: r.language, level: r.level,
  users: [...r.users.values()].map(u => ({ name: u.name, picture: u.picture, verified: !!u.sub, style: u.style })) })) });
const updateLobby = () => { const m = list(); for (const ws of lobby) send(ws, m); };
const toRoom = (room, msg, except) => { for (const u of room.users.values()) if (u.ws !== except) send(u.ws, msg); };
const expire = room => {
  clearTimeout(room.timer);
  room.timer = setTimeout(() => {
    if (room.users.size) return;
    if (room.phone) room.phone.close(4000, 'The group has closed.');
    rooms.delete(room.id);
    updateLobby();
  }, room.tier ? 3600000 : 60000);
};

// YouTube search. The key stays on the server (Render > Environment > YOUTUBE_API_KEY).
const cache = new Map(), lastSearch = new Map();
async function search(url, res) {
  const reply = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const room = url.searchParams.get('room'), q = clean(url.searchParams.get('q'), 100).toLowerCase();
  if (!rooms.has(room) || !q) return reply(400, { error: 'Join a group, then search.' });
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) return reply(503, { error: 'Search is not set up yet: add YOUTUBE_API_KEY in Render.' });
  const hit = cache.get(q);
  if (hit && Date.now() - hit.at < 6 * 3600000) return reply(200, { items: hit.items });
  if (Date.now() - (lastSearch.get(room) || 0) < 3000) return reply(429, { error: 'Wait a few seconds, then search again.' });
  lastSearch.set(room, Date.now());
  try {
    const r = await fetch('https://www.googleapis.com/youtube/v3/search?' + new URLSearchParams({
      part: 'snippet', type: 'video', videoEmbeddable: 'true', safeSearch: 'moderate', maxResults: '10', q, key }),
      { signal: AbortSignal.timeout(10000) });
    const data = await r.json();
    if (!r.ok) {
      const reason = data.error?.errors?.[0]?.reason || String(r.status);
      console.error('YouTube search failed:', reason);
      return reply(502, { error: /quota|rateLimit/i.test(reason)
        ? "Today's search limit is used up. You can still paste a link."
        : 'YouTube search failed. Check the API key.' });
    }
    const items = (data.items || []).map(i => ({ id: i.id.videoId, title: i.snippet.title,
      channel: i.snippet.channelTitle, thumb: i.snippet.thumbnails?.medium?.url }));
    if (cache.size >= 200) cache.delete(cache.keys().next().value);
    cache.set(q, { at: Date.now(), items });
    reply(200, { items });
  } catch {
    reply(502, { error: 'YouTube did not answer. Try again.' });
  }
}

// VIP codes carry their own expiry and signature, so no database is needed.
const secret = process.env.VIP_SECRET || '';
const same = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
const sign = body => createHmac('sha256', secret).update(body).digest('hex').slice(0, 16);
function vipUntil(code) {
  const [day, id, mac] = String(code || '').trim().toLowerCase().split('-');
  if (secret.length < 12 || !mac || !same(mac, sign(day + '-' + id))) return 0;
  const until = parseInt(day, 36) * 86400000;
  return until > Date.now() ? until : 0;
}

// Three plans. Without a UPI_ID they are free; with one, they need a paid code.
const plans = ['Bronze', 'Silver', 'Gold'];
const prices = String(process.env.VIP_PRICES || '99,199,499').split(',').map(Number);
const free = () => !process.env.UPI_ID;
const tier = n => [1, 2, 3].includes(+n) ? +n : 0;
const codeTier = code => vipUntil(code) ? tier(String(code).trim().split('-')[1][0]) || 1 : 0;

// Lifetime verification: a signature tied to the buyer's Google account, no expiry.
const passFor = sub => secret.length >= 12 && sub ? sign('verified:' + sub) : '';

let wrong = 0;
setInterval(() => { wrong = 0; }, 600000).unref();

function vip(req, url, res) {
  const reply = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === '/vip/info') {
    return reply(200, { upi: process.env.UPI_ID || '', name: process.env.UPI_NAME || 'Watchpair',
      plans: plans.map((plan, i) => ({ name: plan, price: prices[i] || 0 })), free: free(), days: 30, contact: process.env.SUPPORT_CONTACT || '' });
  }
  if (req.method !== 'POST') return reply(405, {});
  let text = '';
  req.on('data', d => { text += d; if (text.length > 1000) req.destroy(); });
  req.on('end', () => {
    let m; try { m = JSON.parse(text) || {}; } catch { m = {}; }
    if (url.pathname === '/vip/check') {
      const until = vipUntil(m.code);
      return reply(200, { until, tier: codeTier(m.code), pass: until ? passFor(session(m.session)?.s) : '' });
    }
    if (url.pathname !== '/vip/new' && url.pathname !== '/vip/reports') return reply(404, {});
    if (secret.length < 12) return reply(503, { error: 'Set VIP_SECRET (12+ characters) in Render.' });
    if (wrong >= 10) return reply(429, { error: 'Too many wrong tries. Wait 10 minutes.' });
    if (!same(String(m.key || ''), secret)) { wrong++; return reply(403, { error: 'Wrong secret.' }); }
    if (url.pathname === '/vip/reports') return reply(200, { reports });
    const days = 30; // plans are bought month by month
    const body = (Math.ceil(Date.now() / 86400000) + days).toString(36) + '-' + (tier(m.tier) || 1) + randomBytes(3).toString('hex');
    reply(200, { code: body + '-' + sign(body) });
  });
}

const admin = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>VIP codes</title>
<body style="font:16px system-ui;padding:16px"><h3>Make a VIP code</h3>
<p>Check that the money arrived in your bank or UPI app first.</p>
<form><input type="password" id="key" placeholder="VIP secret" required> <select id="tier"><option value="1">Bronze</option><option value="2">Silver</option><option value="3">Gold</option></select> (30 days)
<button>Make code</button></form><p id="out" style="font:20px monospace;word-break:break-all"></p>
<button type="button" id="see">View reports</button><pre id="list" style="white-space:pre-wrap"></pre>
<script>document.querySelector('form').onsubmit=async e=>{e.preventDefault();
const r=await (await fetch('/vip/new',{method:'POST',body:JSON.stringify({key:key.value,tier:tier.value})})).json();
out.textContent=r.code||r.error}
see.onclick=async()=>{const r=await (await fetch('/vip/reports',{method:'POST',body:JSON.stringify({key:key.value})})).json();
list.textContent=r.error||r.reports.map(x=>x.at+' | '+x.room+'\\n'+x.by+' reported '+x.about+': '+x.reason).reverse().join('\\n\\n')||'No reports.'}</script>`;

const manages = (room, id) => { const u = room.users.get(id); return !!u && (room.owner === id || u.level === 3 || u.co); };
const coOwners = room => [...room.users.keys()].filter(i => i !== room.owner && manages(room, i));
const keys = u => [u.device, u.sub].filter(Boolean);
const may = (room, id, what) => room.set[what] === 'all' || manages(room, id);
// Nobody can act on the owner or a 3-star; co-owners cannot act on each other.
const canModerate = (room, by, to) => by !== to && room.users.has(to) && to !== room.owner &&
  room.users.get(to).level < 3 && manages(room, by) && (room.owner === by || !manages(room, to));
const details = room => ({ owner: room.owner, co: coOwners(room), locked: room.locked, set: room.set,
  muted: [...room.users].filter(([, u]) => u.muted).map(([i]) => i),
  name: room.name, category: room.category, max: room.max });
const newCode = () => {
  let code;
  do code = String(randomInt(100000000, 1000000000)); while ([...rooms.values()].some(r => r.code === code));
  return code;
};
// A new phone code disconnects the phone and shuts out anyone holding the old one.
function resetPhone(room) {
  room.code = newCode();
  if (room.phone) room.phone.close(4000, 'The owner stopped phone sharing.');
}

function moderate(room, id, m) {
  const boss = room.owner === id, target = room.users.get(m.id);
  const stopShare = (i, u) => {
    u.sharing = false;
    send(u.ws, { type: 'stopshare' });
    toRoom(room, { type: 'state', id: i, sharing: false }, u.ws);
  };
  if (m.type === 'kick' || m.type === 'ban') {
    if (!canModerate(room, id, m.id)) return;
    // A kicked person stays out until the owner or a co-owner takes them off the list.
    room.kicked.set(target.uid, { name: target.name, keys: keys(target) });
    target.ws.close(4010, 'You were kicked from this group.');
    return ownerChanged(room);
  }
  if (m.type === 'unkick') room.kicked.delete(String(m.uid));
  else if (m.type === 'mute') {
    if (!canModerate(room, id, m.id)) return;
    target.muted = !!m.on;
    for (const k of keys(target)) room.muted[m.on ? 'add' : 'delete'](k);
  } else if (m.type === 'delete') return toRoom(room, { type: 'delete', msg: String(m.msg) });
  else if (m.type === 'stopshare') {
    if (m.id === 'phone') resetPhone(room);
    else if (canModerate(room, id, m.id)) return stopShare(m.id, target);
    else return;
  } else if (m.type === 'appoint') {
    if (!boss || !target || m.id === id) return;
    target.co = !!m.on;
    for (const k of keys(target)) room.appointed[m.on ? 'add' : 'delete'](k);
  } else if (m.type === 'set') {
    const allowed = { chat: ['on', 'slow', 'off'], share: ['all', 'managers'], yt: ['all', 'managers'] };
    if (!allowed[m.key]?.includes(m.value)) return;
    room.set[m.key] = m.value;
    if (m.key === 'share' && m.value === 'managers') {
      resetPhone(room);
      for (const [i, u] of room.users) if (u.sharing && !manages(room, i)) stopShare(i, u);
    }
  } else if (m.type === 'edit') {
    if (!boss || !clean(m.name, 40)) return;
    room.name = clean(m.name, 40);
    room.category = clean(m.category, 20) || 'Other';
    room.max = Math.min(8, Math.max(2, parseInt(m.max, 10) || 8));
    updateLobby();
  } else return;
  ownerChanged(room);
}
const tellOwner = (room, msg) => { for (const [i, u] of room.users) if (manages(room, i)) send(u.ws, msg); };
function ownerChanged(room) {
  toRoom(room, { type: 'owner', ...details(room) });
  tellOwner(room, { type: 'kicklist', list: [...room.kicked].map(([uid, x]) => ({ uid, name: x.name })) });
  for (const [i, u] of room.users) send(u.ws, { type: 'code', code: may(room, i, 'share') ? room.code : '' });
  for (const [id, p] of room.pending) tellOwner(room, { type: 'request', id, name: p.name, full: p.extra });
}

// The creator's choices dress the group card.
function groupLook(room, user) {
  if (user.uid !== room.creator) return;
  room.group = user.style.group || '';
  room.icon = user.style.icon ? { picture: user.picture, name: user.name.replace(/^★+ /, '').replace(/ ✔$/, '') } : null;
}

function admit(room, id, user) {
  room.pending.delete(id);
  if (room.users.size >= (user.extra ? 8 : room.max)) return user.ws.close(4005, 'This group is full.');
  const others = [...room.users].map(([i, u]) => ({ id: i, name: u.name, picture: u.picture, uid: u.uid, signed: u.signed, hand: !!u.hand, style: u.style }));
  // 3 stars take over, unless the owner already has 3 stars: then they are co-owner
  const takeOver = !room.owner || (user.level === 3 && room.users.get(room.owner).level < 3);
  room.users.set(id, user);
  if (room.tier === undefined) { // the creator is first in: their plan styles the room card
    room.tier = user.level;
    room.creator = user.uid;
    if (room.tier >= 2) setTimeout(updateLobby, 5 * 60000 + 500).unref(); // unpin
  }
  groupLook(room, user);
  names.set(user.uid, user.name);
  user.muted = user.level < 3 && keys(user).some(k => room.muted.has(k));
  user.co = keys(user).some(k => room.appointed.has(k));
  if (takeOver) room.owner = id;
  send(user.ws, { type: 'welcome', style: user.style, id, ice, signedIn: user.signed, uid: user.uid, level: user.level, lounge: user.level >= 1 ? room.lounge : [], pass: user.pass, code: may(room, id, 'share') ? room.code : '', live: !!room.phone,
    yt: video(room.yt), users: others, ...details(room) });
  send(user.ws, social(user.uid));
  clearTimeout(room.timer);
  toRoom(room, { type: 'join', style: user.style, id, name: user.name, picture: user.picture, uid: user.uid, signed: user.signed }, user.ws);
  if (takeOver || manages(room, id) || user.muted) ownerChanged(room);
  tellOwner(room, { type: 'cancel', id });
  updateLobby();
}

// Google sign-in. Google checks the token; we then issue our own signed session.
const sessionKey = process.env.SESSION_SECRET || process.env.VIP_SECRET || randomBytes(32).toString('hex');
const signSession = body => createHmac('sha256', sessionKey).update('session:' + body).digest('base64url');
function session(token) {
  const [body, mac] = String(token || '').split('.');
  if (!mac || !same(mac, signSession(body))) return null;
  const s = JSON.parse(Buffer.from(body, 'base64url').toString());
  return s.e > Date.now() ? s : null;
}

function auth(req, url, res) {
  const reply = (status, data) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  const clientId = process.env.GOOGLE_CLIENT_ID || '';
  if (url.pathname === '/auth/config') return reply(200, { clientId });
  if (url.pathname === '/auth/check' && req.method === 'POST') {
    let token = '';
    req.on('data', d => { token += d; if (token.length > 2000) req.destroy(); });
    return req.on('end', () => reply(200, { ok: !!session(token) }));
  }
  if (url.pathname !== '/auth/google' || req.method !== 'POST' || !clientId) return reply(404, {});
  let text = '';
  req.on('data', d => { text += d; if (text.length > 5000) req.destroy(); });
  req.on('end', async () => {
    try {
      const { credential } = JSON.parse(text);
      const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential),
        { signal: AbortSignal.timeout(10000) });
      const t = await r.json();
      if (!r.ok || t.aud !== clientId || !/^(https:\/\/)?accounts\.google\.com$/.test(t.iss) || t.exp * 1000 < Date.now()) {
        return reply(401, { error: 'Google sign-in failed.' });
      }
      const name = clean(t.name, 24) || 'Google user';
      const picture = /^https:\/\/[a-z0-9-]+\.googleusercontent\.com\//.test(t.picture) ? t.picture : '';
      const body = Buffer.from(JSON.stringify({ s: t.sub, n: name, p: picture, e: Date.now() + 7 * 86400000 })).toString('base64url');
      reply(200, { token: body + '.' + signSession(body), name, picture });
    } catch {
      reply(502, { error: 'Could not reach Google. Try again.' });
    }
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/search') return search(url, res);
  if (url.pathname.startsWith('/auth/')) return auth(req, url, res);
  if (url.pathname.startsWith('/vip/')) return vip(req, url, res);
  if (url.pathname === '/admin') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(admin);
  }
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
    const id = randomUUID();
    const level = codeTier(q.get('vip')) || (free() ? tier(q.get('plan')) : 0);
    const login = session(q.get('session'));
    let name = clean((login?.n || q.get('name'))?.replace(/[★⭐👑🛡✔✓✅☑]/gu, ''), 24) || 'Guest';
    // only a paid code earns the tick; free plans do not
    const pass = passFor(login?.s);
    const verified = !!pass && (!!codeTier(q.get('vip')) || same(String(q.get('pass') || ''), pass));
    if (level) name = '★'.repeat(level) + ' ' + name;
    if (verified || level) name += ' ✔'; // any active plan counts; lifetime needs a paid code
    const device = clean(q.get('device'), 60);
    const uid = publicId(login?.s ? 'g:' + login.s : 'd:' + (device || id));
    const full = room.users.size >= room.max;
    if (full && level < 1) return ws.close(4005, 'This group is full.');
    const user = { ws, name, level, uid, style: styleFor(level, q.get('style')), extra: full, pass: verified ? pass : '', signed: !!login, picture: login?.p || '', device: device && 'd:' + device, sub: login?.s ? 'g:' + login.s : '' };
    if (level < 3 && [...room.kicked.values()].some(x => x.keys.some(k => keys(user).includes(k)))) {
      return ws.close(4011, 'You were kicked. Ask the owner to remove you from the kick list.');
    }
    ws.on('message', data => {
      const m = parse(data);
      if (!room.users.has(id)) return; // still waiting for the owner
      if (m.type === 'lock' && manages(room, id)) {
        room.locked = !!m.locked;
        if (!room.locked) for (const [i, p] of [...room.pending]) if (!p.extra) admit(room, i, p);
        ownerChanged(room);
        updateLobby();
      } else if (m.type === 'answer' && manages(room, id)) {
        const p = room.pending.get(m.id);
        if (!p) return;
        if (m.ok && p.extra && room.users.size >= 8) return send(ws, { type: 'notice', text: 'Calls hold 8 people. Accept after someone leaves.' });
        if (m.ok) admit(room, m.id, p);
        else { room.pending.delete(m.id); tellOwner(room, { type: 'cancel', id: m.id }); p.ws.close(4006, 'The owner declined your request.'); }
      } else if (m.type === 'signal') {
        const to = room.users.get(m.to);
        if (to) send(to.ws, { type: 'signal', from: id, data: m.data });
      } else if (m.type === 'pchat' && clean(m.text, 500)) { // Premium Chat: plan holders only
        const boss = manages(room, id);
        if (user.level < 1) return;
        const refuse = text => send(ws, { type: 'pnotice', text });
        if (!boss && room.set.chat === 'off') return refuse('Chat is turned off by the owner.');
        const wait = room.set.chat === 'slow' && !boss ? 10000 : 500;
        if (Date.now() - user.lastPremium < wait) return refuse('Wait a moment before sending again.');
        user.lastPremium = Date.now();
        const post = { msg: randomUUID(), by: user.uid, name: user.name, picture: user.picture, text: clean(m.text, 500), at: Date.now() };
        room.lounge.push(post);
        if (room.lounge.length > 50) room.lounge.shift();
        for (const u of room.users.values()) if (u.level >= 1) send(u.ws, { type: 'pchat', ...post });
      } else if (m.type === 'pdelete') {
        const i = room.lounge.findIndex(p => p.msg === m.msg);
        if (i < 0 || user.level < 1 || (room.lounge[i].by !== user.uid && !manages(room, id))) return;
        room.lounge.splice(i, 1);
        for (const u of room.users.values()) if (u.level >= 1) send(u.ws, { type: 'pdelete', msg: m.msg });
      } else if (m.type === 'pm' && clean(m.text, 500)) {
        const other = room.users.get(m.to);
        if (!other || m.to === id || Date.now() - (user.lastPm || 0) < 500) return;
        user.lastPm = Date.now();
        const text = clean(m.text, 500);
        send(other.ws, { type: 'pm', with: id, name: user.name, text, mine: false });
        send(ws, { type: 'pm', with: m.to, name: user.name, text, mine: true });
      } else if (m.type === 'report') {
        const other = room.users.get(m.id);
        if (!other || m.id === id || Date.now() - (user.lastReport || 0) < 10000) return;
        user.lastReport = Date.now();
        reports.push({ at: new Date().toISOString(), room: room.name, by: user.name + ' (' + user.uid + ')',
          about: other.name + ' (' + other.uid + ')', reason: clean(m.reason, 200) || 'No reason given' });
        if (reports.length > 200) reports.shift();
        tellOwner(room, { type: 'notice', text: user.name + ' reported ' + other.name + '.' });
      } else if (m.type === 'clearchat' && manages(room, id)) {
        const uid = String(m.uid);
        room.lounge = room.lounge.filter(p => p.by !== uid);
        toRoom(room, { type: 'clearchat', uid });
      } else if (m.type === 'hand' || (m.type === 'lowerhand' && manages(room, id))) {
        const who = m.type === 'hand' ? id : m.id, other = room.users.get(who);
        if (!other) return;
        other.hand = m.type === 'hand' && !!m.up;
        toRoom(room, { type: 'hand', id: who, up: other.hand });
      } else if (m.type === 'transfer' && room.owner === id && m.id !== id && room.users.has(m.id)) {
        room.owner = m.id;
        ownerChanged(room);
      } else if (m.type === 'chat' && clean(m.text, 500)) {
        const boss = manages(room, id);
        if (!boss && room.set.chat === 'off') return send(ws, { type: 'notice', text: 'Chat is turned off.' });
        if (!boss && room.set.chat === 'slow' && Date.now() - user.lastChat < 10000) {
          return send(ws, { type: 'notice', text: 'Slow mode: wait 10 seconds between messages.' });
        }
        user.lastChat = Date.now();
        toRoom(room, { type: 'chat', msg: randomUUID(), by: user.uid, name: user.name, picture: user.picture, text: clean(m.text, 500) });
      } else if (m.type === 'yt') {
        if (!may(room, id, 'yt')) return send(ws, { type: 'yt', yt: video(room.yt) });
        if (m.video && !/^[\w-]{11}$/.test(m.video)) return;
        room.yt = m.video ? { video: m.video, by: room.yt?.video === m.video ? room.yt.by : id, playing: !!m.playing, time: Math.max(0, +m.time || 0), at: Date.now() } : null;
        toRoom(room, { type: 'yt', yt: video(room.yt) }, ws);
      } else if (m.type === 'state') {
        if (m.sharing && !may(room, id, 'share')) return send(ws, { type: 'stopshare' });
        user.sharing = !!m.sharing;
        toRoom(room, { type: 'state', id, sharing: user.sharing,
          screen: clean(m.screen, 80), cam: clean(m.cam, 80) }, ws);
      } else if (m.type === 'follow') {
        const other = [...room.users.values()].find(u => u.uid === m.uid);
        if (!user.signed || !other?.signed || other.uid === user.uid) return;
        if (!follows.has(user.uid)) follows.set(user.uid, new Set());
        if (m.on && user.level < 1 && follows.get(user.uid).size >= 100) {
          return send(ws, { type: 'notice', text: 'You can follow 100 people. VIP removes the limit.' });
        }
        follows.get(user.uid)[m.on ? 'add' : 'delete'](other.uid);
        send(ws, social(user.uid));
        send(other.ws, social(other.uid));
      } else if (m.type === 'followers' && user.level >= 1) {
        send(ws, { type: 'followers', list: [...follows].filter(([, set]) => set.has(user.uid))
          .map(([uid]) => ({ uid, name: names.get(uid) || uid })) });
      } else if (m.type === 'removefollower' && user.level >= 1) {
        const uid = String(m.uid);
        follows.get(uid)?.delete(user.uid);
        send(ws, social(user.uid));
        for (const u of room.users.values()) if (u.uid === uid) send(u.ws, social(uid));
      } else if (m.type === 'style' && user.level >= 1) {
        if (Date.now() - (user.lastStyle || 0) < 500) return;
        user.lastStyle = Date.now();
        user.style = styleFor(user.level, m.style);
        groupLook(room, user);
        toRoom(room, { type: 'style', id, style: user.style });
        updateLobby();
      } else if (manages(room, id)) {
        moderate(room, id, m);
      }
    });
    ws.on('close', () => {
      if (room.pending.delete(id)) return tellOwner(room, { type: 'cancel', id });
      if (!room.users.delete(id)) return;
      toRoom(room, { type: 'leave', id });
      if (room.owner === id) { // highest plan next, then whoever has been here longest
        const rank = u => u.level === 3 ? 4 : u.co ? 3 : u.level;
        room.owner = [...room.users].sort((x, y) => rank(y[1]) - rank(x[1]))[0]?.[0] || null;
        if (room.owner) ownerChanged(room);
      }
      if (!room.users.size) {
        room.locked = false;
        for (const p of room.pending.values()) p.ws.close(4006, 'Everyone left. Try joining again.');
        room.pending.clear();
        expire(room);
      }
      updateLobby();
    });

    // 2 and 3 stars walk into a locked group; 1 star asks; others stay out.
    if (!full && (!room.locked || level >= 2)) return admit(room, id, user);
    if (level < 1) return ws.close(4007, 'This group is locked. Get Bronze to ask to join.');
    if (room.pending.size >= 10) return ws.close(4008, 'Too many people are waiting. Try later.');
    room.pending.set(id, user);
    send(ws, { type: 'waiting' });
    tellOwner(room, { type: 'request', id, name, full });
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
    const room = { id: randomUUID().slice(0, 8), created: Date.now(), name: clean(m.name, 40),
      language: clean(m.language, 20) || 'English', level: clean(m.level, 20) || 'Any Level', category: clean(m.category, 20) || 'Other',
      max: Math.min(8, Math.max(2, parseInt(m.max, 10) || 8)), code, users: new Map(), phone: null,
      owner: null, locked: false, pending: new Map(), lounge: [],
      set: { chat: 'on', share: 'all', yt: 'all' }, kicked: new Map(), muted: new Set(), appointed: new Set() };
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
