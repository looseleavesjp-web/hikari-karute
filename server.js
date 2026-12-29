import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createApp } from './app.js';

const port = Number(process.env.PORT || 3000);
const dbPath = process.env.DB_PATH || 'data/chat.db';
mkdirSync(dirname(dbPath), { recursive: true });

const app = createApp({ dbPath, secureCookie: process.env.SECURE_COOKIE === '1' });
app.server.listen(port, () => {
  console.log(`スタッフチャットを起動しました: http://localhost:${port}`);
  if (app.setupCode) console.log(`初期設定コード: ${app.setupCode}`);
});

const backupDir = join(dirname(dbPath), 'backups');
function backup() {
  try {
    app.backup(backupDir);
  } catch (error) {
    console.error('バックアップに失敗しました', error);
  }
}
backup();
setInterval(backup, 60 * 60 * 1000).unref();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => app.close().then(() => process.exit(0)));
}
