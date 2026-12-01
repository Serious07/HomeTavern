/**
 * Сборка контекста ответа (§4) - чистая функция без БД и без LLM.
 *
 * Именно здесь проверяется главное обещание режима: вход в генерацию меряется
 * тысячами токенов вместо всей истории, и при одном и том же состоянии сборка
 * байт-идентична (golden-тест). Несовпадение байт в байт означает, что где-то
 * в статичную часть просочился нестабильный элемент, - и весь KV-префикс
 * обнуляется на каждом ходу, а это не «чуть дороже», а квадрат стоимости.
 *
 * Порядок частей фиксирован §4: сид → `[ПАМЯТЬ]` → окно. Блок памяти живёт
 * **внутри** system-сообщения (§4.5): отдельные system-вставки в середину
 * истории ломают чередование ролей.
 */

import { LLM_FORMATTING_INSTRUCTION } from '../services/llm.service';
import { MaterialBundle } from './composer';
import { ChatMessageRow, promptText } from './messages';
import { MEMORY_BLOCK_NOTE, MEMORY_BLOCK_OPEN, STATIC_DYNAMIC_BOUNDARY } from './prompts';
import { MemorySettings } from './settings';

export interface AssemblyInput {
  seedText: string;
  material: MaterialBundle;
  window: ChatMessageRow[];
  userMessage: string;
  /** Лимит контекста в токенах: тот же источник, что у статистики контекста. */
  contextLimit: number;
  settings: MemorySettings;
  reserveTokens?: number;
  /**
   * Добавлять ли в статичную часть инструкцию форматирования тегами
   * (<speech>/<narration>/<monologue>). Должно совпадать с пользовательской
   * настройкой `dialog_tagging_enabled`: иначе выключенный переключатель в UI
   * продолжает порождать теги (режим «Память» собирает промпт сам и раньше
   * добавлял инструкцию безусловно). По умолчанию true - golden-тест собирается
   * при включённых тегах.
   */
  includeFormattingInstruction?: boolean;
}

export interface AssembledPrompt {
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  memoryBlock: string;
  tokensSeed: number;
  tokensMemory: number;
  tokensWindow: number;
  memoryBudget: number;
  /** Что отброшено урезкой, в порядке приоритета (§9.4). */
  trimmed: string[];
}

/**
 * Оценка токенов. Точного токенизатора на этом эндпоинте нет (`/tokenize`
 * отвечает 404 - см. журнал этапа 0), а реальное отношение по `usage` вышло
 * 2.7-3.3 символа на токен. Берём 3: оценка расходится с правдой в разы
 * меньше, чем chars/1.17 в `estimateTokenCount`, и ошибается в запас, а не в
 * обрезку.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 3));
}

const sectionHeader = (title: string): string => `[${title}]`;

function renderCardsSection(cards: MaterialBundle['activated']): string[] {
  if (!cards.length) return [];
  return [
    sectionHeader('СУЩНОСТИ: текущее состояние'),
    ...cards.map((card) => {
      const lines = [`- ${card.name} (${card.kind})${card.brief ? ` - ${card.brief}` : ''}`];
      const projection = Object.entries(card.projection);
      if (projection.length) {
        lines.push(`  состояние: ${projection.map(([slot, text]) => `${slot}: ${text}`).join('; ')}`);
      }
      for (const fact of card.facts.slice(0, 6)) {
        const refs = fact.refs.length ? ` (сообщения ${fact.refs.join(', ')})` : '';
        lines.push(`  - ${fact.kind}: ${fact.text}${refs}`);
      }
      return lines.join('\n');
    }),
  ];
}

function renderLinksSection(cards: MaterialBundle['activated']): string[] {
  const lines = cards
    .filter((card) => card.links.length)
    .map((card) => `- ${card.name}: ${card.links.map((link) => `${link.direction} ${link.kind} → ${link.other}`).join('; ')}`);
  return lines.length ? [sectionHeader('СВЯЗИ'), ...lines] : [];
}

function renderTimelineSection(timeline: MaterialBundle['timeline'], asOfMessageId: number | null): string[] {
  if (!timeline.length) return [];
  const marker = asOfMessageId ? ` события до сообщения ${asOfMessageId}` : '';
  return [
    sectionHeader(`ХРОНОЛОГИЯ:${marker}`.replace('::', ':')),
    ...timeline.map(
      (event) =>
        `- ${event.name}${event.when_label ? `, ${event.when_label}` : ''}` +
        `${event.lead_up ? `: ${event.lead_up}` : ''}${event.outcome ? ` → ${event.outcome}` : ''}` +
        `${event.refs.length ? ` (сообщения ${event.refs.join(', ')})` : ''}`
    ),
  ];
}

function renderExcerptsSection(excerpts: string[]): string[] {
  return excerpts.length ? [sectionHeader('ЦИТАТЫ ИЗ ПАМЯТИ'), ...excerpts.map((excerpt) => `- ${excerpt}`)] : [];
}

function renderReadMessagesSection(messages: ChatMessageRow[]): string[] {
  if (!messages.length) return [];
  const ids = messages.map((message) => message.id);
  const range = ids.length === 1 ? `${ids[0]}` : `${Math.min(...ids)}-${Math.max(...ids)}`;
  return [
    sectionHeader(`СООБЩЕНИЯ ${range} ИЗ ПАМЯТИ — НЕ ТЕКУЩИЙ ДИАЛОГ`),
    ...messages.map((message) => {
      const who = message.role === 'user' ? 'ГГ' : 'персонаж';
      return `[${message.id}] ${who}: ${promptText(message)}`;
    }),
  ];
}

function renderHeroStateSection(heroState: MaterialBundle['heroState']): string[] {
  if (!heroState.length) return [];
  return [sectionHeader('СОСТОЯНИЕ ГГ'), ...heroState.map((entry) => `- ${entry.kind}: ${entry.text}`)];
}

/**
 * Блок `[ПАМЯТЬ]` с урезкой по приоритету (§9.4): сначала отбрасываются целые
 * сообщения, затем связи, затем хронология, затем карточки (старые раньше
 * новых). Окно при этом не режется вообще - оно ниже по приоритету жертв.
 */
export function renderMemoryBlock(
  material: MaterialBundle,
  budgetTokens: number,
  options: { asOfMessageId?: number | null } = {}
): { text: string; tokens: number; trimmed: string[] } {
  const trimmed: string[] = [];

  const head: string[] = [MEMORY_BLOCK_OPEN, MEMORY_BLOCK_NOTE];
  if (material.brief) {
    head.push(sectionHeader('БРИФ ХОДА'), material.brief);
  }

  const sections: Array<{ name: string; lines: string[] }> = [
    {
      name: 'heroState',
      lines: renderHeroStateSection(material.heroState),
    },
    {
      name: 'timeline',
      lines: renderTimelineSection(material.timeline, options.asOfMessageId ?? null),
    },
    { name: 'cards', lines: renderCardsSection(material.activated) },
    { name: 'links', lines: renderLinksSection(material.activated) },
    { name: 'excerpts', lines: renderExcerptsSection(material.excerpts) },
    { name: 'readMessages', lines: renderReadMessagesSection(material.readMessages) },
  ];

  const counters = material.counters ? [`(память чата: ${material.counters})`] : [];

  const assemble = (kept: Array<{ name: string; lines: string[] }>): string =>
    [...head, ...counters, ...kept.flatMap((section) => section.lines)].join('\n');

  let kept = sections.filter((section) => section.lines.length);
  let text = assemble(kept);
  let tokens = estimateTokens(text);

  const dropOrder = ['readMessages', 'links', 'timeline', 'cards'];
  for (const name of dropOrder) {
    if (tokens <= budgetTokens) break;
    const index = kept.findIndex((section) => section.name === name);
    if (index < 0) continue;
    const dropped = kept[index];
    if (name === 'cards') {
      // Карточки режутся с конца (старые раньше новых), а не все разом.
      const half = Math.ceil(dropped.lines.length / 2);
      const removed = dropped.lines.splice(dropped.lines.length - half, half);
      trimmed.push(`cards:-${Math.ceil(removed.length / 2)}`);
      if (!dropped.lines.length) kept.splice(index, 1);
    } else {
      kept.splice(index, 1);
      trimmed.push(name);
    }
    text = assemble(kept);
    tokens = estimateTokens(text);
  }

  return { text, tokens, trimmed };
}

/** Окно: пол/потолок по токенам и отсечка только по границе реплики пользователя (§4.4). */
export function fitWindow(
  window: ChatMessageRow[],
  settings: MemorySettings
): { rows: ChatMessageRow[]; tokens: number } {
  const chronological = [...window].sort((a, b) => a.id - b.id);
  let rows = chronological;
  let tokens = rows.reduce((sum, row) => sum + estimateTokens(promptText(row)) + 4, 0);

  if (tokens <= settings.window_max_tokens) return { rows, tokens };

  // Потолок превышен: отрезаем спереди, но оставляем реплику пользователя,
  // с которой начинается сохранённая пара.
  const kept: ChatMessageRow[] = [];
  let running = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const cost = estimateTokens(promptText(rows[index])) + 4;
    if (running + cost > settings.window_max_tokens && kept.length >= 2) break;
    kept.unshift(rows[index]);
    running += cost;
  }

  // Отсечка только по границе реплики пользователя: если после обрезки окно
  // начинается с ответа персонажа, этот ответ - хвост пары, и его не оставляем.
  const firstUser = kept.findIndex((row) => row.role === 'user');
  if (firstUser > 0 && kept.length - firstUser >= 2) {
    kept.splice(0, firstUser);
    running = kept.reduce((sum, row) => sum + estimateTokens(promptText(row)) + 4, 0);
  }

  return { rows: kept, tokens: running };
}

export function assemblePrompt(input: AssemblyInput): AssembledPrompt {
  const trimmed: string[] = [];
  const settings = input.settings;

  const seedTokens = estimateTokens(input.seedText);
  const includeFormatting = input.includeFormattingInstruction ?? true;
  const staticBase = includeFormatting
    ? `${input.seedText}\n\n${LLM_FORMATTING_INSTRUCTION.trim()}\n\n${STATIC_DYNAMIC_BOUNDARY}`
    : `${input.seedText}\n\n${STATIC_DYNAMIC_BOUNDARY}`;
  const staticTokens = estimateTokens(staticBase);

  const fitted = fitWindow(input.window, settings);
  const userTokens = estimateTokens(input.userMessage);
  const reserve = input.reserveTokens ?? 2048;

  const memoryBudget = Math.max(
    0,
    Math.floor((input.contextLimit - staticTokens - fitted.tokens - userTokens - reserve) * settings.memory_budget_ratio)
  );

  const windowIds = new Set(fitted.rows.map((row) => row.id));
  const material: MaterialBundle = {
    ...input.material,
    // Дедупликация §4.2: сообщение, подтянутое из памяти целым, не должно
    // вторым экземпляром стоять в окне.
    readMessages: input.material.readMessages.filter((row) => !windowIds.has(row.id)),
  };
  const deduped = input.material.readMessages.length - material.readMessages.length;
  if (deduped > 0) trimmed.push(`dedup:-${deduped}`);

  const block = renderMemoryBlock(material, memoryBudget, {
    asOfMessageId: fitted.rows.length ? fitted.rows[fitted.rows.length - 1].id : null,
  });
  trimmed.push(...block.trimmed);

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: `${staticBase}\n\n${block.text}` },
    ...fitted.rows.map((row) => ({
      role: (row.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
      content: promptText(row),
    })),
  ];

  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user' || last.content !== input.userMessage) {
    messages.push({ role: 'user', content: input.userMessage });
  }

  return {
    messages,
    memoryBlock: block.text,
    tokensSeed: seedTokens,
    tokensMemory: block.tokens,
    tokensWindow: fitted.tokens,
    memoryBudget,
    trimmed,
  };
}
