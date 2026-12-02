/**
 * Итеративный цикл агента (§9.5) и ярусный индекс (§9.1).
 *
 * Два инварианта, за которыми здесь следит код:
 *
 * 1. транскрипт только дополняется (§9.5.1) - между итерациями ничего не
 *    переформулируется, в начало не добавляется, накопленное не сжимается;
 * 2. модель не получает возможность прочитать что-то, чего ей не предъявляли:
 *    `read_messages` фильтруется whitelist'ом итерации (§9.3, §9.6), а имена -
 *    словарём чата.
 *
 * Выбор модели (LLM) вводится параметром `call`, чтобы цикл можно было
 * прогонять в контуре A на заготовленных ответах: сходимость цикла и детерминизм
 * сборки проверяются без эндпоинта.
 */

import { llmService } from '../services/llm.service';
import { AgentPlan, normalizeName, parseAgentPlanOutput, sanitizeAgentPlan } from './contracts';
import { ChatMessageRow, readByIds, readWindowChronological, renderMessage } from './messages';
import { MemoryEntity, memoryEntities, memoryEvents, memoryFacts, memoryLinks } from './repository';
import { getMemorySettings, MemorySettings } from './settings';
import { AGENT_SYSTEM } from './prompts';
import { AppendOnlyTranscript, TranscriptSnapshot } from './transcript';
import { stemCompatible } from './resolver';
import { withDeadline, ANSWER_MARGIN_TOKENS } from './deadline';

export interface FactRef {
  id: number;
  kind: string;
  text: string;
  refs: number[];
}

export interface LinkRef {
  kind: string;
  direction: 'из' | 'в';
  other: string;
}

export interface EntityCard {
  id: number;
  kind: string;
  name: string;
  brief: string | null;
  projection: Record<string, string>;
  facts: FactRef[];
  links: LinkRef[];
}

export interface MaterialBundle {
  index: string;
  counters: string;
  activated: EntityCard[];
  readMessages: ChatMessageRow[];
  timeline: Array<{ name: string; when_label: string | null; lead_up: string | null; outcome: string | null; refs: number[] }>;
  heroState: Array<{ kind: string; text: string }>;
  brief: string;
  excerpts: string[];
}

export interface ComposerMeta {
  iterations: number;
  fallbackReason: string | null;
  requestsRepeated: boolean;
  rejectedNames: string[];
  rejectedMessageIds: number[];
  snapshots: TranscriptSnapshot[];
  tokensReadEstimate: number;
  charsRead: number;
  elapsedMs: number;
  usageTotals: { promptTokens: number; completionTokens: number; reasoningTokens: number };
}

export interface ComposerResult {
  window: ChatMessageRow[];
  material: MaterialBundle;
  meta: ComposerMeta;
}

export type AuxCall = (messages: Array<{ role: string; content: string }>) => Promise<string>;

/**
 * Детерминированное ядро подбора памяти: окно + активированные карточки до
 * итераций агента. Вынесено из composeMemory, чтобы «предпросмотр системного
 * промпта» показывал ровно то же состояние, с которого стартует реальный цикл,
 * - и чтобы оба пути не разъезжались.
 */
export function buildInitialMaterial(
  chatId: number,
  settings: MemorySettings,
  seedUserMessage = ''
): { window: ChatMessageRow[]; material: MaterialBundle; allEntities: MemoryEntity[] } {
  const window = readWindowChronological(chatId, Math.max(2, settings.window_pairs * 2));
  const windowText = [...window.map((row) => row.content), seedUserMessage].join('\n');

  const allEntities = memoryEntities.list(chatId, { status: 'active', limit: 2000 });
  // Имена концов связей берём из уже загруженного списка, а не по одному
  // SELECT на ссылку (иначе ~60 карточек × 12 связей = сотни запросов на ход).
  // Резервный поId - для концов, ушедших в merged вне активного списка.
  const nameById = new Map<number, string>(allEntities.map((entity) => [entity.id, entity.name]));
  const nameOf = (id: number): string => nameById.get(id) ?? memoryEntities.byId(id)?.name ?? '?';
  const mentioned = mentionsEntities(windowText, allEntities);
  const hero = allEntities.find((entity) => entity.kind === 'hero');
  const openThreads = allEntities.filter((entity) => entity.open_threads > 0);

  const indexPool = deterministicOrder(
    [...new Set([hero, ...mentioned, ...openThreads].filter(Boolean) as MemoryEntity[])]
  ).slice(0, settings.index_active_limit);

  const counters = renderCounters(memoryEntities.counts(chatId));
  const index = renderIndex(indexPool);

  const asOfMessageId = window.length ? window[window.length - 1].id : null;
  const activatedCards: EntityCard[] = indexPool.map((entity) => cardFor(entity, asOfMessageId, nameOf));

  const material: MaterialBundle = {
    index,
    counters,
    activated: activatedCards,
    readMessages: [],
    timeline: [],
    heroState: hero ? Object.entries(hero.state_projection ?? {}).map(([kind, text]) => ({ kind, text })) : [],
    brief: '',
    excerpts: [],
  };

  return { window, material, allEntities };
}

const tokenize = (text: string): string[] =>
  normalizeName(text)
    .split(/[^a-zа-я0-9]+/i)
    .filter(Boolean);

/**
 * Упоминание - целое слово или цепочка слов, а не подстрока: «лес» не должен
 * активировать сущность «лес» потому, что в тексте встретилось «челесь».
 */
export function mentionsEntities<T extends { name_norm: string; aliases: string[] }>(text: string, entities: T[]): T[] {
  const tokens = tokenize(text);
  const tokenSet = new Set(tokens);

  return entities.filter((entity) => {
    const candidates = [entity.name_norm, ...entity.aliases.map((alias) => normalizeName(alias))];
    return candidates.some((candidate) => {
      const needle = candidate.split(/\s+/).filter(Boolean);
      if (!needle.length) return false;

      // Однословное имя - только точное совпадение токена: иначе «лес»
      // активируется на «лесу», «лесом» и на любом однокоренном шуме.
      if (needle.length === 1) return tokenSet.has(needle[0]);

      // Многословное имя - совпадение по основе каждого слова. «В лесу шептов»
      // обязано активировать «лес Шептов»: ложная активация стоит одну строку в
      // индексе, пропущенное упоминание - потерянный контекст ответа.
      for (let start = 0; start + needle.length <= tokens.length; start += 1) {
        if (needle.every((part, offset) => stemCompatible(part, tokens[start + offset]))) return true;
      }
      return false;
    });
  });
}

const deterministicOrder = (entities: MemoryEntity[]): MemoryEntity[] =>
  [...entities].sort(
    (a, b) =>
      b.salience - a.salience ||
      (b.last_seen_message_id ?? 0) - (a.last_seen_message_id ?? 0) ||
      a.name.localeCompare(b.name, 'ru')
  );

export function renderIndex(entities: MemoryEntity[]): string {
  if (!entities.length) return '(индекс пуст - память ещё не наполнена)';
  return deterministicOrder(entities)
    .map((entity) => `${entity.name} · ${entity.brief || 'без описания'}`)
    .join('\n');
}

export function renderCounters(all: Array<{ kind: string; status: string; count: number }>): string {
  const byKind = new Map<string, { total: number; active: number }>();
  for (const row of all) {
    const entry = byKind.get(row.kind) ?? { total: 0, active: 0 };
    entry.total += row.count;
    if (row.status === 'active') entry.active += row.count;
    byKind.set(row.kind, entry);
  }
  if (!byKind.size) return '(сущностей нет)';
  return [...byKind.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([kind, entry]) => `${kind}: всего ${entry.total}, активных ${entry.active}`)
    .join('; ');
}

function cardFor(
  entity: MemoryEntity,
  asOfMessageId: number | null,
  nameOf: (id: number) => string,
  factsLimit = 6
): EntityCard {
  const facts = memoryFacts
    .forEntity(entity.id, { limit: 200 })
    .filter((fact) => fact.as_of_message_id === null || asOfMessageId === null || fact.as_of_message_id <= asOfMessageId)
    .slice(0, factsLimit)
    .map((fact) => ({ id: fact.id, kind: fact.kind, text: fact.text, refs: fact.source_message_ids }));

  const links = memoryLinks.forEntity(entity.id, 12).map((link) => ({
    kind: link.kind,
    direction: (link.direction === 'out' ? 'из' : 'в') as 'из' | 'в',
    other: nameOf(link.direction === 'out' ? link.to_entity_id : link.from_entity_id),
  }));

  return {
    id: entity.id,
    kind: entity.kind,
    name: entity.name,
    brief: entity.brief,
    projection: entity.state_projection ?? {},
    facts,
    links,
  };
}

function renderCards(cards: EntityCard[]): string {
  if (!cards.length) return '(нет)';
  return cards
    .map((card) => {
      const lines = [`### ${card.name} (${card.kind})`];
      if (card.brief) lines.push(card.brief);
      const projection = Object.entries(card.projection);
      if (projection.length) lines.push(`состояние: ${projection.map(([slot, text]) => `${slot}=${text}`).join('; ')}`);
      if (card.facts.length) {
        lines.push('факты:');
        for (const fact of card.facts) {
          const refs = fact.refs.length ? ` [${fact.refs.join(',')}]` : '';
          lines.push(`- ${fact.kind}: ${fact.text}${refs}`);
        }
      }
      if (card.links.length) {
        lines.push(`связи: ${card.links.map((link) => `${link.direction} ${link.kind} → ${link.other}`).join('; ')}`);
      }
      return lines.join('\n');
    })
    .join('\n\n');
}

export async function composeMemory(
  chatId: number,
  userId: number,
  userMessage: string,
  options: {
    call?: AuxCall;
    signal?: AbortSignal;
    onPhase?: (phase: string, detail?: string) => void;
    onToken?: (token: string) => void;
    /** Токены размышления: лента показывает «думает», а не только печать итога. */
    onReasoning?: (token: string) => void;
    settings?: MemorySettings;
  } = {}
): Promise<ComposerResult> {
  const startedAt = Date.now();
  const settings = options.settings ?? getMemorySettings(userId);

  const { window, material, allEntities } = buildInitialMaterial(chatId, settings, userMessage);
  const activatedCards = material.activated;
  const hero = allEntities.find((entity) => entity.kind === 'hero');

  // Нужны карточкам, которые активируются уже в ходе итераций агента.
  const asOfMessageId = window.length ? window[window.length - 1].id : null;
  const nameById = new Map<number, string>(allEntities.map((entity) => [entity.id, entity.name]));
  const nameOf = (id: number): string => nameById.get(id) ?? memoryEntities.byId(id)?.name ?? '?';

  const deliveredMessageIds = new Set<number>(window.map((row) => row.id));
  const allowedIds = new Set<number>(deliveredMessageIds);
  for (const card of activatedCards) {
    for (const fact of card.facts) {
      for (const ref of fact.refs.slice(0, 3)) allowedIds.add(ref);
    }
  }

  const knownNames = new Map<string, string>();
  for (const entity of allEntities) {
    if (!knownNames.has(entity.name_norm)) knownNames.set(entity.name_norm, entity.name);
    for (const alias of entity.aliases) {
      const key = normalizeName(alias);
      if (key && !knownNames.has(key)) knownNames.set(key, entity.name);
    }
  }

  const transcript = new AppendOnlyTranscript(AGENT_SYSTEM);
  transcript.append(
    'user',
    [
      'ИНДЕКС СУЩНОСТЕЙ (имя · дескриптор):',
      material.index,
      '',
      `СЧЁТЧИКИ: ${material.counters}`,
      '',
      'ОКНО:',
      window.length ? window.map((row) => renderMessage(row, 500)).join('\n') : '(переписки пока нет)',
      '',
      'КАРТОЧКИ АКТИВИРОВАННЫХ СУЩНОСТЕЙ:',
      renderCards(activatedCards),
      '',
      `РАЗРЕШЁННЫЕ НОМЕРА СООБЩЕНИЙ: ${[...allowedIds].sort((a, b) => a - b).join(', ') || '(нет)'}`,
      '',
      `НОВОЕ СООБЩЕНИЕ: ${userMessage}`,
    ].join('\n')
  );

  const meta: ComposerMeta = {
    iterations: 0,
    fallbackReason: null,
    requestsRepeated: false,
    rejectedNames: [],
    rejectedMessageIds: [],
    snapshots: [],
    tokensReadEstimate: 0,
    charsRead: 0,
    elapsedMs: 0,
    usageTotals: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0 },
  };

  const call: AuxCall =
    options.call ??
    ((messages) => {
      // Дедлайн одного хода агента раньше не применялся вовсе: настройка
      // `composer_timeout_ms` существовала в UI, но в код не приходила, и
      // застрявший ход держал весь цикл (и слот очереди) до транспортного
      // потолка. Теперь у каждой итерации свой потолок с внятной причиной.
      const deadline = withDeadline(settings.composer_timeout_ms, `ход агента (итерация ${meta.iterations + 1})`, options.signal);
      return llmService
        .generateFromPrompt('', {
          messages: messages as any,
          temperature: 0,
          maxTokens: settings.composer_max_tokens + ANSWER_MARGIN_TOKENS,
          reasoningBudgetTokens: settings.reasoning_budget_composer,
          reasoning: settings.reasoning,
          signal: deadline.signal,
          // Дедлайн сторожит только префилл: первый же выданный токен (любой -
          // thinking или content) снимает таймер. Обрывать мышление посреди
          // генерации нельзя (решение человека 2026-12-02).
          onProgress: deadline.progress,
          onToken: options.onToken,
          onReasoning: options.onReasoning,
          onUsage: (raw: any) => {
            meta.usageTotals.promptTokens += raw?.prompt_tokens ?? 0;
            meta.usageTotals.completionTokens += raw?.completion_tokens ?? 0;
            meta.usageTotals.reasoningTokens += raw?.completion_tokens_details?.reasoning_tokens ?? 0;
          },
        })
        .finally(deadline.done);
    });

  let retries = 0;

  while (meta.iterations < settings.loop_max_iterations) {
    if (Date.now() - startedAt > settings.loop_budget_ms) {
      meta.fallbackReason = 'budget';
      break;
    }
    if (meta.tokensReadEstimate > settings.loop_max_tokens_read) {
      meta.fallbackReason = 'tokens';
      break;
    }

    options.onPhase?.('composer', `итерация ${meta.iterations + 1}`);
    meta.snapshots.push(transcript.snapshot());

    const answer = await call(transcript.messages());
    const parsed = parseAgentPlanOutput(answer);

    if (!parsed.plan) {
      retries += 1;
      if (retries > 1) {
        meta.fallbackReason = 'parse';
        break;
      }
      transcript.append(
        'user',
        `Ответ не распарсен (${parsed.error}). Ответь ОДНИМ JSON-объектом, без текста до и после него. ` +
          'Форма запроса: {"entities":["Имя"],"read_messages":[123],"want":{"timeline":[],"links":false,"scene_state":false},"notes":"зачем"}. ' +
          'Форма готовности: {"enough":true,"brief":"одним предложением"}. Других полей не добавляй.'
      );
      continue;
    }

    const sanitized = sanitizeAgentPlan(parsed.plan, allowedIds, knownNames, {
      maxMessages: settings.read_messages_max,
      maxEntities: 8,
      maxTimeline: 2,
    });
    const plan: AgentPlan = sanitized.plan;
    meta.rejectedNames.push(...sanitized.rejected.names);
    meta.rejectedMessageIds.push(...sanitized.rejected.messageIds);
    meta.iterations += 1;
    retries = 0;

    transcript.append('assistant', JSON.stringify(plan.enough ? { enough: true, brief: plan.enoughBrief } : plan));

    if (plan.enough) {
      material.brief = plan.enoughBrief || material.brief;
      break;
    }

    const requestedIds = plan.readMessages.filter((id) => !deliveredMessageIds.has(id));
    const nothingNew =
      requestedIds.length === 0 &&
      plan.entities.length === 0 &&
      plan.want.timeline.length === 0 &&
      !plan.want.links &&
      !plan.want.sceneState;

    if (nothingNew) {
      meta.requestsRepeated = true;
      break;
    }

    const results: string[] = [];

    if (requestedIds.length) {
      const rows = readByIds(requestedIds);
      for (const row of rows) {
        material.readMessages.push(row);
        deliveredMessageIds.add(row.id);
        meta.charsRead += row.content.length;
      }
      meta.tokensReadEstimate = Math.ceil(meta.charsRead / 3);
      results.push('ПРОЧИТАННЫЕ СООБЩЕНИЯ:');
      results.push(rows.length ? rows.map((row) => renderMessage(row, 900)).join('\n') : '(таких сообщений нет)');
    }

    const newlyActivated = plan.entities
      .map((name) => allEntities.find((entity) => knownNames.get(entity.name_norm) === name))
      .filter(Boolean)
      .filter((entity) => !material.activated.some((card) => card.id === entity!.id)) as MemoryEntity[];

    if (newlyActivated.length) {
      const cards = newlyActivated.map((entity) => cardFor(entity, asOfMessageId, nameOf));
      material.activated.push(...cards);
      for (const card of cards) {
        for (const fact of card.facts) {
          for (const ref of fact.refs.slice(0, 3)) allowedIds.add(ref);
        }
      }
      results.push('КАРТОЧКИ СУЩНОСТЕЙ:');
      results.push(renderCards(cards));
    }

    if (plan.want.timeline.length) {
      const events = plan.want.timeline.flatMap((name) =>
        memoryEvents
          .timeline(chatId, 200)
          .filter((event) => event.name === name)
          .slice(0, 3)
          .map((event) => ({
            name: event.name,
            when_label: event.when_label,
            lead_up: event.lead_up,
            outcome: event.outcome,
            refs: memoryFacts
              .forEntity(event.id, { limit: 5 })
              .flatMap((fact) => fact.source_message_ids)
              .slice(0, 3),
          }))
      );
      material.timeline.push(...events);
      results.push('ХРОНОЛОГИЯ:');
      results.push(
        events.length
          ? events
              .map((event) => `- ${event.name}${event.when_label ? ` (${event.when_label})` : ''}: ${event.lead_up ?? ''} → ${event.outcome ?? ''}`)
              .join('\n')
          : '(событий с таким именем нет)'
      );
    }

    if (plan.want.sceneState && hero) {
      material.heroState = Object.entries(hero.state_projection ?? {}).map(([kind, text]) => ({ kind, text }));
      results.push(`СОСТОЯНИЕ ГГ: ${material.heroState.map((entry) => `${entry.kind}=${entry.text}`).join('; ') || '(пусто)'}`);
    }

    if (results.length === 0) {
      results.push('НИЧЕГО НОВОГО НЕ НАЙДЕНО. Если данных достаточно - {"enough": true}.');
    }

    transcript.append('user', results.join('\n'));

    if (meta.tokensReadEstimate > settings.loop_max_tokens_read) {
      meta.fallbackReason = 'tokens';
      break;
    }
  }

  if (meta.iterations === 0 && !meta.fallbackReason) meta.fallbackReason = 'no-iterations';
  if (!meta.fallbackReason && meta.iterations >= settings.loop_max_iterations) meta.fallbackReason = 'iterations';

  meta.elapsedMs = Date.now() - startedAt;
  return { window, material, meta };
}
