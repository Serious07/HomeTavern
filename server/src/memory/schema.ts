/**
 * Схема режима «Память» (§10 плана).
 *
 * Вынесена из `config/database.ts` в модуль по двум причинам:
 *
 * 1. идемпотентность должна быть проверяемой: функция принимает произвольное
 *    соединение и вызывается повторно в контуре A, тогда как `config/database.ts`
 *    открывает базу по относительному пути на этапе импорта и для теста twice
 *    потребовалось бы поднимать процесс дважды;
 * 2. весь режим изолирован от существующих файлов (§2.1) - таблицы памяти живут
 *    в своём модуле, `config/database.ts` только вызывает эту функцию.
 *
 * Идемпотентность: колонки через `PRAGMA table_info`, таблицы и индексы через
 * `IF NOT EXISTS`. Никаких разрушительных операций и никаких пересозданий.
 */

export interface MemorySchemaReport {
  addedChatColumns: string[];
  addedTableColumns: string[];
  createdTables: string[];
  createdIndexes: string[];
}

const CHAT_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['context_mode', "TEXT NOT NULL DEFAULT 'full'"],
  ['memory_seed_id', 'INTEGER'],
  ['memory_hero_variation_id', 'INTEGER'],
  ['memory_last_message_id', 'INTEGER'],
  ['memory_brief', 'TEXT'],
  ['memory_brief_version', 'INTEGER NOT NULL DEFAULT 0'],
  ['memory_brief_hash', 'TEXT'],
  ['memory_updated_at', 'DATETIME'],
];

/**
 * Аддитивные колонки уже существующих таблиц памяти. `CREATE TABLE IF NOT
 * EXISTS` не добавляет колонки в таблицу, созданную прежней версией схемы, -
 * для них отдельный ALTER через PRAGMA table_info (тот же приём, что у chats).
 * Формат: таблица, колонка, определение.
 */
const MEMORY_TABLE_COLUMNS: ReadonlyArray<readonly [string, string, string]> = [
  // Причина паузы задачи: 'preempt' (пришёл пользователь) и NULL/отсутствие
  // поднимаются автоматически в простое; 'unwatched' (чат без вкладок) -
  // только при возврате наблюдателя; 'manual' - только явным resume.
  ['memory_jobs', 'pause_reason', 'TEXT'],
  // Флаг «этот superseded поставило слияние сущностей» (§8.2.5): только такие
  // строки возвращаются в active при unmerge. Вытесненные заменой state -
  // история ленты - остаются superseded навсегда.
  ['memory_facts', 'merge_superseded', 'INTEGER NOT NULL DEFAULT 0'],
  ['memory_links', 'merge_superseded', 'INTEGER NOT NULL DEFAULT 0'],
];

const TABLES: ReadonlyArray<readonly [string, string]> = [
  [
    'memory_seeds',
    `CREATE TABLE IF NOT EXISTS memory_seeds (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id           INTEGER NOT NULL,
      version           INTEGER NOT NULL DEFAULT 1,
      prompt_text       TEXT NOT NULL,
      prompt_hash       TEXT NOT NULL,
      sources_json      TEXT NOT NULL,
      sources_hash      TEXT NOT NULL,
      dropped_rules     TEXT,
      conflicts         TEXT,
      status            TEXT NOT NULL DEFAULT 'draft',
      model             TEXT,
      created_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
    )`,
  ],
  [
    'memory_entities',
    `CREATE TABLE IF NOT EXISTS memory_entities (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id               INTEGER NOT NULL,
      kind                  TEXT NOT NULL,
      name                  TEXT NOT NULL,
      name_norm             TEXT NOT NULL,
      aliases               TEXT,
      brief                 TEXT,
      profile               TEXT,
      profile_en            TEXT,
      state_projection      TEXT,
      salience              REAL NOT NULL DEFAULT 0,
      open_threads          INTEGER NOT NULL DEFAULT 0,
      first_seen_message_id INTEGER,
      last_seen_message_id  INTEGER,
      status                TEXT NOT NULL DEFAULT 'active',
      merged_into_id        INTEGER,
      source                TEXT NOT NULL DEFAULT 'auto',
      source_hash           TEXT,
      created_at            DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at            DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (chat_id, kind, name_norm),
      FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
    )`,
  ],
  [
    'memory_facts',
    `CREATE TABLE IF NOT EXISTS memory_facts (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id             INTEGER NOT NULL,
      entity_id           INTEGER NOT NULL,
      kind                TEXT NOT NULL,
      text                TEXT NOT NULL,
      text_en             TEXT,
      as_of_message_id    INTEGER,
      source_message_ids  TEXT NOT NULL DEFAULT '[]',
      confidence          REAL NOT NULL DEFAULT 0.8,
      overridable         INTEGER NOT NULL DEFAULT 0,
      supersedes_fact_id  INTEGER,
      status              TEXT NOT NULL DEFAULT 'active',
      merge_superseded    INTEGER NOT NULL DEFAULT 0,
      created_at          DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (chat_id)   REFERENCES chats(id) ON DELETE CASCADE,
      FOREIGN KEY (entity_id) REFERENCES memory_entities(id) ON DELETE CASCADE
    )`,
  ],
  [
    'memory_fact_refs',
    `CREATE TABLE IF NOT EXISTS memory_fact_refs (
      fact_id    INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      PRIMARY KEY (fact_id, message_id),
      FOREIGN KEY (fact_id) REFERENCES memory_facts(id) ON DELETE CASCADE
    ) WITHOUT ROWID`,
  ],
  [
    'memory_links',
    `CREATE TABLE IF NOT EXISTS memory_links (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id            INTEGER NOT NULL,
      from_entity_id     INTEGER NOT NULL,
      to_entity_id       INTEGER NOT NULL,
      kind               TEXT NOT NULL,
      note               TEXT,
      as_of_message_id   INTEGER NOT NULL,
      source_message_ids TEXT NOT NULL DEFAULT '[]',
      status             TEXT NOT NULL DEFAULT 'active',
      merge_superseded   INTEGER NOT NULL DEFAULT 0,
      created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (chat_id)        REFERENCES chats(id) ON DELETE CASCADE,
      FOREIGN KEY (from_entity_id) REFERENCES memory_entities(id) ON DELETE CASCADE,
      FOREIGN KEY (to_entity_id)   REFERENCES memory_entities(id) ON DELETE CASCADE
    )`,
  ],
  [
    'memory_event_details',
    `CREATE TABLE IF NOT EXISTS memory_event_details (
      entity_id    INTEGER PRIMARY KEY,
      when_label   TEXT,
      lead_up      TEXT,
      outcome      TEXT,
      participants TEXT,
      FOREIGN KEY (entity_id) REFERENCES memory_entities(id) ON DELETE CASCADE
    )`,
  ],
  [
    // Участники события: обратимый индекс «событие -> сущность». Тот же массив
    // лежит в memory_event_details.participants, но по нему нельзя выбрать
    // «все события про сущность», а это нужно для хронологии сущности (§8.3).
    'memory_event_participants',
    `CREATE TABLE IF NOT EXISTS memory_event_participants (
      event_entity_id INTEGER NOT NULL,
      entity_id       INTEGER NOT NULL,
      PRIMARY KEY (event_entity_id, entity_id),
      FOREIGN KEY (event_entity_id) REFERENCES memory_entities(id) ON DELETE CASCADE,
      FOREIGN KEY (entity_id)       REFERENCES memory_entities(id) ON DELETE CASCADE
    ) WITHOUT ROWID`,
  ],
  [
    // Подозрения на дубль, требующие подтверждения человека (§8.2.4). Гибрид:
    // сервер сам переименовывает только при явном якоре; всё спорное оседает
    // здесь. kind='merge' - два существующих объекта, 'rename' - переименовать
    // без явного якоря. Обратимо: исходные сущности не трогаются до accept.
    'memory_entity_suggestions',
    `CREATE TABLE IF NOT EXISTS memory_entity_suggestions (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id          INTEGER NOT NULL,
      kind             TEXT NOT NULL,
      entity_id        INTEGER NOT NULL,
      target_entity_id INTEGER,
      suggested_name   TEXT,
      reason           TEXT,
      message_ids      TEXT NOT NULL DEFAULT '[]',
      status           TEXT NOT NULL DEFAULT 'pending',
      created_at       DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at       DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (chat_id)          REFERENCES chats(id) ON DELETE CASCADE,
      FOREIGN KEY (entity_id)        REFERENCES memory_entities(id) ON DELETE CASCADE,
      FOREIGN KEY (target_entity_id) REFERENCES memory_entities(id) ON DELETE CASCADE
    )`,
  ],
  [
    'memory_jobs',
    `CREATE TABLE IF NOT EXISTS memory_jobs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id     INTEGER NOT NULL,
      user_id     INTEGER NOT NULL,
      kind        TEXT NOT NULL,
      payload     TEXT,
      status      TEXT NOT NULL DEFAULT 'queued',
      attempts    INTEGER NOT NULL DEFAULT 0,
      checkpoint  TEXT,
      error       TEXT,
      pause_reason TEXT,
      run_after   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
    )`,
  ],
  [
    'memory_plans',
    `CREATE TABLE IF NOT EXISTS memory_plans (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id           INTEGER NOT NULL,
      user_message_id   INTEGER,
      composer_json     TEXT NOT NULL,
      injected_json     TEXT NOT NULL,
      tokens_memory     INTEGER,
      tokens_window     INTEGER,
      fallback_reason   TEXT,
      created_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
    )`,
  ],
];

const INDEXES: ReadonlyArray<readonly [string, string]> = [
  ['idx_memory_seeds_chat', 'CREATE INDEX IF NOT EXISTS idx_memory_seeds_chat ON memory_seeds(chat_id, status)'],
  ['idx_memory_entities_name', 'CREATE INDEX IF NOT EXISTS idx_memory_entities_name ON memory_entities(chat_id, name_norm)'],
  [
    'idx_memory_entities_active',
    'CREATE INDEX IF NOT EXISTS idx_memory_entities_active ON memory_entities(chat_id, kind, status, last_seen_message_id)',
  ],
  [
    'idx_memory_facts_entity',
    'CREATE INDEX IF NOT EXISTS idx_memory_facts_entity ON memory_facts(entity_id, status, as_of_message_id)',
  ],
  [
    'idx_memory_facts_chat',
    'CREATE INDEX IF NOT EXISTS idx_memory_facts_chat ON memory_facts(chat_id, status, as_of_message_id)',
  ],
  ['idx_memory_fact_refs_msg', 'CREATE INDEX IF NOT EXISTS idx_memory_fact_refs_msg ON memory_fact_refs(message_id)'],
  [
    'idx_memory_links_from',
    'CREATE INDEX IF NOT EXISTS idx_memory_links_from ON memory_links(chat_id, from_entity_id, status)',
  ],
  ['idx_memory_links_to', 'CREATE INDEX IF NOT EXISTS idx_memory_links_to ON memory_links(chat_id, to_entity_id, status)'],
  ['idx_memory_jobs_pick', 'CREATE INDEX IF NOT EXISTS idx_memory_jobs_pick ON memory_jobs(status, run_after)'],
  ['idx_memory_jobs_chat', 'CREATE INDEX IF NOT EXISTS idx_memory_jobs_chat ON memory_jobs(chat_id, status)'],
  ['idx_memory_plans_chat', 'CREATE INDEX IF NOT EXISTS idx_memory_plans_chat ON memory_plans(chat_id, created_at)'],
  [
    'idx_memory_event_participants_entity',
    'CREATE INDEX IF NOT EXISTS idx_memory_event_participants_entity ON memory_event_participants(entity_id)',
  ],
  [
    'idx_memory_suggestions_chat',
    'CREATE INDEX IF NOT EXISTS idx_memory_suggestions_chat ON memory_entity_suggestions(chat_id, status)',
  ],
];

function existingNames(db: any, type: 'table' | 'index'): Set<string> {
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = ?`).all(type) as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

export function applyMemorySchema(db: any): MemorySchemaReport {
  const report: MemorySchemaReport = { addedChatColumns: [], addedTableColumns: [], createdTables: [], createdIndexes: [] };

  const chatsColumns = (db.prepare('PRAGMA table_info(chats)').all() as Array<{ name: string }>).map(
    (column) => column.name
  );

  for (const [name, definition] of CHAT_COLUMNS) {
    if (!chatsColumns.includes(name)) {
      db.exec(`ALTER TABLE chats ADD COLUMN ${name} ${definition};`);
      report.addedChatColumns.push(name);
    }
  }

  const tablesBefore = existingNames(db, 'table');
  for (const [name, ddl] of TABLES) {
    db.exec(`${ddl};`);
    if (!tablesBefore.has(name)) {
      report.createdTables.push(name);
    }
  }

  // Аддитивные колонки таблиц - после создания таблиц. PRAGMA покрывает оба
  // случая: новая таблица уже получила колонку в DDL (ALTER не нужен), для
  // базы, созданной прежней схемой, колонка добавляется здесь.
  for (const [table, name, definition] of MEMORY_TABLE_COLUMNS) {
    const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (column) => column.name
    );
    if (!columns.includes(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition};`);
      report.addedTableColumns.push(`${table}.${name}`);
    }
  }

  const indexesBefore = existingNames(db, 'index');
  for (const [name, ddl] of INDEXES) {
    db.exec(`${ddl};`);
    if (!indexesBefore.has(name)) {
      report.createdIndexes.push(name);
    }
  }

  return report;
}

export const MEMORY_TABLE_NAMES = TABLES.map(([name]) => name);
export const MEMORY_INDEX_NAMES = INDEXES.map(([name]) => name);
