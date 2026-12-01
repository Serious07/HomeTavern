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
} from '../memory/repository';
import { buildSeed } from '../memory/seed';
import { describeMemorySettings, getMemorySettings, memoryEnabled, setMemorySetting } from '../memory/settings';

const router = Router();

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
      entities: memoryEntities.list(access.chatId, { limit: 5000 }).length,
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

router.post('/seed/:chatId', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  try {
    const callLlm = req.body?.callLlm !== false;
    memoryEventsHub.emit(access.chatId, 'phase', { phase: 'seed', detail: callLlm ? 'собираю сид' : 'пересборка без модели' });
    const draft = await buildSeed(access.chatId, access.userId, { callLlm });
    memoryEventsHub.emit(access.chatId, 'seed.updated', {
      seedId: draft.seed.id,
      entities: draft.entitiesTotal,
      parseOk: draft.parseOk,
    });
    res.json({
      seedId: draft.seed.id,
      version: draft.seed.version,
      status: draft.seed.status,
      entitiesCreated: draft.entitiesCreated,
      entitiesTotal: draft.entitiesTotal,
      parseOk: draft.parseOk,
      rejectedLines: draft.rejectedLines.slice(0, 20),
      elapsedMs: draft.elapsedMs,
      usage: draft.usage,
    });
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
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

  res.json({
    entity,
    facts: memoryFacts.forEntity(entity.id, { includeSuperseded: true, limit: 200 }),
    links: memoryLinks.forEntity(entity.id, 100),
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

router.post('/extract/:chatId', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  const { extractNextBatch } = await import('../memory/extract');
  try {
    const outcome = await extractNextBatch(access.chatId, access.userId);
    res.json(outcome);
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

/** SSE ленты процессов (§15.2): сначала хвост буфера, потом живой поток. */
router.get('/index/:chatId/stream', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const send = (event: { id: number; type: string; payload: unknown; ts: string }) => {
    res.write(`event: memory\ndata: ${JSON.stringify(event)}\n\n`);
  };

  for (const event of memoryEventsHub.recent(access.chatId)) send(event);

  const unsubscribe = memoryEventsHub.subscribe(access.chatId, send);
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15_000);

  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
  });
});

router.post('/jobs/pause/:chatId', authenticate, (req: AuthenticatedRequest, res: Response) => {
  const access = ownChat(req, res, req.params.chatId);
  if (!access) return;
  res.json({ paused: memoryQueue.preempt(access.chatId) });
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
