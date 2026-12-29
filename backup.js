import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const KEEP = 7;

// 1日1つ、整合性のとれた控えを作る。その日の分があれば何もしない
export function backupDatabase(db, directory, now = new Date()) {
  mkdirSync(directory, { recursive: true });
  const target = join(directory, `chat-${now.toISOString().slice(0, 10)}.db`);
  if (existsSync(target)) return;
  // 途中で止まった控えを完成品と取り違えないよう、書き終えてから名前を付ける
  const temporary = `${target}.tmp`;
  rmSync(temporary, { force: true });
  db.prepare('VACUUM INTO ?').run(temporary);
  renameSync(temporary, target);
  const old = readdirSync(directory).filter((name) => /^chat-\d{4}-\d{2}-\d{2}\.db$/.test(name)).sort().slice(0, -KEEP);
  for (const name of old) rmSync(join(directory, name));
}
