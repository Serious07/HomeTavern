/**
 * LLM Service - Integration with llm-client library
 * Provides streaming generation with reasoning and content separation
 */

import { characterRepository } from '../repositories/character.repository';
import { chatRepository, Message } from '../repositories/chat.repository';
import { userRepository } from '../repositories/user.repository';
import { heroVariationRepository } from '../repositories/hero.variation.repository';
import { contextRepository } from '../repositories/context.repository';
import { chatBlockRepository, ChatBlock } from '../repositories/chat-block.repository';
import { compressionService } from './compression.service';
import { systemPromptService } from './system-prompt.service';
import { llmConnectionRepository } from '../repositories/llm-connection.repository';
import db from '../config/database';
import { debugPrompt, resetPromptHashCache } from './prompt-debug';

// File system utilities for logging (using dynamic import to avoid ESM/CJS conflicts)
let fs: any = null;
let pathLib: any = null;

async function getFsUtils() {
  if (!fs) {
    fs = await import('fs').then(m => m.default || m);
    pathLib = await import('path').then(m => m.default || m);
  }
  return { fs, pathLib };
}

/**
 * Экранирует спецсимволы для безопасного использования в XML/HTML
 */
function escapeXml(text: string): string {
  return text
    .replace(/&/g, String.fromCharCode(38) + 'amp;')
    .replace(/</g, String.fromCharCode(60) + 'lt;')
    .replace(/>/g, String.fromCharCode(62) + 'gt;')
    .replace(/"/g, String.fromCharCode(34) + 'quot;')
    .replace(/'/g, String.fromCharCode(39) + '#39;');
}

/**
 * Проверяет, включена ли генерация тегов подсветки диалогов для пользователя.
 * По умолчанию возвращает true (теги включены).
 */
export function isDialogTaggingEnabled(userId: number): boolean {
  try {
    const setting = db.prepare('SELECT value FROM settings WHERE user_id = ? AND key = ?').get(userId, 'dialog_tagging_enabled');
    // По умолчанию true — если настройки нет, теги генерируются
    return setting?.value !== 'false';
  } catch {
    return true;
  }
}

/**
 * Проверяет, не выключен ли глобально защита от дословных повторов для пользователя.
 * По умолчанию возвращает true (защита работает согласно настройке подключения).
 * Выключается только значением 'false' — когда защита срабатывает ложно, например
 * если сообщения по сюжету должны начинаться одинаково.
 */
export function isRepetitionGuardEnabled(userId: number): boolean {
  try {
    const setting = db.prepare('SELECT value FROM settings WHERE user_id = ? AND key = ?').get(userId, 'repetition_guard_enabled');
    // По умолчанию true — если настройки нет, защита включена
    return setting?.value !== 'false';
  } catch {
    return true;
  }
}

/**
 * Оценивает количество токенов в тексте.
 * На основе данных из ошибки: 56266 токенов для 77923 символов = 1.385 символов на токен.
 * Добавляем запас ~20% на структуру сообщений, role tokens и separators.
 * Итого: 1 токен ≈ 1.17 символов (делим на 1.17 чтобы получить conservative оценку)
 */
function estimateTokenCount(text: string): number {
  if (!text || text.length === 0) return 0;
  const chars = text.length;
  // 1.385 символов на токен + 20% запас = делим на ~1.17
  return Math.ceil(chars / 1.17);
}

/**
 * Возвращает известный лимит контекста модели, если он задан.
 * Используется для cloud-провайдеров, где API валидирует сумму input + output.
 */
function getModelContextLimit(baseURL: string, model: string): number {
  const normalizedBaseURL = baseURL.toLowerCase();
  const normalizedModel = model.toLowerCase();

  // Silicon Flow / SiliconCloud: Nex-AGI Nex-N2-Pro advertises 262K context.
  if (normalizedBaseURL.includes('siliconflow') && normalizedModel.includes('nex-agi/nex-n2-pro')) {
    return 262144;
  }

  return 0;
}

/**
 * Вычисляет безопасный лимит output tokens для API, где max_tokens должен
 * укладываться вместе с input в общий context window.
 */
function calculateSafeMaxOutputTokens(params: {
  requestedMaxOutput: number;
  estimatedInputTokens: number;
  explicitContextLength: number;
  baseURL: string;
  model: string;
  reserveTokens: number;
}): number {
  const {
    requestedMaxOutput,
    estimatedInputTokens,
    explicitContextLength,
    baseURL,
    model,
    reserveTokens,
  } = params;

  if (!Number.isFinite(requestedMaxOutput) || requestedMaxOutput <= 0) {
    return requestedMaxOutput;
  }

  const contextLength = explicitContextLength > 0
    ? explicitContextLength
    : getModelContextLimit(baseURL, model);

  if (contextLength <= 0) {
    return requestedMaxOutput;
  }

  const maxOutputForContext = contextLength - estimatedInputTokens - reserveTokens;
  if (maxOutputForContext <= 0) {
    return 1;
  }

  return Math.min(requestedMaxOutput, maxOutputForContext);
}

/**
 * Обрезает историю сообщений, чтобы уложиться в лимит контекста.
 * Возвращает обрезанный массив сообщений, сохраняя самые последние.
 */
function truncateHistoryToFitContext(
  historyMessages: Message[],
  compressedBlocks: ChatBlock[] | null,
  systemContent: string,
  characterProfileContent: string,
  heroProfileContent: string | null,
  currentMessage: string,
  heroName: string | null,
  maxInputTokens: number
): { truncatedHistory: Message[], usedCompression: boolean } {
  
  // Создаем маппинг message_id -> block для быстрого поиска
  const messageToBlock = new Map<number, ChatBlock>();
  const compressedBlockSummaries: Array<{ msg: Message, block: ChatBlock }> = [];
  
  if (compressedBlocks) {
    for (const block of compressedBlocks) {
      const messageIds = JSON.parse(block.original_message_ids || '[]') as number[];
      messageIds.forEach(msgId => {
        messageToBlock.set(msgId, block);
      });
      // Находим первое сообщение блока для summary
      const firstMsgId = block.start_message_id;
      const firstMsg = historyMessages.find(m => m.id === firstMsgId);
      if (firstMsg) {
        compressedBlockSummaries.push({ msg: firstMsg, block });
      }
    }
  }

  // Функция оценки общего количества токенов
  function estimateTotalTokens(historyToUse: Message[]): number {
    let total = 0;
    // System prompt + formatting instruction + character profile
    total += estimateTokenCount(systemContent);
    total += estimateTokenCount(characterProfileContent);
    if (heroProfileContent) {
      total += estimateTokenCount(heroProfileContent);
    }
    // Current message
    total += estimateTokenCount(currentMessage);
    
    // History messages
    for (const msg of historyToUse) {
      if (msg.hidden) continue;
      const block = messageToBlock.get(msg.id);
      if (block && block.is_compressed === 1 && msg.id === block.start_message_id) {
        // Summary for compressed block
        const summary = `[Сжатая история: ${block.title}]\n${block.summary}`;
        total += estimateTokenCount(summary);
      } else if (!block || block.is_compressed !== 1) {
        const content = msg.role === 'user'
          ? (msg.translated_content || msg.content)
          : msg.content;
        total += estimateTokenCount(content);
      }
    }
    
    // Добавляем токены за структуру сообщений (role tokens, separators)
    // Примерно 4 токена на сообщение
    total += historyToUse.length * 4;
    
    return total;
  }

  // Если сжатие уже используется, проверяем, укладываемся ли мы
  const totalTokensWithCompression = estimateTotalTokens(historyMessages);
  if (totalTokensWithCompression <= maxInputTokens) {
    return { truncatedHistory: historyMessages, usedCompression: true };
  }

  // Если сжатие не используется, пробуем обрезать историю
  let effectiveHistory: Message[] = historyMessages;
  
  if (compressedBlocks && compressedBlocks.length > 0) {
    // Сжатие уже используется - удаляем несжатые сообщения из начала истории
    // Оставляем только последние N сообщений, которые помещаются в контекст
    let left = 0;
    let right = effectiveHistory.length;
    
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      const testHistory = effectiveHistory.slice(mid);
      const tokens = estimateTotalTokens(testHistory);
      
      if (tokens <= maxInputTokens) {
        // Проверяем, можно ли добавить ещё
        if (mid > 0) {
          const testHistory2 = effectiveHistory.slice(mid - 1);
          const tokens2 = estimateTotalTokens(testHistory2);
          if (tokens2 <= maxInputTokens) {
            left = mid;
          } else {
            right = mid;
            break;
          }
        } else {
          break;
        }
      } else {
        left = mid + 1;
      }
    }
    
    // Находим минимальный срез, который укладывается
    for (let i = 0; i < effectiveHistory.length; i++) {
      const testHistory = effectiveHistory.slice(i);
      const tokens = estimateTotalTokens(testHistory);
      if (tokens <= maxInputTokens) {
        effectiveHistory = testHistory;
        // Пробуем добавить ещё одно сообщение
        if (i > 0) {
          const testHistory2 = effectiveHistory.slice(-effectiveHistory.length - 1);
          const tokens2 = estimateTotalTokens(testHistory2);
          if (tokens2 <= maxInputTokens) {
            effectiveHistory = historyMessages.slice(i - 1);
          }
        }
        break;
      }
    }
  } else {
    // Сжатие не используется - нужно предложить сжатие
    // Возвращаем пустую историю, чтобы клиент предложил сжатие
    return { truncatedHistory: [], usedCompression: false };
  }

  const finalTokens = estimateTotalTokens(effectiveHistory);
  console.log(`[LLMService] History truncated: ${historyMessages.length} -> ${effectiveHistory.length} messages (${finalTokens} tokens)`);
  
  return { truncatedHistory: effectiveHistory, usedCompression: true };
}

// Типы для LLM
export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMOptions {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
}

export interface StreamChunk {
  /**
   * 'reasoning_token' | 'content_token' - токены генерации.
   * 'repetition_detected' - обнаружен дословный повтор предыдущего хода, генерация
   *   прервана и начнётся заново;
   * 'stream_restart' - клиенту надо стереть уже показанный текст новой попытки;
   * 'repetition_warning' - повтор остался и после ретрая, генерация остановлена.
   */
  type: 'reasoning_token' | 'content_token' | 'repetition_detected' | 'stream_restart' | 'repetition_warning' | 'prefill';
  token: string;
  /** Служебная информация для событий повтора */
  meta?: Record<string, any>;
}

/**
 * Context object passed through the stream to communicate timing back to caller.
 * firstTokenTime is set when the first token (reasoning or content) is received,
 * so that speed calculation excludes preprocessing time.
 */
export interface StreamTimingContext {
  firstTokenTime: number;
}

export interface GenerationStats {
  startTime: number;
  endTime: number;
  durationSecs: number;
  contentTokenCount: number;
  tokensPerSec: number;
}

// Типы для usage из LLM ответа
export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface StreamChunkWithUsage extends StreamChunk {
  usage?: Usage;
}

export interface ChatContext {
  chat: any;
  character: any;
  heroProfile: string | null;
  heroName: string | null;
  historyMessages: any[];
}

/**
 * Заменяет плейсхолдеры {{user}}, {user}, {{USER}}, {USER} и т.д. на имя героя
 */
export function replaceUserPlaceholders(text: string, heroName: string | null): string {
  if (!heroName) {
    return text;
  }
  
  // Заменяем различные варианты плейсхолдеров (регистронезависимо)
  const placeholders = [
    /\{\{user\}\}/gi,
    /\{user\}/gi,
    /\{\{USER\}\}/gi,
    /\{USER\}/gi,
    /\{\{User\}\}/gi,
    /\{User\}/gi,
  ];
  
  let result = text;
  for (const placeholder of placeholders) {
    result = result.replace(placeholder, heroName);
  }
  
  return result;
}

/**
 * Инструкция для LLM о форматировании текста с тегами.
 * ДОБАВЛЯЕТСЯ в конец системного промпта.
 * 
 * Используется для автоматического распознавания типов речи на клиенте
 * и стилизации их в MarkdownRenderer.
 * 
 * Теги НЕ видны при отображении — клиент преобразует их в стилизованные span.
 */
export const LLM_FORMATTING_INSTRUCTION = `
# Форматирование текста (ОБЯЗАТЕЛЬНО)

Используй специальные теги для маркирования типов речи. Клиент автоматически
преобразует их в стилизованный текст. Теги НЕ видны при отображении.

## Теги:

### <speech>...</speech> — прямая речь персонажей
Оранжевый жирный текст. ОБЕРТАЙ В ЭТОТ ТЕГ ТОЛЬКО слова, которые произносит персонаж.
Каждая реплика — отдельный <speech>...</speech> тег.

### <monologue>...</monologue> — монолог или внутренние мысли
Оранжевый курсив. Используй для мыслей персонажа или длинных монологов.

### <narration>...</narration> — описание действий и окружения
Обычный текст (теги просто удаляются).

## ГЛАВНОЕ ПРАВИЛО:

В speech — ТОЛЬКО слова персонажа. Всё остальное — narration.

### Критически важно:

Если после начала речи идёт НЕ речь (описание, пояснение, реакция) — СРАЗУ закрывай speech и продолжай в narration:

❌ Неправильно (описание в speech):
<speech>— Сынок, — голос звучит резко, без тени ожидания благодарности. — Мне завтра к обеду нужен новый крем для лица. Снимешь с карты, которая под подушкой, и купишь. Не забудь.</speech>

✅ Правильно (разделяем речь и описание):
<speech>— Сынок,</speech> <narration>голос звучит резко, без тени ожидания благодарности.</narration> <speech>— Мне завтра к обеду нужен новый крем для лица. Снимешь с карты, которая под подушкой, и купишь. Не забудь.</speech>

❌ Неправильно (действие в speech):
<speech>— Ты там всё ещё возишься? Кружку поставь на место, а то тараканы разгуляются. И не забудь выключить свет, когда пойдёшь спать.</speech> <narration>Она уходит в свой угол.</narration>

✅ Правильно (каждое предложение речи в своём теге):
<speech>— Ты там всё ещё возишься?</speech> <speech>Кружку поставь на место, а то тараканы разгуляются.</speech> <speech>И не забудь выключить свет, когда пойдёшь спать.</speech> <narration>Она уходит в свой угол.</narration>

### Простое правило:

1. Вижу слова персонажа → <speech>...</speech>
2. Вижу описание/действие/пояснение → <narration>...</narration>
3. Снова слова → новый <speech>...</speech>

### Разбор примеров:

✅ Пример 1 (короткий диалог):
<narration>Дмитрий наклоняется вперед.</narration> <speech>— Еще одна игра?</speech> <narration>Он переспрашивает.</narration> <speech>— Но мы только-только вышли в мобильные!</speech>

✅ Пример 2 (разделённая речь):
<speech>— Ты там ещё долго?</speech> <narration>Голос звучит без вопроса, скорее как констатация факта.</narration> <narration>Она ставит корзинку на стол.</narration> <speech>— После мытья протри плиту.</speech> <narration>Она говорит, не поворачиваясь.</narration>

✅ Пример 3 (семейная сцена):
<narration>Вода в раковине ледяная.</narration> <speech>— Галина,</speech> <narration>зовёт из комнаты Людмила.</narration> <speech>— Ты что, опять забыла про стирку?</speech> <narration>Снаружи взвизгивают сирены.</narration> <speech>— Да я всё сделаю,</speech> <narration>отвечает бабушка.</narration>

✅ Пример 4 (сложная сцена):
<narration>Бабушка поднимается из-за стола.</narration> <speech>— Ты там всё ещё возишься?</speech> <speech>Кружку поставь на место, а то тараканы разгуляются.</speech> <narration>Она уходит в свой угол и начинает наводить порядок.</narration> <narration>Мать Галина высматривается из коридора.</narration> <speech>— Сынок,</speech> <narration>голос звучит резко, без тени ожидания благодарности.</narration> <speech>— Мне завтра к обеду нужен новый крем для лица. Снимешь с карты, которая под подушкой, и купишь. Не забудь.</speech> <narration>Она захлопывает дверь, не дожидаясь ответа.</narration>

❌ Пример 5 (речь без тегов):
— Ты там всё ещё возишься? Кружку поставь на место. Она уходит в свой угол.

❌ Пример 6 (слишком длинный тег с несколькими репликами):
<speech>— Привет! — сказал он. — Как дела? — спросила она.</speech>

## Важно:
- В <speech>...</speech> только СЛОВА персонажа, которые он произносит
- После речи — всегда <narration> для пояснений, действий, реакций
- НЕ включай в speech пояснения КАК сказано
- НЕ включай в speech описания тона, реакции, молчания
- Каждая новая реплика — НОВЫЙ <speech>...</speech> тег
- Клиент автоматически преобразует теги в стилизованный текст
- Теги НЕ отображаются пользователю
`;

/**
 * Форматирование истории сообщений для Qwen 3.5
 * Системный промпт в САМОМ НАЧАЛЕ, затем профиль героя, история, текущее сообщение
 */
export function formatMessagesForQwen(
  userId: number,
  character: any,
  heroProfile: string | null,
  heroName: string | null,
  historyMessages: any[],
  currentMessage: string
): LLMMessage[] {
  const messages: LLMMessage[] = [];

  // 1. Получаем активный системный промпт пользователя
  const systemParts: string[] = [];
  
  const activePrompt = systemPromptService.getActiveSystemPrompt(userId);
  if (activePrompt?.prompt_text) {
    const processedSystemPrompt = replaceUserPlaceholders(activePrompt.prompt_text, heroName);
    systemParts.push(processedSystemPrompt);
  }

  // Добавляем инструкцию по форматированию текста (если включена настройка)
  if (isDialogTaggingEnabled(userId)) {
    systemParts.push(LLM_FORMATTING_INSTRUCTION.trim());
  }

  // 2. Описание персонажа (Character profile)
  const characterProfileParts: string[] = [];
  characterProfileParts.push(`Name: ${character.name}`);
  if (character.description) {
    characterProfileParts.push(`Description: ${character.description}`);
  }
  if (character.personality) {
    characterProfileParts.push(`Personality: ${character.personality}`);
  }
  if (characterProfileParts.length > 0) {
    systemParts.push(`Character:\n${characterProfileParts.join('\n')}`);
  }

  // 3. Профиль героя (Hero profile)
  if (heroProfile) {
    systemParts.push(`Hero Profile:\n${heroProfile}`);
  }

  // Добавляем одно системное сообщение только если есть что-то
  if (systemParts.length > 0) {
    messages.push({
      role: 'system',
      content: systemParts.join('\n\n')
    });
  }

  // 2. История сообщений (с учётом hidden)
  for (const msg of historyMessages) {
    if (msg.hidden) continue; // Пропускаем скрытые сообщения

    const role = msg.role === 'user' ? 'user' : 'assistant';
    
    // Для LLM всегда используем английский текст:
    // - user сообщения: translated_content (перевод с русского на английский)
    // - assistant сообщения: content (оригинал на английском)
    let contentForLLM = msg.role === 'user'
      ? (msg.translated_content || msg.content)  // Если есть перевод, используем его
      : msg.content;  // Для assistant используем оригинал (уже на английском)
    
    // Заменяем плейсхолдеры {{User}}, {user} и т.д. на реальное имя героя
    contentForLLM = replaceUserPlaceholders(contentForLLM, heroName);
    
    messages.push({
      role,
      content: contentForLLM
    });
  }

  // 3. Текущее сообщение пользователя (также заменяем плейсхолдеры)
  const processedCurrentMessage = replaceUserPlaceholders(currentMessage, heroName);
  messages.push({
    role: 'user',
    content: processedCurrentMessage
  });

  return messages;
}

  /**
   * Внутренняя функция форматирования с поддержкой сжатых блоков
   * historyMessages уже обрезана снаружи
   */
  function formatMessagesForQwenInternal(
    userId: number,
    character: any,
    heroProfile: string | null,
    heroName: string | null,
    historyMessages: Message[],
    currentMessage: string,
    compressedBlocks: ChatBlock[] | null  // Сжатые блоки (null = без сжатия)
  ): LLMMessage[] {
    const messages: LLMMessage[] = [];

    // 1. Получаем активный системный промпт пользователя
    const systemParts: string[] = [];
    
    const activePrompt = systemPromptService.getActiveSystemPrompt(userId);
    if (activePrompt?.prompt_text) {
      const processedSystemPrompt = replaceUserPlaceholders(activePrompt.prompt_text, heroName);
      systemParts.push(processedSystemPrompt);
    }

    // Добавляем инструкцию по форматированию текста (если включена настройка)
    if (isDialogTaggingEnabled(userId)) {
      systemParts.push(LLM_FORMATTING_INSTRUCTION.trim());
    }

    // 2. Описание персонажа (Character profile)
    const characterProfileParts: string[] = [];
    characterProfileParts.push(`Name: ${character.name}`);
    if (character.description) {
      characterProfileParts.push(`Description: ${character.description}`);
    }
    if (character.personality) {
      characterProfileParts.push(`Personality: ${character.personality}`);
    }
    if (characterProfileParts.length > 0) {
      systemParts.push(`Character:\n${characterProfileParts.join('\n')}`);
    }

    // 3. Профиль героя (Hero profile)
    if (heroProfile) {
      systemParts.push(`Hero Profile:\n${heroProfile}`);
    }

    // Добавляем одно системное сообщение только если есть что-то
    if (systemParts.length > 0) {
      messages.push({
        role: 'system',
        content: systemParts.join('\n\n')
      });
    }

    // Создаем маппинг message_id -> block для быстрого поиска
    const messageToBlock = new Map<number, ChatBlock>();
    if (compressedBlocks) {
      for (const block of compressedBlocks) {
        const messageIds = JSON.parse(block.original_message_ids || '[]') as number[];
        messageIds.forEach(msgId => {
          messageToBlock.set(msgId, block);
        });
      }
    }

    // 4. История сообщений (с учётом hidden и сжатых блоков)
    for (const msg of historyMessages) {
      if (msg.hidden) continue; // Пропускаем скрытые сообщения

      // Проверяем, входит ли сообщение в сжатый блок
      const block = messageToBlock.get(msg.id);

      if (block && block.is_compressed === 1) {
        // Если это первое сообщение блока (start_message_id), добавляем summary
        // Используем role: 'user' вместо 'system', т.к. system сообщение должно быть первым
        // ВАЖНО: summary оборачивается в XML-теги, чтобы LLM могла чётко отличить
        // сжатый блок от реального сообщения в истории
        if (msg.id === block.start_message_id) {
          const summaryText = block.summary_translation || block.summary;
          const titleText = block.title_translation || block.title;
          messages.push({
            role: 'user',
            content: `<compressed_history_block>\n<block_title>${escapeXml(titleText)}</block_title>\n<block_summary>${escapeXml(summaryText)}</block_summary>\n<original_message_count>${JSON.parse(block.original_message_ids || '[]').length} messages compressed</original_message_count>\n</compressed_history_block>`
          });
        }
        // Пропускаем остальные сообщения блока (они уже в summary)
        continue;
      }

      // Если сообщение не в блоке или сжатие отключено, добавляем как обычно
      const role = msg.role === 'user' ? 'user' : 'assistant';
      
      // Для LLM всегда используем английский текст:
      // - user сообщения: translated_content (перевод с русского на английский)
      // - assistant сообщения: content (оригинал на английском)
      let contentForLLM = msg.role === 'user'
        ? (msg.translated_content || msg.content)  // Если есть перевод, используем его
        : msg.content;  // Для assistant используем оригинал (уже на английском)
      
      // Заменяем плейсхолдеры {{User}}, {user} и т.д. на реальное имя героя
      contentForLLM = replaceUserPlaceholders(contentForLLM, heroName);
      
      messages.push({
        role,
        content: contentForLLM
      });
    }

    // 5. Текущее сообщение пользователя (также заменяем плейсхолдеры)
    const processedCurrentMessage = replaceUserPlaceholders(currentMessage, heroName);
    messages.push({
      role: 'user',
      content: processedCurrentMessage
    });

    return messages;
  }

/**
 * Форматирование истории с учётом сжатых блоков
 * ВАЖНО: summary добавляется ОДИН РАЗ для каждого блока
 */
export function formatMessagesForQwenWithCompression(
  userId: number,
  character: any,
  heroProfile: string | null,
  heroName: string | null,
  historyMessages: Message[],
  currentMessage: string,
  compressedBlocks: ChatBlock[]
): LLMMessage[] {
  return formatMessagesForQwenInternal(
    userId,
    character,
    heroProfile,
    heroName,
    historyMessages,
    currentMessage,
    compressedBlocks
  );
}

const LLM_TRANSPORT_TIMEOUT_DEFAULT_MS = 3_600_000; // 60 минут
/** Нижняя граница: меньше 10 минут вспомогательный проход не живёт в принципе. */
const LLM_TRANSPORT_TIMEOUT_MIN_MS = 600_000;

/**
 * Потолок одного HTTP-запроса к эндпоинту, мс (`LLM_REQUEST_TIMEOUT_MS`).
 *
 * Раньше было жёстко 900000 (15 минут) и это резало вспомогательные проходы
 * режима «Память»: посев мира и батч экстрактора на reasoning 8192 укладываются
 * в 5-15 минут только на быстрой модели, на медленной - не успевают вовсе, и
 * задача падала с `Request timeout`, не успев сформировать ответ. Теперь
 * транспортный потолок заметно больше дефолтного (60 минут) и настраивается
 * окружением; режим при этом сам себе ставит дедлайн покороче (см.
 * `memory/deadline.ts` и настройку `memory_aux_timeout_ms`), чтобы вечный запой
 * одного вызова не был нормой.
 */
export function llmTransportTimeoutMs(): number {
  const raw = Number(process.env.LLM_REQUEST_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= LLM_TRANSPORT_TIMEOUT_MIN_MS) return Math.floor(raw);
  return LLM_TRANSPORT_TIMEOUT_DEFAULT_MS;
}

export class LLMService {
  private baseURL: string;
  private apiKey: string;
  private model: string;
  private maxTokens: number;
  /** Enable reasoning/thinking mode for llama.cpp (chat_template_kwargs.enable_thinking) */
  private reasoning: boolean = true;
  /**
   * Reasoning effort: low | medium | high | xhigh.
   * Отправляется провайдеру только когда reasoning включён: при выключенном мышлении
   * поле в тело запроса не попадает (некоторые эндпоинты на него реагируют ошибкой).
   */
  private reasoningEffort: string = 'medium';
  /** Enable strict role alternation (merge consecutive same-role messages before sending) */
  private strictRoleAlternation: boolean = false;

  /**
   * Параметры сэмплирования активного подключения.
   *
   * temperature/top_p отправляются провайдеру ВСЕГДА. Раньше они не отправлялись
   * вообще, и локальные движки (например Strata) уходили в жадный декодинг:
   * модель выдавала байт-в-байт копию своего предыдущего сообщения.
   * top_k/min_p - расширения llama.cpp-семейства, NULL = не отправлять поле,
   * чтобы облачные API не отвечали 400 на неизвестные параметры.
   */
  private temperature: number = 0.8;
  private topP: number = 0.95;
  private topK: number | null = null;
  private minP: number | null = null;

  /**
   * Как управлять режимом размышлений:
   *   'reasoning_effort' (default) - слать chat_template_kwargs.reasoning_effort
   *     (+ продублировать верхнеуровнево), НИКОГДА не слать enable_thinking:false.
   *     На hybrid-thinking моделях (Qwen3-семейство) принудительное
   *     enable_thinking:false приводит к вырожденному копированию предыдущего хода.
   *   'chat_template_kwargs' - историческое поведение: enable_thinking = reasoning.
   *   'none' - не слать ни то, ни другое.
   */
  private thinkingControl: string = 'reasoning_effort';

  /** 'auto' (по чат-шаблону движка) | 'legacy' | 'none' */
  private stopTokensMode: string = 'auto';

  /** Защита от дословного повтора предыдущего хода ассистента */
  private repetitionGuard: boolean = true;
  /** Авто-ретрай с другим сэмплированием, если повтор всё же начался */
  private repetitionAutoRetry: boolean = true;

  /** Кэш решения по стоп-строкам: origin -> массив стоп-строк либо null */
  private stopTokensByOrigin: Map<string, string[] | null> = new Map();
  /**
   * Кэш chat_template по origin: undefined - ещё не спрашивали, null - эндпоинт
   * шаблон не отдаёт (облачной API). По нему решаем, слать ли chat_template_kwargs.
   */
  private chatTemplateByOrigin: Map<string, string | null> = new Map();

  /** Старые стоп-строки для Vicuna/Alpaca-подобных шаблонов */
  private static readonly LEGACY_STOP_TOKENS = ['\n\nHuman:', '\n\nAssistant:'];

  /** Сколько нормализованных символов сравниваем с предыдущим ходом */
  private static readonly REPETITION_CHECK_WINDOW = 400;
  /** Столько же накапливаем, прежде чем сравнивать (раньше - слишком мало данных) */
  private static readonly REPETITION_MIN_CHARS = 200;
  /** Короткие ходы (приветствия) не считаем повтором */
  private static readonly REPETITION_MIN_PREV_CHARS = 80;
  private client: any; // LLMClient instance
  private activeAbortControllers: Map<number, AbortController> = new Map();
  private currentConnectionId: number | null = null;

  /**
   * Диагностическое значение context window.
   * HomeTavern больше не использует его для ограничения max_tokens:
   * решение о достижении лимита принимает провайдер.
   */
  private maxContextLength: number = 0;

  // ==================== Retry Configuration ====================
  /**
   * Максимальное количество повторных попыток при ошибках API
   */
  private readonly maxRetries: number = 3;

  /**
   * Базовая задержка между повторными попытками (в миллисекундах)
   * Используется экспоненциальная задержка: baseDelay * 2^attempt
   */
  private readonly baseRetryDelay: number = 1000; // 1 секунда

  /**
   * Максимальная задержка между повторными попытками (в миллисекундах)
   * Не превышает это значение даже при большой степени экспоненты
   */
  private readonly maxRetryDelay: number = 30000; // 30 секунд
  /**
   * Максимальный вывод (response tokens).
   * Значение берётся из активного подключения в БД/UI и отправляется провайдеру как есть.
   */
  private maxOutputTokens: number = 32000;

  /**
   * Диагностический флаг: использовался ранее для cloud-provider лимитов.
   * Сейчас не ограничивает max_tokens.
   */
  private useContextLimits: boolean = false;

  /**
   * Проверяет, является ли ошибка "временной" и требует повторной попытки.
   * Временные ошибки — сетевые сбои, таймауты, серверные ошибки 5xx, rate limiting 429.
   */
  private isRetryableError(error: any): { retryable: boolean; delay?: number } {
    // Если это AbortError — отмена пользователем, не повторяем
    if (error?.name === 'AbortError') {
      return { retryable: false };
    }

    const message = error?.message || String(error);
    const statusCode = error?.status || error?.response?.status;
    const code = error?.code;

    // HTTP 429 Too Many Requests — rate limiting, повторяем с увеличенной задержкой
    if (statusCode === 429) {
      const retryAfter = error?.headers?.['retry-after'] 
        ? parseInt(error.headers['retry-after'], 10) * 1000 
        : undefined;
      return { 
        retryable: true, 
        delay: retryAfter || this.baseRetryDelay * 4 // увеличенная задержка для rate limiting
      };
    }

    // HTTP 5xx серверные ошибки — повторяем
    if (statusCode && statusCode >= 500 && statusCode < 600) {
      return { retryable: true };
    }

    // HTTP 400 Bad Request — проблема в запросе, не повторяем
    if (statusCode === 400) {
      return { retryable: false };
    }

    // HTTP 401/403 — ошибки авторизации, не повторяем
    if (statusCode === 401 || statusCode === 403) {
      return { retryable: false };
    }

    // HTTP 404 — неверный endpoint, не повторяем
    if (statusCode === 404) {
      return { retryable: false };
    }

    // HTTP 413 Payload Too Large — промпт слишком большой, не повторяем
    if (statusCode === 413) {
      return { retryable: false };
    }

    // Сетевые ошибки Node.js
    if (code === 'ECONNRESET' || 
        code === 'ECONNREFUSED' || 
        code === 'ETIMEDOUT' || 
        code === 'EAI_AGAIN' ||
        code === 'ENOTFOUND') {
      return { retryable: true };
    }

    // Timeout error — таймаут запроса
    if (message.includes('timeout') || 
        message.includes('ETIMEDOUT') ||
        message.includes('Request timed out')) {
      return { retryable: true };
    }

    // Network request failed / fetch error
    if (message.includes('network error') || 
        message.includes('fetch failed') ||
        message.includes('ECONNREFUSED') ||
        message.toLowerCase().includes('econnrefused')) {
      return { retryable: true };
    }

    // Unknown errors — пробуем повторить один раз с минимальной задержкой
    if (error || true) {
      return { retryable: true, delay: this.baseRetryDelay };
    }

    return { retryable: false };
  }

  /**
   * Универсальная функция для выполнения операций с повторными попытками.
   * Использует экспоненциальную задержку: baseDelay * 2^attempt.
   * 
   * @param operation — асинхронная операция для выполнения
   * @param contextLabel — метка для логирования (например, 'generateStream for chat 123')
   * @param maxRetries — максимальное количество попыток (по умолчанию из класса)
   * @param baseDelay — базовая задержка в мс (по умолчанию из класса)
   * @returns результат операции
   */
  private async withRetry<T>(
    operation: () => Promise<T>,
    contextLabel: string,
    maxRetries?: number,
    baseDelay?: number
  ): Promise<T> {
    const retries = maxRetries ?? this.maxRetries;
    const base = baseDelay ?? this.baseRetryDelay;

    let lastError: any;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;

        // Проверяем, стоит ли повторять
        const { retryable, delay } = this.isRetryableError(error);
        
        if (!retryable || attempt >= retries) {
          // Не повторяем или исчерпали попытки
          const errorMsg = error instanceof Error ? error.message : String(error);
          if (!retryable) {
            console.log(`[LLMService.${contextLabel}] Non-retryable error:`, errorMsg);
          } else {
            console.error(`[LLMService.${contextLabel}] Max retries (${retries}) reached. Last error:`, errorMsg);
          }
          throw error;
        }

        // Вычисляем задержку с экспоненциальным backoff
        const exponentialDelay = base * Math.pow(2, attempt);
        const actualDelay = Math.min(exponentialDelay, delay ?? this.maxRetryDelay);
        const errorMsg = error instanceof Error ? error.message : String(error);

        console.log(
          `[LLMService.${contextLabel}] Retry ${attempt + 1}/${retries} in ${actualDelay}ms... ` +
          `(Error: ${errorMsg})`
        );

        // Ждаем перед повторной попыткой
        await new Promise(resolve => setTimeout(resolve, actualDelay));
      }
    }

    // Теоретически недостижимо, но TypeScript требует
    throw lastError;
  }

  /**
   * Определяет, является ли провайдер облачным (с лимитом контекста)
   */
  private _isCloudProvider(): boolean {
    const url = this.baseURL.toLowerCase();
    // OpenRouter, z.ai, SiliconFlow и другие cloud провайдеры имеют жёсткий лимит контекста
    return url.includes('openrouter') || 
           url.includes('z.ai') || 
           url.includes('together') ||
           url.includes('perplexity') ||
           url.includes('fireworks') ||
           url.includes('anyscale') ||
           url.includes('siliconflow');
  }

  /**
   * Определяет, является ли провайдер Silicon Flow
   */
  private _isSiliconFlow(): boolean {
    const url = this.baseURL.toLowerCase();
    return url.includes('siliconflow');
  }

  /**
   * Стоп-строки для текущего подключения.
   *
   * Раньше выбор был зашит: '\n\nHuman:' / '\n\nAssistant:' отправлялись всем
   * провайдерам, кроме Silicon Flow. Для ChatML-шаблонов (Qwen и большинство
   * современных) эти строки в шаблоне отсутствуют, а для старых
   * Vicuna/Alpaca-подобных моделей они по-прежнему нужны. Поэтому режим
   * теперь задаётся подключением:
   *   'legacy' - всегда слать старые стоп-строки;
   *   'none'   - никогда не слать;
   *   'auto'   - смотреть chat_template llama.cpp-совместимого движка (/props):
   *              есть Human:/Assistant: - слать, ChatML - не слать.
   * Если /props недоступен (облачные API), остаётся прежнее поведение, чтобы
   * существующие подключения не сломались.
   */
  private async resolveStopTokens(): Promise<string[] | null> {
    // Для Silicon Flow — не используем стоп-токены (модели могут их не поддерживать)
    if (this._isSiliconFlow()) return null;
    if (this.stopTokensMode === 'none') return null;
    if (this.stopTokensMode === 'legacy') return LLMService.LEGACY_STOP_TOKENS;

    const origin = this.getOrigin();
    const cached = this.stopTokensByOrigin.get(origin);
    if (cached !== undefined) return cached;

    const template = await this.probeChatTemplate();
    let result: string[] | null;
    if (!template) {
      // Движок не отдал шаблон - держим прежнее поведение
      result = LLMService.LEGACY_STOP_TOKENS;
    } else if (/Human:|Assistant:/.test(template)) {
      result = LLMService.LEGACY_STOP_TOKENS;
    } else {
      result = null;
    }

    this.stopTokensByOrigin.set(origin, result);
    console.log(
      `[LLMService] Stop tokens for ${origin}: ${result ? JSON.stringify(result) : 'none'} ` +
      `(mode=${this.stopTokensMode}, chat_template=${template ? 'получен' : 'недоступен'})`
    );
    return result;
  }

  /** Origin эндпоинта: /props живёт на корне сервера, а не внутри /v1 */
  private getOrigin(): string {
    try {
      return new URL(this.baseURL).origin;
    } catch {
      return this.baseURL;
    }
  }

  /**
   * GET /props на llama.cpp-совместимом движке (llama.cpp, TabbyAPI, Strata,
   * LM Studio). Возвращает chat_template либо null, если эндпоинт недоступен.
   */
  private async probeChatTemplate(timeoutMs: number = 3000): Promise<string | null> {
    const origin = this.getOrigin();
    if (this.chatTemplateByOrigin.has(origin)) {
      return this.chatTemplateByOrigin.get(origin) ?? null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let template: string | null = null;
    try {
      const response = await fetch(`${origin}/props`, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (response.ok) {
        const props = await response.json() as any;
        template = typeof props?.chat_template === 'string' ? props.chat_template : null;
      }
    } catch {
      template = null;
    } finally {
      clearTimeout(timer);
    }

    this.chatTemplateByOrigin.set(origin, template);
    return template;
  }

  /**
   * Понимает ли эндпоинет chat_template_kwargs. Это расширение llama.cpp-семейства
   * (llama.cpp, TabbyAPI, Strata, LM Studio) - движок, который отдал chat_template
   * через /props, его точно принимает. Облачные API (OpenAI, Gemini, OpenRouter)
   * такое поле не понимают, поэтому для них остаётся только верхнеуровневый
   * reasoning_effort. Если /props мы ещё не спрашивали - держим прежнее поведение
   * (поле отправляется), чтобы не менять поведение провайдеров без данных.
   */
  private supportsChatTemplateKwargs(): boolean {
    const cached = this.chatTemplateByOrigin.get(this.getOrigin());
    return cached === undefined ? true : cached !== null;
  }

  /**
   * Единственная точка, собирающая тело запроса /chat/completions.
   * Из неё же пишется и лог запроса, поэтому сохранённый лог воспроизводится
   * curl'ом 1-в-1 (раньше лог расходился с реальным телом: в нём не было
   * chat_template_kwargs и сэмплирования, из-за чего диагностика вводила в заблуждение).
   */
  private buildChatRequestBody(
    messages: LLMMessage[],
    maxTokens: number,
    stopTokens: string[] | null,
    overrides: {
      temperature?: number;
      topP?: number;
      thinkingControl?: string;
      reasoningEffort?: string;
      /**
       * Явное управление размышлением для этого вызова (вспомогательные проходы
       * режима «Память»). undefined = как у подключения (this.reasoning).
       * Явный false в режиме reasoning_effort дополнительно шлёт
       * enable_thinking:false: отсутствие reasoning_effort у hybrid-моделей - это
       * шаблонное размышление по умолчанию, а не выключенное (тот же принцип,
       * что у выключенного Reasoning в переводе).
       */
      reasoning?: boolean;
    } = {}
  ): Record<string, any> {
    const body: Record<string, any> = {
      model: this.model,
      messages,
      stream: true,
      max_tokens: maxTokens,
    };

    if (stopTokens !== null) {
      body.stop = stopTokens;
    }

    // Сэмплирование отправляем всегда: без него локальные движки декодируют жадно
    body.temperature = overrides.temperature ?? this.temperature ?? 0.8;
    body.top_p = overrides.topP ?? this.topP ?? 0.95;
    if (this.topK !== null && this.topK !== undefined) body.top_k = this.topK;
    if (this.minP !== null && this.minP !== undefined) body.min_p = this.minP;

    const thinkingControl = overrides.thinkingControl ?? this.thinkingControl;
    const effort = overrides.reasoningEffort ?? this.reasoningEffort ?? 'medium';
    const chatTemplateKwargs: Record<string, any> = {};

    // Эффективное размышление этого вызова: подключение и вызывающая сторона
    // (вспомогательный проход памяти) выключают его независимо, включить же
    // поверх выключенного подключения override не может.
    const reasoning = overrides.reasoning === false ? false : this.reasoning;

    if (thinkingControl === 'reasoning_effort') {
      // На выключенном reasoning ничего не отправляем: принудительное
      // enable_thinking:false на hybrid-thinking моделях и есть триггер
      // вырожденного копирования предыдущего хода. Исключение - явный
      // выключатель вызывающей стороны (проходы памяти): там нужен именно
      // выключенный thinking ради скорости, и enable_thinking:false уходит.
      if (reasoning) {
        chatTemplateKwargs.reasoning_effort = effort;
        // llama.cpp/Strata читают reasoning_effort внутри chat_template_kwargs;
        // верхнеуровневое поле оставляем для провайдеров, которые понимают только его.
        body.reasoning_effort = effort;
      } else if (overrides.reasoning === false) {
        if (this.supportsChatTemplateKwargs()) {
          chatTemplateKwargs.enable_thinking = false;
        } else {
          // Облачный API (OpenAI, OpenRouter, Google AI, роутеры): chat_template_kwargs
          // - расширение llama.cpp-семейства, сюда оно не дойдёт, и выключать
          // размышление надо верхнеуровневыми полями. Отправляются оба ходовых
          // написания: reasoning_effort:"none" (Ollama /v1, роутеры, OpenRouter) и
          // объект OpenRouter reasoning:{enabled:false} (часть моделей на OpenRouter
          // понимает только его). Модели с обязательным размышлением отвечают на
          // "none" своей 400 - это видно в ленте памяти, рубильник откатывается в UI.
          body.reasoning_effort = 'none';
          body.reasoning = { enabled: false };
        }
      }
    } else if (thinkingControl === 'chat_template_kwargs') {
      // Историческое поведение: явный переключатель мышления
      chatTemplateKwargs.enable_thinking = reasoning;
      if (reasoning) {
        body.reasoning_effort = effort;
      }
    }

    // chat_template_kwargs - расширение llama.cpp-семейства (llama.cpp, TabbyAPI,
    // Strata, LM Studio). Облачные API /props не отдают, и такое поле им не нужно:
    // там остаётся только верхнеуровневый reasoning_effort. Режим
    // chat_template_kwargs - явный выбор пользователя, в нём поле шлём всегда.
    const explicitTemplateKwargs = thinkingControl === 'chat_template_kwargs';
    if (Object.keys(chatTemplateKwargs).length > 0 && (explicitTemplateKwargs || this.supportsChatTemplateKwargs())) {
      body.chat_template_kwargs = chatTemplateKwargs;
    }

    return body;
  }

  /**
   * Параметры повторной попытки при обнаружении повтора: более широкое
   * сэмплирование и обязательно включённое размышление с минимальным усилием
   * (дешевле обычного, но ровно это разрывает жадный цикл копирования).
   */
  private buildRepetitionRetryOverrides(): {
    temperature: number;
    topP: number;
    thinkingControl: string;
    reasoningEffort: string;
  } {
    return {
      temperature: Math.max(this.temperature ?? 0.8, 1.0),
      topP: Math.max(this.topP ?? 0.95, 0.98),
      thinkingControl: 'reasoning_effort',
      reasoningEffort: 'low',
    };
  }

  constructor() {
    // Load from database first (active connection), fallback to .env
    this.baseURL = process.env.LLM_BASE_URL || 'http://localhost:1234/v1';
    this.apiKey = process.env.LLM_API_KEY || 'local-model-key';
    this.model = process.env.LLM_MODEL || 'qwen-3.5';
    this.maxTokens = parseInt(process.env.LLM_MAX_TOKENS || '') || 64000;
    this.maxOutputTokens = this.maxTokens; // По умолчанию = maxTokens
    this.maxContextLength = parseInt(process.env.LLM_MAX_CONTEXT_LENGTH || '') || 0;
    this.useContextLimits = false;

    // Try to load active connection from database on startup
    this._loadActiveConnectionFromDB();

    // Debug logging
    console.log('[LLMService] LLM_BASE_URL:', this.baseURL);
    console.log('[LLMService] LLM_MODEL:', this.model);
    console.log('[LLMService] LLM_API_KEY:', this.apiKey ? '***SET***' : 'NOT SET');
    console.log('[LLMService] Active connection ID:', this.currentConnectionId);

    // Try to initialize LLMClient
    this._initLLMClient();
  }

  /**
   * Load the active LLM connection from database for the first admin user
   * This ensures the correct connection is used after server restart
   */
  private _loadActiveConnectionFromDB(): void {
    try {
      // Get all users to find the first admin user
      const users = userRepository.getAllUsers();
      const adminUser = users.find((u: any) => u.role === 'admin');
      
      if (!adminUser) {
        console.log('[LLMService] No admin user found, using .env settings');
        return;
      }

      // Get the active connection for this user
      const activeConn = llmConnectionRepository.getActiveByUserId(adminUser.id);
      
      if (!activeConn) {
        console.log('[LLMService] No active LLM connection found in database, using .env settings');
        return;
      }

      // Get decrypted key
      const decryptedConn = llmConnectionRepository.getByIdWithDecryptedKey(activeConn.id);
      if (!decryptedConn) {
        console.log('[LLMService] Could not decrypt connection, using .env settings');
        return;
      }

      // Update LLM service settings from database connection
      this.currentConnectionId = activeConn.id;
      this.baseURL = decryptedConn.base_url;
      this.apiKey = decryptedConn.api_key_decrypted;
      this.model = decryptedConn.model;
      this.maxTokens = decryptedConn.max_tokens;
      this.maxOutputTokens = this.maxTokens;
      this.maxContextLength = 0;
      this.useContextLimits = false;
      // reasoning/сэмплирование/защиты - общие для старта и переключения
      this.applyConnectionSettings(decryptedConn);

      console.log('[LLMService] Loaded active connection from database:', decryptedConn.name);
      console.log('[LLMService] Connection ID:', activeConn.id);
      console.log('[LLMService] BASE_URL:', this.baseURL);
      console.log('[LLMService] MODEL:', this.model);
      console.log('[LLMService] MAX_TOKENS:', this.maxTokens);
      console.log('[LLMService] MAX_CONTEXT_LENGTH:', this.maxContextLength);

      // Reinitialize client with database settings
      this._initLLMClient();
    } catch (error) {
      console.warn('[LLMService] Failed to load active connection from DB, using .env settings:', error);
    }
  }

  /**
   * Initialize/reinitialize the LLMClient with current connection settings
   */
  private _initLLMClient(): void {
    try {
      const { LLMClient } = require('llm-client');
      this.client = new LLMClient({
         baseURL: this.baseURL,
         apiKey: this.apiKey,
         timeout: llmTransportTimeoutMs(),
       });
      console.log(`[LLMService] LLMClient initialized successfully, timeout ${llmTransportTimeoutMs()}ms`);
    } catch (error) {
      console.warn('llm-client not installed. Using fallback implementation.');
      console.warn('[LLMService] Error:', error);
      this.client = null;
    }
  }

  /**
   * Switch to a database connection by ID
   * Returns the connection details or null if not found
   */
  switchToConnection(userId: number, connectionId: number): Promise<{
    success: boolean;
    connection?: any;
    error?: string;
  }> {
    try {
      const conn = llmConnectionRepository.getByIdWithDecryptedKey(connectionId);
      if (!conn || conn.user_id !== userId) {
        return Promise.resolve({ success: false, error: 'Connection not found' });
      }

      this.currentConnectionId = connectionId;
      this.baseURL = conn.base_url;
      this.apiKey = conn.api_key_decrypted;
      this.model = conn.model;
      this.maxTokens = conn.max_tokens;
      this.maxOutputTokens = this.maxTokens;
      this.maxContextLength = 0;
      this.useContextLimits = false;
      // reasoning/сэмплирование/защиты - общие для старта и переключения
      this.applyConnectionSettings(conn);

      // Reinitialize client with new settings
      this._initLLMClient();

      console.log('[LLMService] Switched to connection:', conn.name);
      console.log('[LLMService] New BASE_URL:', this.baseURL);
      console.log('[LLMService] New MODEL:', this.model);
      console.log('[LLMService] New MAX_TOKENS:', this.maxTokens);
      console.log('[LLMService] New MAX_CONTEXT_LENGTH:', this.maxContextLength);
      console.log(
        `[LLMService] New SAMPLING: temperature=${this.temperature}, top_p=${this.topP}, ` +
        `top_k=${this.topK ?? 'не отправляется'}, min_p=${this.minP ?? 'не отправляется'}`
      );
      console.log(
        `[LLMService] New THINKING: control=${this.thinkingControl}, effort=${this.reasoningEffort}, ` +
        `reasoning=${this.reasoning}; stop_tokens_mode=${this.stopTokensMode}; repetition_guard=${this.repetitionGuard}`
      );

      return Promise.resolve({
        success: true,
        connection: {
          id: conn.id,
          name: conn.name,
          base_url: conn.base_url,
          model: conn.model,
        }
      });
    } catch (error) {
      console.error('[LLMService] Error switching connection:', error);
      return Promise.resolve({ success: false, error: 'Internal error' });
    }
  }

  /**
   * Get the currently active connection for a user
   */
  getActiveConnection(userId: number): any {
    const conn = llmConnectionRepository.getActiveByUserId(userId);
    if (!conn) return null;

    const decrypted = llmConnectionRepository.getByIdWithDecryptedKey(conn.id);
    return decrypted;
  }

  /**
   * Применяет настройки подключения (режим мышления, сэмплирование, защиты).
   * Общая для старта сервиса и переключения подключения: раньше поля приходилось
   * переписывать в двух местах, и новые настройки неминуемо терялись в одном из них.
   */
  private applyConnectionSettings(conn: any): void {
    // reasoning: 1 = enabled (default), 0 = disabled
    this.reasoning = conn.reasoning !== 0;
    this.reasoningEffort = conn.reasoning_effort || 'medium';
    // strict_role_alternation: 1 = enabled, 0 = disabled (default)
    this.strictRoleAlternation = (conn.strict_role_alternation || 0) === 1;

    const clamp = (value: any, min: number, max: number, def: number): number => {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) return def;
      return Math.min(max, Math.max(min, parsed));
    };

    // temperature/top_p не могут быть NULL: жадный декодинг = дословные повторы
    this.temperature = clamp(conn.temperature, 0.01, 2, 0.8);
    this.topP = clamp(conn.top_p, 0.01, 1, 0.95);
    // top_k/min_p: NULL = не отправлять поле провайдеру
    this.topK = conn.top_k === null || conn.top_k === undefined
      ? null
      : Math.max(1, Math.round(Number(conn.top_k)) || 1);
    this.minP = conn.min_p === null || conn.min_p === undefined
      ? null
      : Math.min(1, Math.max(0, Number(conn.min_p) || 0));

    this.thinkingControl = ['reasoning_effort', 'chat_template_kwargs', 'none'].includes(conn.thinking_control)
      ? conn.thinking_control
      : 'reasoning_effort';
    this.stopTokensMode = ['auto', 'legacy', 'none'].includes(conn.stop_tokens_mode)
      ? conn.stop_tokens_mode
      : 'auto';
    this.repetitionGuard = (conn.repetition_guard ?? 1) !== 0;
    this.repetitionAutoRetry = (conn.repetition_auto_retry ?? 1) !== 0;
  }

  /**
   * Update reasoning mode without reinitializing the client.
   * Called when the active connection's reasoning setting is toggled.
   */
  setReasoning(enabled: boolean): void {
    this.reasoning = enabled;
    console.log(`[LLMService] Reasoning ${enabled ? 'enabled' : 'disabled'} (updated via API)`);
  }

  /**
   * Update reasoning effort without reinitializing the client.
   * Called when the active connection's reasoning_effort is changed.
   */
  setReasoningEffort(effort: string): void {
    this.reasoningEffort = effort;
    console.log(`[LLMService] Reasoning effort set to '${effort}' (updated via API)`);
  }

  /**
   * Update strict role alternation mode without reinitializing the client.
   */
  setStrictRoleAlternation(enabled: boolean): void {
    this.strictRoleAlternation = enabled;
    console.log(`[LLMService] Strict role alternation ${enabled ? 'enabled' : 'disabled'} (updated via API)`);
  }

  /**
   * Пишет лог запроса в файл. Тело пишется ровно то же, что уходит в API
   * (тот же объект), поэтому сохранённый лог воспроизводится curl'ом 1-в-1.
   * Раньше лог собирался отдельно и в него не попадали chat_template_kwargs и
   * параметры сэмплирования - диагностика по таким логам вводила в заблуждение.
   */
  private writeRequestLog(
    fsUtil: any,
    filePath: string,
    requestBody: Record<string, any>,
    meta: {
      chatId: number;
      userId: number;
      now: Date;
      finalMaxOutput: number;
      stopTokens: string[] | null;
      messagesCount: number;
      repetitionGuard: boolean;
    }
  ): void {
    let logContent = '';
    logContent += `# ========================================\n`;
    logContent += `# Точный запрос к API чата\n`;
    logContent += `# ========================================\n`;
    logContent += `\n`;
    logContent += `# URL: POST ${this.baseURL}/chat/completions\n`;
    logContent += `# Headers:\n`;
    logContent += `#   Content-Type: application/json\n`;
    logContent += `\n`;
    logContent += `# Body (JSON — скопируйте и отправьте через curl для тестирования):\n`;
    logContent += JSON.stringify(requestBody, null, 2);
    logContent += `\n`;
    logContent += `\n`;
    logContent += `# ========================================\n`;
    logContent += `# Метаданные\n`;
    logContent += `# ========================================\n`;
    logContent += `Date: ${meta.now.toISOString()}\n`;
    logContent += `chatId: ${meta.chatId}\n`;
    logContent += `userId: ${meta.userId}\n`;
    logContent += `model: ${this.model}\n`;
    logContent += `baseURL: ${this.baseURL}\n`;
    logContent += `max_tokens: ${meta.finalMaxOutput}\n`;
    logContent += `stop tokens: ${meta.stopTokens === null ? 'null (provider-specific)' : JSON.stringify(meta.stopTokens)}\n`;
    logContent += `stop_tokens_mode: ${this.stopTokensMode}\n`;
    logContent += `thinking_control: ${this.thinkingControl}\n`;
    logContent += `sampling: temperature=${requestBody.temperature}, top_p=${requestBody.top_p}, top_k=${requestBody.top_k ?? 'не отправляется'}, min_p=${requestBody.min_p ?? 'не отправляется'}\n`;
    logContent += `chat_template_kwargs: ${JSON.stringify(requestBody.chat_template_kwargs ?? {})}\n`;
    logContent += `repetition_guard: ${meta.repetitionGuard}\n`;
    logContent += `useContextLimits: ${this.useContextLimits}\n`;
    logContent += `messages count: ${meta.messagesCount}\n`;
    logContent += `\n`;
    logContent += `# ========================================\n`;

    try {
      fsUtil.writeFileSync(filePath, logContent, 'utf-8');
      console.log(`[LLMService.generateStream] >>> Request logged to file: ${filePath}`);
    } catch (logError) {
      console.error(`[LLMService.generateStream] FAILED to write log file:`, logError);
    }
  }

  /**
   * Normalize messages to ensure strict role alternation for models that require it
   * (e.g., Magnum-v4). Two-step process:
   * 
   * 1) If the first non-system message is `assistant` (character greeting), attach it
   *    to the system prompt so roles start with: system → user → assistant → ...
   * 2) Merge any remaining consecutive same-role messages into one.
   */
  normalizeRoleAlternation(messages: LLMMessage[]): LLMMessage[] {
    if (!this.strictRoleAlternation || messages.length === 0) {
      return messages;
    }

    const origLen = messages.length;
    let result: LLMMessage[] = [];

    // ------------------------------------------------------------------
    // Step 1: Find the system message index and check what follows
    // ------------------------------------------------------------------
    const systemIndex = messages.findIndex(m => m.role === 'system');
    
    if (systemIndex !== -1 && systemIndex + 1 < messages.length) {
      const afterSystem = messages[systemIndex + 1];
      
      if (afterSystem.role === 'assistant') {
        // Attach the assistant greeting to the system prompt content
        const systemMsg = messages[systemIndex];
        const greetingContent = afterSystem.content || '';
        
        // Append greeting to system prompt with separator
        const newSystemContent = (systemMsg.content || '') + '\n\n---\n' + greetingContent;
        
        // Build result: system (with greeting appended) + all messages after the assistant greeting
        result = [
          { ...systemMsg, content: newSystemContent },
          ...messages.slice(systemIndex + 2)
        ];
        
        console.log(`[LLMService] Strict role alternation: attached assistant greeting (${greetingContent.length} chars) to system prompt`);
      } else {
        result = [...messages];
      }
    } else {
      result = [...messages];
    }

    // ------------------------------------------------------------------
    // Step 2: Merge consecutive same-role messages
    // ------------------------------------------------------------------
    const normalized: LLMMessage[] = [];
    
    for (const msg of result) {
      // System messages: always pass through (there should be at most one at the start)
      if (msg.role === 'system') {
        normalized.push(msg);
        continue;
      }

      // If the last non-system message has the same role, merge content
      const last = normalized[normalized.length - 1];
      if (last && last.role === msg.role) {
        // Append content with double newline separator
        last.content = last.content + '\n\n' + msg.content;
      } else {
        normalized.push({ ...msg });
      }
    }

    // Log summary
    if (normalized.length < origLen) {
      console.log(`[LLMService] Strict role alternation: ${origLen} -> ${normalized.length} messages`);
    }

    return normalized;
  }

  /** Нормализация текста для вопроса «это тот же самый ход?» */
  static normalizeForRepetitionCheck(text: string): string {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  /** Последний assistant-ход в отправляемом промпте - эталон для проверки повторов */
  private getLastAssistantContent(messages: LLMMessage[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant') return messages[i].content || '';
    }
    return '';
  }

  /**
   * Убирает из истории assistant-ходы, которые дословно повторяют более ранний
   * assistant-ход.
   *
   * Это не косметика: попав в историю, такой повтор становится сильнейшим
   * прецедентом для жадного декодинга, и модель начинает копировать его снова
   * (в чате 734 оказалось три байт-идентичных сообщения подряд, и генерация
   * застряла в цикле). Удаляем более поздний дубликат, первый ход оставляем.
   *
   * Флаг защиты передаётся параметром: он вычисляется на каждый запрос
   * (настройка подключения + глобальный выключатель пользователя), а поле
   * инстанса LLMService общее для всех пользователей.
   */
  private stripDuplicateAssistantTurns(messages: LLMMessage[], guardEnabled: boolean): LLMMessage[] {
    if (!guardEnabled || messages.length < 2) return messages;

    const seenAssistant = new Set<string>();
    const result: LLMMessage[] = [];
    let removed = 0;

    for (const msg of messages) {
      if (msg.role === 'assistant') {
        const normalized = LLMService.normalizeForRepetitionCheck(msg.content);
        if (normalized.length >= LLMService.REPETITION_MIN_PREV_CHARS && seenAssistant.has(normalized)) {
          removed++;
          continue;
        }
        if (normalized.length > 0) seenAssistant.add(normalized);
      }
      result.push(msg);
    }

    if (removed > 0) {
      console.log(`[LLMService] Repetition guard: removed ${removed} duplicate assistant turn(s) from history`);
    }
    return result;
  }

  /**
   * Начался ли ответ как дословное продолжение предыдущего хода ассистента.
   * Сравниваем нормализованные префиксы: точные байтовые повторы ловит надёжно,
   * а перефразированные повторы (совсем другой механизм) не трогает.
   */
  private looksLikeRepetitionOf(streamed: string, previous: string): boolean {
    const prevNorm = LLMService.normalizeForRepetitionCheck(previous);
    if (prevNorm.length < LLMService.REPETITION_MIN_PREV_CHARS) return false;

    const streamedNorm = LLMService.normalizeForRepetitionCheck(streamed);
    if (streamedNorm.length < LLMService.REPETITION_MIN_CHARS) return false;

    const window = Math.min(prevNorm.length, LLMService.REPETITION_CHECK_WINDOW, streamedNorm.length);
    if (window < LLMService.REPETITION_MIN_CHARS) return false;

    return streamedNorm.startsWith(prevNorm.slice(0, window));
  }

  /**
   * Get current connection info (without API key)
   */
  getConnectionInfo() {
    return {
      baseURL: this.baseURL,
      model: this.model,
      maxTokens: this.maxTokens,
      maxContextLength: this.maxContextLength,
      connectionId: this.currentConnectionId,
      reasoning: this.reasoning,
      reasoningEffort: this.reasoningEffort,
      thinkingControl: this.thinkingControl,
      strictRoleAlternation: this.strictRoleAlternation,
      temperature: this.temperature,
      topP: this.topP,
      topK: this.topK,
      minP: this.minP,
      stopTokensMode: this.stopTokensMode,
      repetitionGuard: this.repetitionGuard,
      repetitionAutoRetry: this.repetitionAutoRetry,
    };
  }

  /**
    * Получение AbortController для чата (для отмены)
    */
   getAbortController(chatId: number): AbortController | null {
     return this.activeAbortControllers.get(chatId) || null;
   }

  /**
    * Идёт ли сейчас генерация.
    *
    * Нужно фоновым задачам (извлечение памяти, бриф, пересид): у модели один
    * слот, и фоновый вызов во время ответа пользователя крадёт у ответа время.
    * Без chatId — «занято ли вообще», с chatId — занят ли конкретный чат.
    * Картограмма живёт в этом процессе: чат помечен занятым на время хода в
    * routes/chats.ts и снимается в finally.
    */
   isGenerating(chatId?: number): boolean {
      if (chatId === undefined) {
        return this.activeAbortControllers.size > 0;
      }
      return this.activeAbortControllers.has(chatId);
    }
 
  /**
    * Установка AbortController для чата
    */
   setAbortController(chatId: number, controller: AbortController | null): void {
     if (controller) {
       this.activeAbortControllers.set(chatId, controller);
     } else {
       this.activeAbortControllers.delete(chatId);
     }
   }

  /**
    * Отмена генерации для чата
    */
   cancelGeneration(chatId: number): boolean {
     const controller = this.activeAbortControllers.get(chatId);
     if (controller) {
       controller.abort();
       this.activeAbortControllers.delete(chatId);
       console.log(`[LLMService] Generation cancelled for chat ${chatId}`);
       return true;
     }
     console.log(`[LLMService] No active generation to cancel for chat ${chatId}`);
     return false;
   }

  /**
    * Получение контекста чата для генерации
    */
   async getChatContext(userId: number, chatId: number): Promise<ChatContext | null> {
    try {
      const chat = chatRepository.getChatById(chatId);
      if (!chat || chat.user_id !== userId) {
        return null;
      }

      const character = characterRepository.getCharacterById(chat.character_id);
      if (!character) {
        return null;
      }

      // Получаем профиль героя пользователя
      const heroProfile = heroVariationRepository.getHeroProfileForLLM(userId);
      
      // Получаем имя героя для подстановки в промпты
      const activeHero = heroVariationRepository.getActiveHeroVariationByUserId(userId);
      const heroName = activeHero?.name || null;

      // Получаем историю сообщений
      const historyMessages = chatRepository.getChatWithMessages(chatId)?.messages || [];

      return {
        chat,
        character,
        heroProfile,
        heroName,
        historyMessages,
      };
    } catch (error) {
      console.error('Error getting chat context:', error);
      return null;
    }
  }

  /**
     * Генерация потока ответа от LLM
     * @param userId - ID пользователя
     * @param chatId - ID чата
     * @param userMessage - Сообщение пользователя (добавляется отдельно, не дублируется из history)
     * @param abortSignal - Signal для отмены генерации
     * @param timingContext - Optional context to track first token timing (excludes preprocessing from speed calc)
     * @param preFilteredHistory - Optional pre-filtered history (last user message already removed)
     * @returns Асинхронный итератор с чанками (reasoning_token и content_token)
     */
     async *generateStream(
      userId: number,
      chatId: number,
      userMessage: string,
      abortSignal?: AbortSignal,
      timingContext?: StreamTimingContext,
      preFilteredHistory?: any[],
      memoryAssembly?: MemoryStreamAssembly
    ): AsyncGenerator<StreamChunk> {
    // ============================================================================
    // 🔍 РАННЕЕ ЛОГИРОВАНИЕ — САМОЕ ПЕРВОЕ что срабатывает в generateStream
    // ============================================================================
    console.log(`[LLMService.generateStream] ENTERED: userId=${userId}, chatId=${chatId}, userMessageLen=${userMessage.length}`);
    
    // Классификация ошибки: «таймаут» или нет. Поронок обязан совпадать с
    // реальным потолком транспорта (llm-client), иначе длинный, но живой ответ
    // на медленной модели получал ярлык Request timeout на 15-й минуте.
    const timeoutMs = llmTransportTimeoutMs();
    const startTime = Date.now();
    let contentTokenCount = 0;
    let reasoningTokenCount = 0;
    let lastUsage: Usage | undefined;

    try {
      let messages: LLMMessage[];

      // HomeTavern больше не ограничивает max_tokens.
      // Значение из активного подключения в БД/UI отправляется провайдеру как есть.
      const effectiveMaxOutput = this.maxTokens;

      if (memoryAssembly && memoryAssembly.messages.length) {
        // Режим «Память»: промпт собран вызывающей стороной (сид + [ПАМЯТЬ] +
        // окно). Вся остальная часть метода - нормализация ролей, защита от
        // повторов, сэмплирование, метрики - общая с полным режимом, иначе
        // режим жил бы в отдельном мире и разъезжался бы с каждым фиксом.
        messages = memoryAssembly.messages;
        console.log(
          `[LLMService.generateStream] memory assembly: chat=${chatId}, ` +
            `plan=${memoryAssembly.planId ?? 'нет'}, сообщений ${messages.length}`
        );
      } else {
        console.log(`[LLMService.generateStream] Getting chat context...`);

        // Получаем контекст чата
        const context = await this.getChatContext(userId, chatId);
        if (!context) {
          throw new Error('Chat context not found');
        }

        const { character, heroProfile, heroName, historyMessages } = context;

        // Если передана предварительно отфильтрованная история (без последнего user сообщения),
        // используем её вместо полной истории из БД
        const effectiveHistoryFromProvider = preFilteredHistory !== undefined 
          ? preFilteredHistory 
          : historyMessages;

        // Debug: логирование текущего сообщения перед отправкой в LLM
        console.log('[LLMService] Current user message to LLM:', userMessage.substring(0, 100));
        console.log('[LLMService] Hero name:', heroName);
        console.log('[LLMService] Hero profile:', heroProfile);

        // Получаем сжатые блоки для чата
        const compressedBlocks = chatBlockRepository.getBlocksByChatId(chatId);

        console.log(`[LLMService] Provider-managed limits: using max_tokens from active connection = ${effectiveMaxOutput}`);

        // Используем передную историю (без последнего user сообщения и без сжатых блоков)
        // ВАЖНО: effectiveHistoryFromProvider уже без последнего user сообщения от роута
        let finalHistoryForFormatting = effectiveHistoryFromProvider;

        if (compressedBlocks && compressedBlocks.length > 0) {
          // Сжатие уже используется — фильтруем только сообщения, не входящие в сжатые блоки
          // ВАЖНО: сохраняем start_message_id каждого блока, чтобы formatMessagesForQwenInternal
          // мог добавить summary для сжатого блока
          const compressedMsgIds = new Set<number>();
          const startMessageIds = new Set<number>();
          for (const block of compressedBlocks) {
            const messageIds = JSON.parse(block.original_message_ids || '[]') as number[];
            messageIds.forEach(id => compressedMsgIds.add(id));
            // Сохраняем start_message_id отдельно (проверяем на null)
            if (block.start_message_id !== null) {
              startMessageIds.add(block.start_message_id);
            }
          }
          // Фильтруем: исключаем сообщения из сжатых блоков, НО сохраняем start_message_id
          finalHistoryForFormatting = effectiveHistoryFromProvider.filter((m: any) => !compressedMsgIds.has(m.id) || m.hidden || startMessageIds.has(m.id));
          console.log(`[LLMService] Using compressed history: ${finalHistoryForFormatting.length} messages (${compressedBlocks.length} blocks compressed)`);
        }

        // Формируем историю сообщений для Qwen 3.5 с учётом сжатых блоков
        // ВАЖНО: используем finalHistoryForFormatting (который уже без последнего user сообщения и без сжатых),
        // а formatMessagesForQwen сам добавит currentMessage в конец через параметр userMessage
        messages = compressedBlocks && compressedBlocks.length > 0
          ? formatMessagesForQwenWithCompression(
              userId,
              character,
              heroProfile,
              heroName,
              finalHistoryForFormatting,
              userMessage,
              compressedBlocks
            )
          : formatMessagesForQwen(
              userId,
              character,
              heroProfile,
              heroName,
              finalHistoryForFormatting,
              userMessage
            );
      }


      // Apply strict role alternation normalization for models that require it
      // (e.g., Magnum-v4) — merges consecutive same-role messages
      messages = this.normalizeRoleAlternation(messages);

      // Эффективная защита от повторов для этого запроса: настройка подключения
      // И глобальный выключатель в «Настройках» пользователя. Выключенный
      // выключатель перекрывает всё. Флаг считается на каждый запрос, а не
      // пишется в поле инстанса: LLMService синглтон, состояние подключений
      // общее для всех пользователей.
      const repetitionGuardActive = this.repetitionGuard && isRepetitionGuardEnabled(userId);

      // Защита от дословных повторов: убираем из истории assistant-ходы, которые
      // уже являются копией более раннего хода. Без этого один дубликат в истории
      // (в чате 734 их было три байт-идентичных подряд) продолжает порождать копии
      // даже при нормальном сэмплировании.
      messages = this.stripDuplicateAssistantTurns(messages, repetitionGuardActive);

      // Проверяем наличие клиента
      if (!this.client) {
        // Fallback: эмуляция потока
        console.log('LLM Service: Using fallback stream generation');
        yield* this.generateFallbackStream(userMessage);
        return;
      }

       // Записываем время начала генерации ТОЛЬКО при получении первого токена.
        // Это исключает время предпроцессинга (получение контекста, форматирование сообщений) из расчёта скорости.
        // timingContext.firstTokenTime будет установлен в первом же yield.

      const contextReserveTokens = 2048;

      console.log(`[LLMService.generateStream] Context obtained, formatting messages...`);

      // ============================================================================
      // 🔍 Оценка размера промпта.
      // Для cloud API, где max_tokens должен укладываться вместе с input в общий
      // context window, это значение используется для безопасного ограничения output.
      // ============================================================================

      let estimatedInputTokens = 0;
      for (const msg of messages) {
        estimatedInputTokens += estimateTokenCount(msg.content || '');
      }
      estimatedInputTokens += messages.length * 4;

      const finalMaxOutput = calculateSafeMaxOutputTokens({
        requestedMaxOutput: effectiveMaxOutput,
        estimatedInputTokens,
        explicitContextLength: this.maxContextLength,
        baseURL: this.baseURL,
        model: this.model,
        reserveTokens: contextReserveTokens,
      });
      const resolvedContextLength = this.maxContextLength > 0
        ? this.maxContextLength
        : getModelContextLimit(this.baseURL, this.model);

      console.log(`[LLMService.generateStream] Estimated input tokens: ${estimatedInputTokens}`);
      console.log(`[LLMService.generateStream] Context length used for max_tokens cap: ${resolvedContextLength}`);
      console.log(`[LLMService.generateStream] Context reserve tokens: ${contextReserveTokens}`);
      console.log(`[LLMService.generateStream] Requested max_tokens from connection: ${effectiveMaxOutput}`);
      console.log(`[LLMService.generateStream] Final max_tokens to send: ${finalMaxOutput}`);
      if (finalMaxOutput !== effectiveMaxOutput) {
        console.log(`[LLMService.generateStream] max_tokens capped to fit input + output within context window`);
      }
      
      // ============================================================================
      // 🔍 ЛОГИРОВАНИЕ ТОЧНОГО ЗАПРОСА К API В ФАЙЛ ДЛЯ ДИАГНОСТИКИ
      // ============================================================================
      
      // Формируем точный JSON запроса который отправляется в API
      // Стоп-токены зависят от провайдера (для Silicon Flow — null)
      const stopTokens = await this.resolveStopTokens();
      
      // ============================================================================
      // 🔍 ДЕТАЛЬНОЕ ЛОГИРОВАНИЕ ЗАПРОСА ДЛЯ ДИАГНОСТИКИ
      // ============================================================================
      console.log(`[LLMService.generateStream] >>> API Details:`);
      console.log(`[LLMService.generateStream]     BASE_URL: ${this.baseURL}`);
      console.log(`[LLMService.generateStream]     MODEL: ${this.model}`);
      console.log(`[LLMService.generateStream]     ENDPOINT: /chat/completions`);
      console.log(`[LLMService.generateStream]     FULL_URL: ${this.baseURL.replace(/\/+$/, '')}/chat/completions`);
      console.log(`[LLMService.generateStream]     STOP_TOKENS: ${stopTokens === null ? 'null (provider-specific)' : JSON.stringify(stopTokens)}`);
      console.log(`[LLMService.generateStream]     MESSAGES_COUNT: ${messages.length}`);
      console.log(`[LLMService.generateStream]     FIRST_MESSAGE_ROLE: ${messages[0]?.role}`);
      console.log(`[LLMService.generateStream]     FIRST_MESSAGE_LEN: ${(messages[0]?.content || '').length}`);
      console.log(`[LLMService.generateStream]     LAST_MESSAGE_ROLE: ${messages[messages.length - 1]?.role}`);
      console.log(`[LLMService.generateStream]     LAST_MESSAGE_LEN: ${(messages[messages.length - 1]?.content || '').length}`);
      
      // Создаём папку logs если нет (используем await getFsUtils())
      const { fs: fsUtil, pathLib: pathLibUtil } = await getFsUtils();
      
      const logsDir = pathLibUtil.join(process.cwd(), 'logs');
      if (!fsUtil.existsSync(logsDir)) {
        fsUtil.mkdirSync(logsDir, { recursive: true });
      }
      
      // Формируем имя файла: ДАТА_ВРЕМЯ_IDЧАТА.log
      const now = new Date();
      const dateStr = now.toISOString().replace(/:/g, '-').split('.')[0]; // YYYY-MM-DDTHH-mm-ss
      const logBaseName = `${dateStr}_chat${chatId}`;

      // Эталон для защиты от дословных повторов: последний assistant-ход промпта.
      // Именно его копирование мы ловим во время стрима.
      const previousAssistantContent = this.getLastAssistantContent(messages);


        // ============================================================================
        // Генерация с защитой от дословных повторов
        // ============================================================================
        // Если новый ответ начинается ровно как предыдущий ход ассистента, он
        // бесполезен и лишь закрепляет цикл в истории. Такой поток обрывается, а
        // одна повторная попытка идёт с другим сэмплированием (см.
        // buildRepetitionRetryOverrides). maxAttempts = 1, если защита выключена.
        const maxAttempts = repetitionGuardActive && this.repetitionAutoRetry ? 2 : 1;
        let attempt = 0;

        while (attempt < maxAttempts) {
          attempt++;

          // Запрос и его лог строятся из одного объекта, поэтому сохранённый лог
          // воспроизводится curl'ом 1-в-1 (раньше лог расходился с реальным телом)
          const samplingOverrides = attempt > 1 ? this.buildRepetitionRetryOverrides() : {};
          const streamRequest = this.buildChatRequestBody(messages, finalMaxOutput, stopTokens, samplingOverrides);

          const logFileName = attempt === 1 ? `${logBaseName}.log` : `${logBaseName}_retry${attempt - 1}.log`;
          this.writeRequestLog(fsUtil, pathLibUtil.join(logsDir, logFileName), streamRequest, {
            chatId,
            userId,
            now,
            finalMaxOutput,
            stopTokens,
            messagesCount: messages.length,
            repetitionGuard: repetitionGuardActive,
          });

          console.log(`[LLMService.generateStream] >>> Attempt ${attempt}/${maxAttempts}`);
          console.log(`[LLMService.generateStream]     SAMPLING: temperature=${streamRequest.temperature}, top_p=${streamRequest.top_p}, top_k=${streamRequest.top_k ?? 'не отправляется'}, min_p=${streamRequest.min_p ?? 'не отправляется'}`);
          console.log(`[LLMService.generateStream]     THINKING: control=${this.thinkingControl}, chat_template_kwargs=${JSON.stringify(streamRequest.chat_template_kwargs ?? {})}, reasoning_effort=${streamRequest.reasoning_effort ?? 'не отправляется'}`);
          console.log(`[LLMService.generateStream]     STOP: ${JSON.stringify(streamRequest.stop ?? null)}`);

          // Вызываем API с retry логикой при временных ошибках
          const stream = await this.withRetry(
            async () => {
              return await this.client.chatCompletionsCreate(streamRequest, { signal: abortSignal });
            },
            `generateStream chat${chatId}`
          );

          // Запрос отправлен, токенов ещё нет - это префилл. UI показывает
          // «Идёт префилл…» ровно до первого reasoning/content токена.
          yield { type: 'prefill', token: '' };

          // Накопленный content этой попытки - по нему определяем повтор
          let streamedContent = '';
          let repetitionDetected = false;


        // Обрабатываем поток
        // Отслеживаем состояние генерации для определения "заблудших" токенов
        // Некоторые модели (Gemma 4) могут переключаться между content и reasoning
        // в середине генерации, что вызывает "обрыв" ответа
        let inContentPhase = false; // true если уже получали content токены
        let lastContentToken = ''; // последний content токен для контекста

        // === Инлайн-блок канала размышлений: <|channel>...<channel|> ===
        // Некоторые модели (Kimi K2 и др.) выводят размышления прямо в content в формате
        // "<|channel>thought ... <channel|>" вместо отдельного поля reasoning_content
        // (llama.cpp не маппит такие теги в reasoning_content).
        // Перенаправляем содержимое между тегами в reasoning_token, а сами теги удаляем.
        // Буферизация хвоста нужна, потому что тег может быть разорван между чанками —
        // тот же приём, что и в LLMTranslationModal на клиенте для <thinking>...</thinking>.
        const CHANNEL_OPEN = '<|channel>';
        const CHANNEL_CLOSE = '<channel|>';
        const channelOpenPartials = Array.from({ length: CHANNEL_OPEN.length - 1 }, (_, i) => CHANNEL_OPEN.slice(0, i + 1));
        const channelClosePartials = Array.from({ length: CHANNEL_CLOSE.length - 1 }, (_, i) => CHANNEL_CLOSE.slice(0, i + 1));
        let channelBuf = ''; // хвост content, который может быть частью тега (ждёт дозаполнения)
        let insideChannel = false; // true — находимся внутри блока <|channel>...<channel|>

        // Проверяет, заканчивается ли текст неполным (разорванным) открывающим/закрывающим тегом
        const findChannelPartialAtEnd = (text: string, isInside: boolean): number => {
          const partials = isInside ? channelClosePartials : channelOpenPartials;
          for (const partial of partials) {
            if (text.endsWith(partial)) return text.length - partial.length;
          }
          return -1;
        };

        // Разделяет входящий content-чанк на обычный текст и содержимое канала размышлений
        const splitChannelContent = (token: string): { content: string; reasoning: string } => {
          channelBuf += token;
          let contentOut = '';
          let reasoningOut = '';
          let consumed = 0;
          while (consumed < channelBuf.length) {
            if (insideChannel) {
              // Внутри блока — ищем закрывающий тег <channel|>
              const closeIdx = channelBuf.indexOf(CHANNEL_CLOSE, consumed);
              if (closeIdx !== -1) {
                reasoningOut += channelBuf.slice(consumed, closeIdx);
                consumed = closeIdx + CHANNEL_CLOSE.length;
                insideChannel = false;
              } else {
                // Закрывающего тега ещё нет — буферизуем возможный неполный тег на конце
                const partialIdx = findChannelPartialAtEnd(channelBuf.slice(consumed), true);
                if (partialIdx !== -1) {
                  reasoningOut += channelBuf.slice(consumed, consumed + partialIdx);
                  consumed += partialIdx;
                } else {
                  reasoningOut += channelBuf.slice(consumed);
                  consumed = channelBuf.length;
                }
                break;
              }
            } else {
              // Снаружи блока — ищем открывающий тег <|channel>
              const openIdx = channelBuf.indexOf(CHANNEL_OPEN, consumed);
              if (openIdx !== -1) {
                contentOut += channelBuf.slice(consumed, openIdx);
                consumed = openIdx + CHANNEL_OPEN.length;
                insideChannel = true;
              } else {
                // Открывающего тега ещё нет — буферизуем возможный неполный тег на конце
                const partialIdx = findChannelPartialAtEnd(channelBuf.slice(consumed), false);
                if (partialIdx !== -1) {
                  contentOut += channelBuf.slice(consumed, consumed + partialIdx);
                  consumed += partialIdx;
                } else {
                  contentOut += channelBuf.slice(consumed);
                  consumed = channelBuf.length;
                }
                break;
              }
            }
          }
          // Неразобранный хвост (неполный тег) остаётся в буфере до следующего чанка
          channelBuf = channelBuf.slice(consumed);
          return { content: contentOut, reasoning: reasoningOut };
        };
        
        for await (const chunk of stream) {
          // Устанавливаем время первого токена (если ещё не установлено)
          // Это включает как reasoning tokens, так и content tokens - первый полученный токен считается
          if (timingContext && timingContext.firstTokenTime === 0) {
            timingContext.firstTokenTime = Date.now();
            console.log('[LLMService] First token received at:', new Date().toISOString());
          }

        // Проверяем наличие usage в чанке (приходит в последнем чанке)
        if (chunk.usage) {
          lastUsage = chunk.usage;
          console.log('[LLMService] Usage from stream:', lastUsage);
        }

        const delta = chunk.choices[0]?.delta || {};
        let content = delta.content || '';
        let reasoningContent = delta.reasoning || delta.reasoning_content || (delta as any).thinking || '';

        // === ЭВРИСТИКА ДЛЯ "ЗАБЛУДШИХ" ТОКЕНОВ ===
        // Если мы уже в content phase (получали content токены), и вдруг приходит reasoning_content,
        // проверяем: не является ли это "заблудшим" content токеном.
        //
        // Признаки "заблудшего" content токена:
        // 1. Мы уже получали content токены (inContentPhase = true)
        // 2. reasoning_content не содержит маркеров мышления (</think>, [/INST], etc.)
        // 3. reasoning_content выглядит как продолжение текста (не пустой, не спецсимволы)
        //
        // В этом случае отправляем reasoning_content как content_token.
        if (inContentPhase && reasoningContent && !content) {
          // Проверяем, содержит ли reasoning_content маркеры конца мышления
          const thinkingMarkers = ['</think>', '[/INST]', '<|end_of_thought|>', '</thinking>'];
          const hasThinkingMarker = thinkingMarkers.some(marker => 
            reasoningContent.includes(marker) || reasoningContent.trim() === marker
          );
          
          // Проверяем, выглядит ли reasoning_content как обычный текст
          // (не только спецсимволы, не пустой)
          const trimmedReasoning = reasoningContent.trim();
          const looksLikeText = trimmedReasoning.length > 0 && 
            !/^[\s\p{P}]*$/u.test(trimmedReasoning); // не только пробелы/пунктуация
          
          if (!hasThinkingMarker && looksLikeText) {
            // Это "заблудший" content токен - отправляем как content
            console.log('[LLMService] Detected stray content token in reasoning_content:', 
              reasoningContent.substring(0, 50) + (reasoningContent.length > 50 ? '...' : ''));
            content = reasoningContent;
            reasoningContent = '';
          }
        }

        // Применяем инлайн-разделитель канала к content: содержимое между
        // <|channel>...<channel|> уходит в reasoning, сами теги удаляются
        if (content) {
          const channelSplit = splitChannelContent(content);
          content = channelSplit.content;
          if (channelSplit.reasoning) {
            reasoningContent = reasoningContent
              ? reasoningContent + channelSplit.reasoning
              : channelSplit.reasoning;
          }
        }

        // Обновляем состояние фазы генерации
        if (content) {
          inContentPhase = true;
          lastContentToken = content;
        }

        // Отправляем reasoning_token если есть reasoning_content
        if (reasoningContent) {
          reasoningTokenCount++;
          yield {
            type: 'reasoning_token',
            token: reasoningContent
          };
        }

        // Отправляем content_token если есть content
        if (content) {
          contentTokenCount++;
          yield {
            type: 'content_token',
            token: content
          };

          // Защита от дословного повтора: как только накопленный текст совпал с
          // началом предыдущего хода ассистента, генерация обрывается - дальше
          // будет только хуже, а дубликат ушёл бы в историю и закрепил цикл
          streamedContent += content;
          if (repetitionGuardActive && !repetitionDetected && this.looksLikeRepetitionOf(streamedContent, previousAssistantContent)) {
            repetitionDetected = true;
            break;
          }
        }
      }

     // Финальный flush буфера канала: если генерация оборвалась внутри
     // <|channel>...<channel|>, неотправленный хвост относим к размышлениям
     if (channelBuf) {
       if (insideChannel) {
         reasoningTokenCount++;
         yield { type: 'reasoning_token', token: channelBuf };
       } else {
         contentTokenCount++;
         yield { type: 'content_token', token: channelBuf };
       }
       channelBuf = '';
     }
          // ============================================================================
          // Итог попытки: дословный повтор или нормальное завершение
          // ============================================================================
          if (!repetitionDetected) {
            break;
          }

          if (attempt < maxAttempts) {
            console.log(`[LLMService.generateStream] Repetition of the previous assistant turn detected on attempt ${attempt}; retrying with different sampling`);
            yield {
              type: 'repetition_detected',
              token: '',
              meta: { attempt, previousChars: previousAssistantContent.length, detectedChars: streamedContent.length },
            };
            // Клиент по этому событию стирает уже показанный текст: попытка
            // начинается с чистого листа
            yield { type: 'stream_restart', token: '', meta: { attempt } };
            continue;
          }

          console.log(`[LLMService.generateStream] Repetition still present after retry (attempt ${attempt}); generation stopped`);
          yield {
            type: 'repetition_warning',
            token: '',
            meta: { attempt, previousChars: previousAssistantContent.length, detectedChars: streamedContent.length },
          };
        }

     // Удаляем AbortController после завершения генерации
       this.activeAbortControllers.delete(chatId);

       // Сохраняем информацию о токенах в БД после завершения генерации
       if (lastUsage) {
          const totalTokens = lastUsage.total_tokens;
          console.log(`[LLMService] Saving token usage for chat ${chatId}: ${totalTokens} total tokens`);
          contextRepository.updateCachedStats(chatId, totalTokens, new Date().toISOString());
        }

        // Фактический вход запроса: по нему режим «Память» показывает полосу
        // Occupation и реальную экономию против всей переписки. Отдельная
        // колонка - обычный режим её не читает и не замечает записи.
        // usage.prompt_tokens приходит не от каждого харнеса (llama.cpp в
        // стриме часто молчит), поэтому для памяти считаем вход сами - по
        // тем же сообщениям, которые реально ушли в модель.
        if (memoryAssembly && memoryAssembly.messages.length) {
          const usagePrompt = Number((lastUsage as any)?.prompt_tokens);
          const sent = Number.isFinite(usagePrompt) && usagePrompt > 0
            ? usagePrompt
            : await this.estimateRequestTokens(messages);
          if (sent > 0) {
            contextRepository.updateSentTokens(chatId, sent);
            console.log(`[LLMService] memory: request input for chat ${chatId}: ${sent} tokens (${Number.isFinite(usagePrompt) && usagePrompt > 0 ? 'usage' : 'self-estimate'})`);
          }
        }

       // Логирование метрик генерации с учетом reasoning
      const endTime = Date.now();
      const durationSecs = (endTime - startTime) / 1000;
      
      // Рассчитываем скорость для content токенов
      const contentTokensPerSec = durationSecs > 0 ? contentTokenCount / durationSecs : 0;
      
      // Рассчитываем общую скорость (content + reasoning)
      const totalTokenCount = contentTokenCount + reasoningTokenCount;
      const totalTokensPerSec = durationSecs > 0 ? totalTokenCount / durationSecs : 0;
      
      console.log(`[LLMService] Generation stats:`);
      console.log(`  Content tokens: ${contentTokenCount}`);
      console.log(`  Reasoning tokens: ${reasoningTokenCount}`);
      console.log(`  Total tokens: ${totalTokenCount}`);
      console.log(`  Duration: ${durationSecs.toFixed(2)}s`);
      console.log(`  Content tokens/sec: ${contentTokensPerSec.toFixed(2)}`);
      console.log(`  Total tokens/sec: ${totalTokensPerSec.toFixed(2)}`);
     } catch (error) {
       const elapsed = Date.now() - startTime;
       
       // Проверяем, была ли ошибка вызвана отменой
       if (error instanceof Error && error.name === 'AbortError') {
         console.log(`[LLMService] Generation aborted for chat ${chatId} after ${elapsed}ms`);
         this.activeAbortControllers.delete(chatId);
         return; // Graceful exit on abort
       }
       
       console.error(`LLM Stream Error after ${elapsed}ms:`, error);

       if (elapsed > timeoutMs) {
         throw new Error('Request timeout');
       }

       throw error;
     }
  }

  /**
   * Fallback stream generation для тестирования без llm-client
   */
  private async *generateFallbackStream(userMessage: string): AsyncGenerator<StreamChunk> {
    // Эмуляция reasoning
    const reasoning = 'Я анализирую сообщение пользователя и формирую ответ...';
    for (const char of reasoning) {
      yield { type: 'reasoning_token', token: char };
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    // Эмуляция content
    const content = `Получено сообщение: "${userMessage}". Это эмуляция ответа.`;
    for (const char of content) {
      yield { type: 'content_token', token: char };
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  }

  /**
   * Генерация полного ответа (без потока)
   */
  async generate(
    userId: number,
    chatId: number,
    userMessage: string
  ): Promise<string> {
    let fullContent = '';

    for await (const chunk of this.generateStream(userId, chatId, userMessage)) {
      if (chunk.type === 'content_token') {
        fullContent += chunk.token;
      }
    }

    return fullContent;
  }

  /**
   * Генерация текста на основе простого промпта (без привязки к чату)
   * @param prompt - Промпт для генерации
   * @param options - необязательный: режим для вспомогательных проходов режима
   *   «Память» (см. §11 плана). Без options поведение ровно прежнее - один
   *   user-сообщение, temperature 0.7, max_tokens из окружения, без стрима.
   */
  /**
   * Размер входа запроса для режима «Память», когда харнес не прислал
   * usage.prompt_tokens. Сериализация та же, что у оценки всей переписки
   * в ContextService (`Role: текст` через пустую строку), поэтому экономия
   * на полосе - отношение сопоставимых величин, а не две разные метрологии.
   */
  private async estimateRequestTokens(messages: LLMMessage[]): Promise<number> {
    const text = messages
      .map((m) => `${m.role === 'system' ? 'System' : m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
      .join('\n\n');
    if (!text) return 0;
    const heuristic = Math.max(1, Math.round(text.length / 4));
    try {
      const response = await fetch(`${this.baseURL}/tokenize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) return heuristic;
      const data = (await response.json()) as { tokens?: unknown[] };
      const tokens = Array.isArray(data.tokens) ? data.tokens.length : 0;
      return tokens > 0 ? tokens : heuristic;
    } catch {
      return heuristic;
    }
  }

  async generateFromPrompt(prompt: string, options: AuxGenerationOptions = {}): Promise<string> {
    // Проверяем наличие клиента
    if (!this.client) {
      throw new Error('LLM client not available');
    }

    const messages: LLMMessage[] = options.messages ?? [{ role: 'user', content: prompt }];
    const hasOptions = Object.keys(options).length > 0;

    if (!hasOptions) {
      // Отправляем запрос к LLM без потока
      const response = await this.client.chatCompletionsCreate({
        model: this.model,
        messages: messages,
        stream: false,
        temperature: 0.7,
        max_tokens: parseInt(process.env.LLM_MAX_TOKENS || '') || 64000,
      });

      const content = response.choices?.[0]?.message?.content || '';
      return content;
    }

    // Вспомогательный проход: стрим, свой temperature/max_tokens, своё управление
    // размышлением. Стрим обязателен (§11) - иначе лента прогресса нечем кормится,
    // и латентность от этого не страдает: генерация та же, не буферизуется только
    // целиком до разбора.
    // При явном выключении размышления нужно знать тип эндпоинта (llama.cpp-семейство
    // или облако - см. buildChatRequestBody): /props мог ещё не опрашиваться, если
    // память работает до первого основного ответа. Зонд кэширован и недолг.
    const effectiveThinkingControl = options.thinkingControl ?? this.thinkingControl;
    if (options.reasoning === false && effectiveThinkingControl !== 'none' && effectiveThinkingControl !== 'chat_template_kwargs') {
      await this.probeChatTemplate();
    }

    const body = this.buildChatRequestBody(
      messages,
      options.maxTokens ?? 512,
      options.stop ?? null,
      {
        temperature: options.temperature,
        topP: options.topP,
        thinkingControl: options.thinkingControl,
        reasoningEffort: options.reasoningEffort,
        reasoning: options.reasoning,
      }
    );

    // Бюджет размышления - поле вспомогательного прохода, в основной путь ответа
    // не попадает. Без него Strata уходит в размышление до упора в max_tokens и
    // возвращает пустой content ("reached max tokens while still thinking"), то
    // есть весь structured-output контракт превращается в ноль распарсенных ответов.
    // На явно выключенном размышлении бюджета нет: thinking не генерируется вовсе.
    if (options.reasoning !== false && options.reasoningBudgetTokens && options.reasoningBudgetTokens > 0) {
      body.reasoning_budget_tokens = options.reasoningBudgetTokens;
    }

    const response = await this.client.chatCompletionsCreate(body, { signal: options.signal });

    let content = '';
    let firstTokenSeen = false;

    if (response && typeof response[Symbol.asyncIterator] === 'function') {
      for await (const chunk of response as AsyncIterable<any>) {
        if (chunk.usage) options.onUsage?.(chunk.usage);
        const delta = chunk.choices?.[0]?.delta ?? {};
        if (delta.reasoning || delta.reasoning_content) {
          options.onProgress?.();
          options.onReasoning?.(delta.reasoning || delta.reasoning_content);
        }
        const token = delta.content;
        if (!token) continue;
        options.onProgress?.();
        if (!firstTokenSeen) {
          firstTokenSeen = true;
          options.onFirstToken?.();
        }
        content += token;
        options.onToken?.(token);
      }
    } else {
      content = response?.choices?.[0]?.message?.content || '';
      if (content) {
        options.onProgress?.();
        options.onFirstToken?.();
        options.onToken?.(content);
      }
    }

    return content;
  }
}

/**
 * Параметры вспомогательного LLM-прохода (сид / экстрактор / композер / бриф).
 * Отдельной модели нет - всё идёт через активное подключение (§2.6).
 */
export interface AuxGenerationOptions {
  /** Готовая переписка вместо одиночного prompt (нужно циклу агента). */
  messages?: LLMMessage[];
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /**
   * Любой выданный токен (thinking или content). Служит доказательством жизни:
   * по нему вспомогательные проходы снимают свой дедлайн - обрывать генерацию
   * по таймеру посреди размышления нельзя (см. memory/deadline.ts).
   */
  onProgress?: () => void;
  /** Каждый content-токен: по нему лента процессов идёт в SSE. */
  onToken?: (token: string) => void;
  /** Момент первого content-токена: по нему мерят префилл. */
  onFirstToken?: () => void;
  /** Токены размышления: отдельно от content, чтобы мерить, сколько съедает thinking. */
  onReasoning?: (token: string) => void;
  /** usage из последнего чанка: точные prompt/completion/reasoning токены. */
  onUsage?: (usage: any) => void;
  /** Потолок размышления (Strata: reasoning_budget_tokens). max_tokens обязан быть больше. */
  reasoningBudgetTokens?: number;
  /**
   * Размышление этого вспомогательного прохода (настройка memory_reasoning).
   * false = thinking выключается полностью: на движках llama.cpp-семейства уходит
   * chat_template_kwargs.enable_thinking:false, на облачных API - верхнеуровневые
   * reasoning_effort:"none" и reasoning:{enabled:false}; бюджет thinking при этом
   * не отправляется. undefined/true = как у активного подключения. Включить поверх
   * выключенного подключения нельзя.
   */
  reasoning?: boolean;
  /** 'reasoning_effort' | 'chat_template_kwargs' | иное значение = размышление не трогать. */
  thinkingControl?: string;
  reasoningEffort?: string;
  stop?: string[];
}

/**
 * Сборка промпта для memory-режима (§4). Вызывающая сторона (memory-ветка
 * роута) приносит готовые сообщения: сид + `[ПАМЯТЬ]` + окно + текущее
 * сообщение. Всё, что идёт после сборки, - общее с полным режимом.
 */
export interface MemoryStreamAssembly {
  messages: LLMMessage[];
  /** id строки из memory_plans: по нему панель «Контекст этого ответа» всё и показывает. */
  planId?: number | null;
}

export const llmService = new LLMService();
