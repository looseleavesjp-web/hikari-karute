import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../app.js';

let app, base, admin;

async function call(path, { cookie, data, headers } = {}) {
  const response = await fetch(`${base}/api/${path}`, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { ...(cookie && { cookie }), ...(data !== undefined && { 'content-type': 'application/json' }), ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return {
    status: response.status,
    json: await response.json(),
    cookie: response.headers.get('set-cookie')?.split(';')[0],
  };
}
const login = (loginId, password) => call('login', { data: { loginId, password } });

beforeEach(async () => {
  app = createApp({ dbPath: ':memory:' });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
  const setup = await call('setup', { data: { code: app.setupCode, loginId: 'admin', name: '管理者', password: 'password1' } });
  assert.equal(setup.status, 200);
  admin = setup.cookie;
  await call('users', { cookie: admin, data: { loginId: 'hana', name: '花子', password: 'password2' } });
});
afterEach(() => app.close());

test('初期設定は一度しかできず、コードが必要', async () => {
  const again = await call('setup', { data: { code: app.setupCode, loginId: 'x', name: 'x', password: 'password9' } });
  assert.equal(again.status, 409);
  const fresh = createApp({ dbPath: ':memory:' });
  await new Promise((resolve) => fresh.server.listen(0, '127.0.0.1', resolve));
  const response = await fetch(`http://127.0.0.1:${fresh.server.address().port}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'wrong', loginId: 'x', name: 'x', password: 'password9' }),
  });
  assert.equal(response.status, 403);
  await fresh.close();
});

test('未ログインでは読み書きできない', async () => {
  assert.equal((await call('rooms')).status, 401);
  assert.equal((await call('events')).status, 401);
  assert.equal((await call('rooms/1/messages', { data: { body: 'x' } })).status, 401);
});

test('JSON以外の送信を拒否する', async () => {
  const result = await call('rooms/1/messages', { cookie: admin, data: { body: 'x' }, headers: { 'content-type': 'text/plain' } });
  assert.equal(result.status, 415);
});

test('続けて失敗するとログインを一時停止する', async () => {
  for (let i = 0; i < 10; i++) assert.equal((await login('hana', 'wrong')).status, 401);
  assert.equal((await login('hana', 'password2')).status, 429);
});

test('一般スタッフはスタッフ管理を使えない', async () => {
  const { cookie } = await login('hana', 'password2');
  assert.equal((await call('users', { cookie })).status, 403);
  assert.equal((await call('users/1', { cookie, data: { active: false } })).status, 403);
});

test('メッセージが別のスタッフにリアルタイムで届き、停止すると切断される', async () => {
  const { cookie } = await login('hana', 'password2');
  const stream = await fetch(`${base}/api/events`, { headers: { cookie } });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  await call('rooms/1/messages', { cookie: admin, data: { body: 'おはよう\n<b>テスト</b>' } });
  let received = '';
  while (!received.includes('event: message')) received += (await reader.read()).value;
  const message = JSON.parse(received.match(/event: message\ndata: (.*)/)[1]);
  assert.equal(message.body, 'おはよう\n<b>テスト</b>');
  assert.equal(message.userName, '管理者');

  await call('users/2', { cookie: admin, data: { active: false } });
  while (!(await reader.read()).done);
  assert.equal((await call('rooms', { cookie })).status, 401);
  assert.equal((await login('hana', 'password2')).status, 401);
});

test('履歴を前後にたどれる', async () => {
  for (let i = 1; i <= 60; i++) await call('rooms/1/messages', { cookie: admin, data: { body: `${i}` } });
  const latest = (await call('rooms/1/messages', { cookie: admin })).json;
  assert.equal(latest.hasMore, true);
  assert.deepEqual([latest.messages[0].body, latest.messages.at(-1).body], ['11', '60']);
  const older = (await call(`rooms/1/messages?before=${latest.messages[0].id}`, { cookie: admin })).json;
  assert.deepEqual([older.messages.length, older.hasMore], [10, false]);
  const after = (await call(`rooms/1/messages?after=${older.messages[0].id}`, { cookie: admin })).json;
  assert.deepEqual([after.messages[0].body, after.messages.length, after.hasMore], ['2', 50, true]);
});

test('パスワード変更で他の端末だけログアウトされる', async () => {
  const phone = (await login('hana', 'password2')).cookie;
  const pc = (await login('hana', 'password2')).cookie;
  assert.equal((await call('password', { cookie: pc, data: { current: 'wrong', next: 'password3' } })).status, 400);
  assert.equal((await call('password', { cookie: pc, data: { current: 'password2', next: 'password3' } })).status, 200);
  assert.equal((await call('rooms', { cookie: pc })).status, 200);
  assert.equal((await call('rooms', { cookie: phone })).status, 401);
  assert.equal((await login('hana', 'password3')).status, 200);
});

test('公開時はCookieとHSTSでHTTPSを強制する', async () => {
  const secure = createApp({ dbPath: ':memory:', secureCookie: true });
  await new Promise((resolve) => secure.server.listen(0, '127.0.0.1', resolve));
  const response = await fetch(`http://127.0.0.1:${secure.server.address().port}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: secure.setupCode, loginId: 'x', name: 'x', password: 'password9' }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /; Secure/);
  assert.ok(response.headers.get('strict-transport-security'));
  await secure.close();
});

test('バックアップから読み出せ、新しい7日分だけ残る', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chat-backup-'));
  try {
    for (let day = 1; day <= 8; day++) writeFileSync(join(directory, `chat-2020-01-0${day}.db`), '');
    await call('rooms/1/messages', { cookie: admin, data: { body: '控え' } });
    app.backup(directory);
    app.backup(directory);
    const names = readdirSync(directory).sort();
    assert.equal(names.length, 7);
    assert.equal(names[0], 'chat-2020-01-03.db');
    const copy = new DatabaseSync(join(directory, names.at(-1)), { readOnly: true });
    assert.equal(copy.prepare('SELECT body FROM messages').get().body, '控え');
    copy.close();
  } finally {
    rmSync(directory, { recursive: true });
  }
});
