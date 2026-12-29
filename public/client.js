const $ = (selector) => document.querySelector(selector);
const app = $('#app');
const list = $('#messages');
const scroll = $('#scroll');
const input = $('#body');

let me = null;
let rooms = [];
let roomId = null;
let messages = [];
let hasOlder = false;
let events = null;
const drafts = new Map();

async function api(path, data) {
  let response;
  try {
    response = await fetch(`/api/${path}`, data === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  } catch {
    throw new Error('サーバーに接続できません。通信状況を確認してください');
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && me) location.reload();
    throw new Error(result.error || 'エラーが起きました');
  }
  return result;
}

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function onSubmit(form, action) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = form.querySelector('.error');
    const button = form.querySelector('.primary');
    error.textContent = '';
    button.disabled = true;
    try {
      await action(Object.fromEntries(new FormData(form)));
    } catch (problem) {
      error.textContent = problem.message;
    } finally {
      button.disabled = false;
    }
  });
}

function openDialog(selector) {
  const dialog = $(selector);
  const form = dialog.querySelector('form');
  form.reset();
  form.querySelector('.error').textContent = '';
  dialog.showModal();
  return dialog;
}

for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}

// ---- ログイン ----
function showAuth(needsSetup) {
  $('#auth').hidden = false;
  $('#auth-lead').textContent = needsSetup
    ? '最初の管理者を登録します。初期設定コードは、サーバーを起動した画面に表示されています。'
    : 'ログインしてください。';
  $('#auth-submit').textContent = needsSetup ? '登録して始める' : 'ログイン';
  for (const label of document.querySelectorAll('.setup-only')) {
    label.hidden = !needsSetup;
    label.querySelector('input').required = needsSetup;
  }
  const password = $('#auth-form').elements.password;
  password.autocomplete = needsSetup ? 'new-password' : 'current-password';
  if (needsSetup) password.minLength = 8;
  onSubmit($('#auth-form'), async (data) => {
    await api(needsSetup ? 'setup' : 'login', data);
    location.reload();
  });
}

// ---- ルーム ----
function renderRooms() {
  $('#rooms').replaceChildren(...rooms.map((room) => {
    const button = element('button');
    if (room.id === roomId) button.setAttribute('aria-current', 'true');
    button.append(
      element('strong', '', room.name),
      element('small', '', room.lastId ? `${room.lastUser}: ${room.lastBody}` : 'まだメッセージはありません'),
    );
    button.addEventListener('click', () => openRoom(room.id));
    const item = element('li');
    item.append(button);
    return item;
  }));
}

async function loadRooms() {
  rooms = await api('rooms');
  renderRooms();
}

async function openRoom(id) {
  app.classList.add('in-room');
  if (id === roomId) return;
  if (roomId) drafts.set(roomId, input.value);
  roomId = id;
  messages = [];
  hasOlder = false;
  input.value = drafts.get(id) || '';
  resizeInput();
  $('#send-error').textContent = '';
  $('#room-name').textContent = rooms.find((room) => room.id === id).name;
  renderRooms();
  renderMessages('読み込んでいます…');
  try {
    const page = await api(`rooms/${id}/messages`);
    if (roomId !== id) return;
    hasOlder = page.hasMore;
    addMessages(page.messages);
    scroll.scrollTop = scroll.scrollHeight;
  } catch (error) {
    if (roomId === id) renderMessages(error.message);
  }
}

// ---- メッセージ ----
const dayFormat = new Intl.DateTimeFormat('ja-JP', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' });
const timeFormat = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit' });

function renderMessages(emptyText = 'まだメッセージはありません。最初のメッセージを送りましょう。') {
  let previousDay = '';
  const nodes = [];
  for (const message of messages) {
    const date = new Date(message.createdAt);
    const day = dayFormat.format(date);
    if (day !== previousDay) nodes.push(element('li', 'day', day));
    previousDay = day;
    const mine = message.userId === me.id;
    const item = element('li', mine ? 'message mine' : 'message');
    const meta = element('div', 'meta');
    if (!mine) meta.append(element('span', '', message.userName));
    meta.append(element('time', '', timeFormat.format(date)));
    item.append(meta, element('div', 'bubble', message.body));
    nodes.push(item);
  }
  list.replaceChildren(...nodes);
  $('#older').hidden = !hasOlder;
  $('#empty').hidden = messages.length > 0;
  $('#empty').textContent = emptyText;
}

// 送信の応答とリアルタイム通知の両方から届くため、IDで重複を除く
function addMessages(incoming) {
  const nearBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80;
  const byId = new Map([...messages, ...incoming].map((message) => [message.id, message]));
  messages = [...byId.values()].sort((a, b) => a.id - b.id);
  renderMessages();
  if (nearBottom) scroll.scrollTop = scroll.scrollHeight;
}

function receive(message) {
  const room = rooms.find((item) => item.id === message.roomId);
  if (room && message.id > (room.lastId || 0)) {
    Object.assign(room, { lastId: message.id, lastBody: message.body, lastUser: message.userName });
    rooms.sort((a, b) => (b.lastId || 0) - (a.lastId || 0) || a.id - b.id);
    renderRooms();
  }
  if (message.roomId === roomId) addMessages([message]);
}

// 切断中に届いた分を取り直す
async function catchUp() {
  await loadRooms();
  const id = roomId;
  if (!id) return;
  let after = messages.at(-1)?.id;
  let page;
  do {
    page = await api(`rooms/${id}/messages${after ? `?after=${after}` : ''}`);
    if (roomId !== id) return;
    if (!after) hasOlder = page.hasMore;
    addMessages(page.messages);
    if (!after) return;
    after = page.messages.at(-1)?.id;
  } while (page.hasMore);
}

function connect() {
  events = new EventSource('/api/events');
  events.addEventListener('open', () => {
    $('#offline').hidden = true;
    catchUp().catch(() => {});
  });
  events.addEventListener('error', () => {
    $('#offline').hidden = false;
    // ログアウトやサーバー側の拒否では自動再接続されないため、状態を確認する
    if (events.readyState === EventSource.CLOSED) {
      setTimeout(async () => {
        try {
          const state = await api('state');
          if (!state.me) location.reload();
          else connect();
        } catch {
          connect();
        }
      }, 3000);
    }
  });
  events.addEventListener('message', (event) => receive(JSON.parse(event.data)));
  events.addEventListener('room', () => loadRooms().catch(() => {}));
}

$('#older').addEventListener('click', async (event) => {
  const id = roomId;
  event.target.disabled = true;
  try {
    const page = await api(`rooms/${id}/messages?before=${messages[0].id}`);
    if (roomId !== id) return;
    const fromBottom = scroll.scrollHeight - scroll.scrollTop;
    hasOlder = page.hasMore;
    addMessages(page.messages);
    scroll.scrollTop = scroll.scrollHeight - fromBottom;
  } catch (error) {
    $('#send-error').textContent = error.message;
  } finally {
    event.target.disabled = false;
  }
});

function resizeInput() {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight + 2}px`;
}
input.addEventListener('input', resizeInput);
input.addEventListener('keydown', (event) => {
  // 日本語変換を確定するEnterでは送信しない。スマホではEnterを改行にする
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  if (matchMedia('(pointer: coarse)').matches) return;
  event.preventDefault();
  $('#composer').requestSubmit();
});

let sending = false;
$('#composer').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = roomId;
  const original = input.value;
  if (sending || !id || !original.trim()) return;
  sending = true;
  $('#composer button').disabled = true;
  $('#send-error').textContent = '';
  try {
    const message = await api(`rooms/${id}/messages`, { body: original });
    if (roomId === id) {
      // 送信中に書き足された文字は残す
      if (input.value === original) input.value = '';
      resizeInput();
    } else if (drafts.get(id) === original) {
      drafts.delete(id);
    }
    receive(message);
    if (roomId === id) scroll.scrollTop = scroll.scrollHeight;
  } catch (error) {
    $('#send-error').textContent = `送信できませんでした。${error.message}`;
  } finally {
    sending = false;
    $('#composer button').disabled = false;
    input.focus();
  }
});

// ---- メニュー ----
$('#back').addEventListener('click', () => app.classList.remove('in-room'));
$('#logout').addEventListener('click', async () => {
  try {
    await api('logout', {});
    location.reload();
  } catch (error) {
    alert(error.message);
  }
});

$('#new-room').addEventListener('click', () => openDialog('#room-dialog'));
onSubmit($('#room-dialog form'), async (data) => {
  const room = await api('rooms', data);
  await loadRooms();
  $('#room-dialog').close();
  openRoom(room.id);
});

$('#open-password').addEventListener('click', () => openDialog('#password-dialog'));
onSubmit($('#password-dialog form'), async (data) => {
  await api('password', data);
  $('#password-dialog').close();
});

let resetUser = null;
async function loadUsers() {
  const users = await api('users');
  $('#users').replaceChildren(...users.map((user) => {
    const item = element('li');
    const label = element('span', '', user.name);
    const notes = [user.loginId, user.isAdmin && '管理者', !user.active && '停止中'].filter(Boolean);
    label.append(element('small', '', notes.join('・')));
    item.append(label);
    if (user.id !== me.id) {
      const reset = element('button', '', 'パスワード再設定');
      reset.addEventListener('click', () => {
        resetUser = user;
        $('#reset-title').textContent = `${user.name}さんのパスワード再設定`;
        openDialog('#reset-dialog');
      });
      const toggle = element('button', '', user.active ? '利用を停止' : '利用を再開');
      toggle.addEventListener('click', async () => {
        if (user.active && !confirm(`${user.name}さんの利用を停止しますか?すぐにログアウトされます。`)) return;
        try {
          await api(`users/${user.id}`, { active: !user.active });
          await loadUsers();
        } catch (error) {
          $('#users-dialog .error').textContent = error.message;
        }
      });
      item.append(reset, toggle);
    }
    return item;
  }));
}
$('#open-users').addEventListener('click', () => {
  openDialog('#users-dialog');
  loadUsers().catch((error) => { $('#users-dialog .error').textContent = error.message; });
});
onSubmit($('#users-dialog form'), async (data) => {
  await api('users', data);
  $('#users-dialog form').reset();
  await loadUsers();
});
onSubmit($('#reset-dialog form'), async (data) => {
  await api(`users/${resetUser.id}`, data);
  $('#reset-dialog').close();
});

// ---- 起動 ----
async function start() {
  const state = await api('state');
  if (!state.me) return showAuth(state.needsSetup);
  me = state.me;
  $('#me').textContent = me.name;
  $('#open-users').hidden = !me.isAdmin;
  await loadRooms();
  app.hidden = false;
  // スマホではルーム一覧から始める
  if (rooms.length && !matchMedia('(max-width: 720px)').matches) openRoom(rooms[0].id);
  connect();
}
start().catch((error) => {
  document.body.append(element('p', 'error', error.message));
});
