'use strict';
// Session persistence (JSON files) + expiry.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
const TTL_MS = Number(process.env.SESSION_TTL_HOURS || 24) * 3600 * 1000;
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const SAVE_DEBOUNCE_MS = 1000;

const sessions = new Map();
const saveTimers = new Map();

const sessionDir = (id) => path.join(SESSIONS_DIR, id);
const isExpired = (s) => Date.now() >= s.expiresAt;
const randomId = () => crypto.randomBytes(16).toString('base64url');

function writeNow(s) {
  const dir = sessionDir(s.id);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, 'session.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify(s));
  fs.renameSync(tmp, path.join(dir, 'session.json'));
}

// Debounced (1s) atomic save.
function save(s) {
  if (saveTimers.has(s.id)) return;
  saveTimers.set(s.id, setTimeout(() => {
    saveTimers.delete(s.id);
    if (sessions.has(s.id)) { try { writeNow(s); } catch (e) { console.error('save failed', e); } }
  }, SAVE_DEBOUNCE_MS));
}

function flushAll() {
  for (const [id, t] of saveTimers) {
    clearTimeout(t);
    const s = sessions.get(id);
    if (s) try { writeNow(s); } catch (e) { console.error('flush failed', e); }
  }
  saveTimers.clear();
}

function remove(id) {
  clearTimeout(saveTimers.get(id));
  saveTimers.delete(id);
  sessions.delete(id);
  fs.rmSync(sessionDir(id), { recursive: true, force: true });
}

// Load sessions from disk; expired or corrupt ones are deleted.
function load() {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  for (const id of fs.readdirSync(SESSIONS_DIR)) {
    let s = null;
    try {
      s = JSON.parse(fs.readFileSync(path.join(sessionDir(id), 'session.json'), 'utf8'));
    } catch { /* unreadable or corrupt: dropped below */ }
    if (s && s.id === id && !isExpired(s)) sessions.set(id, s);
    else fs.rmSync(sessionDir(id), { recursive: true, force: true });
  }
}

// An expired session behaves as not found.
function get(id) {
  const s = sessions.get(id);
  return s && !isExpired(s) ? s : null;
}

function create() {
  const now = Date.now();
  const s = {
    id: randomId(), teacherKey: randomId(),
    createdAt: now, expiresAt: now + TTL_MS,
    decks: [], currentDeck: null, currentSlide: 0, strokes: {}, students: {},
  };
  sessions.set(s.id, s);
  return s;
}

// Deletes expired sessions; returns their ids so the caller can close sockets.
function sweep() {
  const removed = [];
  for (const [id, s] of sessions) {
    if (isExpired(s)) { remove(id); removed.push(id); }
  }
  return removed;
}

module.exports = { DATA_DIR, sessionDir, load, get, create, save, flushAll, remove, sweep };
