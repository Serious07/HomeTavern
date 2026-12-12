/**
 * Очередь фоновых задач режима (§12, §2.6).
 *
 * Правила, из-за которых очередь вообще существует:
 *
 * - одна `running` задача на процесс: модель одна, параллельные фоновые проходы
 *   только отнимают время у ответа;
 * - задача не стартует, пока в её чате идёт генерация, и снимается с выполнения
 *   на середине, если пользователь начал писать (§12: мягкий лок preempt'ится);
 * - точка продолжения (`checkpoint`) пишется по ходу, а не в конце: упавший
 *   процесс не должен начинать бэкфилл чата на 100k сообщений сначала.
 */

import { llmService } from '../services/llm.service';
import { memoryEventsHub } from './events';
import { backfillChat, extractNextBatch } from './extract';
import { JobPauseReason, MemoryJob, memoryJobs, memorySeeds } from './repository';
import { refreshProjection } from './resolver';
import { memoryEnabled, maxConcurrentJobs, getMemorySettings } from './settings';

/**
 * Пакетный стрим токенов фоновой задачи в SSE (§14). Отдавать модель токен за
 * токеном нельзя: на длинном бэкфилле это тысячи событий. Копим в буфер и
 * сливаем по порогу длины или по таймеру; по завершении - обязательный дослив.
 * UI рисует по этому хвост «бегущую строку», чтобы было видно: LLM работает.
 */
export function createTokenPump(chatId: number, source: 'seed' | 'extract' | 'backfill' | 'compose') {
  let buffer = '';
  const flush = () => {
    if (!buffer) return;
    const text = buffer;
    buffer = '';
    memoryEventsHub.emit(chatId, 'token', { source, text });
  };
  const timer = setInterval(flush, 200);
  if (typeof timer.unref === 'function') timer.unref();
  // Размышление и ответ льются в одну ленту: пользователь видит, что модель
  // «думает», а не только печатает итог. Порядок хронологичен - сначала thinking,
  // потом content, ровно как их отдаёт модель.
  const append = (token: string) => {
    if (!token) return;
    buffer += token;
    if (buffer.length >= 120) flush();
  };
  return {
    onToken: append,
    onReasoning: append,
    done: () => {
      clearInterval(timer);
      flush();
    },
  };
}

export interface QueueStatus {
  running: number;
  intervalMs: number;
  enabled: boolean;
  lastTickAt: string | null;
  lastError: string | null;
}

class MemoryQueue {
  private timer: NodeJS.Timeout | null = null;
  private busy = new Set<number>();
  private started = false;
  private intervalMs = 5000;
  private lastTickAt: string | null = null;
  private lastError: string | null = null;

  start(intervalMs = 5000): void {
    if (!memoryEnabled()) {
      console.log('[memory.queue] MEMORY_ENABLED выключен - очередь не стартует');
      return;
    }
    if (this.started) return;

    this.intervalMs = Math.max(1000, intervalMs);
    this.started = true;

    const orphans = memoryJobs.recoverOrphanRunning();
    if (orphans) console.log(`[memory.queue] возвращено в очередь осиротевших задач: ${orphans}`);

    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();

    console.log(`[memory.queue] запущена, интервал ${this.intervalMs} мс, параллельность ${maxConcurrentJobs()}`);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
  }

  status(): QueueStatus {
    return {
      running: this.busy.size,
      intervalMs: this.intervalMs,
      enabled: this.started,
      lastTickAt: this.lastTickAt,
      lastError: this.lastError,
    };
  }

  /** Приход нового сообщения пользователя: фон уходит в paused с checkpoint (§12). */
  preempt(chatId: number, checkpoint?: unknown, reason: JobPauseReason = 'preempt'): number {
    const paused = memoryJobs.pause(chatId, checkpoint, reason);
    if (paused) {
      const why =
        reason === 'manual'
          ? 'ручная пауза'
          : reason === 'unwatched'
            ? 'чат без наблюдателя'
            : 'новое сообщение пользователя';
      memoryEventsHub.emit(chatId, 'job.paused', { paused, reason: why });
    }
    return paused;
  }

  /** Возврат paused в queued; `reasons` ограничивает, какие паузы снимаются. */
  resume(chatId: number, runAfterMs = 0, reasons?: JobPauseReason[]): number {
    return memoryJobs.resume(chatId, runAfterMs, reasons);
  }

  /**
   * Подъём preempt-пауз в простое (§12: «продолжится в простое»). Пока чат не
   * занят генерацией и за ним не идёт выполнения, задачи, снятые приходом
   * сообщения пользователя (и легаси-NULL), возвращаются в очередь - иначе
   * бэкфилл длинного чата умирал бы на первой же реплике пользователя.
   * `unwatched` и `manual` здесь не снимаются: их подъём - возврат вкладки
   * (SSE) и явная кнопка соответственно.
   */
  resumeIdle(): number {
    let resumed = 0;
    for (const row of memoryJobs.autoResumablePaused()) {
      if (this.busy.has(row.chat_id)) continue;
      if (llmService.isGenerating(row.chat_id)) continue;
      resumed += memoryJobs.resume(row.chat_id, 0, ['preempt']);
    }
    return resumed;
  }

  async tick(): Promise<void> {
    this.lastTickAt = new Date().toISOString();
    this.resumeIdle();
    if (this.busy.size >= maxConcurrentJobs()) return;

    const job = memoryJobs.pickNext([...this.busy]);
    if (!job) return;

    // Одна модель на одном GPU: фоновый вызов во время ответа пользователя
    // крадёт у ответа время, поэтому задача ждёт освобождения слота.
    if (llmService.isGenerating(job.chat_id)) {
      memoryJobs.resume(job.chat_id, 5000, ['preempt']);
      return;
    }

    if (!memoryJobs.claim(job.id)) return;

    this.busy.add(job.chat_id);
    memoryEventsHub.emit(job.chat_id, 'job.started', { jobId: job.id, kind: job.kind, attempt: job.attempts });

    try {
      const detail = await this.execute(job);
      // Задачу могли снять в paused на середине выполнения (приход сообщения,
      // закрытие вкладки, ручная пауза): complete() затёр бы paused меткой
      // done и стёр checkpoint - «остановленная на полпути» бэкфилл-догонка
      // считалась бы завершённой, и остаток истории некому было бы дочитывать.
      // Paused-задачу не трогаем: её поднимет resumeIdle (preempt), возврат
      // вкладки (unwatched) или кнопка (manual) - и продолжение идёт с курсора.
      if (memoryJobs.statusOf(job.id) === 'paused') {
        memoryEventsHub.emit(job.chat_id, 'job.paused', { jobId: job.id, kind: job.kind, reason: 'снята на середине выполнения' });
      } else {
        memoryJobs.complete(job.id);
        memoryEventsHub.emit(job.chat_id, 'job.done', { jobId: job.id, kind: job.kind, ...detail });
      }
    } catch (error) {
      const message = (error as Error).message ?? String(error);
      this.lastError = message;
      memoryJobs.fail(job.id, message);
      memoryEventsHub.emit(job.chat_id, 'job.failed', { jobId: job.id, kind: job.kind, error: message });
      console.warn(`[memory.queue] задача ${job.id} (${job.kind}) упала: ${message}`);
    } finally {
      this.busy.delete(job.chat_id);
    }
  }

  private async execute(job: MemoryJob): Promise<Record<string, unknown>> {
    const payload = (job.payload ?? {}) as Record<string, any>;

    switch (job.kind) {
      case 'extract': {
        const pump = createTokenPump(job.chat_id, 'extract');
        let outcome;
        try {
          outcome = await extractNextBatch(job.chat_id, job.user_id, {
            onToken: pump.onToken,
            onReasoning: pump.onReasoning,
          });
        } finally {
          pump.done();
        }
        memoryEventsHub.emit(job.chat_id, 'memory.updated', {
          facts: outcome.factsAppended,
          entities: outcome.entitiesCreated,
          events: outcome.eventsAdded,
        });
        return {
          facts: outcome.factsAppended,
          entities: outcome.entitiesCreated,
          updated: outcome.entitiesUpdated,
          ambiguous: outcome.ambiguous.length,
          parseOk: outcome.parseOk,
        };
      }

      case 'backfill': {
        const pump = createTokenPump(job.chat_id, 'backfill');
        try {
          const progress = await backfillChat(job.chat_id, job.user_id, {
            recentFirst: payload.recentFirst ?? 50,
            maxBatches: payload.maxBatches ?? 500,
            // Потолок догонки - настройка режима, а не константа: на батче в
            // 5+ минут часовая догонка длинного чата - норма, а не зависание.
            budgetMs: payload.budgetMs ?? getMemorySettings(job.user_id).backfill_budget_ms,
            shouldStop: () => llmService.isGenerating(job.chat_id) || !memoryJobs.isRunning(job.id),
            onToken: pump.onToken,
            onReasoning: pump.onReasoning,
            onProgress: (current) => {
              memoryJobs.setCheckpoint(job.id, { batches: current.batches, processedMessages: current.processedMessages });
              memoryEventsHub.emit(job.chat_id, 'job.progress', {
                jobId: job.id,
                batches: current.batches,
                messages: current.processedMessages,
                facts: current.factsAppended,
              });
            },
          });
          return { ...progress };
        } finally {
          pump.done();
        }
      }

      case 'project': {
        const { memoryEntities } = await import('./repository');
        const entities = memoryEntities.list(job.chat_id, { status: 'active', limit: 5000 });
        refreshProjection(job.chat_id, entities.map((entity) => entity.id));
        return { projections: entities.length };
      }

      case 'reseed': {
        const { buildSeed } = await import('./seed');
        const pump = createTokenPump(job.chat_id, 'seed');
        let draft;
        try {
          draft = await buildSeed(job.chat_id, job.user_id, {
            callLlm: payload.callLlm ?? true,
            onToken: pump.onToken,
            onReasoning: pump.onReasoning,
          });
        } finally {
          pump.done();
        }
        memoryEventsHub.emit(job.chat_id, 'seed.updated', { seedId: draft.seed.id, entities: draft.entitiesTotal });

        // Авто-фиксация: при создании память-чата сид собирается и закрепляется
        // сам, чтобы чат стал готовым без ручных кликов. Ручной посев (без
        // autoLock) оставляет черновик на ревью.
        if (payload.autoLock) {
          memorySeeds.lock(draft.seed.id);
          memoryEventsHub.emit(job.chat_id, 'seed.locked', { seedId: draft.seed.id });
          memoryJobs.enqueue({
            chatId: job.chat_id,
            userId: job.user_id,
            kind: 'backfill',
            payload: { recentFirst: payload.recentFirst ?? 60 },
            dedupe: true,
          });
        }
        return { seedId: draft.seed.id, entities: draft.entitiesTotal, parseOk: draft.parseOk, locked: Boolean(payload.autoLock) };
      }

      case 'brief':
        // Этап 4 (§19): кэш глобального брифа с версионированием. Задача
        // остаётся в контракте очереди, но пока завершается без работы,
        // чтобы UI видел честный статус, а не молчание.
        return { skipped: 'бриф ещё не реализован (этап 4)' };

      default:
        throw new Error(`Неизвестный тип задачи: ${job.kind}`);
    }
  }
}

export const memoryQueue = new MemoryQueue();
