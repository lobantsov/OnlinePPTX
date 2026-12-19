'use strict';
// PPTX Board server: HTTP API + static files + WebSocket relay. See SPEC.md.
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const store = require('./lib/store');
const { convert } = require('./lib/convert');

const PORT = Number(process.env.PORT || 8080);
const TUNNEL_METRICS_URL = process.env.TUNNEL_METRICS_URL || '';
const SWEEP_INTERVAL_MS = Number(process.env.SWEEP_INTERVAL_MS || 10 * 60 * 1000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_UPLOAD = 50 * 1024 * 1024;
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 3600 * 1000;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2',
};

// ---------- helpers ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
const sendError = (res, status, msg) => sendJson(res, status, { error: msg });

function sendFile(res, file, headers = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return sendError(res, 404, 'Не знайдено');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size, ...headers,
    });
    fs.createReadStream(file).pipe(res);
  });
}

const GONE_PAGE = `<!doctype html><html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Сесія завершилась</title></head>
<body style="font-family:sans-serif;text-align:center;margin-top:20vh"><h1>Сесія завершилась або не існує</h1><p><a href="/">Створити нову сесію</a></p></body></html>`;

function clientIp(req) {
  return req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown';
}

// Rate limit on session creation: 20 per hour per IP.
const creations = new Map(); // ip -> [timestamps]
function rateLimited(ip) {
  const now = Date.now();
  const list = (creations.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length >= RATE_LIMIT) { creations.set(ip, list); return true; }
  list.push(now);
  creations.set(ip, list);
  return false;
}

// Stream the request body into a temp .pptx file, enforcing the size limit.
function readSmallBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function receiveBody(req, dest) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (declared > MAX_UPLOAD) { const e = new Error('too large'); e.status = 413; req.resume(); return reject(e); }
    const out = fs.createWriteStream(dest);
    let size = 0, failed = false;
    const fail = (e) => { if (failed) return; failed = true; out.destroy(); reject(e); };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_UPLOAD) { const e = new Error('too large'); e.status = 413; fail(e); req.destroy(); return; }
      if (!out.write(chunk)) { req.pause(); out.once('drain', () => req.resume()); }
    });
    req.on('end', () => { if (!failed) out.end(() => resolve(size)); });
    req.on('error', fail);
    out.on('error', fail);
  });
}

// Receive an uploaded PPTX and convert it into outDir. Throws an error with .status/.userMessage.
async function ingestPptx(req, outDir) {
  const tmp = path.join(os.tmpdir(), 'up-' + crypto.randomBytes(6).toString('hex') + '.pptx');
  try {
    let size;
    try { size = await receiveBody(req, tmp); }
    catch (e) {
      if (e.status === 413) throw Object.assign(e, { userMessage: 'Файл завеликий (максимум 50 МБ)' });
      throw Object.assign(e, { status: 400, userMessage: 'Не вдалося отримати файл' });
    }
    if (size < 4) throw Object.assign(new Error('empty'), { status: 400, userMessage: 'Файл порожній' });
    const head = Buffer.alloc(4);
    const fh = await fsp.open(tmp, 'r');
    await fh.read(head, 0, 4, 0);
    await fh.close();
    if (head.toString('latin1') !== 'PK\x03\x04') {
      throw Object.assign(new Error('not zip'), { status: 400, userMessage: 'Це не схоже на файл PPTX' });
    }
    try { return await convert(tmp, outDir); }
    catch (e) {
      await fsp.rm(outDir, { recursive: true, force: true }).catch(() => {});
      if (e.code === 'TOO_MANY_SLIDES') throw Object.assign(e, { status: 400, userMessage: 'Забагато слайдів (максимум 200)' });
      console.error('conversion failed:', e.message, e.stderr || '');
      throw Object.assign(e, { status: 500, userMessage: 'Не вдалося конвертувати презентацію. Перевірте, що це коректний PPTX' });
    }
  } finally {
    fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

const decodeName = (req) => {
  try { return decodeURIComponent(req.headers['x-filename'] || '').slice(0, 200) || 'presentation.pptx'; }
  catch { return 'presentation.pptx'; }
};

// ---------- /api/public-url ----------
let tunnelCache = { at: 0, url: null };
async function publicUrl() {
  if (!TUNNEL_METRICS_URL) return null;
  if (Date.now() - tunnelCache.at < 30000) return tunnelCache.url;
  let url = null;
  try {
    const r = await fetch(TUNNEL_METRICS_URL, { signal: AbortSignal.timeout(2000) });
    const j = await r.json();
    if (j && typeof j.hostname === 'string' && j.hostname) url = 'https://' + j.hostname;
  } catch { /* tunnel not available */ }
  tunnelCache = { at: Date.now(), url };
  return url;
}

// ---------- WebSocket state ----------
const sockets = new Map(); // sessionId -> Set<ws>
function broadcast(sessionId, msg, except) {
  const data = JSON.stringify(msg);
  for (const ws of sockets.get(sessionId) || []) {
    if (ws !== except && ws.readyState === 1) ws.send(data);
  }
}
function broadcastPresence(sessionId) {
  const c = { teacher: 0, student: 0 };
  for (const ws of sockets.get(sessionId) || []) c[ws.role]++;
  broadcast(sessionId, { t: 'presence', ...c });
}
const sessionInfo = (s) => ({ id: s.id, expiresAt: s.expiresAt, decks: s.decks, currentDeck: s.currentDeck, currentSlide: s.currentSlide });

// ---------- HTTP routing ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  let m;

  if (req.method === 'GET' && p === '/') return sendFile(res, path.join(PUBLIC_DIR, 'index.html'));

  if (req.method === 'GET' && p.startsWith('/static/')) {
    let rel;
    try { rel = decodeURIComponent(p.slice('/static/'.length)); } catch { return sendError(res, 400, 'Некоректний запит'); }
    const file = path.resolve(PUBLIC_DIR, rel);
    if (rel.includes('\0') || !file.startsWith(PUBLIC_DIR + path.sep)) return sendError(res, 404, 'Не знайдено');
    return sendFile(res, file);
  }

  if (req.method === 'GET' && (m = /^\/s\/([\w-]+)$/.exec(p))) {
    if (!store.get(m[1])) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(GONE_PAGE);
    }
    return sendFile(res, path.join(PUBLIC_DIR, 'board.html'), { 'Cache-Control': 'no-cache' });
  }

  if (req.method === 'GET' && (m = /^\/slides\/([\w-]+)\/([0-9a-f]+)\/(\d+)\.png$/.exec(p))) {
    const s = store.get(m[1]);
    if (!s || !s.decks.some((d) => d.id === m[2])) return sendError(res, 404, 'Не знайдено');
    return sendFile(res, path.join(store.sessionDir(s.id), m[2], m[3] + '.png'), { 'Cache-Control': 'private, max-age=86400' });
  }

  if (req.method === 'GET' && p === '/api/public-url') return sendJson(res, 200, { url: await publicUrl() });

  if (req.method === 'POST' && p === '/api/sessions') {
    if (rateLimited(clientIp(req))) { req.resume(); return sendError(res, 429, 'Забагато спроб. Спробуйте пізніше'); }
    const s = store.create();
    const deckId = crypto.randomBytes(8).toString('hex');
    try {
      const info = await ingestPptx(req, path.join(store.sessionDir(s.id), deckId));
      s.decks.push({ id: deckId, name: decodeName(req), slideCount: info.slideCount, width: info.width, height: info.height });
      s.currentDeck = deckId;
      store.save(s);
      return sendJson(res, 200, { id: s.id, teacherKey: s.teacherKey });
    } catch (e) {
      store.remove(s.id);
      return sendError(res, e.status || 500, e.userMessage || 'Внутрішня помилка сервера');
    }
  }

  if (req.method === 'POST' && (m = /^\/api\/sessions\/([\w-]+)\/decks$/.exec(p))) {
    const s = store.get(m[1]);
    if (!s) { req.resume(); return sendError(res, 404, 'Сесія завершилась або не існує'); }
    if (url.searchParams.get('key') !== s.teacherKey) { req.resume(); return sendError(res, 403, 'Немає доступу'); }
    const deckId = crypto.randomBytes(8).toString('hex');
    try {
      const info = await ingestPptx(req, path.join(store.sessionDir(s.id), deckId));
      if (!store.get(s.id)) { // expired during conversion
        fsp.rm(path.join(store.sessionDir(s.id), deckId), { recursive: true, force: true }).catch(() => {});
        return sendError(res, 404, 'Сесія завершилась або не існує');
      }
      const deck = { id: deckId, name: decodeName(req), slideCount: info.slideCount, width: info.width, height: info.height };
      s.decks.push(deck);
      s.currentDeck = deckId;
      s.currentSlide = 0;
      store.save(s);
      broadcast(s.id, { t: 'deck', deck, decks: s.decks, currentDeck: deckId, currentSlide: 0 });
      return sendJson(res, 200, { deckId });
    } catch (e) {
      return sendError(res, e.status || 500, e.userMessage || 'Внутрішня помилка сервера');
    }
  }

  // Teacher's session list: the browser sends the (id, key) pairs it remembers, the server answers only for valid ones.
  if (req.method === 'POST' && p === '/api/my-sessions') {
    let list;
    try { list = JSON.parse(await readSmallBody(req)); } catch { return sendError(res, 400, 'Некоректний запит'); }
    if (!Array.isArray(list)) return sendError(res, 400, 'Некоректний запит');
    const out = [];
    for (const it of list.slice(0, 50)) {
      const s = it && typeof it.id === 'string' ? store.get(it.id) : null;
      if (!s || it.k !== s.teacherKey) continue;
      const online = { teacher: 0, student: 0 };
      for (const w of sockets.get(s.id) || []) online[w.role] = (online[w.role] || 0) + 1;
      out.push({ id: s.id, createdAt: s.createdAt, expiresAt: s.expiresAt, decks: s.decks.map((d) => d.name), online });
    }
    return sendJson(res, 200, { sessions: out });
  }

  // Teacher deletes a session: data on disk is removed, connected clients are told it ended.
  if (req.method === 'DELETE' && (m = /^\/api\/sessions\/([\w-]+)$/.exec(p))) {
    const s = store.get(m[1]);
    if (!s) return sendError(res, 404, 'Сесія завершилась або не існує');
    if (url.searchParams.get('key') !== s.teacherKey) return sendError(res, 403, 'Немає доступу');
    store.remove(s.id);
    for (const ws of sockets.get(s.id) || []) { try { ws.send(JSON.stringify({ t: 'expired' })); ws.close(); } catch { /* ignore */ } }
    sockets.delete(s.id);
    return sendJson(res, 200, { ok: true });
  }

  sendError(res, 404, 'Не знайдено');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error('request error:', e);
    if (!res.headersSent) sendError(res, 500, 'Внутрішня помилка сервера'); else res.destroy();
  });
});

// ---------- WebSocket ----------
const TOOLS = new Set(['pen', 'eraser', 'line', 'arrow', 'rect', 'ellipse', 'triangle', 'rtriangle']);
const SHAPES = new Set(['line', 'arrow', 'rect', 'ellipse', 'triangle', 'rtriangle']);
const MAX_POINTS = 5000;
const clamp = (v) => Math.min(1.5, Math.max(-0.5, v));

// Returns a cleaned point array or null if invalid.
function cleanPoints(pts, max = MAX_POINTS) {
  if (!Array.isArray(pts) || pts.length === 0 || pts.length > max) return null;
  const out = [];
  for (const p of pts) {
    if (!Array.isArray(p) || p.length !== 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return null;
    out.push([clamp(p[0]), clamp(p[1])]);
  }
  return out;
}

// Validates deck/slide against the session; returns the strokes list for that slide (created lazily) or null.
function slideStrokes(s, msg, create) {
  const deck = s.decks.find((d) => d.id === msg.deck);
  if (!deck || !Number.isInteger(msg.slide) || msg.slide < 0 || msg.slide >= deck.slideCount) return null;
  const key = msg.deck + ':' + msg.slide;
  if (!s.strokes[key] && create) s.strokes[key] = [];
  return s.strokes[key] || [];
}

function handleMessage(ws, s, msg) {
  if (!msg || typeof msg !== 'object') return;
  const sid = s.id;
  switch (msg.t) {
    case 'begin': {
      const list = slideStrokes(s, msg, true);
      const st = msg.stroke;
      if (!list || !st || typeof st !== 'object') return;
      if (typeof st.id !== 'string' || !st.id || st.id.length > 64 || !TOOLS.has(st.tool)) return;
      if (typeof st.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(st.color)) return;
      if (!(typeof st.width === 'number' && st.width > 0 && st.width <= 0.1)) return;
      const points = cleanPoints(st.points, SHAPES.has(st.tool) ? 2 : MAX_POINTS);
      if (!points || (SHAPES.has(st.tool) && points.length !== 2)) return;
      if (list.some((x) => x.id === st.id)) return;
      const stroke = { id: st.id, author: ws.author, tool: st.tool, color: st.color, width: st.width, points };
      list.push(stroke);
      store.save(s);
      broadcast(sid, { t: 'begin', deck: msg.deck, slide: msg.slide, stroke }, ws);
      break;
    }
    case 'append': {
      const list = slideStrokes(s, msg, false);
      const stroke = list && list.find((x) => x.id === msg.id && x.author === ws.author);
      if (!stroke || SHAPES.has(stroke.tool)) return;
      const points = cleanPoints(msg.points, MAX_POINTS);
      if (!points || stroke.points.length + points.length > MAX_POINTS) return;
      stroke.points.push(...points);
      store.save(s);
      broadcast(sid, { t: 'append', deck: msg.deck, slide: msg.slide, id: msg.id, points }, ws);
      break;
    }
    case 'replace': {
      const list = slideStrokes(s, msg, false);
      const stroke = list && list.find((x) => x.id === msg.id && x.author === ws.author);
      if (!stroke || !SHAPES.has(stroke.tool)) return;
      const points = cleanPoints(msg.points, 2);
      if (!points || points.length !== 2) return;
      stroke.points = points;
      store.save(s);
      broadcast(sid, { t: 'replace', deck: msg.deck, slide: msg.slide, id: msg.id, points }, ws);
      break;
    }
    case 'end': {
      const list = slideStrokes(s, msg, false);
      if (!list || !list.some((x) => x.id === msg.id && x.author === ws.author)) return;
      store.save(s);
      broadcast(sid, { t: 'end', deck: msg.deck, slide: msg.slide, id: msg.id }, ws);
      break;
    }
    case 'undo': {
      const list = slideStrokes(s, msg, false);
      if (!list) return;
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].author === ws.author) {
          const [removed] = list.splice(i, 1);
          store.save(s);
          broadcast(sid, { t: 'remove', deck: msg.deck, slide: msg.slide, id: removed.id });
          break;
        }
      }
      break;
    }
    case 'clear': {
      const list = slideStrokes(s, msg, false);
      if (!list) return;
      const key = msg.deck + ':' + msg.slide;
      s.strokes[key] = list.filter((x) => x.author !== ws.author);
      store.save(s);
      broadcast(sid, { t: 'clear', deck: msg.deck, slide: msg.slide, author: ws.author });
      break;
    }
    case 'goto': {
      if (ws.role !== 'teacher') return;
      if (!slideStrokes(s, msg, false)) return;
      s.currentDeck = msg.deck;
      s.currentSlide = msg.slide;
      store.save(s);
      broadcast(sid, { t: 'nav', deck: msg.deck, slide: msg.slide });
      break;
    }
  }
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, url));
});

function onConnection(ws, url) {
  const s = store.get(url.searchParams.get('s') || '');
  if (!s) { ws.send(JSON.stringify({ t: 'expired' })); return ws.close(); }
  const k = url.searchParams.get('k') || '';
  ws.role = k && k === s.teacherKey ? 'teacher' : 'student';
  ws.clientId = crypto.randomBytes(4).toString('hex');
  // Every student gets their own author id (derived from a browser-held random id, so reloads keep their notes)
  // and a stable colour slot; the raw id is never shared with other participants.
  let colorIdx = 0;
  if (ws.role === 'teacher') {
    ws.author = 'teacher';
  } else {
    const raw = /^[\w-]{8,64}$/.test(url.searchParams.get('c') || '') ? url.searchParams.get('c') : crypto.randomBytes(8).toString('hex');
    ws.author = 's-' + crypto.createHash('sha256').update(s.id + raw).digest('hex').slice(0, 10);
    s.students = s.students || {};
    if (!(ws.author in s.students)) {
      s.students[ws.author] = Object.keys(s.students).length;
      store.save(s);
    }
    colorIdx = s.students[ws.author];
  }
  if (!sockets.has(s.id)) sockets.set(s.id, new Set());
  sockets.get(s.id).add(ws);

  ws.send(JSON.stringify({ t: 'init', role: ws.role, author: ws.author, colorIdx, session: sessionInfo(s), strokes: s.strokes }));
  broadcastPresence(s.id);

  ws.on('message', (data) => {
    if (!store.get(s.id)) return;
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    try { handleMessage(ws, s, msg); } catch (e) { console.error('ws handler error', ws.clientId, e); }
  });
  ws.on('close', () => {
    const set = sockets.get(s.id);
    if (set) { set.delete(ws); if (set.size === 0) sockets.delete(s.id); }
    broadcastPresence(s.id);
  });
  ws.on('error', () => {});
}

// ---------- expiry sweeper ----------
function sweep() {
  for (const id of store.sweep()) {
    for (const ws of sockets.get(id) || []) {
      ws.send(JSON.stringify({ t: 'expired' }));
      ws.close();
    }
    sockets.delete(id);
  }
}

store.load();
sweep();
const sweeper = setInterval(sweep, SWEEP_INTERVAL_MS);
sweeper.unref();

server.listen(PORT, () => console.log(`PPTX Board listening on :${PORT}, data in ${store.DATA_DIR}`));

function shutdown() {
  store.flushAll();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
