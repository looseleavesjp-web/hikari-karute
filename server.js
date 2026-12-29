import { mkdirSync } from 'node:fs';
import { createApp } from './app.js';

const port = Number(process.env.PORT || 3000);
const dbPath = process.env.DB_PATH || 'data/chat.db';
if (!process.env.DB_PATH) mkdirSync('data', { recursive: true });

const app = createApp({ dbPath, secureCookie: process.env.SECURE_COOKIE === '1' });
app.server.listen(port, () => {
  console.log(`スタッフチャットを起動しました: http://localhost:${port}`);
  if (app.setupCode) console.log(`初期設定コード: ${app.setupCode}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => app.close().then(() => process.exit(0)));
}
