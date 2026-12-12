/**
 * Фоновая запись в память (§8).
 *
 * Ключевое разграничение (§8.1.1): **область** извлечения - сообщения после
 * `memory_last_message_id`, **контекст** - окно перед границей, помеченное как
 * «уже извлечено». Иначе одно сообщение попадает в область по десять раз, а
 * лента наполняется копиями одного факта.
 *
 * Область всегда отрезается по паре реплик (user + assistant), чтобы не
 * обрывать сцену на середине реплики персонажа.
 */

import db from '../config/database';
import { llmService } from '../services/llm.service';
import { parseExtractionOutput, ParsedExtraction } from './contracts';
import { memoryChat, memoryEntities, memoryEvents, memoryFacts, memoryLinks, memorySuggestions, MemoryEntity } from './repository';
import { getMemorySettings } from './settings';
import { EXTRACTION_SYSTEM, extractionUserBlock } from './prompts';
import { buildNameDictionary, refreshProjection, resolveEntityName } from './resolver';
import { withDeadline, ANSWER_MARGIN_TOKENS } from './deadline';

export interface ExtractionOutcome {
  chatId: number;
  processedFromId: number | null;
  processedToId: number | null;
  processedMessages: number;
  entitiesCreated: number;
  /** Правки уже заведенных сущностей (раздел ОБНОВЛЕНИЯ). */
  entitiesUpdated: number;
  factsAppended: number;
  linksAdded: number;
  eventsAdded: number;
  renamesApplied: number;
  mergeSuggestions: number;
  ambiguous: Array<{ name: string; reason: string }>;
  rejectedLines: string[];
  foreignMessageIds: number[];
  parseOk: boolean;
  parseErrors: string[];
  skippedReason: string | null;
  elapsedMs: number;
  usage: { promptTokens: number | null; completionTokens: number | null; reasoningTokens: number | null };
}

interface MessageRow {
  id: number;
  role: string;
  content: string;
}

const messageText = (row: MessageRow): string => row.content;

function readAfter(chatId: number, afterId: number, limit: number): MessageRow[] {
  return db
    .prepare(
      `SELECT id, role, content FROM messages
       WHERE chat_id = ? AND id > ? AND hidden = 0 ORDER BY id ASC LIMIT ?`
    )
    .all(chatId, afterId, limit) as MessageRow[];
}

function readWindowBefore(chatId: number, beforeId: number, limit: number): MessageRow[] {
  const rows = db
    .prepare(
      `SELECT id, role, content FROM messages
       WHERE chat_id = ? AND id < ? AND hidden = 0 ORDER BY id DESC LIMIT ?`
    )
    .all(chatId, beforeId, limit) as MessageRow[];
  return rows.reverse();
}

/**
 * Область не должна обрываться на середине сцены: режем по границе пары,
 * но не дальше запрошенного числа пар.
 */
function trimToWholePairs(rows: MessageRow[], maxRows: number): MessageRow[] {
  const bounded = rows.slice(0, maxRows);
  if (bounded.length < 2) return bounded;

  const last = bounded[bounded.length - 1];
  if (last.role === 'user' && rows.length > bounded.length) {
    const next = rows[bounded.length];
    if (next.role === 'assistant') bounded.push(next);
  }
  return bounded;
}

const renderMessages = (rows: MessageRow[], maxCharsPerMessage: number): string =>
  rows
    .map((row) => {
      const who = row.role === 'user' ? 'ГГ' : 'персонаж';
      const text = messageText(row).slice(0, maxCharsPerMessage);
      return `[${row.id}] ${who}: ${text}`;
    })
    .join('\n');

/** Число годных строк в разборе - «есть ли что-то извлечённое» (порог ретрая). */
const countParsedItems = (parsed: ParsedExtraction): number =>
  parsed.entities.length +
  parsed.updates.length +
  parsed.identities.length +
  parsed.facts.length +
  parsed.links.length +
  parsed.events.length +
  parsed.heroState.length;

export async function extractNextBatch(
  chatId: number,
  userId: number,
  options: {
    signal?: AbortSignal;
    onToken?: (token: string) => void;
    onReasoning?: (token: string) => void;
    maxCharsPerMessage?: number;
    /**
     * Вызов модели. В бою - LLMService со всеми опциями вспомогательного
     * прохода; в контуре A подставляется заготовленный ответ, чтобы логику
     * области, whitelist и ретрая можно было проверить без эндпоинта
     * (тот же seam, что у composeMemory).
     */
    call?: (messages: Array<{ role: string; content: string }>) => Promise<string>;
  } = {}
): Promise<ExtractionOutcome> {
  const startedAt = Date.now();
  const settings = getMemorySettings(userId);
  const chat = memoryChat.state(chatId);

  const empty: ExtractionOutcome = {
    chatId,
    processedFromId: null,
    processedToId: null,
    processedMessages: 0,
    entitiesCreated: 0,
    entitiesUpdated: 0,
    factsAppended: 0,
    linksAdded: 0,
    eventsAdded: 0,
    renamesApplied: 0,
    mergeSuggestions: 0,
    ambiguous: [],
    rejectedLines: [],
    foreignMessageIds: [],
    parseOk: true,
    parseErrors: [],
    skippedReason: null,
    elapsedMs: 0,
    usage: { promptTokens: null, completionTokens: null, reasoningTokens: null },
  };

  if (!chat) return { ...empty, skippedReason: 'нет чата', elapsedMs: Date.now() - startedAt };

  const afterId = chat.memory_last_message_id ?? 0;
  const wanted = Math.max(2, settings.extract_batch_pairs * 2);
  const fetched = readAfter(chatId, afterId, wanted + 4);

  if (fetched.length === 0) {
    return { ...empty, skippedReason: 'новых сообщений нет', elapsedMs: Date.now() - startedAt };
  }

  const region = trimToWholePairs(fetched, wanted);
  const regionChars = region.reduce((sum, row) => sum + messageText(row).length, 0);

  if (regionChars < settings.extract_min_chars) {
    // Служебная реплика («продолжай», «...») не порождает вызов вообще (§8.1),
    // но сдвигает прогресс: иначе она будет висячать в области вечно.
    const lastId = region[region.length - 1].id;
    memoryChat.setLastMessageId(chatId, lastId);
    return {
      ...empty,
      processedFromId: region[0].id,
      processedToId: lastId,
      processedMessages: region.length,
      skippedReason: `реплики короче порога ${settings.extract_min_chars} символов`,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const context = readWindowBefore(chatId, region[0].id, 10);
  const whitelist = new Set<number>([...context, ...region].map((row) => row.id));

  const userBlock = extractionUserBlock({
    dictionary: buildNameDictionary(chatId),
    context: context.length ? renderMessages(context, 300) : '(нет)',
    region: renderMessages(region, options.maxCharsPerMessage ?? 700),
  });

  const usage = { promptTokens: null as number | null, completionTokens: null as number | null, reasoningTokens: null as number | null };

  /**
   * Вызов модели: в бою - LLMService со своим дедлайном на попытку (сторожит
   * только префилл: первый выданный токен снимает таймер, обрывать генерацию
   * посреди размышления нельзя), в контуре A - подставленный `options.call`.
   */
  const callModel: (messages: Array<{ role: string; content: string }>) => Promise<string> =
    options.call ??
    ((messages) => {
      // Батч экстрактора на reasoning 8192 считается минутами; дедлайн
      // сторожит только префилл, а зависший без ответа эндпоинт падает с
      // внятной причиной, а не вечным висением очереди.
      const deadline = withDeadline(settings.aux_timeout_ms, 'батч извлечения', options.signal);
      return llmService
        .generateFromPrompt('', {
          messages: messages as any,
          temperature: 0.2,
          maxTokens: settings.reasoning_budget_extractor + ANSWER_MARGIN_TOKENS,
          reasoningBudgetTokens: settings.reasoning_budget_extractor,
          reasoning: settings.reasoning,
          signal: deadline.signal,
          onProgress: deadline.progress,
          onToken: options.onToken,
          onReasoning: options.onReasoning,
          onUsage: (raw: any) => {
            usage.promptTokens = raw?.prompt_tokens ?? null;
            usage.completionTokens = raw?.completion_tokens ?? null;
            usage.reasoningTokens = raw?.completion_tokens_details?.reasoning_tokens ?? null;
          },
        })
        .finally(deadline.done);
    });

  const baseMessages = [
    { role: 'system', content: EXTRACTION_SYSTEM },
    { role: 'user', content: userBlock },
  ];

  let answer = await callModel(baseMessages);
  let parsed = parseExtractionOutput(answer);

  // Один повтор при полностью нераспарсенном выводе: модель чаще теряет
  // формат с первого ответа, чем с уточнённого повтора (тот же паттерн, что
  // у ретрая композера). Повтор только когда первый вызов не дал НИ ОДНОЙ
  // годной строки - потеря батча целиком стоит лишних минут; частичный
  // разбор с парой rejected-строк не повторяем: строки уже видны в результате
  // задачи, а повтор рискует тем, что уже разобранное. Курсор при этом
  // двигается в любом случае: залипшая очередь дороже батча из двух реплик,
  // а parseOk:false доезжает до job.done.
  if (!parsed.ok && countParsedItems(parsed) === 0) {
    answer = await callModel([
      ...baseMessages,
      {
        role: 'user',
        content:
          'Предыдущий ответ не разобран: в нём нет ни одного ожидаемого раздела или строки. ' +
          'Ответь ОДНИМ сообщением строго разделами формата: СУЩНОСТИ, ОБНОВЛЕНИЯ, ИДЕНТИЧНОСТЬ, ФАКТЫ, СВЯЗИ, СОБЫТИЯ, СОСТОЯНИЕ ГГ - ' +
          'заголовки с двоеточием, под заголовками строки по образцу. Пустой раздел - только заголовок. ' +
          'Никакого текста до первого заголовка и после последнего.',
      },
    ]);
    const retry = parseExtractionOutput(answer);
    if (countParsedItems(retry) > 0) parsed = retry;
  }
  const outcome: ExtractionOutcome = {
    ...empty,
    processedFromId: region[0].id,
    processedToId: region[region.length - 1].id,
    processedMessages: region.length,
    rejectedLines: parsed.rejectedLines,
    parseOk: parsed.ok,
    parseErrors: parsed.missingSections,
    usage,
  };

  const touched = new Set<number>();
  const hero = ensureHero(chatId, outcome);

  for (const entity of parsed.entities) {
    const result = memoryEntities.upsert({
      chatId,
      kind: entity.kind,
      name: entity.name,
      aliases: entity.aliases,
      brief: entity.descriptor,
      firstSeenMessageId: outcome.processedFromId,
      lastSeenMessageId: outcome.processedToId,
    });
    if (result.created) outcome.entitiesCreated += 1;
    touched.add(result.entity.id);
  }

  // Правка уже заведенной сущности (ОБНОВЛЕНИЯ). Имя обязательно должно резолвится:
  // обновлять «похожее» имя молча нельзя, поэтому нерезолв уходит в ambiguous, а не
  // в создание новой записи (иначе раздел стал бы вторым источником дублей).
  for (const update of parsed.updates) {
    const resolution = resolveEntityName(chatId, update.name);
    if (resolution.status !== 'resolved') {
      outcome.ambiguous.push({
        name: update.name,
        reason:
          resolution.status === 'ambiguous'
            ? `ОБНОВЛЕНИЯ: кандидатов - ${resolution.candidates.map((candidate) => candidate.name).join(', ')}`
            : 'ОБНОВЛЕНИЯ: имени нет в словаре (правку нельзя применить к незаведённой сущности)',
      });
      continue;
    }

    const entity = resolution.entity;
    const ids = keepWhitelisted(update.messageIds, whitelist, outcome);
    const descriptor = update.descriptor;
    if (!descriptor && !update.aliases.length) continue;

    const result = memoryEntities.upsert({
      chatId,
      kind: entity.kind,
      name: entity.name,
      aliases: update.aliases,
      brief: descriptor,
      firstSeenMessageId: outcome.processedFromId ?? undefined,
      lastSeenMessageId: outcome.processedToId ?? undefined,
    });

    if (result.created) outcome.entitiesCreated += 1;
    else outcome.entitiesUpdated += 1;

    if (descriptor) {
      const anchorIds = ids.length ? ids : [outcome.processedToId!];
      memoryFacts.append({
        chatId,
        entityId: result.entity.id,
        kind: 'описание',
        text: descriptor,
        messageIds: anchorIds,
        asOfMessageId: ids.length ? Math.max(...ids) : outcome.processedToId,
      });
      outcome.factsAppended += 1;
    }

    touched.add(result.entity.id);
  }

  // Идентичность (§8.2.4): «незнакомка => Алиса». Авто-переименование только
  // при явном якоре - модель указала сообщение прямо из отрезка. Слияние двух
  // уже существующих объектов и переименование без якоря уходят в предложение:
  // ложное слияние молча склеивает две биографии (§8.2.2).
  for (const identity of parsed.identities) {
    const oldRes = resolveEntityName(chatId, identity.oldName);
    const oldEntity = oldRes.status === 'resolved' ? oldRes.entity : null;
    if (!oldEntity) {
      outcome.ambiguous.push({ name: identity.oldName, reason: 'ИДЕНТИЧНОСТЬ: старое имя не найдено в словаре' });
      continue;
    }

    const newRes = resolveEntityName(chatId, identity.newName, oldEntity.kind);
    const target = newRes.status === 'resolved' && newRes.entity.id !== oldEntity.id ? newRes.entity : null;
    const anchor = identity.messageIds.some((id) => whitelist.has(id));

    if (target) {
      memorySuggestions.add({
        chatId,
        kind: 'merge',
        entityId: oldEntity.id,
        targetEntityId: target.id,
        reason: `экстрактор связывает «${identity.oldName}» с «${identity.newName}»`,
        messageIds: identity.messageIds,
      });
      outcome.mergeSuggestions += 1;
      continue;
    }

    if (anchor) {
      const renamed = memoryEntities.rename(oldEntity.id, identity.newName);
      if (renamed.ok && renamed.entity) {
        memoryFacts.append({
          chatId,
          entityId: renamed.entity.id,
          kind: 'имя',
          text: `теперь известна как ${identity.newName}`,
          messageIds: identity.messageIds.length ? identity.messageIds : [outcome.processedToId!],
          asOfMessageId: identity.messageIds.length ? Math.max(...identity.messageIds) : outcome.processedToId,
        });
        touched.add(renamed.entity.id);
        outcome.renamesApplied += 1;
      } else {
        const clash = memoryEntities.byKey(chatId, oldEntity.kind, identity.newName);
        if (clash && clash.id !== oldEntity.id) {
          memorySuggestions.add({
            chatId,
            kind: 'merge',
            entityId: oldEntity.id,
            targetEntityId: clash.id,
            reason: 'новое имя уже занято другой сущностью',
            messageIds: identity.messageIds,
          });
          outcome.mergeSuggestions += 1;
        }
      }
    } else {
      memorySuggestions.add({
        chatId,
        kind: 'rename',
        entityId: oldEntity.id,
        suggestedName: identity.newName,
        reason: 'переименование без явного якоря в отрезке',
        messageIds: identity.messageIds,
      });
      outcome.mergeSuggestions += 1;
    }
  }

  for (const fact of parsed.facts) {
    const resolved = resolve(chatId, fact.entityName, fact.entityKind, outcome);
    if (!resolved) continue;
    const ids = keepWhitelisted(fact.messageIds, whitelist, outcome);
    memoryFacts.append({
      chatId,
      entityId: resolved.id,
      kind: fact.slot || 'state',
      text: fact.text,
      messageIds: ids.length ? ids : [outcome.processedToId!],
      asOfMessageId: ids.length ? Math.max(...ids) : outcome.processedToId,
    });
    outcome.factsAppended += 1;
    touched.add(resolved.id);
  }

  for (const link of parsed.links) {
    const from = resolve(chatId, link.from, undefined, outcome);
    const to = resolve(chatId, link.to, undefined, outcome);
    if (!from || !to || from.id === to.id) continue;
    const ids = keepWhitelisted(link.messageIds, whitelist, outcome);
    const asOf = ids.length ? Math.max(...ids) : outcome.processedToId!;
    memoryLinks.add({ chatId, fromEntityId: from.id, toEntityId: to.id, kind: link.kind || 'knows', asOfMessageId: asOf });
    outcome.linksAdded += 1;
    touched.add(from.id).add(to.id);
  }

  for (const event of parsed.events) {
    const ids = keepWhitelisted(event.messageIds, whitelist, outcome);
    const asOf = ids.length ? Math.max(...ids) : outcome.processedToId!;
    // Участники события (§8.3): имена из «СОБЫТИЕ: ... участники: A, B» цепляем
    // к уже заведённым сущностям. То, что не резолвится, resolve помечает в
    // ambiguous - событие при этом сохраняется, просто без части участников.
    const participants: number[] = [];
    for (const participantName of event.participants) {
      const resolved = resolve(chatId, participantName, undefined, outcome);
      if (resolved && !participants.includes(resolved.id)) participants.push(resolved.id);
    }

    memoryEvents.add({
      chatId,
      title: event.title,
      whenLabel: event.whenLabel || undefined,
      leadUp: event.leadUp || undefined,
      outcome: event.outcome || undefined,
      participantIds: participants,
      asOfMessageId: asOf,
      messageIds: ids.length ? ids : [asOf],
    });
    outcome.eventsAdded += 1;
    for (const participant of participants) touched.add(participant);
  }

  for (const heroState of parsed.heroState) {
    memoryFacts.append({
      chatId,
      entityId: hero.id,
      kind: heroState.slot || 'goal',
      text: heroState.text,
      messageIds: [outcome.processedToId!],
      asOfMessageId: outcome.processedToId,
    });
    outcome.factsAppended += 1;
    touched.add(hero.id);
  }

  refreshProjection(chatId, [...touched]);

  memoryChat.setLastMessageId(chatId, outcome.processedToId!);

  outcome.elapsedMs = Date.now() - startedAt;
  return outcome;
}

function ensureHero(chatId: number, outcome: ExtractionOutcome): MemoryEntity {
  const existing = memoryEntities.list(chatId, { kind: 'hero', limit: 5 })[0];
  if (existing) return existing;
  const created = memoryEntities.upsert({
    chatId,
    kind: 'hero',
    name: 'ГГ',
    brief: 'главный герой',
    source: 'card',
    firstSeenMessageId: outcome.processedFromId ?? undefined,
    lastSeenMessageId: outcome.processedToId ?? undefined,
  });
  outcome.entitiesCreated += created.created ? 1 : 0;
  return created.entity;
}

function keepWhitelisted(ids: number[], whitelist: Set<number>, outcome: ExtractionOutcome): number[] {
  const kept: number[] = [];
  for (const id of ids) {
    if (whitelist.has(id)) kept.push(id);
    else if (!outcome.foreignMessageIds.includes(id)) outcome.foreignMessageIds.push(id);
  }
  return kept;
}

function resolve(
  chatId: number,
  name: string,
  kind: string | undefined,
  outcome: ExtractionOutcome
): MemoryEntity | null {
  const resolution = resolveEntityName(chatId, name, kind as any);

  if (resolution.status === 'resolved') return resolution.entity;

  if (resolution.status === 'ambiguous') {
    outcome.ambiguous.push({
      name,
      reason: `кандидатов: ${resolution.candidates.map((candidate) => candidate.name).join(', ')}`,
    });
    return null;
  }

  // Имени нет в словаре и в переписке: создавать сущность по одному упоминанию
  // в факте нельзя - это и есть источник дублей (§8.2).
  outcome.ambiguous.push({ name, reason: 'нет в словаре и не заведена через раздел СУЩНОСТИ' });
  return null;
}

export interface BackfillProgress {
  batches: number;
  processedMessages: number;
  factsAppended: number;
  ambiguous: number;
  caughtUp: boolean;
  stoppedReason: string;
  elapsedMs: number;
}

/**
 * Догонка ленты (§19.5): проходим хронологически от самого раннего неизвлечённого
 * сообщения (курсор `memory_last_message_id`) до конца, батчами. Между батчами -
 * проверочная точка: очередь снимает задачу с выполнения, если пользователь начал
 * отвечать (§12), и ограничивает проход по времени/числу батчей; упавший процесс
 * продолжается с курсора, а не с начала.
 *
 * Почему хронологически, а не «сначала свежий хвост»: единственный курсор
 * `memory_last_message_id` описывает СПЛОШНОЙ низ (всё ≤ курсора извлечено).
 * Прыжок курсора в конец, чтобы сначала взять последние N сообщений, помечает
 * старшую историю извлечённой, хотя она не извлечена, - и она уже никогда не
 * попадает в память. Прогноз «свежее сначала» даёт окно хода (его читают из
 * messages напрямую), а память добирается старшим первым и корректно.
 */
export async function backfillChat(
  chatId: number,
  userId: number,
  options: {
    recentFirst?: number;
    maxBatches?: number;
    budgetMs?: number;
    shouldStop?: () => boolean;
    onProgress?: (progress: BackfillProgress) => void;
    onToken?: (token: string) => void;
    onReasoning?: (token: string) => void;
    signal?: AbortSignal;
  } = {}
): Promise<BackfillProgress> {
  const startedAt = Date.now();
  const settings = getMemorySettings(userId);
  const budgetMs = options.budgetMs ?? 30 * 60_000;
  const maxBatches = options.maxBatches ?? 1000;

  const progress: BackfillProgress = {
    batches: 0,
    processedMessages: 0,
    factsAppended: 0,
    ambiguous: 0,
    caughtUp: false,
    stoppedReason: '',
    elapsedMs: 0,
  };

  // Курсор `memory_last_message_id` - единственный источник «докуда извлечено»;
  // бэкфилл не переставляет его и не перескакивает через сообщения (см. шапку
  // функции): только движение вперёд от текущего низа до конца.

  while (progress.batches < maxBatches) {
    if (options.shouldStop?.()) {
      progress.stoppedReason = 'preempted';
      break;
    }
    if (Date.now() - startedAt > budgetMs) {
      progress.stoppedReason = 'budget';
      break;
    }

    const outcome = await extractNextBatch(chatId, userId, {
      signal: options.signal,
      onToken: options.onToken,
      onReasoning: options.onReasoning,
    });
    if (outcome.skippedReason === 'новых сообщений нет') {
      progress.caughtUp = true;
      progress.stoppedReason = 'caught up';
      break;
    }

    progress.batches += 1;
    progress.processedMessages += outcome.processedMessages;
    progress.factsAppended += outcome.factsAppended;
    progress.ambiguous += outcome.ambiguous.length;
    progress.elapsedMs = Date.now() - startedAt;
    options.onProgress?.(progress);

    if (outcome.processedMessages === 0) {
      progress.stoppedReason = 'нет продвижения';
      break;
    }
  }

  if (!progress.stoppedReason) progress.stoppedReason = `упёрлись в maxBatches=${maxBatches}`;
  progress.elapsedMs = Date.now() - startedAt;
  void settings;
  return progress;
}
