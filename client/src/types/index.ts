export interface CharacterGreeting {
  id: number;
  character_id: number;
  message: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface Character {
  id?: number;
  name: string;
  description: string;
  short_description?: string;
  personality?: string;
  first_message: string;
  avatar?: string;
  current_greeting_index?: number | null;
  greetings?: CharacterGreeting[];
  greeting_count?: number;
  created_at?: string;
  updated_at?: string;
}

export interface User {
  id: number;
  username: string;
  email?: string;
  created_at?: string;
}

export type ContextMode = 'full' | 'memory';

export interface Chat {
  id: number;
  character_id: number;
  user_id: number;
  title?: string;
  context_mode?: ContextMode;
  created_at: string;
  updated_at: string;
}

// === Режим «Память» (§13 API) ===

export interface MemoryEntity {
  id: number;
  chat_id: number;
  kind: 'npc' | 'hero' | 'location' | 'item' | 'faction' | string;
  name: string;
  aliases: string[];
  brief: string | null;
  status: 'active' | string;
}

export interface MemoryState {
  enabled: boolean;
  chatId: number;
  contextMode: ContextMode;
  seed: { id: number; version: number; status: string; hash: string; updatedAt: string } | null;
  lockedSeedId: number | null;
  ready: boolean;
  progress: { lastExtractedMessageId: number | null; briefVersion: number };
  counts: {
    entities: number;
    facts: { total: number; active: number };
    links: number;
    events: number;
    jobs: { queued: number; running: number; done: number; failed: number; paused: number; total: number };
  };
  entityKinds: Array<{ kind: string; count: number }>;
  lastPlan: {
    id: number;
    createdAt: string;
    tokensMemory: number;
    tokensWindow: number;
    fallbackReason: string | null;
  } | null;
  queue: { running: number; intervalMs: number; enabled: boolean; lastTickAt: string | null; lastError: string | null };
}

export interface MemorySuggestion {
  id: number;
  kind: 'merge' | 'rename';
  entity_id: number;
  target_entity_id: number | null;
  suggested_name: string | null;
  reason: string | null;
  message_ids: number[];
  entityName: string;
  targetEntityName: string | null;
}

export interface MemoryChronologyNode {
  type: 'fact' | 'event';
  id: number;
  kind: string;
  text: string;
  detail?: string | null;
  asOfMessageId: number | null;
  refs: number[];
  superseded: boolean;
  createdAt: string | null;
}

export interface Message {
  id: number;
  chat_id: number;
  user_id: number;
  content: string;
  role: 'user' | 'assistant' | 'system';
  reasoning_content?: string | null;
  translated_content?: string | null;
  created_at: string;
  // Поля для статистики генерации (только для assistant сообщений)
  generated_at?: string | null;
  tokens_per_sec?: number | null;
  total_tokens?: number | null;
  reasoning_tokens?: number | null;  // Количество reasoning токенов
  generation_duration?: number | null;  // Время генерации в секундах (с сервера)
}

export interface Hero {
  id?: number;
  user_id?: number;
  name: string;
  description: string;
  created_at?: string;
  updated_at?: string;
}

export interface HeroVariation {
  id: number;
  user_id: number;
  name: string;
  display_name: string | null;
  description: string | null;
  avatar: string | null;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface SystemPrompt {
  id: number;
  user_id: number;
  name: string;
  description: string | null;
  prompt_text: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

// LLM Connection types
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

/**
 * Как управлять режимом размышлений:
 *  - 'reasoning_effort' (по умолчанию): слать chat_template_kwargs.reasoning_effort,
 *    никогда не слать enable_thinking:false (на hybrid-thinking моделях это
 *    провоцирует дословное копирование предыдущего хода);
 *  - 'chat_template_kwargs': историческое поведение, enable_thinking = reasoning;
 *  - 'none': не слать ничего.
 */
export type ThinkingControl = 'reasoning_effort' | 'chat_template_kwargs' | 'none';

/** Стоп-строки: 'auto' - по чат-шаблону движка, 'legacy' - старые Human:/Assistant:, 'none' - не слать */
export type StopTokensMode = 'auto' | 'legacy' | 'none';

export interface LlmConnection {
  id: number;
  user_id: number;
  name: string;
  base_url: string;
  api_key_encrypted: string | null;
  model: string;
  max_tokens: number;
  /** Размер контекста в токенах; null = определяется автоматически */
  context_length: number | null;
  /** Enable reasoning/thinking mode (1=enabled, 0=disabled) */
  reasoning: number;
  /** Reasoning effort: low | medium | high | xhigh. Отправляется только когда reasoning включён */
  reasoning_effort: string;
  /** Enable strict role alternation (1=enabled, 0=disabled) - merges consecutive same-role messages */
  strict_role_alternation: number;
  /** Параметры сэмплирования; temperature/top_p отправляются всегда, top_k/min_p - только если заданы */
  temperature: number | null;
  top_p: number | null;
  top_k: number | null;
  min_p: number | null;
  thinking_control: ThinkingControl;
  stop_tokens_mode: StopTokensMode;
  /** Защита от дословного повтора предыдущего хода (1=вкл, 0=выкл) */
  repetition_guard: number;
  /** Автоперезапуск генерации с другим сэмплированием при повторе (1=вкл, 0=выкл) */
  repetition_auto_retry: number;
  is_active: number;
  created_at: string;
  updated_at: string;
  api_key_masked?: string | null;
  has_api_key?: boolean;
  api_key_decrypted?: string;
}

export interface LlmConnectionCreate {
  name: string;
  base_url: string;
  api_key: string;
  model: string;
  max_tokens: number;
  context_length?: number | null;
  reasoning?: number;
  /** low | medium | high | xhigh */
  reasoning_effort?: string;
  strict_role_alternation?: number;
  temperature?: number | null;
  top_p?: number | null;
  top_k?: number | null;
  min_p?: number | null;
  thinking_control?: ThinkingControl;
  stop_tokens_mode?: StopTokensMode;
  repetition_guard?: number;
  repetition_auto_retry?: number;
}

export interface LlmConnectionUpdate {
  name?: string;
  base_url?: string;
  api_key?: string;
  model?: string;
  max_tokens?: number;
  context_length?: number | null;
  reasoning?: number;
  /** low | medium | high | xhigh */
  reasoning_effort?: string;
  strict_role_alternation?: number;
  temperature?: number | null;
  top_p?: number | null;
  top_k?: number | null;
  min_p?: number | null;
  thinking_control?: ThinkingControl;
  stop_tokens_mode?: StopTokensMode;
  repetition_guard?: number;
  repetition_auto_retry?: number;
}

export interface LlmTestResult {
  success: boolean;
  message: string;
  response_time_ms: number;
  model_response?: string;
  server_status?: number;
  server_error?: string;
  error?: string;
}
