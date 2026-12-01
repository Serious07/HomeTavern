/**
 * Этап 0 — разведка режима «Память» (§19 плана, §4 старт-записки).
 *
 * Отвечает на вопрос, который иначе встанет на этапе 3: тянет ли текущий квант
 * structured output и дисциплину ключей. Никаких миграций и никаких правок
 * приложения: читает чат, делает несколько вспомогательных вызовов через
 * активное подключение, пишет дампы и считает adherence формата.
 *
 * Запуск (только на копии базы, из её каталога):
 *
 *   MEMORY_LIVE_PROBE=1 node \
 *     -r <repo>/server/node_modules/ts-node/register/transpile-only.js \
 *     <repo>/server/scripts/memory-probe.ts 591 --iterations 5 --budget-min 30
 *
 * Флаги:
 *   --iterations N     итераций цикла агента (default 5)
 *   --extract-slice N  сколько последних сообщений подать экстрактору (default 20)
 *   --window N         окно в промпт композера (default 12)
 *   --max-tokens N     потолок ответа композера (default 300)
 *   --budget-min N     общий wall-clock бюджет, минут (default 30)
 *   --effort S         переопределить reasoning_effort ('minimal' | 'low' | ...)
 *   --thinking off     попросить эндпоинт не размышлять (см. предупреждение в
 *                      llm.service.ts: enable_thinking:false на hybrid-моделях
 *                      даёт вырожденное копирование; для замера допустимо)
 *   --dry-run          собрать промпты и ничего не отправлять
 *   --out DIR          каталог дампов (default ./probe-out)
 */

import fs from 'fs';
import path from 'path';
import { llmService } from '../src/services/llm.service';
import { chatRepository } from '../src/repositories/chat.repository';
import { characterRepository } from '../src/repositories/character.repository';
import { heroVariationRepository } from '../src/repositories/hero.variation.repository';
import { messageRepository } from '../src/repositories/message.repository';
import { contextService } from '../src/services/context.service';
import {
  parseSeedOutput,
  parseExtractionOutput,
  parseAgentPlanOutput,
  sanitizeAgentPlan,
  normalizeName,
  entityKey,
  ParsedEntity,
} from '../src/memory/contracts';
import { AppendOnlyTranscript } from '../src/memory/transcript';

/* ----------------------------- аргументы ----------------------------- */

const argv = process.argv.slice(2);
const chatId = Number(argv.find((a) => !a.startsWith('--')) || 0);

function flagValue(name: string, fallback: string): string {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}
function hasFlag(name: string): boolean {
  return argv.includes(`--${name}`);
}

const ITERATIONS = Number(flagValue('iterations', '5'));
const EXTRACT_SLICE = Number(flagValue('extract-slice', '20'));
const WINDOW = Number(flagValue('window', '12'));
const MAX_TOKENS = Number(flagValue('max-tokens', '300'));
const BUDGET_MIN = Number(flagValue('budget-min', '30'));
const CALL_CAP_MIN = Number(flagValue('call-cap-min', '10'));
const REASONING_BUDGET = Number(flagValue('reasoning-budget', '32000'));
const ANSWER_ROOM = Number(flagValue('answer-room', '1500'));
const EFFORT = hasFlag('effort') ? flagValue('effort', 'minimal') : undefined;
const THINKING_OFF = hasFlag('thinking') && flagValue('thinking', 'keep') === 'off';
const SEED_FROM = hasFlag('seed-from') ? path.resolve(flagValue('seed-from', '')) : '';
const SWEEP = hasFlag('sweep-budgets')
  ? flagValue('sweep-budgets', '')
      .split(',')
      .map((value) => Number(value.trim()))
      .filter((value) => value > 0)
  : [];
const DRY_RUN = hasFlag('dry-run');
const OUT_DIR = path.resolve(flagValue('out', 'probe-out'));

/* ----------------------------- страховки ----------------------------- */

const LIVE_DB = path.resolve(__dirname, '..', 'hometavern.db');
const TARGET_DB = path.resolve(process.cwd(), 'hometavern.db');

if (!chatId) {
  console.error('Использование: memory-probe.ts <chatId> [флаги]');
  process.exit(2);
}
if (TARGET_DB === LIVE_DB) {
  console.error('[probe] Отказ: каталог указывает на живую базу приложения. Запускай из каталога с копией.');
  process.exit(1);
}
if (!fs.existsSync(TARGET_DB)) {
  console.error(`[probe] Нет базы ${TARGET_DB} - скопируй туда рабочую копию.`);
  process.exit(1);
}
if (!DRY_RUN && process.env.MEMORY_LIVE_PROBE !== '1') {
  console.error('[probe] Прогон к живой модели выключен. Нужен MEMORY_LIVE_PROBE=1 (слот у модели один).');
  process.exit(1);
}

const DEADLINE = Date.now() + BUDGET_MIN * 60_000;
fs.mkdirSync(path.join(OUT_DIR, 'prompts'), { recursive: true });

/* ------------------------------ учёт ------------------------------ */

interface CallRecord {
  label: string;
  iteration?: number;
  messagesCount: number;
  promptChars: number;
  promptTokensEst: number;
  promptTokensExact: number | null;
  answerChars: number;
  reasoningChars: number;
  prefillMs: number | null;
  totalMs: number;
  aborted: boolean;
  maxTokensSent: number;
  usagePromptTokens: number | null;
  usageCompletionTokens: number | null;
  usageReasoningTokens: number | null;
  parseOk: boolean;
  parseDetail: string;
  rejectedCount: number;
  truncated: string;
}

const calls: CallRecord[] = [];
let dumpSeq = 0;

const estTokens = (text: string): number => Math.ceil((text || '').length / 1.17);

/** Сколько модель потратила на размышление и сколько осталось на ответ. */
function usageNote(rec: CallRecord | null | undefined): string {
  if (!rec) return '';
  const thinking = rec.usageReasoningTokens ?? rec.reasoningChars;
  const answer =
    rec.usageCompletionTokens !== null ? rec.usageCompletionTokens - (rec.usageReasoningTokens ?? 0) : rec.answerChars;
  return `; размышление ${thinking}, ответ ${answer}`;
}

/** Словарь сущностей из предыдущего прогона, чтобы не платить за посев повторно. */
function loadSeedEntities(file: string): ParsedEntity[] {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return (raw.seed ?? []) as ParsedEntity[];
}

/* --- точный токенизатор эндпоинта (/tokenize) --- */

let tokenizeEndpoint: string | null = null;
let tokenizeKey: string | null = null;
const tokenizeCache = new Map<string, number>();
let lastTokenizeError = '';

/**
 * Точный подсчёт через /tokenize активного подключения. Эвристика 1.17 символа
 * на токен из llm.service закладывает ~3x запаса и для наших замеров не годится:
 * она не отличает «влезет ли», а это ровно вопрос этапа 0.
 */
async function exactTokens(text: string): Promise<number | null> {
  if (!text) return 0;
  if (tokenizeEndpoint === null) {
    const connection = llmService.getActiveConnection(chatUserIdRef);
    if (!connection) {
      tokenizeEndpoint = '';
      return null;
    }
    tokenizeKey = connection.api_key_decrypted || '';
    tokenizeEndpoint = String(connection.base_url).replace(/\/v1\/?$/, '') + '/tokenize';
  }
  if (!tokenizeEndpoint) return null;

  const cached = tokenizeCache.get(text);
  if (cached !== undefined) return cached;

  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; offset += 60_000) {
    chunks.push(text.slice(offset, offset + 60_000));
  }

  let total = 0;
  for (const chunk of chunks) {
    try {
      const response = await fetch(tokenizeEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenizeKey}` },
        body: JSON.stringify({ content: chunk }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        lastTokenizeError = `${response.status} ${response.statusText}`;
        return null;
      }
      const payload: any = await response.json();
      const count = Array.isArray(payload?.tokens) ? payload.tokens.length : Number(payload?.count ?? 0);
      if (!count) return null;
      total += count;
    } catch {
      return null;
    }
  }

  tokenizeCache.set(text, total);
  return total;
}

let chatUserIdRef = 0;

function dumpPrompt(label: string, messages: { role: string; content: string }[]): void {
  const file = path.join(OUT_DIR, 'prompts', `${String(++dumpSeq).padStart(3, '0')}-${label}.prompt.txt`);
  fs.writeFileSync(
    file,
    messages.map((m) => `===== ${m.role.toUpperCase()} =====\n${m.content}`).join('\n\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(OUT_DIR, 'prompts', `${String(dumpSeq).padStart(3, '0')}-${label}.raw.json`),
    JSON.stringify(messages, null, 2),
    'utf8'
  );
}

function dumpAnswer(label: string, answer: string): string {
  const file = path.join(OUT_DIR, 'prompts', `${String(dumpSeq).padStart(3, '0')}-${label}.answer.txt`);
  fs.writeFileSync(file, answer, 'utf8');
  return file;
}

function remainingMs(): number {
  return DEADLINE - Date.now();
}

/**
 * Один вспомогательный вызов через активное подключение. Стрим обязателен:
 * иначе нечем кормить ленты (§11) и не измерить префилл.
 *
 * answerRoom - сколько токенов оставляем собственно ответу. Поверх него всегда
 * отправляется reasoning_budget_tokens: без бюджета эта модель уходит думать до
 * упора в max_tokens и возвращает пустой content, из-за чего весь контракт
 * рассыпается ещё до парсера.
 */
async function call(
  label: string,
  messages: { role: string; content: string }[],
  answerRoom: number,
  temperature: number,
  reasoningBudget = REASONING_BUDGET
) {
  if (remainingMs() <= 0) throw new Error('бюджет времени исчерпан');

  dumpPrompt(label, messages);

  if (DRY_RUN) {
    return { answer: '', record: null as CallRecord | null };
  }

  const maxTokens = reasoningBudget + answerRoom;
  const started = Date.now();
  let firstTokenAt: number | null = null;
  let reasoningChars = 0;
  let usage: any = null;
  let aborted = false;

  const controller = new AbortController();
  const capMs = Math.min(CALL_CAP_MIN * 60_000, remainingMs());
  const timer = setTimeout(() => {
    aborted = true;
    controller.abort();
  }, Math.max(5_000, capMs));

  let answer = '';
  try {
    answer = await llmService.generateFromPrompt('', {
      messages,
      maxTokens,
      temperature,
      signal: controller.signal,
      reasoningEffort: EFFORT,
      reasoningBudgetTokens: reasoningBudget,
      thinkingControl: THINKING_OFF ? 'chat_template_kwargs' : undefined,
      onFirstToken: () => {
        firstTokenAt = Date.now();
      },
      // Копим сами: при обрыве по лимиту возвращаемое значение теряется вместе с
      // половиной ответа, а важно видеть, успела ли модель перейти к content.
      onToken: (token) => {
        answer += token;
      },
      onReasoning: () => {
        reasoningChars += 1;
      },
      onUsage: (value) => {
        usage = value;
      },
    });
  } catch (error) {
    if (!(error instanceof Error) || (error.name !== 'AbortError' && !/abort/i.test(error.message))) throw error;
    aborted = true;
  } finally {
    clearTimeout(timer);
  }

  const totalMs = Date.now() - started;
  dumpAnswer(label, answer);

  const promptChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  const promptTokensExact = await exactTokens(messages.map((m) => m.content).join('\n'));
  return {
    answer,
    aborted,
    record: {
      label,
      messagesCount: messages.length,
      promptChars,
      promptTokensEst: estTokens('x'.repeat(promptChars)),
      promptTokensExact,
      answerChars: answer.length,
      reasoningChars,
      prefillMs: firstTokenAt ? firstTokenAt - started : null,
      totalMs,
      aborted,
      maxTokensSent: maxTokens,
      usagePromptTokens: usage?.prompt_tokens ?? null,
      usageCompletionTokens: usage?.completion_tokens ?? null,
      usageReasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? null,
      parseOk: false,
      parseDetail: '',
      rejectedCount: 0,
      truncated: '',
    } as CallRecord,
  };
}

/* --------------------------- промпт-тексты --------------------------- */

const SEED_INSTRUCTION = `Ты заполняешь лор-бук ролевого чата. Из материалов ниже выпиши ВСЕХ значимых сущностей: персонажей (кроме главного героя), локации, предметы, фракции, а также самого главного героя одной записью.

Формат ответа - строго такой, без пояснений, без markdown, без преамбул:

СУЩНОСТИ:
+ npc: Имя | алиасы: вариант1, вариант2 | дескриптор: одно короткое предложение
+ location: Имя | дескриптор: ...
+ item: Имя | дескриптор: ...
+ hero: Имя | дескриптор: ...

Правила: по одной сущности на строку; имя - как оно написано в тексте, без кавычек; алиасы - только те, что реально встречаются в тексте; дескриптор - не более 12 слов; ничего не выдумывай.`;

function extractionInstruction(entities: ParsedEntity[]): string {
  const dictionary = entities.length
    ? entities.map((e) => `- ${e.kind}=${e.name}${e.aliases.length ? ` (алиасы: ${e.aliases.join(', ')})` : ''}`).join('\n')
    : '(словарь пуст)';

  return `Ты ведёшь лор-бук ролевого чата. Ниже - словарь уже известных сущностей и отрезок переписки. Выпиши ИЗМЕНЕНИЯ, которые принёс этот отрезок. Только новые факты, то что уже есть в словаре, не повторяй.

СЛОВАРЬ СУЩНОСТЕЙ:
${dictionary}

Формат ответа - строго такой, без пояснений, без markdown:

СУЩНОСТИ:
+ npc: Имя | алиасы: ... | дескриптор: ...
ФАКТЫ:
- npc=Имя | state | что теперь верно про сущность | сообщения: 123-124
СВЯЗИ:
- Имя1 -> Имя2 | kind | 125
СОБЫТИЕ:
= Заголовок | когда | предшествовало: ... | итог: ...
СОСТОЯНИЕ ГГ:
- goal: что ГГ сейчас хочет/ищет

Правила: kind связи - одно короткое слово (ally, enemy, family, member_of, located_in, knows, owns, betrayed); после каждого факта и события - номера сообщений, из которых он взят, ровно как они стоят в начале строк переписки; если раздел пуст, напиши его заголовок и оставь пустым; не выдумывай имена, которых нет в переписке.`;
}

const AGENT_SYSTEM = `Ты - агент по выбору памяти для одного ответа ролевого чата. Тебе даны: индекс сущностей, последние реплики переписки (каждая помечена номером) и список разрешённых номеров сообщений.

Отвечай ОДНИМ JSON-объектом, без пояснений и без markdown:

{"entities":["Имя"], "read_messages":[123,124], "want":{"timeline":["Имя"],"links":true,"scene_state":false}, "notes":"зачем"}

Когда данных достаточно, чтобы ответить на последнее сообщение, ответь:
{"enough": true, "brief":"одним предложем: чего не хватало и что нашлось"}

Правила: в read_messages можно ставить ТОЛЬКО номера из списка разрешённых; не проси то, что уже получал; запрашивай не более 6 сообщений за ход; если ничего не нужно - сразу enough.`;

/* ------------------------------- основной ход ------------------------------- */

async function main(): Promise<void> {
  console.log(`[probe] chat=${chatId} iterations=${ITERATIONS} window=${WINDOW} extract=${EXTRACT_SLICE} budget=${BUDGET_MIN}min dry=${DRY_RUN}`);

  const chat = chatRepository.getChatById(chatId);
  if (!chat) {
    console.error(`[probe] Чат ${chatId} не найден`);
    process.exit(1);
  }
  const userId = chat.user_id;
  chatUserIdRef = userId;

  const all = messageRepository.getMessagesByChatId(chatId);
  const visible = all.filter((m) => !m.hidden);
  const historyText = visible
    .map((m) => (m.role === 'user' ? m.translated_content || m.content : m.content))
    .join('\n');
  const totalChars = historyText.length;

  console.log(`[probe] сообщений ${all.length} (видимых ${visible.length}), оценка всей истории ~${estTokens(historyText)} токенов (эвристика 1.17 симв/токен)`);
  if (!DRY_RUN) {
    const exact = await exactTokens(historyText);
    console.log(
      `[probe] вся история точным токенизатором: ${exact === null ? `не измерено (${lastTokenizeError || 'нет /tokenize'})` : `${exact} токенов (${(totalChars / exact).toFixed(2)} симв/токен)`}`
    );
  }

  let currentInput: { tokensUsed: number; contextLimit: number } | null = null;
  if (!DRY_RUN) {
    try {
      const stats = await contextService.getChatContextStats(chatId, userId, true);
      currentInput = { tokensUsed: stats.tokensUsed, contextLimit: stats.maxContext };
      console.log(`[probe] текущий вход в генерацию (полный режим): ${stats.tokensUsed} / ${stats.maxContext} токенов`);
    } catch (error) {
      console.warn('[probe] статистику контекста снять не удалось:', (error as Error).message);
    }
  }

  const character = characterRepository.getCharacterById(chat.character_id);
  const heroProfile = heroVariationRepository.getHeroProfileForLLM(userId);
  const hero = heroVariationRepository.getActiveHeroVariationByUserId(userId);
  const greeting = characterRepository.getActiveFirstMessage(chat.character_id, character?.current_greeting_index ?? null);

  /* --- 1. посев --- */

  const seedPrompt = [
    SEED_INSTRUCTION,
    '',
    'КАРТА ПЕРСОНАЖА:',
    `имя: ${character?.name ?? '?'}`,
    `описание: ${character?.description ?? ''}`,
    `характер: ${character?.personality ?? ''}`,
    `системный промпт: ${character?.system_prompt ?? ''}`,
    `первое приветствие: ${(greeting ?? '').slice(0, 2000)}`,
    '',
    'ГЛАВНЫЙ ГЕРОЙ:',
    `имя: ${hero?.display_name || hero?.name || '?'}`,
    heroProfile || '',
  ].join('\n');

  const seedCall = SEED_FROM
    ? { answer: '', record: null as CallRecord | null, aborted: false }
    : await call('seed', [{ role: 'user', content: seedPrompt }], ANSWER_ROOM, 0);
  const seed = SEED_FROM
    ? { entities: loadSeedEntities(SEED_FROM), rejectedLines: [] as string[], ok: true }
    : parseSeedOutput(seedCall.answer);
  if (seedCall.record) {
    seedCall.record.parseOk = seed.ok;
    seedCall.record.parseDetail = `${seed.entities.length} сущностей, отбраковано ${seed.rejectedLines.length}${usageNote(seedCall.record)}`;
    calls.push(seedCall.record);
  }
  console.log(
    `[probe] посев: ${seed.entities.length} сущностей, ok=${seed.ok}, отбраковано ${seed.rejectedLines.length} строк${SEED_FROM ? ' (взяты из файла, вызов пропущен)' : ''}`
  );
  for (const entity of seed.entities.slice(0, 8)) {
    console.log(`[probe]   + ${entity.kind}: ${entity.name}${entity.aliases.length ? ` (алиасы: ${entity.aliases.join(', ')})` : ''}`);
  }

  /* --- 2. экстрактор --- */

  const slice = messageRepository.getWindowByChatId(chatId, EXTRACT_SLICE);
  const sliceText = slice
    .map((m) => `[${m.id}] ${m.role === 'user' ? 'ГГ' : 'персонаж'}: ${(m.role === 'user' ? m.translated_content || m.content : m.content).slice(0, 700)}`)
    .join('\n');

  const extractionPrompt = `${extractionInstruction(seed.entities)}

ОТРЕЗОК ПЕРЕПИСКИ (последние ${slice.length} сообщений):
${sliceText}
`;

  const budgets = SWEEP.length ? SWEEP : [REASONING_BUDGET];
  let extractionCall = { answer: '', aborted: false, record: null as CallRecord | null };
  let extraction = parseExtractionOutput('');

  for (const budget of budgets) {
    const label = budgets.length > 1 ? `extraction_b${budget}` : 'extraction';
    extractionCall = await call(label, [{ role: 'user', content: extractionPrompt }], ANSWER_ROOM, 0, budget);
    extraction = parseExtractionOutput(extractionCall.answer);
    if (extractionCall.record) {
      extractionCall.record.parseOk = extraction.ok;
      extractionCall.record.parseDetail =
        `бюджет размышления ${budget}: сущ ${extraction.entities.length}, фактов ${extraction.facts.length}, связей ${extraction.links.length}, событий ${extraction.events.length}, ГГ ${extraction.heroState.length}, отбраковано ${extraction.rejectedLines.length}${usageNote(extractionCall.record)}`;
      calls.push(extractionCall.record);
    }
    console.log(
      `[probe] экстрактор (размышление ≤ ${budget}): сущ ${extraction.entities.length}, фактов ${extraction.facts.length}, связей ${extraction.links.length}, событий ${extraction.events.length}, ok=${extraction.ok}, ${extractionCall.record?.totalMs ?? 0} мс${extractionCall.aborted ? ' (обрыв)' : ''}`
    );
    if (extraction.missingSections.length) console.log(`[probe]   разделы, которых нет в ответе: ${extraction.missingSections.join(', ')}`);
    for (const line of extraction.rejectedLines.slice(0, 5)) console.log(`[probe]   ОТБРАКОВАНО: ${line}`);
  }

  /* --- 3. цикл агента (append-only) --- */

  const window = messageRepository.getWindowByChatId(chatId, WINDOW);
  const windowText = window
    .map((m) => `[${m.id}] ${m.role === 'user' ? 'ГГ' : 'персонаж'}: ${(m.role === 'user' ? m.translated_content || m.content : m.content).slice(0, 600)}`)
    .join('\n');

  const knownNames = new Map<string, string>();
  for (const entity of seed.entities) knownNames.set(normalizeName(entity.name), entity.name);

  const allowedMessageIds = new Set<number>();
  for (const m of window) allowedMessageIds.add(m.id);
  for (const fact of extraction.facts) for (const id of fact.messageIds) allowedMessageIds.add(id);
  for (const event of extraction.events) for (const id of event.messageIds) allowedMessageIds.add(id);

  const indexLines = seed.entities
    .slice(0, 40)
    .map((e) => `- ${e.name} · ${(e.descriptor || e.kind).slice(0, 90)}`)
    .join('\n');

  const transcript = new AppendOnlyTranscript(AGENT_SYSTEM);
  transcript.append(
    'user',
    `ИНДЕКС СУЩНОСТЕЙ:\n${indexLines || '(пусто)'}\n\nПОСЛЕДНИЕ РЕПЛИКИ:\n${windowText}\n\nРАЗРЕШЁННЫЕ НОМЕРА СООБЩЕНИЙ: ${Array.from(allowedMessageIds).sort((a, b) => a - b).join(', ')}`
  );

  interface LoopRow {
    iteration: number;
    prefixHashBefore: string;
    prefixHashAfter: string;
    grewOnlyTail: boolean;
    parseOk: boolean;
    entities: string[];
    readMessages: number[];
    want: string;
    notes: string;
    rejectedNames: number;
    rejectedIds: number;
    prefillMs: number | null;
    totalMs: number;
    answerChars: number;
  }

  const loop: LoopRow[] = [];
  const alreadyRead = new Set<number>();
  let stopReason = 'iterations';

  const LOOP_LIMIT = SWEEP.length ? 0 : ITERATIONS;
  if (SWEEP.length) stopReason = 'sweep';

  for (let iteration = 1; iteration <= LOOP_LIMIT; iteration++) {
    if (remainingMs() <= 0) {
      stopReason = 'budget';
      break;
    }

    const prefixBefore = transcript.fingerprint();
    const hashBefore = transcript.hash();
    const snapshot = transcript.messages();
    const loopCall = await call(`loop${iteration}`, snapshot, MAX_TOKENS, 0);
    const parsed = parseAgentPlanOutput(loopCall.answer);
    transcript.append('assistant', loopCall.answer || '<пусто>');
    const prefixAfterAppend = transcript.fingerprint();

    const grewOnlyTail = AppendOnlyTranscript.startsWith(prefixBefore, prefixAfterAppend);

    let row: LoopRow = {
      iteration,
      prefixHashBefore: hashBefore,
      prefixHashAfter: transcript.hash(),
      grewOnlyTail,
      parseOk: parsed.plan !== null,
      entities: [],
      readMessages: [],
      want: '',
      notes: '',
      rejectedNames: 0,
      rejectedIds: 0,
      prefillMs: loopCall.record?.prefillMs ?? null,
      totalMs: loopCall.record?.totalMs ?? 0,
      answerChars: loopCall.answer.length,
    };

    if (loopCall.record) {
      loopCall.record.parseOk = row.parseOk;
      loopCall.record.iteration = iteration;
      calls.push(loopCall.record);
    }

    if (loopCall.aborted) {
      if (loopCall.record) loopCall.record.parseDetail = `вызов оборван по лимиту ${CALL_CAP_MIN} мин${usageNote(loopCall.record)}`;
      loop.push(row);
      console.log(`[probe] итерация ${iteration}: вызов оборван по лимиту ${CALL_CAP_MIN} мин${usageNote(loopCall.record)}`);
      stopReason = 'call-cap';
      break;
    }

    if (!parsed.plan) {
      loopCall.record && (loopCall.record.parseDetail = `не распарсился: ${parsed.error}${usageNote(loopCall.record)}`);
      loop.push(row);
      console.log(`[probe] итерация ${iteration}: ФОРМАТ ПОТЕРЯН (${parsed.error})`);
      stopReason = 'parse';
      break;
    }

    const clean = sanitizeAgentPlan(parsed.plan, allowedMessageIds, knownNames);
    row = {
      ...row,
      entities: clean.plan.entities,
      readMessages: clean.plan.readMessages,
      want: `${clean.plan.want.timeline.length} хронология, links=${clean.plan.want.links}, scene=${clean.plan.want.sceneState}`,
      notes: clean.plan.notes.slice(0, 120),
      rejectedNames: clean.rejected.names.length,
      rejectedIds: clean.rejected.messageIds.length,
    };
    loop.push(row);

    console.log(
      `[probe] итерация ${iteration}: префилл ${row.prefillMs} мс, всего ${row.totalMs} мс, сущ ${row.entities.length}, читает ${row.readMessages.length}, отклонено id ${row.rejectedIds}, имён ${row.rejectedNames}`
    );

    if (parsed.plan.enough) {
      stopReason = 'enough';
      break;
    }

    const fresh = clean.plan.readMessages.filter((id) => !alreadyRead.has(id));
    if (fresh.length === 0 && clean.plan.readMessages.length > 0) {
      stopReason = 'repeat';
      break;
    }
    for (const id of fresh) alreadyRead.add(id);

    const results = fresh
      .map((id) => {
        const message = messageRepository.getMessageById(id);
        if (!message) return `[${id}] (нет такого сообщения)`;
        const text = message.role === 'user' ? message.translated_content || message.content : message.content;
        return `[${id}] ${message.role === 'user' ? 'ГГ' : 'персонаж'}: ${text.slice(0, 600)}`;
      })
      .join('\n');

    transcript.append('user', `РЕЗУЛЬТАТ ЗАПРОСА:\n${results || '(пусто)'}`);
  }

  /* --- 4. метрики и вердикт --- */

  const parsedCalls = calls.filter((c) => c.parseOk).length;
  const adherence = calls.length ? parsedCalls / calls.length : 0;
  const loopTimes = loop.map((l) => l.totalMs).filter((t) => t > 0).sort((a, b) => a - b);
  const median = loopTimes.length ? loopTimes[Math.floor(loopTimes.length / 2)] : 0;
  const tail = loopTimes.length ? loopTimes[loopTimes.length - 1] : 0;
  const prefill = loop.map((l) => l.prefillMs).filter((t): t is number => t !== null).sort((a, b) => a - b);
  const medianPrefill = prefill.length ? prefill[Math.floor(prefill.length / 2)] : 0;
  const appendOnlyHeld = loop.every((l) => l.grewOnlyTail);

  const factRefs = [...extraction.facts, ...extraction.events];
  const refsKnown = factRefs.filter((f) => f.messageIds.length > 0).length;
  const duplicateKeys = new Map<string, number>();
  for (const entity of [...seed.entities, ...extraction.entities]) {
    const key = entityKey(entity.kind, entity.name);
    duplicateKeys.set(key, (duplicateKeys.get(key) ?? 0) + 1);
  }
  const duplicates = Array.from(duplicateKeys.entries()).filter(([, count]) => count > 1);
  const duplicateRatio = duplicateKeys.size ? duplicates.length / duplicateKeys.size : 0;

  console.log('');
  console.log(`[probe] adherence формата: ${parsedCalls}/${calls.length} = ${(adherence * 100).toFixed(0)}%`);
  console.log(`[probe] итераций цикла: ${loop.length} (остановка: ${stopReason}), префикс рос только в хвосте: ${appendOnlyHeld ? 'да' : 'НЕТ'}`);
  console.log(`[probe] время итерации: медиана ${median} мс, хвост ${tail} мс; префилл медиана ${medianPrefill} мс`);
  console.log(`[probe] фактов/событий со ссылками на сообщения: ${refsKnown}/${factRefs.length}`);
  console.log(`[probe] дублей имён сущностей: ${duplicates.length} (${(duplicateRatio * 100).toFixed(0)}%)`);

  console.log('[probe] 10 фактов для глазной проверки:');
  for (const fact of extraction.facts.slice(0, 10)) {
    const source = fact.messageIds.map((id) => messageRepository.getMessageById(id)).filter(Boolean)[0];
    const quote = source ? (source.role === 'user' ? source.translated_content || source.content : source.content).slice(0, 120) : '(нет источника)';
    console.log(`[probe]   ${fact.entityKind}=${fact.entityName} [${fact.slot}] ${fact.text.slice(0, 100)}`);
    console.log(`[probe]      id ${fact.messageIds.join(', ')} -> «${quote}»`);
  }

  const verdictFail: string[] = [];
  if (adherence < 0.8) verdictFail.push(`adherence ${(adherence * 100).toFixed(0)}% < 80%`);
  if (!appendOnlyHeld) verdictFail.push('нарушен append-only');
  if (duplicateRatio > 0.2) verdictFail.push(`дубли имён ${(duplicateRatio * 100).toFixed(0)}% > 20%`);
  const verdict = DRY_RUN ? 'dry-run, вердикт не выносится' : verdictFail.length ? `НЕ ИДЁМ: ${verdictFail.join('; ')}` : 'ИДЁМ ДАЛЬШЕ';
  console.log(`[probe] ВЕРДИКТ: ${verdict}`);

  const report = [
    `# Разведка режима «Память» — чат ${chatId}`,
    '',
    `Время прогона: ${new Date().toISOString()}`,
    `Флаги: iterations=${ITERATIONS}, window=${WINDOW}, extract=${EXTRACT_SLICE}, max_tokens=${MAX_TOKENS}, budget=${BUDGET_MIN} мин, effort=${EFFORT ?? 'из подключения'}, thinking_off=${THINKING_OFF}, dry_run=${DRY_RUN}`,
    '',
    '## Чат',
    '',
    `- сообщений: ${all.length} (видимых ${visible.length})`,
    `- оценка всей истории: ~${estTokens(historyText)} токенов (эвристика 1.17 символа/токен из llm.service)`,
    currentInput ? `- текущий вход в генерацию (полный режим): ${currentInput.tokensUsed} / ${currentInput.contextLimit}` : '- текущий вход в генерацию: не измерен',
    '',
    '## Вызовы',
    '',
    `Все вызовы отправлены с reasoning_budget_tokens=${REASONING_BUDGET}; потолок вызова ${CALL_CAP_MIN} мин.`,
    '',
    '| вызов | сообщений | вход, симв. | вход, токенов | max_tokens в запросе | размышление, токенов | ответ, токенов | префилл, мс | всего, мс | парсинг | детали |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    ...calls.map(
      (c) =>
        `| ${c.label} | ${c.messagesCount} | ${c.promptChars} | ${c.promptTokensExact ?? '—'} | ${c.maxTokensSent} | ${c.usageReasoningTokens ?? c.reasoningChars} | ${c.usageCompletionTokens !== null ? c.usageCompletionTokens - (c.usageReasoningTokens ?? 0) : c.answerChars} | ${c.prefillMs ?? '—'} | ${c.totalMs}${c.aborted ? ' (обрыв)' : ''} | ${c.parseOk ? 'ok' : 'провал'} | ${c.parseDetail} |`
    ),

    '',
    '## Цикл агента',
    '',
    '| итерация | префикс до | префикс после | рос только хвост | парсинг | сущности | читает | запрос | заметки | отклонено имён | отклонено id | префилл, мс | всего, мс |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...loop.map(
      (l) =>
        `| ${l.iteration} | ${l.prefixHashBefore} | ${l.prefixHashAfter} | ${l.grewOnlyTail ? 'да' : 'НЕТ'} | ${l.parseOk ? 'ok' : 'провал'} | ${l.entities.join(', ') || '—'} | ${l.readMessages.join(', ') || '—'} | ${l.want} | ${l.notes || '—'} | ${l.rejectedNames} | ${l.rejectedIds} | ${l.prefillMs ?? '—'} | ${l.totalMs} |`
    ),
    '',
    `Остановка цикла: ${stopReason}`,
    '',
    '## Экстракция',
    '',
    `- сущностей: ${extraction.entities.length}, фактов: ${extraction.facts.length}, связей: ${extraction.links.length}, событий: ${extraction.events.length}, состояние ГГ: ${extraction.heroState.length}`,
    `- строк, не распарсившихся по формату: ${extraction.rejectedLines.length}`,
    `- разделов, отсутствующих в ответе: ${extraction.missingSections.join(', ') || 'нет'}`,
    `- фактов/событий со ссылками на сообщения: ${refsKnown}/${factRefs.length}`,
    `- дублей ключей сущностей: ${duplicates.length} (${duplicates.map(([k]) => k).join(', ') || 'нет'})`,
    '',
    '### Извлечённые факты',
    '',
    ...extraction.facts.map((f) => `- ${f.entityKind}=${f.entityName} [${f.slot}] ${f.text} · id ${f.messageIds.join(', ') || 'нет'}`),
    '### Связи',
    '',
    ...(extraction.links.length ? extraction.links.map((l) => `- ${l.from} -> ${l.to} · ${l.kind} · id ${l.messageIds.join(', ') || 'нет'}`) : ['- (нет)']),
    '### События',
    '',
    ...(extraction.events.length
      ? extraction.events.map((e) => `- ${e.title} · когда: ${e.whenLabel || '—'} · итог: ${e.outcome || '—'} · id ${e.messageIds.join(', ') || 'нет'}`)
      : ['- (нет)']),
    '### Состояние ГГ',
    '',
    ...(extraction.heroState.length ? extraction.heroState.map((h) => `- ${h.slot}: ${h.text}`) : ['- (нет)']),
    '',
    '## Метрики',
    '',
    `- adherence формата: ${parsedCalls}/${calls.length} = ${(adherence * 100).toFixed(0)}%`,
    `- итераций цикла: ${loop.length}`,
    `- append-only выдержан: ${appendOnlyHeld ? 'да' : 'НЕТ'}`,
    `- время итерации: медиана ${median} мс, максимум ${tail} мс`,
    `- префилл: медиана ${medianPrefill} мс`,
    '',
    `## ВЕРДИКТ: ${verdict}`,
    '',
  ].join('\n');

  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), report, 'utf8');
  fs.writeFileSync(
    path.join(OUT_DIR, 'metrics.json'),
    JSON.stringify({ chatId, calls, loop, seed: seed.entities, extraction, adherence, stopReason, verdict }, null, 2),
    'utf8'
  );
  console.log(`[probe] дампы: ${OUT_DIR}`);

  if (!DRY_RUN && verdictFail.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error('[probe] УПАЛ:', error);
  process.exit(1);
});
