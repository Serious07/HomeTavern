/**
 * Проверка шага §18: индексы по чату в messages и чтение окна.
 *
 * Запуск (только на копии базы, из её каталога):
 *
 *   cp <копия-базы> hometavern.db
 *   cd <каталог-с-копией>
 *   TS_NODE_PROJECT=<repo>/server/tsconfig.json node \
 *     -r <repo>/server/node_modules/ts-node/register/transpile-only.js \
 *     <repo>/server/scripts/check-memory-step.ts
 *
 * Что проверяет:
 *   1. обе миграции индексов идемпотентны (прогон CREATE INDEX ... IF NOT EXISTS дважды);
 *   2. запрос окна идёт по индексу и без временного дерева сортировки;
 *   3. getWindowByChatId() совпадает с наивной выборкой по той же границе.
 */

import path from 'path';
import fs from 'fs';
import Database from 'better-sqlite3';

const LIVE_DB = path.resolve(__dirname, '..', 'hometavern.db');
const TARGET_DB = path.resolve(process.cwd(), 'hometavern.db');

if (TARGET_DB === LIVE_DB) {
  console.error('[check] Отказ: рабочий каталог указывает на живую базу приложения.');
  console.error(`[check] Живая база: ${LIVE_DB}`);
  console.error('[check] Запускай скрипт из каталога с копией базы.');
  process.exit(1);
}

if (!fs.existsSync(TARGET_DB)) {
  console.error(`[check] Нет базы ${TARGET_DB} - скопируй туда рабочую копию.`);
  process.exit(1);
}

const CHAT_ID = Number(process.argv[2] || 591);
const LIMIT = Number(process.argv[3] || 20);

function measure(db: Database.Database, sql: string, params: any[], runs = 5): { ms: number; rows: number } {
  const stmt = db.prepare(sql);
  let ms = 0;
  let rows = 0;
  for (let i = 0; i < runs; i++) {
    const started = process.hrtime.bigint();
    rows = stmt.all(...params).length;
    ms += Number(process.hrtime.bigint() - started) / 1e6;
  }
  return { ms: Number((ms / runs).toFixed(2)), rows };
}

function plan(db: Database.Database, sql: string, params: any[]): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[];
  return rows.map((r) => r.detail).join(' | ');
}

const WINDOW_SQL = `
  SELECT * FROM messages
  WHERE chat_id = ? AND hidden = 0
  ORDER BY id DESC
  LIMIT ?
`;

const db = new Database(TARGET_DB);
db.pragma('foreign_keys = ON');

console.log(`[check] База: ${TARGET_DB}`);
const total = db.prepare('SELECT COUNT(*) c FROM messages').get() as { c: number };
const chats = db.prepare('SELECT COUNT(*) c FROM chats').get() as { c: number };
console.log(`[check] сообщений ${total.c}, чатов ${chats.c}, чат под проверкой ${CHAT_ID}`);

const indexNames = () =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='messages'").all() as { name: string }[])
    .map((r) => r.name)
    .sort();

console.log(`[check] индексы до миграции: ${indexNames().join(', ') || '(нет)'}`);

const planBefore = plan(db, WINDOW_SQL, [CHAT_ID, LIMIT]);
const winBefore = measure(db, WINDOW_SQL, [CHAT_ID, LIMIT]);
const scanAll = measure(db, 'SELECT * FROM messages WHERE chat_id = ? ORDER BY created_at ASC', [CHAT_ID], 3);
console.log(`[check] план окна до индексов: ${planBefore}`);
console.log(`[check] окно ${LIMIT} сообщений до индексов: ${winBefore.rows} строк, ${winBefore.ms} мс`);
console.log(`[check] вся история чата: ${scanAll.rows} строк, ${scanAll.ms} мс (для сравнения)`);

const createSql = `
  CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages(chat_id);
  CREATE INDEX IF NOT EXISTS idx_messages_chat_hidden ON messages(chat_id, hidden);
`;

const tCreate0 = process.hrtime.bigint();
db.exec(createSql);
const tCreate1 = process.hrtime.bigint();
const createFirstMs = Number((Number(tCreate1 - tCreate0) / 1e6).toFixed(1));

db.exec(createSql);
console.log(`[check] индексы после миграции: ${indexNames().join(', ')}`);
console.log(`[check] создание индексов: ${createFirstMs} мс, повторный прогон без ошибки`);

const planWindow = plan(db, WINDOW_SQL, [CHAT_ID, LIMIT]);
console.log(`[check] план окна после индексов: ${planWindow}`);

const usesComposite = planWindow.includes('idx_messages_chat_hidden');
const sortsTemp = planWindow.includes('TEMP B-TREE');

const win = measure(db, WINDOW_SQL, [CHAT_ID, LIMIT]);
console.log(`[check] окно ${LIMIT} сообщений после индексов: ${win.rows} строк, ${win.ms} мс`);

db.close();

const { messageRepository } = require('./../src/repositories/message.repository');
const repoWindow = messageRepository.getWindowByChatId(CHAT_ID, LIMIT) as any[];
const repoIds = repoWindow.map((m: any) => m.id);

const expected = ((): number[] => {
  const d = new Database(TARGET_DB, { readonly: true });
  const rows = d
    .prepare('SELECT id FROM messages WHERE chat_id = ? AND hidden = 0 ORDER BY id DESC LIMIT ?')
    .all(CHAT_ID, LIMIT) as { id: number }[];
  d.close();
  return rows.map((r) => r.id).reverse();
})();

const repoMatches = JSON.stringify(repoIds) === JSON.stringify(expected);
const repoAscending = repoIds.every((id: number, i: number) => i === 0 || repoIds[i - 1] < id);
console.log(`[check] getWindowByChatId(): ${repoIds.length} строк, порядок ASC: ${repoAscending ? 'да' : 'НЕТ'}`);
console.log(`[check] getWindowByChatId() == наивная выборка: ${repoMatches ? 'да' : 'НЕТ'}`);

const { llmService } = require('./../src/services/llm.service');
console.log(`[check] llmService.isGenerating(): ${llmService.isGenerating()}, чаты: ${JSON.stringify(llmService.getActiveGenerationChatIds())}`);
llmService.setAbortController(CHAT_ID, new AbortController());
const during = llmService.isGenerating(CHAT_ID) && llmService.isGenerating();
llmService.setAbortController(CHAT_ID, null);
const after = llmService.isGenerating(CHAT_ID) || llmService.isGenerating();
console.log(`[check] isGenerating во время/после установки контроллера: ${during}/${after}`);

const failures: string[] = [];
if (!usesComposite) failures.push('запрос окна не использует idx_messages_chat_hidden');
if (sortsTemp) failures.push('запрос окна сортируется через TEMP B-TREE');
if (!repoMatches) failures.push('getWindowByChatId() не совпал с наивной выборкой');
if (!repoAscending) failures.push('getWindowByChatId() вернул не хронологический порядок');
if (!during) failures.push('isGenerating() не видит активную генерацию');
if (after) failures.push('isGenerating() не очищается после снятия контроллера');

if (failures.length) {
  console.error(`[check] ПРОВАЛ: ${failures.join('; ')}`);
  process.exit(1);
}
console.log(`[check] OK: индексы работают, окно ${scanAll.rows} строк сокращено до ${win.rows} без сортировки`);
