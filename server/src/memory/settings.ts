/**
 * Настройки режима (§17). Значения по умолчанию - из плана; пользовательские
 * переопределения лежат в таблице `settings` с префиксом `memory_` (там же, где
 * живут настройки перевода, - отдельной таблицы настроек не заводим).
 *
 * Отдельный рубильник `MEMORY_ENABLED` в `.env`: при выключенном режиме ни одна
 * памятью занимающаяся ветка не вызывается, поведение приложения = до фичи.
 */

export interface MemorySettings {
  default_mode: 'full' | 'memory';
  window_pairs: number;
  window_min_tokens: number;
  window_max_tokens: number;
  memory_budget_ratio: number;
  index_active_limit: number;
  loop_budget_ms: number;
  loop_max_iterations: number;
  loop_max_tokens_read: number;
  turn_brief_max_tokens: number;
  turn_excerpts_max_tokens: number;
  composer_max_tokens: number;
  composer_timeout_ms: number;
  /** Потолок одного фонового вызова модели (посев, экстрактор, бэкфилл), мс. */
  aux_timeout_ms: number;
  /** Потолок одной задачи догонки ленты, мс. */
  backfill_budget_ms: number;
  read_messages_max: number;
  extract_min_chars: number;
  extract_batch_pairs: number;
  brief_min_change: number;
  reasoning_budget_composer: number;
  reasoning_budget_extractor: number;
  reasoning_budget_merge: number;
  /**
   * Разрешить размышление (thinking) во всех вспомогательных проходах памяти
   * (посев, экстрактор, композер). false = модель отвечает сразу без thinking:
   * генерация заметно быстрее, качество извлечения чуть ниже. По принципу
   * настройки «Reasoning» у перевода (translation_llm_reasoning).
   */
  reasoning: boolean;
  /** Только для тестов: в бою лок сида остаётся ручным (§5.3). */
  seed_auto_lock: boolean;
}

/**
 * Таймауты. Дефолты подняты, потому что вспомогательные проходы на reasoning
 * 8192 считаются минутами, а не секундами: прежние 15 минут транспорта и 15
 * секунд «таймаута композера» (который к тому же нигде не применялся) резали
 * формирование первых воспоминаний на середине. Правило: транспортный потолок
 * (`LLM_REQUEST_TIMEOUT_MS`, см. llm.service) больше любого дедлайна режима, а
 * дедлайн режима больше ожидаемого времени прохода. Значение <= 0 = без дедлайна.
 */
export const MEMORY_SETTINGS_DEFAULTS: MemorySettings = {
  default_mode: 'full',
  window_pairs: 5,
  window_min_tokens: 2500,
  window_max_tokens: 8000,
  memory_budget_ratio: 0.35,
  index_active_limit: 60,
  loop_budget_ms: 900_000,
  loop_max_iterations: 10,
  loop_max_tokens_read: 30_000,
  turn_brief_max_tokens: 900,
  turn_excerpts_max_tokens: 600,
  composer_max_tokens: 300,
  composer_timeout_ms: 600_000,
  aux_timeout_ms: 1_800_000,
  backfill_budget_ms: 3_600_000,
  read_messages_max: 30,
  extract_min_chars: 80,
  extract_batch_pairs: 1,
  brief_min_change: 0.15,
  reasoning_budget_composer: 1024,
  reasoning_budget_extractor: 8192,
  reasoning_budget_merge: 8192,
  reasoning: true,
  seed_auto_lock: false,
};

type NumericKey = { [K in keyof MemorySettings]: MemorySettings[K] extends number ? K : never }[keyof MemorySettings];

const NUMERIC_KEYS = Object.keys(MEMORY_SETTINGS_DEFAULTS).filter(
  (key) => typeof (MEMORY_SETTINGS_DEFAULTS as any)[key] === 'number'
) as NumericKey[];

import db from '../config/database';

function clampNumber(key: NumericKey, raw: string): number | null {
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  if (key === 'memory_budget_ratio' && (value <= 0 || value > 1)) return null;
  if (value < 0) return null;
  return value;
}

export function memoryEnabled(): boolean {
  const flag = process.env.MEMORY_ENABLED;
  return flag === undefined || flag === '' ? true : flag !== '0' && flag !== 'false';
}

export function maxConcurrentJobs(): number {
  // Одна модель на одном GPU: параллельные фоновые проходы только вредят (§2.6, §12).
  const raw = Number(process.env.MEMORY_MAX_JOBS ?? '1');
  return Number.isFinite(raw) && raw >= 1 ? Math.min(2, Math.floor(raw)) : 1;
}

export function getMemorySettings(userId: number): MemorySettings {
  const settings: MemorySettings = { ...MEMORY_SETTINGS_DEFAULTS };

  const rows = db
    .prepare("SELECT key, value FROM settings WHERE user_id = ? AND key LIKE 'memory_%'")
    .all(userId) as Array<{ key: string; value: string | null }>;

  for (const row of rows) {
    const name = row.key.slice('memory_'.length) as keyof MemorySettings;
    if (!(name in settings) || row.value === null) continue;

    if (typeof settings[name] === 'number') {
      const parsed = clampNumber(name as NumericKey, row.value);
      if (parsed !== null) (settings as any)[name] = parsed;
    } else if (typeof settings[name] === 'boolean') {
      (settings as any)[name] = row.value === '1' || row.value === 'true';
    } else if (name === 'default_mode') {
      settings.default_mode = row.value === 'memory' ? 'memory' : 'full';
    }
  }

  return settings;
}

export function setMemorySetting(userId: number, name: keyof MemorySettings, value: string | number | boolean): void {
  if (!(name in MEMORY_SETTINGS_DEFAULTS)) {
    throw new Error(`Неизвестная настройка режима: ${name}`);
  }

  db.prepare(
    `INSERT INTO settings (user_id, key, value, created_at, updated_at)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
  ).run(userId, `memory_${name}`, String(value));
}

/** Что UI показывает как «настройки режима», включая значения по умолчанию. */
export function describeMemorySettings(userId: number): Array<{ key: string; value: string | number | boolean; default: string | number | boolean }> {
  const current = getMemorySettings(userId);
  return (Object.keys(MEMORY_SETTINGS_DEFAULTS) as Array<keyof MemorySettings>).map((key) => ({
    key: `memory_${key}`,
    value: current[key],
    default: MEMORY_SETTINGS_DEFAULTS[key],
  }));
}
