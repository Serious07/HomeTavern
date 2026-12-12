/**
 * Проход режима внутри генерации ответа.
 *
 * Здесь живёт вся память-логика одного хода, чтобы `routes/chats.ts` остался с
 * одной вставкой: собрать assembly или честно сказать, почему память не готова.
 * Правило §16: ни один отказ памяти не превращается в ошибку генерации - худшее
 * допустимое состояние это ответ без длинной памяти.
 */

import { contextService } from '../services/context.service';
import { llmService, MemoryStreamAssembly, isDialogTaggingEnabled } from '../services/llm.service';
import { assemblePrompt, AssembledPrompt } from './assembly';
import { ComposerResult, buildInitialMaterial, composeMemory } from './composer';
import { memoryEventsHub } from './events';
import { createTokenPump } from './queue';
import { memoryChat, memoryJobs, memoryPlans, memorySeeds } from './repository';
import { getMemorySettings, MemorySettings } from './settings';

export interface MemoryTurnFailure {
  ok: false;
  reason: 'no-chat' | 'mode-full' | 'no-seed' | 'seed-draft';
  message: string;
}

export interface MemoryTurnSuccess {
  ok: true;
  assembly: MemoryStreamAssembly;
  composed: ComposerResult;
  assembled: AssembledPrompt;
  planId: number;
  contextLimit: number;
  settings: MemorySettings;
}

export type MemoryTurn = MemoryTurnFailure | MemoryTurnSuccess;

/**
 * Лимит контекста для бюджета памяти (§9.4). Берётся из подключения, а не из
 * `getChatContextStats`: этот метод для memory-чата тянет ВСЮ историю
 * (buildPromptTextForChat + токенизация всей переписки + ленивый перевод
 * каждого сообщения) ради цифры «экономика» на полосе статистики - на
 * критическом пути хода это секунды и нагрузка на больших чатах - ровно то,
 * от чего режим и экономит. `resolveContextLimit(userId)` - тот самый
 * источник, который статистика использует внутри: context_length
 * подключения -> /props -> /v1/model, с кэшем и без обращения к messages.
 */
async function resolveContextLimit(userId: number, settings: MemorySettings): Promise<number> {
  try {
    const resolved = await contextService.resolveContextLimit(userId);
    if (resolved?.limit && resolved.limit > 4096) return resolved.limit;
  } catch {
    /* эндпоинт недоступен: ниже запасной вариант из подключения */
  }

  const connection = llmService.getActiveConnection(userId);
  const fromConnection = Number(connection?.context_length);
  if (Number.isFinite(fromConnection) && fromConnection > 4096) return fromConnection;

  return settings.window_max_tokens + 8192;
}

export async function prepareMemoryTurn(
  chatId: number,
  userId: number,
  userMessage: string,
  options: { signal?: AbortSignal; onPhase?: (phase: string, detail?: string) => void } = {}
): Promise<MemoryTurn> {
  const state = memoryChat.state(chatId);
  if (!state) return { ok: false, reason: 'no-chat', message: 'Чат не найден' };
  if (state.context_mode !== 'memory') return { ok: false, reason: 'mode-full', message: 'Чат в обычном режиме' };

  const locked = memorySeeds.locked(chatId);
  if (!locked) {
    const draft = memorySeeds.current(chatId);
    return draft
      ? { ok: false, reason: 'seed-draft', message: 'Сид не подтверждён: проверь лор-бук и нажми «зафиксировать»' }
      : { ok: false, reason: 'no-seed', message: 'У чата ещё нет сида - нажми «подготовить чат»' };
  }

  const settings = getMemorySettings(userId);
  const contextLimit = await resolveContextLimit(userId, settings);

  // Цикл агента виден в ленте так же, как фоновые задачи: тот же набор событий
  // (job.started → token → job.done) уходит в SSE-хаб воркера, и клиентский хук
  // показывает живой хвост модели и фазу над полем ввода. Без этого итерации
  // композера выглядят как тишина: фаза есть, текста нет.
  options.onPhase?.('память', 'индекс и цикл подбора');
  const pump = createTokenPump(chatId, 'compose');
  memoryEventsHub.emit(chatId, 'job.started', { kind: 'compose' });
  let composed: ComposerResult;
  try {
    composed = await composeMemory(chatId, userId, userMessage, {
      signal: options.signal,
      onPhase: options.onPhase,
      onToken: pump.onToken,
      onReasoning: pump.onReasoning,
      settings,
    });
    // Дослив буфера обязан случиться ДО job.done: клиент включает «занято»
    // на каждом токене, и токен, прилетевший после финала, вешает ленту
    // навсегда - задача уже «закончена», снимать занятость нечем.
    pump.done();
    memoryEventsHub.emit(chatId, 'job.done', { kind: 'compose' });
  } catch (error) {
    pump.done();
    // Отмена пользователем/закрытием вкладки - не падение: лента должна
    // спокойно осесть, а не показывать «память: Request timeout».
    if (options.signal?.aborted) {
      memoryEventsHub.emit(chatId, 'job.done', { kind: 'compose', cancelled: true });
    } else {
      memoryEventsHub.emit(chatId, 'job.failed', {
        kind: 'compose',
        error: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  } finally {
    pump.done();
  }

  options.onPhase?.('сборка', 'блок [ПАМЯТЬ] и окно');
  const assembled = assemblePrompt({
    seedText: locked.prompt_text,
    material: composed.material,
    window: composed.window,
    userMessage,
    contextLimit,
    settings,
    includeFormattingInstruction: isDialogTaggingEnabled(userId),
  });

  const plan = memoryPlans.create({
    chatId,
    composer: {
      iterations: composed.meta.iterations,
      snapshots: composed.meta.snapshots,
      rejected: { names: composed.meta.rejectedNames, messageIds: composed.meta.rejectedMessageIds },
      tokensRead: composed.meta.tokensReadEstimate,
      usageTotals: composed.meta.usageTotals,
      brief: composed.material.brief,
    },
    injected: {
      entities: composed.material.activated.map((card) => ({ id: card.id, name: card.name, kind: card.kind })),
      readMessages: composed.material.readMessages.map((row) => row.id),
      timeline: composed.material.timeline.map((event) => event.name),
      trimmed: assembled.trimmed,
    },
    tokensMemory: assembled.tokensMemory,
    tokensWindow: assembled.tokensWindow,
    fallbackReason: composed.meta.fallbackReason,
  });

  return {
    ok: true,
    assembly: { messages: assembled.messages, planId: plan.id },
    composed,
    assembled,
    planId: plan.id,
    contextLimit,
    settings,
  };
}

export interface MemoryPromptPreview {
  ok: true;
  seedStatus: string;
  systemPrompt: string;
  memoryBlock: string;
  tokens: { seed: number; memory: number; window: number };
  budget: number;
  trimmed: string[];
  contextLimit: number;
}

export interface MemoryPromptPreviewFailure {
  ok: false;
  reason: 'no-chat' | 'no-seed';
  message: string;
}

/**
 * Предпросмотр собираемого системного промпта чата (§4): сид + блок `[ПАМЯТЬ]`
 * в том виде, в каком они уходят в модель. Без итераций агента - берётся
 * детерминированное ядро подбора (hero + упомянутые в окне + открытые нити),
 * поэтому просмотр дешёвый и воспроизводимый; он честен про статичную часть и
 * текущее состояние памяти, но не повторяет разовые запросы агента к ленте.
 */
export async function previewAssembledPrompt(
  chatId: number,
  userId: number
): Promise<MemoryPromptPreview | MemoryPromptPreviewFailure> {
  const state = memoryChat.state(chatId);
  if (!state) return { ok: false, reason: 'no-chat', message: 'Чат не найден' };

  const seed = memorySeeds.locked(chatId) ?? memorySeeds.current(chatId);
  if (!seed) return { ok: false, reason: 'no-seed', message: 'У чата ещё нет сида - подготовь чат' };

  const settings = getMemorySettings(userId);
  const contextLimit = await resolveContextLimit(userId, settings);
  const { window, material } = buildInitialMaterial(chatId, settings);

  const assembled = assemblePrompt({
    seedText: seed.prompt_text,
    material,
    window,
    userMessage: '',
    contextLimit,
    settings,
    includeFormattingInstruction: isDialogTaggingEnabled(userId),
  });

  return {
    ok: true,
    seedStatus: seed.status,
    systemPrompt: assembled.messages.find((message) => message.role === 'system')?.content ?? '',
    memoryBlock: assembled.memoryBlock,
    tokens: { seed: assembled.tokensSeed, memory: assembled.tokensMemory, window: assembled.tokensWindow },
    budget: assembled.memoryBudget,
    trimmed: assembled.trimmed,
    contextLimit,
  };
}

/**
 * После хода: фоновая запись. Dedupe обязателен - очередь не должна копить
 * по одинаковой задаче на каждое нажатие enter.
 */
export function scheduleExtractionAfterTurn(chatId: number, userId: number): void {
  const state = memoryChat.state(chatId);
  if (!state || state.context_mode !== 'memory') return;
  memoryJobs.enqueue({ chatId, userId, kind: 'extract', dedupe: true });
  memoryEventsHub.emit(chatId, 'phase', { phase: 'фон', detail: 'извлечение поставлено в очередь' });
}
