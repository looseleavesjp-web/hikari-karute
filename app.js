import http from 'node:http';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { backupDatabase } from './backup.js';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const LOCK_MS = 5 * 60 * 1000;
const MAX_FAILURES = 10;
const MAX_BODY_BYTES = 64 * 1024;
const PAGE_SIZE = 50;

const STATIC = Object.fromEntries(
  [
    ['/', 'index.html', 'text/html'],
    ['/client.js', 'client.js', 'text/javascript'],
    ['/style.css', 'style.css', 'text/css'],
  ].map(([url, file, type]) => [
    url,
    { type: `${type}; charset=utf-8`, body: readFileSync(new URL(`./public/${file}`, import.meta.url)) },
  ]),
);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 64);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [salt, key] = stored.split(':').map((part) => Buffer.from(part, 'hex'));
  return timingSafeEqual(await scryptAsync(password, salt, 64), key);
}

function text(value, label, max, min = 1) {
  const result = typeof value === 'string' ? value.trim() : '';
  if (result.length < min) throw new HttpError(400, `${label}を入力してください`);
  if (result.length > max) throw new HttpError(400, `${label}は${max}文字以内にしてください`);
  return result;
}

function newPassword(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 200) {
    throw new HttpError(400, 'パスワードは8文字以上にしてください');
  }
  return value;
}

function newLoginId(value) {
  const id = text(value, 'ログインID', 40).toLowerCase();
  if (!/^[a-z0-9._-]+$/.test(id)) {
    throw new HttpError(400, 'ログインIDは半角英数字と . _ - で入力してください');
  }
  return id;
}

async function readJson(req) {
  // JSON以外を拒否し、他サイトのフォームからの送信を防ぐ
  if (!req.headers['content-type']?.startsWith('application/json')) {
    throw new HttpError(415, 'JSON形式で送信してください');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, '送信内容が大きすぎます');
    chunks.push(chunk);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '送信内容を読み取れません');
  }
  if (!data || typeof data !== 'object') throw new HttpError(400, '送信内容を読み取れません');
  return data;
}

export function createApp({ dbPath, secureCookie = false }) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      login_id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rooms (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id INTEGER NOT NULL REFERENCES rooms(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_by_room ON messages(room_id, id);
  `);
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());

  const hasUsers = () => Boolean(db.prepare('SELECT 1 FROM users LIMIT 1').get());
  let setupCode = hasUsers() ? null : randomBytes(8).toString('hex');
  const dummyHash = hashPassword(randomBytes(16).toString('hex'));
  const failures = new Map();
  const streams = new Set();

  const MESSAGE_SELECT = `
    SELECT m.id, m.room_id AS roomId, m.user_id AS userId, u.name AS userName,
           m.body, m.created_at AS createdAt
    FROM messages m JOIN users u ON u.id = m.user_id`;

  function findSession(tokenHash) {
    return db.prepare(`
      SELECT u.id, u.login_id AS loginId, u.name, u.is_admin AS isAdmin
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1
    `).get(tokenHash, Date.now());
  }

  function currentSession(req) {
    const token = /(?:^|;\s*)session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    if (!token) return null;
    const tokenHash = sha256(token);
    const user = findSession(tokenHash);
    return user ? { tokenHash, user: { ...user, isAdmin: Boolean(user.isAdmin) } } : null;
  }

  function setCookie(res, token, maxAge) {
    res.setHeader('Set-Cookie',
      `session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookie ? '; Secure' : ''}`);
  }

  function startSession(res, userId) {
    const token = randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(sha256(token), userId, Date.now() + SESSION_MS);
    setCookie(res, token, SESSION_MS / 1000);
  }

  // 無効になったセッションのリアルタイム接続を切断する
  function dropDeadStreams() {
    for (const stream of streams) {
      if (findSession(stream.tokenHash)) continue;
      // 終了後に書き込まないよう、先に配信先から外す
      streams.delete(stream);
      stream.res.end();
    }
  }

  function broadcast(event, data) {
    for (const { res } of streams) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  const heartbeat = setInterval(() => {
    dropDeadStreams();
    for (const { res } of streams) res.write(': ping\n\n');
  }, 25_000);
  heartbeat.unref();

  function insertUser(loginId, name, passwordHash, isAdmin) {
    try {
      return Number(db.prepare('INSERT INTO users (login_id, name, password, is_admin) VALUES (?, ?, ?, ?)')
        .run(loginId, name, passwordHash, isAdmin ? 1 : 0).lastInsertRowid);
    } catch (error) {
      if (/UNIQUE/.test(error.message)) throw new HttpError(409, 'このログインIDは既に使われています');
      throw error;
    }
  }

  function requireRoom(id) {
    if (!db.prepare('SELECT 1 FROM rooms WHERE id = ?').get(id)) throw new HttpError(404, 'ルームが見つかりません');
  }

  async function setup(req, res) {
    const data = await readJson(req);
    if (!setupCode) throw new HttpError(409, '初期設定は完了しています');
    if (typeof data.code !== 'string' || data.code.trim() !== setupCode) {
      throw new HttpError(403, '初期設定コードが違います');
    }
    const loginId = newLoginId(data.loginId);
    const name = text(data.name, '名前', 40);
    const hash = await hashPassword(newPassword(data.password));
    // 照合中に別の人が登録を終えた場合に備え、もう一度確かめる
    if (!setupCode) throw new HttpError(409, '初期設定は完了しています');
    const id = insertUser(loginId, name, hash, true);
    db.prepare('INSERT OR IGNORE INTO rooms (name) VALUES (?)').run('全体');
    setupCode = null;
    startSession(res, id);
    return { ok: true };
  }

  async function login(req, res) {
    const data = await readJson(req);
    const loginId = text(data.loginId, 'ログインID', 40).toLowerCase();
    const password = typeof data.password === 'string' ? data.password.slice(0, 200) : '';
    const now = Date.now();
    for (const [key, entry] of failures) if (entry.until <= now) failures.delete(key);
    // 公開サーバーでは接続元IPが中継サーバーのものになり、ヘッダーは偽装できるため、IDごとに数える
    const key = loginId;
    const entry = failures.get(key) || { count: 0, until: now + LOCK_MS };
    if (entry.count >= MAX_FAILURES) {
      throw new HttpError(429, 'ログインに続けて失敗しました。5分ほど待ってからお試しください');
    }
    // 同時に大量に試されても数えられるよう、照合前に加算する
    entry.count += 1;
    failures.set(key, entry);
    const user = db.prepare('SELECT id, password FROM users WHERE login_id = ? AND active = 1').get(loginId);
    const ok = await verifyPassword(password, user?.password || (await dummyHash));
    if (!user || !ok) throw new HttpError(401, 'ログインIDまたはパスワードが違います');
    failures.delete(key);
    startSession(res, user.id);
    return { ok: true };
  }

  async function changePassword(req, session) {
    const data = await readJson(req);
    const next = newPassword(data.next);
    const { password } = db.prepare('SELECT password FROM users WHERE id = ?').get(session.user.id);
    if (typeof data.current !== 'string' || !(await verifyPassword(data.current.slice(0, 200), password))) {
      throw new HttpError(400, '現在のパスワードが違います');
    }
    db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await hashPassword(next), session.user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(session.user.id, session.tokenHash);
    dropDeadStreams();
    return { ok: true };
  }

  async function updateUser(req, session, id) {
    const data = await readJson(req);
    if (id === session.user.id) throw new HttpError(400, '自分のアカウントはここでは変更できません');
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) throw new HttpError(404, 'スタッフが見つかりません');
    if (data.password !== undefined) {
      const hash = await hashPassword(newPassword(data.password));
      db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hash, id);
    }
    if (typeof data.active === 'boolean') {
      db.prepare('UPDATE users SET active = ? WHERE id = ?').run(data.active ? 1 : 0, id);
    }
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    dropDeadStreams();
    return { ok: true };
  }

  function listRooms() {
    return db.prepare(`
      SELECT r.id, r.name, m.id AS lastId, m.body AS lastBody, m.created_at AS lastAt, u.name AS lastUser
      FROM rooms r
      LEFT JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE room_id = r.id)
      LEFT JOIN users u ON u.id = m.user_id
      ORDER BY COALESCE(m.id, 0) DESC, r.id
    `).all();
  }

  async function createRoom(req) {
    const name = text((await readJson(req)).name, 'ルーム名', 40);
    try {
      const id = Number(db.prepare('INSERT INTO rooms (name) VALUES (?)').run(name).lastInsertRowid);
      broadcast('room', { id, name });
      return { id, name };
    } catch (error) {
      if (/UNIQUE/.test(error.message)) throw new HttpError(409, '同じ名前のルームがあります');
      throw error;
    }
  }

  function listMessages(roomId, params) {
    requireRoom(roomId);
    const after = Number(params.get('after'));
    if (after) {
      const rows = db.prepare(`${MESSAGE_SELECT} WHERE m.room_id = ? AND m.id > ? ORDER BY m.id LIMIT ?`)
        .all(roomId, after, PAGE_SIZE + 1);
      return { messages: rows.slice(0, PAGE_SIZE), hasMore: rows.length > PAGE_SIZE };
    }
    const before = Number(params.get('before')) || Number.MAX_SAFE_INTEGER;
    const rows = db.prepare(`${MESSAGE_SELECT} WHERE m.room_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`)
      .all(roomId, before, PAGE_SIZE + 1);
    return { messages: rows.slice(0, PAGE_SIZE).reverse(), hasMore: rows.length > PAGE_SIZE };
  }

  async function postMessage(req, session, roomId) {
    const body = text((await readJson(req)).body, 'メッセージ', 4000);
    requireRoom(roomId);
    const { lastInsertRowid } = db.prepare(
      'INSERT INTO messages (room_id, user_id, body, created_at) VALUES (?, ?, ?, ?)',
    ).run(roomId, session.user.id, body, Date.now());
    const message = db.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).get(lastInsertRowid);
    broadcast('message', message);
    return message;
  }

  function openStream(req, res, session) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    const stream = { res, tokenHash: session.tokenHash };
    streams.add(stream);
    res.on('close', () => streams.delete(stream));
  }

  async function handleApi(req, res, url) {
    const route = `${req.method} ${url.pathname}`;
    const session = currentSession(req);
    if (route === 'GET /api/state') return { needsSetup: Boolean(setupCode), me: session?.user || null };
    if (route === 'POST /api/setup') return setup(req, res);
    if (route === 'POST /api/login') return login(req, res);

    if (!session) throw new HttpError(401, 'ログインしてください');
    if (route === 'GET /api/events') return openStream(req, res, session);
    if (route === 'POST /api/logout') {
      await readJson(req);
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(session.tokenHash);
      dropDeadStreams();
      setCookie(res, '', 0);
      return { ok: true };
    }
    if (route === 'POST /api/password') return changePassword(req, session);
    if (route === 'GET /api/rooms') return listRooms();
    if (route === 'POST /api/rooms') return createRoom(req);

    const room = /^\/api\/rooms\/(\d+)\/messages$/.exec(url.pathname);
    if (room && req.method === 'GET') return listMessages(Number(room[1]), url.searchParams);
    if (room && req.method === 'POST') return postMessage(req, session, Number(room[1]));

    if (/^\/api\/users(\/|$)/.test(url.pathname)) {
      if (!session.user.isAdmin) throw new HttpError(403, '管理者だけが操作できます');
      if (route === 'GET /api/users') {
        return db.prepare('SELECT id, login_id AS loginId, name, is_admin AS isAdmin, active FROM users ORDER BY id').all();
      }
      if (route === 'POST /api/users') {
        const data = await readJson(req);
        const loginId = newLoginId(data.loginId);
        const name = text(data.name, '名前', 40);
        return { id: insertUser(loginId, name, await hashPassword(newPassword(data.password)), false) };
      }
      const user = /^\/api\/users\/(\d+)$/.exec(url.pathname);
      if (user && req.method === 'POST') return updateUser(req, session, Number(user[1]));
    }
    throw new HttpError(404, '見つかりません');
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (secureCookie) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'");
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        const result = await handleApi(req, res, url);
        if (res.headersSent) return;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(result));
        return;
      }
      const file = Object.hasOwn(STATIC, url.pathname) && req.method === 'GET' ? STATIC[url.pathname] : null;
      if (!file) throw new HttpError(404, '見つかりません');
      res.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': 'no-cache' });
      res.end(file.body);
    } catch (error) {
      if (!error.status) console.error(error);
      if (res.headersSent) return res.end();
      res.writeHead(error.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: error.status ? error.message : 'サーバーでエラーが起きました' }));
    }
  });

  return {
    server,
    setupCode,
    backup: (directory) => backupDatabase(db, directory),
    async close() {
      clearInterval(heartbeat);
      for (const { res } of streams) res.end();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
      db.close();
    },
  };
}
