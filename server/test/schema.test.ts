import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import BetterSqlite3 from 'better-sqlite3';

import db from '../src/config/database';
import { applyMemorySchema, MEMORY_TABLE_NAMES, MEMORY_INDEX_NAMES } from '../src/memory/schema';

/**
 * Контур A, миграции (§12 контур A старт-записки): идемпотентность прогона twice,
 * наличие индексов и то, что планировщик этими индексами пользуется.
 *
 * Замеры латентности берутся не с пустой базы, а с копии фикстуры, докрашенной
 * memory-строками: «индекс есть» и «планировщик его выбрал при 99k сообщений» -
 * разные утверждения, и второе без первого ничего не стоит.
 */

const FIXTURE = path.resolve(__dirname, 'fixture.db');
const hasFixture = fs.existsSync(FIXTURE);

const normalizePlan = (rows: Array<{ detail: string }>): string => rows.map((row) => row.detail).join(' / ');

/**
 * FK на chats(user_id, character_id) включён, поэтому тестовым вставкам нужен
 * свой пользователь и персонаж: в тестовой базе их нет, и без них первая же
 * вставка чата падает на FOREIGN KEY, а не на том, что проверяется.
 */
const owner = db
  .prepare(`INSERT INTO users (username, email, password_hash) VALUES ('schema-test', 's@t.local', 'x') RETURNING id`)
  .get() as { id: number };
const persona = db
  .prepare('INSERT INTO characters (user_id, name) VALUES (?, ?) RETURNING id')
  .get(owner.id, 'Персонаж схемы') as { id: number };

const newChat = (title: string): { id: number } =>
  db
    .prepare('INSERT INTO chats (user_id, character_id, title) VALUES (?, ?, ?) RETURNING id')
    .get(owner.id, persona.id, title) as { id: number };

test('applyMemorySchema повторный: ничего не добавляет и не роняет', () => {
  const second = applyMemorySchema(db);

  assert.deepEqual(second.addedChatColumns, [], 'колонки chats добавляются один раз');
  assert.deepEqual(second.addedTableColumns, [], 'колонки memory-таблиц добавляются один раз');
  assert.deepEqual(second.createdTables, [], 'таблицы создаются один раз');
  assert.deepEqual(second.createdIndexes, [], 'индексы создаются один раз');
});

test('аддитивная колонка pause_reason на месте и идемпотентна', () => {
  const columns = (db.prepare('PRAGMA table_info(memory_jobs)').all() as Array<{ name: string }>).map(
    (column) => column.name
  );
  assert.ok(columns.includes('pause_reason'), 'pause_reason добавлен миграцией');

  const third = applyMemorySchema(db);
  assert.deepEqual(third.addedTableColumns, [], 'повторный прогон колонку не дублирует');
});

test('все таблицы и индексы схемы памяти на месте', () => {
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
      (row) => row.name
    )
  );
  const indexes = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>).map(
      (row) => row.name
    )
  );

  for (const table of MEMORY_TABLE_NAMES) {
    assert.ok(tables.has(table), `нет таблицы ${table}`);
  }
  for (const index of MEMORY_INDEX_NAMES) {
    assert.ok(indexes.has(index), `нет индекса ${index}`);
  }
});

test('контекстный режим чата по умолчанию - full, то есть поведение до фичи', () => {
  const columns = db.prepare('PRAGMA table_info(chats)').all() as Array<{ name: string; dflt_value: string | null }>;
  const mode = columns.find((column) => column.name === 'context_mode');

  assert.ok(mode, 'нет колонки context_mode');
  assert.equal((mode!.dflt_value ?? '').replace(/'/g, ''), 'full');
});

test('задача без явного run_after готова к исполнению сразу', () => {
  const chat = newChat('schema-job-due');
  const job = db
    .prepare('INSERT INTO memory_jobs (chat_id, user_id, kind) VALUES (?, ?, ?) RETURNING id, run_after')
    .get(chat.id, owner.id, 'extract') as { id: number; run_after: string };

  const due = db
    .prepare(
      `SELECT COUNT(*) AS count FROM memory_jobs
       WHERE id = ? AND status = 'queued' AND run_after <= CURRENT_TIMESTAMP`
    )
    .get(job.id) as { count: number };
  assert.equal(due.count, 1, `задача не считается готовой: run_after=${job.run_after}`);

  db.prepare('DELETE FROM chats WHERE id = ?').run(chat.id);
});

test('memory_facts без source_message_ids не бывает: пустой массив по умолчанию', () => {
  const chat = newChat('schema-test');
  const entity = db
    .prepare(
      `INSERT INTO memory_entities (chat_id, kind, name, name_norm) VALUES (?, 'npc', 'Тест', 'тест') RETURNING id`
    )
    .get(chat.id) as { id: number };
  const fact = db
    .prepare(`INSERT INTO memory_facts (chat_id, entity_id, kind, text) VALUES (?, ?, 'state', 'проверка') RETURNING id`)
    .get(chat.id, entity.id) as { id: number };

  const row = db.prepare('SELECT source_message_ids, status, confidence FROM memory_facts WHERE id = ?').get(fact.id) as {
    source_message_ids: string;
    status: string;
    confidence: number;
  };

  assert.equal(row.source_message_ids, '[]');
  assert.equal(row.status, 'active');
  assert.equal(row.confidence, 0.8);

  db.prepare('DELETE FROM chats WHERE id = ?').run(chat.id);
});

test('каскад по чату: удаление чата вычищает память, сущности уходят вместе с фактами', () => {
  const chat = newChat('schema-cascade');
  const entity = db
    .prepare(`INSERT INTO memory_entities (chat_id, kind, name, name_norm) VALUES (?, 'npc', 'Каскад', 'каскад') RETURNING id`)
    .get(chat.id) as { id: number };
  const fact = db
    .prepare(`INSERT INTO memory_facts (chat_id, entity_id, kind, text) VALUES (?, ?, 'state', 'факт') RETURNING id`)
    .get(chat.id, entity.id) as { id: number };
  db.prepare('INSERT INTO memory_fact_refs (fact_id, message_id) VALUES (?, 1)').run(fact.id);
  db.prepare(
    `INSERT INTO memory_links (chat_id, from_entity_id, to_entity_id, kind, as_of_message_id) VALUES (?, ?, ?, 'knows', 1)`
  ).run(chat.id, entity.id, entity.id);
  db.prepare(`INSERT INTO memory_jobs (chat_id, user_id, kind) VALUES (?, ?, 'extract')`).run(chat.id, owner.id);

  db.prepare('DELETE FROM chats WHERE id = ?').run(chat.id);

  for (const table of ['memory_entities', 'memory_facts', 'memory_links', 'memory_jobs']) {
    const left = db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE chat_id = ?`).get(chat.id) as {
      count: number;
    };
    assert.equal(left.count, 0, `${table}: остались строки удалённого чата`);
  }
  // Счёт по всей таблице ловил бы строки других тестовых файлов (они делят
  // одну базу), поэтому проверяется именно привязка удалённого факта.
  const refs = db.prepare('SELECT COUNT(*) AS count FROM memory_fact_refs WHERE fact_id = ?').get(fact.id) as {
    count: number;
  };
  assert.equal(refs.count, 0, 'memory_fact_refs не привязан к чату и пережил его');
});

test('фикстура существует и содержит целевой масштаб', { skip: !hasFixture && 'нет server/test/fixture.db' }, () => {
  const probe = new BetterSqlite3(FIXTURE, { readonly: true }) as any;
  try {
    const messages = probe.prepare('SELECT COUNT(*) AS count FROM messages').get() as { count: number };
    assert.ok(messages.count >= 100_000, `в фикстуре ${messages.count} сообщений, нужно >= 100000`);

    const chats = probe
      .prepare(
        'SELECT c.id AS id, c.context_mode AS context_mode, ' +
          '(SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id) AS count ' +
          'FROM chats c'
      )
      .all() as Array<{ id: number; context_mode: string; count: number }>;
    assert.ok(chats.length >= 4);
    assert.ok(chats.some((chat) => chat.context_mode === 'memory' && chat.count > 100));
  } finally {
    probe.close();
  }
});

function withScaleDb(run: (scaled: any) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-scale-'));
  const target = path.join(dir, 'hometavern.db');
  fs.copyFileSync(FIXTURE, target);

  const scaled = new BetterSqlite3(target) as any;
  try {
    const chat = scaled.prepare("SELECT id FROM chats WHERE context_mode = 'memory' ORDER BY id DESC LIMIT 1").get() as {
      id: number;
    };

    const insertEntity = scaled.prepare(
      `INSERT INTO memory_entities (chat_id, kind, name, name_norm, brief, last_seen_message_id)
       VALUES (?, 'npc', ?, ?, ?, ?)`
    );
    const insertFact = scaled.prepare(
      `INSERT INTO memory_facts (chat_id, entity_id, kind, text, as_of_message_id) VALUES (?, ?, 'state', ?, ?)`
    );
    const insertRef = scaled.prepare('INSERT INTO memory_fact_refs (fact_id, message_id) VALUES (?, ?)');
    const insertJob = scaled.prepare(`INSERT INTO memory_jobs (chat_id, user_id, kind, status) VALUES (?, 1, 'extract', 'queued')`);

    const fill = scaled.transaction(() => {
      for (let i = 0; i < 5000; i += 1) {
        const entity = insertEntity
          .run(chat.id, `Сущность ${i}`, `сущность ${i}`, 'короткий дескриптор', i + 1) as { lastInsertRowid: number };
        for (let f = 0; f < 4; f += 1) {
          const fact = insertFact.run(chat.id, entity.lastInsertRowid, `факт ${i}-${f}`, i * 10 + f) as {
            lastInsertRowid: number;
          };
          insertRef.run(fact.lastInsertRowid, i * 10 + f);
        }
      }
      for (let j = 0; j < 500; j += 1) {
        insertJob.run(chat.id);
      }
    });
    fill();
    scaled.exec('ANALYZE;');

    run(scaled);
  } finally {
    scaled.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test(
  'планировщик берёт окно и память по индексам, а не сканом',
  { skip: !hasFixture && 'нет server/test/fixture.db' },
  () => {
    withScaleDb((scaled) => {
      const chat = scaled
        .prepare("SELECT id FROM chats WHERE context_mode = 'memory' ORDER BY id DESC LIMIT 1")
        .get() as { id: number };
      const entity = scaled
        .prepare('SELECT id FROM memory_entities WHERE chat_id = ? LIMIT 1')
        .get(chat.id) as { id: number };

      /* аргументы - ровно по числуплейсхолдеров: лишние better-sqlite3 не прощает */
      const plans: Array<[string, string, string, unknown[]]> = [
        [
          'окно последних видимых',
          'SELECT id, role, content FROM messages WHERE chat_id = ? AND hidden = 0 ORDER BY id DESC LIMIT 10',
          'idx_messages_chat_hidden',
          [chat.id],
        ],
        [
          'сущность по нормализованному имени',
          'SELECT * FROM memory_entities WHERE chat_id = ? AND name_norm = ?',
          'idx_memory_entities_name',
          [chat.id, 'сущность 100'],
        ],
        [
          'лента фактов сущности',
          "SELECT * FROM memory_facts WHERE entity_id = ? AND status = 'active' ORDER BY as_of_message_id",
          'idx_memory_facts_entity',
          [entity.id],
        ],
        [
          'факты чата на момент',
          "SELECT * FROM memory_facts WHERE chat_id = ? AND status = 'active' AND as_of_message_id <= ? ORDER BY as_of_message_id DESC",
          'idx_memory_facts_chat',
          [chat.id, 20000],
        ],
        ['обратный индекс факт↔сообщение', 'SELECT fact_id FROM memory_fact_refs WHERE message_id = ?', 'idx_memory_fact_refs_msg', [1234]],
        /*
         * Наивная форма «status = ? AND (run_after IS NULL OR run_after <= now)
         * ORDER BY id» планировщиком игнорируется: SCAN memory_jobs. Поэтому
         * run_after в схеме NOT NULL DEFAULT CURRENT_TIMESTAMP, а очередь
         * выбирает одной формой, где индекс закрывает и фильтр, и порядок.
         */
        [
          'выборка задачи из очереди',
          "SELECT * FROM memory_jobs WHERE status = 'queued' AND run_after <= CURRENT_TIMESTAMP ORDER BY run_after LIMIT 1",
          'idx_memory_jobs_pick',
          [],
        ],
        [
          'последний план чата',
          'SELECT * FROM memory_plans WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1',
          'idx_memory_plans_chat',
          [chat.id],
        ],
      ];

      for (const [label, query, expectedIndex, args] of plans) {
        const detail = normalizePlan(
          scaled.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...args) as Array<{ detail: string }>
        );
        assert.match(detail, new RegExp(expectedIndex), `${label}: планировщик не использует ${expectedIndex}\n${detail}`);
        assert.doesNotMatch(detail, /SCAN messages|SCAN memory_entities|SCAN memory_facts|SCAN memory_jobs/, `${label}: полный скан\n${detail}`);
      }
    });
  }
);

test(
  'латентность выборки на масштабе фикстуры',
  { skip: !hasFixture && 'нет server/test/fixture.db' },
  () => {
    withScaleDb((scaled) => {
      const big = scaled.prepare('SELECT id FROM chats ORDER BY id LIMIT 1').get() as { id: number };
      const memoryChat = scaled
        .prepare("SELECT id FROM chats WHERE context_mode = 'memory' ORDER BY id DESC LIMIT 1")
        .get() as { id: number };
      const entity = scaled.prepare('SELECT id FROM memory_entities WHERE chat_id = ? LIMIT 1').get(memoryChat.id) as {
        id: number;
      };

      const timed = (label: string, limitMs: number, prepare: () => any, ...args: any[]) => {
        const statement = prepare();
        const started = process.hrtime.bigint();
        for (let i = 0; i < 50; i += 1) {
          statement.all(...args);
        }
        const ms = Number(process.hrtime.bigint() - started) / 1e6 / 50;
        assert.ok(ms < limitMs, `${label}: ${ms.toFixed(2)} мс на вызов, порог ${limitMs} мс`);
        return ms;
      };

      const windowMs = timed(
        'окно 12 сообщений в чате на 99k',
        25,
        () => scaled.prepare('SELECT id, role, content FROM messages WHERE chat_id = ? AND hidden = 0 ORDER BY id DESC LIMIT 12'),
        big.id
      );
      const nameMs = timed(
        'поиск сущности по имени среди 5000',
        5,
        () => scaled.prepare('SELECT * FROM memory_entities WHERE chat_id = ? AND name_norm = ?'),
        memoryChat.id,
        'сущность 4999'
      );
      const factsMs = timed(
        'лента фактов сущности',
        5,
        () =>
          scaled.prepare(
            "SELECT * FROM memory_facts WHERE entity_id = ? AND status = 'active' ORDER BY as_of_message_id"
          ),
        entity.id
      );

      console.log(
        `[schema] латентность: окно ${windowMs.toFixed(2)} мс, имя ${nameMs.toFixed(2)} мс, лента ${factsMs.toFixed(2)} мс`
      );
    });
  }
);
