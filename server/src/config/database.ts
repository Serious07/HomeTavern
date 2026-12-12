import Database from 'better-sqlite3';
import { LLM_CONNECTION_SAMPLING_COLUMNS } from '../utils/llm-connection-columns';
import { applyMemorySchema } from '../memory/schema';

const db: any = new Database('hometavern.db');

// Enable foreign keys
db.pragma('foreign_keys = ON');

// Initialize database tables
db.exec(`
  -- Users table
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Characters table
  CREATE TABLE IF NOT EXISTS characters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    short_description TEXT,
    personality TEXT,
    first_message TEXT,
    system_prompt TEXT,
    avatar TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  -- Chats table
  CREATE TABLE IF NOT EXISTS chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    character_id INTEGER NOT NULL,
    title TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE
  );

  -- Messages table
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    translated_content TEXT,
    translation_segments TEXT,
    reasoning_content TEXT,
    message_id TEXT,
    hidden INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
  );

  -- Hero Variations table - stores different versions of the user's hero profile
  CREATE TABLE IF NOT EXISTS hero_variations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    avatar TEXT,
    is_active INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  -- Settings table
  CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    key TEXT NOT NULL,
    value TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    UNIQUE(user_id, key)
  );

  -- System Prompts table - stores user's custom system prompts
  CREATE TABLE IF NOT EXISTS system_prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    prompt_text TEXT NOT NULL,
    is_active INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  -- Character Greetings table - stores multiple greeting messages per character
  CREATE TABLE IF NOT EXISTS character_greetings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    character_id INTEGER NOT NULL,
    message TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE
  );

  -- Index for fast queries on character_greetings
  CREATE INDEX IF NOT EXISTS idx_character_greetings_character_id ON character_greetings(character_id);

  -- Index for fast queries on user_id and is_active
  CREATE INDEX IF NOT EXISTS idx_system_prompts_user_active ON system_prompts(user_id, is_active);

  -- Quick Replies table - «Быстрый ответ»: варианты сообщений, которые показываются
  -- в модальном окне при отправке пустого поля ввода (максимум 5 на пользователя)
  CREATE TABLE IF NOT EXISTS quick_replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    message TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  -- Индекс для быстрого поиска быстрых ответов пользователя
  CREATE INDEX IF NOT EXISTS idx_quick_replies_user_id ON quick_replies(user_id);

  -- Chat Blocks table - stores compressed history blocks (chapters)
  CREATE TABLE IF NOT EXISTS chat_blocks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    title TEXT NOT NULL,              -- Заголовок блока (главы)
    summary TEXT NOT NULL,            -- Краткий пересказ блока
    original_message_ids TEXT NOT NULL, -- JSON массив ID оригинальных сообщений
    start_message_id INTEGER,         -- ID первого сообщения в блоке
    end_message_id INTEGER,           -- ID последнего сообщения в блоке
    is_compressed INTEGER DEFAULT 1,  -- Флаг: использовать сжатие (1) или оригинал (0)
    sort_order INTEGER NOT NULL,      -- Порядок блоков в истории
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
  );

  -- Индекс для быстрого поиска по chat_id
  CREATE INDEX IF NOT EXISTS idx_chat_blocks_chat_id ON chat_blocks(chat_id);
`);

// Миграция: Добавление колонок для статистики сообщений
// Проверяем существование колонок перед добавлением
try {
  const tableInfo = db.prepare("PRAGMA table_info(messages)").all() as any[];
  const columnNames = tableInfo.map((col: any) => col.name);
  
  if (!columnNames.includes('generated_at')) {
    db.exec("ALTER TABLE messages ADD COLUMN generated_at TEXT;");
    console.log('[Database] Added column: generated_at');
  }
  if (!columnNames.includes('tokens_per_sec')) {
    db.exec("ALTER TABLE messages ADD COLUMN tokens_per_sec REAL;");
    console.log('[Database] Added column: tokens_per_sec');
  }
  if (!columnNames.includes('total_tokens')) {
    db.exec("ALTER TABLE messages ADD COLUMN total_tokens INTEGER;");
    console.log('[Database] Added column: total_tokens');
  }
  if (!columnNames.includes('reasoning_tokens')) {
    db.exec("ALTER TABLE messages ADD COLUMN reasoning_tokens INTEGER;");
    console.log('[Database] Added column: reasoning_tokens');
  }
  
  // Добавление колонок для контекста в таблице chats
  const chatsTableInfo = db.prepare("PRAGMA table_info(chats)").all() as any[];
  const chatsColumnNames = chatsTableInfo.map((col: any) => col.name);
  
  if (!chatsColumnNames.includes('context_tokens_used')) {
    db.exec("ALTER TABLE chats ADD COLUMN context_tokens_used INTEGER;");
    console.log('[Database] Added column: context_tokens_used');
  }
  if (!chatsColumnNames.includes('context_last_synced')) {
    db.exec("ALTER TABLE chats ADD COLUMN context_last_synced TEXT;");
    console.log('[Database] Added column: context_last_synced');
  }
  // Статистика режима «Память»: фактический вход последнего запроса к LLM
  // (prompt_tokens из usage) и оценка всей переписки в токенах - по ней UI
  // показывает реальную экономию режима. Обычный режим эти колонки не читает.
  if (!chatsColumnNames.includes('context_tokens_sent')) {
    db.exec("ALTER TABLE chats ADD COLUMN context_tokens_sent INTEGER;");
    console.log('[Database] Added column: context_tokens_sent');
  }
  if (!chatsColumnNames.includes('context_tokens_full')) {
    db.exec("ALTER TABLE chats ADD COLUMN context_tokens_full INTEGER;");
    console.log('[Database] Added column: context_tokens_full');
  }
  if (!chatsColumnNames.includes('context_tokens_full_asof')) {
    db.exec("ALTER TABLE chats ADD COLUMN context_tokens_full_asof INTEGER;");
    console.log('[Database] Added column: context_tokens_full_asof');
  }

  // Миграция: context_length в llm_connections.
  // Держим её именно здесь, а не только в initLlmConnectionsTable: тот вызывается
  // ПОСЛЕ инициализации LLMService, и на первом запуске после обновления сервис
  // не нашёл бы колонку и молча откатился к настройкам .env.
  // На чистой установке таблицы ещё нет - её создаст initLlmConnectionsTable
  // уже с колонкой, поэтому здесь проверяем её существование.
  const llmConnTable = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='llm_connections'"
  ).get() as { name: string } | undefined;

  if (llmConnTable) {
    const llmConnColumnNames = (db.prepare('PRAGMA table_info(llm_connections)').all() as any[])
      .map((col: any) => col.name);
    if (!llmConnColumnNames.includes('context_length')) {
      db.exec('ALTER TABLE llm_connections ADD COLUMN context_length INTEGER;');
      console.log('[Database] Added column: context_length');
    }
  }
  
  console.log('[Database] Migrations completed successfully');
} catch (error) {
  console.error('[Database] Migration error:', error);
}

// Миграция: Добавление колонок для перевода краткого пересказа
try {
  db.exec(`
    ALTER TABLE chat_blocks ADD COLUMN summary_translation_hash TEXT;
  `);
  
  console.log('[Database] Translation hash migration completed successfully');
} catch (error) {
  const errorMessage = (error as Error).message;
  if (errorMessage.includes('duplicate column')) {
    console.log('[Database] Translation hash column already exists');
  } else {
    console.error('[Database] Translation hash migration error:', error);
  }
}

// Миграция: Добавление колонок для перевода summary и title
try {
  db.exec(`
    ALTER TABLE chat_blocks ADD COLUMN summary_translation TEXT;
    ALTER TABLE chat_blocks ADD COLUMN title_translation TEXT;
  `);
  
  console.log('[Database] Translation columns migration completed successfully');
} catch (error) {
  const errorMessage = (error as Error).message;
  if (errorMessage.includes('duplicate column')) {
    console.log('[Database] Translation columns already exist');
  } else {
    console.error('[Database] Translation columns migration error:', error);
  }
}

// Миграция: Добавление колонки translation_segments в таблицу messages.
// Additive-only: старые строки остаются NULL и работают через полный перевод
// с автоматическим выводом пар при следующем обновлении перевода.
try {
  const messagesTableInfo = db.prepare("PRAGMA table_info(messages)").all() as any[];
  const messagesColumnNames = messagesTableInfo.map((col: any) => col.name);

  if (!messagesColumnNames.includes('translation_segments')) {
    db.exec(`
      ALTER TABLE messages ADD COLUMN translation_segments TEXT;
    `);
    console.log('[Database] Added column: translation_segments');
  } else {
    console.log('[Database] Column translation_segments already exists');
  }
} catch (error) {
  const errorMessage = (error as Error).message;
  if (errorMessage.includes('duplicate column')) {
    console.log('[Database] Column translation_segments already exists');
  } else {
    console.error('[Database] translation_segments migration error:', error);
  }
}

// Миграция: Добавление колонки short_description в таблицу characters
try {
  db.exec(`
    ALTER TABLE characters ADD COLUMN short_description TEXT;
  `);
  console.log('[Database] Added column: short_description');
} catch (error) {
  const errorMessage = (error as Error).message;
  if (errorMessage.includes('duplicate column')) {
    console.log('[Database] Column short_description already exists');
  } else {
    console.error('[Database] short_description migration error:', error);
  }
}

// Миграция: Добавление колонки current_greeting_index в таблицу characters
try {
  const charsTableInfo = db.prepare("PRAGMA table_info(characters)").all() as any[];
  const charColumnNames = charsTableInfo.map((col: any) => col.name);
  
  if (!charColumnNames.includes('current_greeting_index')) {
    db.exec(`
      ALTER TABLE characters ADD COLUMN current_greeting_index INTEGER DEFAULT NULL;
    `);
    console.log('[Database] Added column: current_greeting_index');
  } else {
    console.log('[Database] Column current_greeting_index already exists');
  }
} catch (error) {
  const errorMessage = (error as Error).message;
  if (errorMessage.includes('duplicate column')) {
    console.log('[Database] Column current_greeting_index already exists');
  } else {
    console.error('[Database] current_greeting_index migration error:', error);
  }
}

// Миграция: Добавление колонки display_name в таблицу hero_variations
try {
  const heroVarTableInfo = db.prepare("PRAGMA table_info(hero_variations)").all() as any[];
  const heroVarColumnNames = heroVarTableInfo.map((col: any) => col.name);
  
  if (!heroVarColumnNames.includes('display_name')) {
    db.exec(`
      ALTER TABLE hero_variations ADD COLUMN display_name TEXT;
    `);
    // Заполнить display_name значением из name для существующих записей
    db.exec(`
      UPDATE hero_variations SET display_name = name WHERE display_name IS NULL;
    `);
    console.log('[Database] Added column: display_name to hero_variations and migrated existing data');
  } else {
    console.log('[Database] Column display_name already exists in hero_variations');
  }
} catch (error) {
  const errorMessage = (error as Error).message;
  if (errorMessage.includes('duplicate column')) {
    console.log('[Database] Column display_name already exists in hero_variations');
  } else {
    console.error('[Database] display_name migration error:', error);
  }
}

// Миграция: Создание таблицы character_greetings для существующих баз
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS character_greetings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      character_id INTEGER NOT NULL,
      message TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE
    );
  `);
  
  // Создаём индекс если его нет
  try {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_character_greetings_character_id ON character_greetings(character_id);
    `);
  } catch (indexError) {
    console.log('[Database] Index already exists or creation skipped');
  }
  
  console.log('[Database] character_greetings table migration completed successfully');
} catch (error) {
  const errorMessage = (error as Error).message;
  if (errorMessage.includes('duplicate')) {
    console.log('[Database] character_greetings table already exists');
  } else {
    console.error('[Database] character_greetings migration error:', error);
  }
}

// Миграция: Добавление колонки reasoning в таблицу llm_connections
try {
  const llmConnTableInfo = db.prepare("PRAGMA table_info(llm_connections)").all() as any[];
  const llmConnColumnNames = llmConnTableInfo.map((col: any) => col.name);
  
  if (!llmConnColumnNames.includes('reasoning')) {
    db.exec(`
      ALTER TABLE llm_connections ADD COLUMN reasoning INTEGER DEFAULT 1;
    `);
    console.log('[Database] Added column: reasoning to llm_connections');
  } else {
    console.log('[Database] Column reasoning already exists in llm_connections');
  }
} catch (error) {
  const errorMessage = (error as Error).message;
  if (errorMessage.includes('duplicate column')) {
    console.log('[Database] Column reasoning already exists in llm_connections');
  } else {
    console.error('[Database] reasoning migration error:', error);
  }
}

// Миграция: Добавление колонки reasoning_effort в таблицу llm_connections
// Возможные значения: low / medium / high / xhigh. Отправляется провайдеру только когда reasoning включён.
try {
  const llmConnTableInfo3 = db.prepare("PRAGMA table_info(llm_connections)").all() as any[];
  const llmConnColumnNames3 = llmConnTableInfo3.map((col: any) => col.name);

  if (!llmConnColumnNames3.includes('reasoning_effort')) {
    db.exec(`
      ALTER TABLE llm_connections ADD COLUMN reasoning_effort TEXT DEFAULT 'medium';
    `);
    console.log('[Database] Added column: reasoning_effort to llm_connections');
  } else {
    console.log('[Database] Column reasoning_effort already exists in llm_connections');
  }
} catch (error) {
  const errorMessage = (error as Error).message;
  if (errorMessage.includes('duplicate column')) {
    console.log('[Database] Column reasoning_effort already exists in llm_connections');
  } else {
    console.error('[Database] reasoning_effort migration error:', error);
  }
}

// Миграция: Добавление колонки strict_role_alternation в таблицу llm_connections
try {
  const llmConnTableInfo2 = db.prepare("PRAGMA table_info(llm_connections)").all() as any[];
  const llmConnColumnNames2 = llmConnTableInfo2.map((col: any) => col.name);
  
  if (!llmConnColumnNames2.includes('strict_role_alternation')) {
    db.exec(`
      ALTER TABLE llm_connections ADD COLUMN strict_role_alternation INTEGER DEFAULT 0;
    `);
    console.log('[Database] Added column: strict_role_alternation to llm_connections');
  } else {
    console.log('[Database] Column strict_role_alternation already exists in llm_connections');
  }
} catch (error) {
  const errorMessage = (error as Error).message;
  if (errorMessage.includes('duplicate column')) {
    console.log('[Database] Column strict_role_alternation already exists in llm_connections');
  } else {
    console.error('[Database] strict_role_alternation migration error:', error);
  }
}

// Миграция: параметры сэмплирования и защиты от повторов в llm_connections.
//
// Зачем это нужно: HomeTavern раньше не отправлял ни temperature, ни top_p, и
// локальные движки (например Strata) по умолчанию декодируют жадно. В связке с
// chat_template_kwargs {enable_thinking:false} это приводило к тому, что модель
// выдавала байт-в-байт копию своего предыдущего сообщения, и повтор закреплялся
// в истории. Теперь сэмплирование отправляется всегда, а значения хранятся
// в подключении.
try {
  const llmConnExists = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='llm_connections'"
  ).get() as { name: string } | undefined;

  if (llmConnExists) {
    const samplingColumnNames = (db.prepare('PRAGMA table_info(llm_connections)').all() as any[])
      .map((col: any) => col.name);

    for (const [name, definition] of LLM_CONNECTION_SAMPLING_COLUMNS) {
      if (!samplingColumnNames.includes(name)) {
        db.exec(`ALTER TABLE llm_connections ADD COLUMN ${name} ${definition};`);
        console.log(`[Database] Added column: ${name} to llm_connections`);
      }
    }
  }
} catch (error) {
  const errorMessage = (error as Error).message;
  if (errorMessage.includes('duplicate column')) {
    console.log('[Database] Sampling columns already exist in llm_connections');
  } else {
    console.error('[Database] llm_connections sampling migration error:', error);
  }
}

// Миграция: Перенос existing first_message как первого приветствия для существующих персонажей
try {
  // Проверяем, нужно ли выполнять миграцию (таблица greetings пуста и есть персонажи с first_message)
  const greetingsCount = db.prepare("SELECT COUNT(*) as count FROM character_greetings").get() as { count: number };
  const charactersWithFirstMessage = db.prepare(
    "SELECT id, first_message FROM characters WHERE first_message IS NOT NULL AND first_message != ''"
  ).all();
  
  if ((greetingsCount as any).count === 0 && charactersWithFirstMessage.length > 0) {
    const insertStmt = db.prepare(
      `INSERT INTO character_greetings (character_id, message, sort_order)
       VALUES (?, ?, 0)`
    );
    
    const insertMany = db.transaction((chars: Array<{id: number; first_message: string}>) => {
      for (const char of chars) {
        try {
          insertStmt.run(char.id, char.first_message);
        } catch (e) {
          // Skip characters that already have greetings
        }
      }
    });
    
    insertMany(charactersWithFirstMessage);
    console.log(`[Database] Migration: Created initial greetings for ${charactersWithFirstMessage.length} characters`);
  } else {
    console.log('[Database] Greeting migration skipped (either table not empty or no characters with first_message)');
  }
} catch (error) {
  const errorMessage = (error as Error).message;
  if (errorMessage.includes('duplicate')) {
    console.log('[Database] Greeting data migration already done');
  } else {
    console.error('[Database] Greeting data migration error:', error);
  }
}

// Миграция: индексы по чату в messages.
//
// Индексов по чату здесь не было вовсе: любой выбор сообщений одного чата
// (окно для генерации, статистика контекста, извлечение памяти) — полный скан
// по сообщениям всех чатов. idx_messages_chat_hidden нужен отдельно от
// idx_messages_chat_id: он покрывает «окно последних видимых»
// (chat_id = ? AND hidden = 0 ORDER BY id DESC LIMIT n) — при фиксированных
// chat_id и hidden строки идут в порядке rowid, поэтому ORDER BY id DESC
// отдаётся обратной прокруткой индекса без временного дерева сортировки.
try {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages(chat_id);
    CREATE INDEX IF NOT EXISTS idx_messages_chat_hidden ON messages(chat_id, hidden);
  `);
  console.log('[Database] messages chat indexes checked/created');
} catch (error) {
  console.error('[Database] messages indexes migration error:', error);
}

// Миграция: схемы режима «Память» (memory_* таблицы и колонки chats).
// Вынесена в src/memory/schema.ts, чтобы идемпотентность можно было проверить
// повторным вызовом на том же соединении (контур A), а не повторным стартом
// процесса. Порядок важен: функция опирается на уже созданный таблицы chats.
try {
  const report = applyMemorySchema(db);
  if (
    report.addedChatColumns.length ||
    report.addedTableColumns.length ||
    report.createdTables.length ||
    report.createdIndexes.length
  ) {
    console.log(
      `[Database] memory schema: +${report.addedChatColumns.length} колонок chats, ` +
        `+${report.addedTableColumns.length} колонок memory-таблиц, ` +
        `+${report.createdTables.length} таблиц, +${report.createdIndexes.length} индексов`
    );
  } else {
    console.log('[Database] memory schema already up to date');
  }
} catch (error) {
  console.error('[Database] memory schema migration error:', error);
}

export default db;
