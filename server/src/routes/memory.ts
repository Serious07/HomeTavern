/**
 * API режима «Память» (§13). Всё под `authenticate`, всё с проверкой
 * принадлежности чата: память чата - это чужая история, лезть в неё чужим
 * id нельзя.
 *
 * Тяжёлые проходы (посев, бэкфилл, извлечение) уходят в очередь и идут в SSE;
 * сами эндпоинты отвечают сразу, иначе UI обязан держать открытую вкладку
 * (§12.1).
 */

import { Router, Response } from 'express';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
import { chatRepository } from '../repositories/chat.repository';
import { memoryQueue } from '../memory/queue';
import { memoryEventsHub } from '../memory/events';
import {
  memoryChat,
  memoryEntities,
  memoryEvents,
  memoryFacts,
  memoryJobs,
  memoryLinks,
  memoryPlans,
  memorySeeds,
  memorySuggestions,
} from '../memory/repository';
import { describeMemorySettings, getMemorySettings, memoryEnabled, setMemorySetting } from '../memory/settings';
import { previewAssembledPrompt } from '../memory/turn';

const router = Router();

// Сколько SSE-наблюдателей за воркером у каждого чата и таймер отложенной
// паузы. Фоновая работа памяти привязана к присутствию клиента: когда последняя
// вкладка чата закрывается/обновляется, фоновые задачи уходят в paused с
// checkpoint. Дебаунс защищает от ложной паузы на кратковременном переподключении
// EventSource.
const memorySubscribers = new Map<number, number>();
const memoryPauseTimers = new Map<number, NodeJS.Timeout>();

interface ChatAccess {
  chatId: number;
  userId: number;
}

function ownChat(req: AuthenticatedRequest, res: Response, chatIdRaw: string): ChatAccess | null {
  const chatId = parseInt(chatIdRaw, 10);
  const userId = req.user!.userId;
  if (Number.isNaN(chatId)) {
    res.status(400).json({ error: 'Некорректный chatId' });
    return null;
  }
  const chat = chatRepository.getChatById(chatId);
  if (!chat || chat.user_id !== userId) {
    res.status(404).json({ error: 'Чат не найден' });
    return null;
  }
  return { chatId, userId };
}

/** Единый взгляд на состояние режима - по нему UI решает, что показать. */
router.get('/state/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  const state = memoryChat.state(access.chatId);
  const seed = memorySeeds.current(access.chatId);
  const locked = memorySeeds.locked(access.chatId);
  const plan = memoryPlans.latest(access.chatId);

  res.json({
    enabled: memoryEnabled(),
    chatId: access.chatId,
    contextMode: state?.context_mode ?? 'full',
    seed: seed
      ? { id: seed.id, version: seed.version, status: seed.status, hash: seed.prompt_hash.slice(0, 12), updatedAt: seed.updated_at }
      : null,
    lockedSeedId: locked?.id ?? null,
    ready: Boolean(locked) && state?.context_mode === 'memory',
    progress: {
      lastExtractedMessageId: state?.memory_last_message_id ?? null,
      briefVersion: state?.memory_brief_version ?? 0,
    },
    counts: {
      entities: memoryEntities.countActive(access.chatId),
      facts: memoryFacts.counts(access.chatId),
      links: memoryLinks.counts(access.chatId),
      events: memoryEvents.counts(access.chatId),
      jobs: memoryJobs.stats(access.chatId),
    },
    entityKinds: memoryEntities.counts(access.chatId),
    lastPlan: plan
      ? {
          id: plan.id,
          createdAt: plan.created_at,
          tokensMemory: plan.tokens_memory,
          tokensWindow: plan.tokens_window,
          fallbackReason: plan.fallback_reason,
        }
      : null,
    queue: memoryQueue.status(),
  });
});

router.put('/mode/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  const mode = req.body?.mode;
  if (mode !== 'full' && mode !== 'memory') {
    return res.status(400).json({ error: "mode должен быть 'full' или 'memory'" });
  }

  memoryChat.setMode(access.chatId, mode);
  if (mode === 'memory') {
    memoryJobs.enqueue({
      chatId: access.chatId,
      userId: access.userId,
      kind: 'reseed',
      payload: { callLlm: true },
      dedupe: true,
    });
  }

  res.json({ chatId: access.chatId, contextMode: mode });
});

router.post('/seed/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  // Посев уходит в очередь, а не выполняется в этом запросе: генерация сида -
  // это вызов модели, и клиент должен видеть его токены в ленте, а не ждать
  // HTTP-ответ. autoLock=true закрепляет сид сразу (используется при создании
  // память-чата), иначе остаётся черновик на ревью.
  const callLlm = req.body?.callLlm !== false;
  const autoLock = req.body?.autoLock === true;
  const job = memoryJobs.enqueue({
    chatId: access.chatId,
    userId: access.userId,
    kind: 'reseed',
    payload: { callLlm, autoLock },
    dedupe: true,
  });
  memoryEventsHub.emit(access.chatId, 'phase', { phase: 'seed', detail: 'сид поставлен в очередь' });

  res.status(202).json({ queued: Boolean(job), jobId: job?.id ?? null, autoLock });
});

router.get('/seed/:chatId/preview', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  const seed = memorySeeds.current(access.chatId);
  if (!seed) return res.status(404).json({ error: 'Сида ещё нет' });

  res.json({
    id: seed.id,
    version: seed.version,
    status: seed.status,
    promptText: seed.prompt_text,
    promptHash: seed.prompt_hash,
    sourcesHash: seed.sources_hash,
    droppedRules: seed.dropped_rules,
    conflicts: seed.conflicts,
    sources: seed.sources_json,
    model: seed.model,
  });
});

router.get('/prompt/:chatId', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const access = ownChat(req, res, req.params.chatId);
    if (!access) return;

    const preview = await previewAssembledPrompt(access.chatId, access.userId);
    if (!preview.ok) {
      return res.status(preview.reason === 'no-seed' ? 409 : 404).json({ error: preview.message });
    }
    res.json(preview);
  } catch (error) {
    console.error('[memory] Не удалось собрать предпросмотр системного промпта:', error);
    res.status(500).json({ error: 'не удалось собрать предпросмотр системного промпта' });
  }
});

router.post('/seed/:chatId/lock', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  const seedId = Number(req.body?.seedId) || memorySeeds.current(access.chatId)?.id;
  if (!seedId) return res.status(404).json({ error: 'Сида ещё нет' });

  const seed = memorySeeds.lock(seedId);
  if (!seed) return res.status(404).json({ error: 'Сид не найден' });

  memoryJobs.enqueue({ chatId: access.chatId, userId: access.userId, kind: 'backfill', payload: { recentFirst: 60 }, dedupe: true });
  memoryEventsHub.emit(access.chatId, 'seed.updated', { seedId: seed.id, status: 'locked' });

  res.json({ seedId: seed.id, status: seed.status, queuedBackfill: true });
});

router.put('/seed/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  const promptText = req.body?.promptText;
  if (typeof promptText !== 'string' || !promptText.trim()) {
    return res.status(400).json({ error: 'promptText обязателен' });
  }

  const seed = memorySeeds.current(access.chatId);
  if (!seed) return res.status(404).json({ error: 'Сида ещё нет' });

  const { createHash } = require('crypto');
  const updated = memorySeeds.updatePrompt(seed.id, promptText, createHash('sha256').update(promptText, 'utf8').digest('hex'));

  res.json({
    seedId: updated!.id,
    status: updated!.status,
    warning: 'после ручной правки лок снят: подтвердите сид заново',
  });
});

router.get('/entities/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  const kind = typeof req.query.kind === 'string' ? req.query.kind : undefined;
  const status = typeof req.query.status === 'string' ? req.query.status : 'active';

  res.json({
    entities: memoryEntities.list(access.chatId, { kind, status, limit: 1000 }),
    counts: memoryEntities.counts(access.chatId),
  });
});

router.get('/entity/:id', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const entity = memoryEntities.byId(Number(req.params.id));
  if (!entity) return res.status(404).json({ error: 'Сущность не найдена' });
  const chat = chatRepository.getChatById(entity.chat_id);
  if (!chat || chat.user_id !== req.user!.userId) return res.status(404).json({ error: 'Сущность не найдена' });

  const facts = memoryFacts.forEntity(entity.id, { includeSuperseded: true, limit: 200 });
  const events = memoryEvents.forEntity(entity.id, 100);

  // Хронология сущности (§8.3): лента фактов и события с ней в одном порядке -
  // по сообщению, к которому привязаны. Вытесненные факты помечены, чтобы UI
  // мог показать «было → стало», а не молча потерять старое значение.
  const chronology = [
    ...facts.map((f) => ({
      type: 'fact' as const,
      id: f.id,
      kind: f.kind,
      text: f.text,
      asOfMessageId: f.as_of_message_id,
      refs: f.source_message_ids,
      superseded: f.status !== 'active',
      createdAt: f.created_at,
    })),
    ...events.map((e) => ({
      type: 'event' as const,
      id: e.id,
      kind: 'event',
      text: e.name,
      detail: [e.when_label, e.lead_up, e.outcome].filter(Boolean).join(' · ') || null,
      asOfMessageId: e.as_of_message_id,
      refs: [] as number[],
      superseded: false,
      createdAt: null as string | null,
    })),
  ].sort((a, b) => (b.asOfMessageId ?? 0) - (a.asOfMessageId ?? 0));

  res.json({
    entity,
    facts,
    links: memoryLinks.forEntity(entity.id, 100),
    chronology,
  });
});

router.post('/entity/:id/merge', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const entity = memoryEntities.byId(Number(req.params.id));
  if (!entity) return res.status(404).json({ error: 'Сущность не найдена' });
  const chat = chatRepository.getChatById(entity.chat_id);
  if (!chat || chat.user_id !== req.user!.userId) return res.status(404).json({ error: 'Сущность не найдена' });

  const intoId = Number(req.body?.intoId);
  const result = memoryEntities.merge(entity.id, intoId);
  if (!result.ok) return res.status(400).json({ error: result.error });

  res.json({ ok: true, mergedInto: intoId, reversible: true });
});

router.post('/entity/:id/unmerge', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const entity = memoryEntities.byId(Number(req.params.id));
  if (!entity) return res.status(404).json({ error: 'Сущность не найдена' });
  const chat = chatRepository.getChatById(entity.chat_id);
  if (!chat || chat.user_id !== req.user!.userId) return res.status(404).json({ error: 'Сущность не найдена' });

  const result = memoryEntities.unmerge(entity.id);
  if (!result.ok) return res.status(400).json({ error: result.error });

  res.json({ ok: true });
});

// === Подозрения на дубль (§8.2.4): подтверждает человек ===

function ownedSuggestion(req: AuthenticatedRequest, res: Response) {
  const suggestion = memorySuggestions.byId(Number(req.params.id));
  if (!suggestion) {
    res.status(404).json({ error: 'Предложение не найдено' });
    return null;
  }
  const chat = chatRepository.getChatById(suggestion.chat_id);
  if (!chat || chat.user_id !== req.user!.userId) {
    res.status(404).json({ error: 'Предложение не найдено' });
    return null;
  }
  return suggestion;
}

router.get('/suggestions/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  const rows = memorySuggestions.list(access.chatId, 'pending').map((s) => ({
    ...s,
    entityName: memoryEntities.byId(s.entity_id)?.name ?? `#${s.entity_id}`,
    targetEntityName: s.target_entity_id ? memoryEntities.byId(s.target_entity_id)?.name ?? `#${s.target_entity_id}` : null,
  }));
  res.json({ suggestions: rows });
});

router.post('/suggestions/:id/accept', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const suggestion = ownedSuggestion(req, res);
  if (!suggestion) return;
  if (suggestion.status !== 'pending') return res.status(400).json({ error: 'предложение уже обработано' });

  if (suggestion.kind === 'merge') {
    if (!suggestion.target_entity_id) return res.status(400).json({ error: 'нет цели слияния' });
    const result = memoryEntities.merge(suggestion.entity_id, suggestion.target_entity_id);
    if (!result.ok) return res.status(400).json({ error: result.error });
  } else {
    if (!suggestion.suggested_name) return res.status(400).json({ error: 'нет нового имени' });
    const result = memoryEntities.rename(suggestion.entity_id, suggestion.suggested_name);
    if (!result.ok) return res.status(400).json({ error: result.error });
  }

  memorySuggestions.setStatus(suggestion.id, 'accepted');
  memoryEventsHub.emit(suggestion.chat_id, 'memory.updated', { suggestion: 'accepted' });
  res.json({ ok: true, kind: suggestion.kind });
});

router.post('/suggestions/:id/dismiss', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const suggestion = ownedSuggestion(req, res);
  if (!suggestion) return;
  memorySuggestions.setStatus(suggestion.id, 'dismissed');
  res.json({ ok: true });
});

router.get('/timeline/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;
  res.json({ events: memoryEvents.timeline(access.chatId, Number(req.query.limit) || 100) });
});

router.post('/search/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  const query = String(req.body?.query ?? '');
  const all = memoryEntities.list(access.chatId, { limit: 5000 });
  const needle = query.trim().toLowerCase();
  const found = needle
    ? all.filter(
        (entity) =>
          entity.name.toLowerCase().includes(needle) ||
          entity.aliases.some((alias) => alias.toLowerCase().includes(needle)) ||
          (entity.brief ?? '').toLowerCase().includes(needle)
      )
    : all;

  res.json({ query, found: found.slice(0, 100), total: found.length });
});

router.post('/index/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  const job = memoryJobs.enqueue({
    chatId: access.chatId,
    userId: access.userId,
    kind: 'backfill',
    payload: {
      recentFirst: Number(req.body?.recentFirst ?? 60),
      maxBatches: Number(req.body?.maxBatches ?? 500),
    },
    dedupe: true,
  });

  res.json({ queued: Boolean(job), jobId: job?.id ?? null, stats: memoryJobs.stats(access.chatId) });
});

router.post('/extract/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  // Извлечение - это вызов модели: оно идёт в очередь, а не в этот запрос,
  // иначе обходит гарантии очереди (одна задача на процесс, пауза на ходе
  // пользователя, ожидание свободного слота) и может пойти параллельно с
  // фоновым извлечением или ответом - гонка по `memory_last_message_id`.
  const job = memoryJobs.enqueue({
    chatId: access.chatId,
    userId: access.userId,
    kind: 'extract',
    dedupe: true,
  });
  memoryEventsHub.emit(access.chatId, 'phase', { phase: 'фон', detail: 'извлечение поставлено в очередь' });

  res.status(202).json({ queued: Boolean(job), jobId: job?.id ?? null, stats: memoryJobs.stats(access.chatId) });
});

/** SSE ленты процессов (§15.2): сначала хвост буфера, потом живой поток. */
router.get('/index/:chatId/stream', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;
  const chatId = access.chatId;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const send = (event: { id: number; type: string; payload: unknown; ts: string }) => {
    res.write(`event: memory\ndata: ${JSON.stringify(event)}\n\n`);
  };

  // Хвост буфера проигрываем только пока задача реально идёт. На холостом чате
  // перезагрузка страницы иначе получает старые токены уже завершённой задачи и
  // «бегущая строка» вспыхивает, будто память снова заработала (§14, отзыв).
  const jobStats = memoryJobs.stats(chatId);
  if (jobStats.running + jobStats.queued > 0) {
    for (const event of memoryEventsHub.recent(chatId)) send(event);
  }

  const unsubscribe = memoryEventsHub.subscribe(chatId, send);
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15_000);

  // Отменяем отложенную паузу: чат снова под наблюдением.
  const pendingPause = memoryPauseTimers.get(chatId);
  if (pendingPause) {
    clearTimeout(pendingPause);
    memoryPauseTimers.delete(chatId);
  }
  // Возврат наблюдателя снимает паузы «чат без вкладок» и preempt-паузы:
  // фоновая работа привязана к присутствию клиента (§12), вернулся клиент -
  // догонка продолжается. Ручную паузу не трогаем: её снимает только кнопка.
  memoryJobs.resume(chatId, 0, ['unwatched', 'preempt']);
  memorySubscribers.set(chatId, (memorySubscribers.get(chatId) ?? 0) + 1);

  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
    const left = (memorySubscribers.get(chatId) ?? 1) - 1;
    if (left > 0) {
      memorySubscribers.set(chatId, left);
      return;
    }
    memorySubscribers.delete(chatId);
    // Последняя вкладка ушла - прерываем фоновую работу памяти с checkpoint.
    // Дебаунс: если за это время кто-то переподключился, паузу не ставим.
    const timer = setTimeout(() => {
      memoryPauseTimers.delete(chatId);
      if ((memorySubscribers.get(chatId) ?? 0) === 0) {
        memoryQueue.preempt(chatId, undefined, 'unwatched');
      }
    }, 2000);
    if (typeof timer.unref === 'function') timer.unref();
    memoryPauseTimers.set(chatId, timer);
  });
});

router.post('/jobs/pause/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;
  // Ручная пауза: автоматический подъём в простое её не снимает - только
  // кнопка «Возобновить» / POST /jobs/resume.
  res.json({ paused: memoryQueue.preempt(access.chatId, undefined, 'manual') });
});

router.post('/jobs/resume/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;
  res.json({ resumed: memoryQueue.resume(access.chatId, Number(req.body?.runAfterMs ?? 0)) });
});

router.get('/plan/:chatId/latest', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;
  res.json({ plan: memoryPlans.latest(access.chatId) });
});

router.get('/plan/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;
  res.json({ plans: memoryPlans.history(access.chatId, Number(req.query.limit) || 20), stats: memoryPlans.fallbackStats(access.chatId) });
});

router.get('/settings', authenticate, (req: AuthenticatedRequest, res: Response) => {
  res.json({ settings: describeMemorySettings(req.user!.userId), queue: memoryQueue.status() });
});

router.put('/settings', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const key = String(req.body?.key ?? '');
  const name = key.startsWith('memory_') ? key.slice('memory_'.length) : key;
  try {
    setMemorySetting(req.user!.userId, name as any, req.body?.value);
    res.json({ settings: describeMemorySettings(req.user!.userId) });
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
  }
});

export default router;
