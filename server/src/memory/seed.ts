/**
 * Сид мира (§5).
 *
 * Отклонение от §5.2, и сознательное: итоговый статичный промпт сида
 * собирается из источников дословно, а не пересказывается моделью. Причина -
 * риск №2 плана («тихая потеря правил на сидировании», проявляется через
 * десятки тысяч сообщений): механическая сборка не может потерять правило,
 * а модель может, и проверить это дёшево только одним способом - не доверять.
 * Модель в этом проходе делает ровно то, что на ней хорошо проверено (этап 0):
 * выписывает сущностей.
 *
 * Снимки источников (§5.4) пишутся в `sources_json` обязательно: без них нельзя
 * ни показать дифф, ни пересобрать сид после правки карты.
 */

import { createHash } from 'crypto';

import { characterRepository } from '../repositories/character.repository';
import { heroVariationRepository } from '../repositories/hero.variation.repository';
import { systemPromptService } from '../services/system-prompt.service';
import { llmConnectionRepository } from '../repositories/llm-connection.repository';
import { llmService } from '../services/llm.service';
import { parseSeedOutput, ParsedEntity } from './contracts';
import { memoryEntities, memorySeeds, MemorySeedRecord } from './repository';
import { getMemorySettings } from './settings';
import { SEED_SYSTEM } from './prompts';
import { withDeadline, ANSWER_MARGIN_TOKENS } from './deadline';

export interface SeedSources {
  chatId: number;
  character: {
    id: number;
    name: string;
    description: string | null;
    short_description: string | null;
    personality: string | null;
    system_prompt: string | null;
    greeting: string | null;
  };
  hero: { id: number | null; name: string; profile: string };
  systemPrompt: { id: number | null; name: string; text: string };
}

export interface SeedDraft {
  seed: MemorySeedRecord;
  entitiesCreated: number;
  entitiesTotal: number;
  rejectedLines: string[];
  parseOk: boolean;
  llmCalled: boolean;
  elapsedMs: number;
  usage: { promptTokens: number | null; completionTokens: number | null; reasoningTokens: number | null };
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const clean = (value: string | null | undefined): string => (value ?? '').trim();

/**
 * Однострочный бриф из профиля ГГ: схлопываем переносы и обрываем на внятной
 * границе. Иначе карточка ГГ остаётся с 12-словным дескриптором модели, а
 * собственное описание героя пользователя нигде в памяти не видно (§8.2).
 */
const heroBriefFromProfile = (profile: string, limit = 280): string => {
  const oneLine = (profile ?? '').replace(/\s+/g, ' ').trim();
  if (oneLine.length <= limit) return oneLine;
  const cut = oneLine.slice(0, limit);
  const sentence = cut.lastIndexOf('.');
  return (sentence > 80 ? cut.slice(0, sentence + 1) : cut.slice(0, cut.lastIndexOf(' ') > 80 ? cut.lastIndexOf(' ') : limit)).trim();
};

export function collectSeedSources(chatId: number, userId: number, characterId: number): SeedSources {
  const character = characterRepository.getCharacterById(characterId) as any;
  const hero = heroVariationRepository.getActiveHeroVariationByUserId(userId);
  const heroProfile = heroVariationRepository.getHeroProfileForLLM(userId);
  const systemPrompt = systemPromptService.getActiveSystemPrompt(userId);

  return {
    chatId,
    character: {
      id: characterId,
      name: character?.name ?? '',
      description: clean(character?.description),
      short_description: clean(character?.short_description),
      personality: clean(character?.personality),
      system_prompt: clean(character?.system_prompt),
      greeting: clean(characterRepository.getActiveFirstMessage(characterId, character?.current_greeting_index ?? null)),
    },
    hero: {
      id: hero?.id ?? null,
      name: clean(hero?.display_name || hero?.name) || 'ГГ',
      profile: clean(heroProfile),
    },
    systemPrompt: {
      id: (systemPrompt as any)?.id ?? null,
      name: clean((systemPrompt as any)?.name),
      text: clean((systemPrompt as any)?.prompt_text),
    },
  };
}

/**
 * Сборка сида. Детерминирована: те же источники - тот же текст байт в байт,
 * иначе KV-префикс рассыпается на первом же ходе (§3.4), а «сид не менялся»
 * перестаёт быть проверяемым утверждением.
 */
export function assembleSeedText(sources: SeedSources): string {
  const sections: string[] = [
    `[СИД МИРА · чат ${sources.chatId}]`,
    'Это постоянная часть контекста. Источник истины - переписка ниже; если факты расходятся, верь переписке.',
    '',
    'КАРТА ПЕРСОНАЖА:',
    `имя: ${sources.character.name}`,
  ];

  if (sources.character.short_description) sections.push(`кратко: ${sources.character.short_description}`);
  if (sources.character.description) sections.push(`описание: ${sources.character.description}`);
  if (sources.character.personality) sections.push(`характер: ${sources.character.personality}`);
  if (sources.character.greeting) sections.push(`первая встреча: ${sources.character.greeting}`);

  sections.push('', 'ГЛАВНЫЙ ГЕРОЙ:', `имя: ${sources.hero.name}`);
  if (sources.hero.profile) sections.push(sources.hero.profile);

  if (sources.systemPrompt.text) {
    sections.push('', 'ПРАВИЛА ПОВЕДЕНИЯ (системный промпт чата, дословно):', sources.systemPrompt.text);
  }

  if (sources.character.system_prompt) {
    sections.push('', 'ПРАВИЛА КАРТЫ (дословно):', sources.character.system_prompt);
  }

  sections.push('', 'Пиши по-русски. Не решай за главного героя.');

  return sections.join('\n');
}

/**
 * Посев: механический текст сида + сущности моделью. `callLlm: false`
 * годится в тестах и для «пересобрать сид после правки карты, не трогая модель».
 */
export async function buildSeed(
  chatId: number,
  userId: number,
  options: {
    callLlm?: boolean;
    autoLock?: boolean;
    signal?: AbortSignal;
    onToken?: (token: string) => void;
    onReasoning?: (token: string) => void;
  } = {}
): Promise<SeedDraft> {
  const startedAt = Date.now();
  const settings = getMemorySettings(userId);

  const chat = (await import('../repositories/chat.repository')).chatRepository.getChatById(chatId);
  if (!chat) throw new Error(`Чат ${chatId} не найден`);

  const sources = collectSeedSources(chatId, userId, chat.character_id);
  const promptText = assembleSeedText(sources);
  const sourcesHash = sha256(JSON.stringify(sources));

  const usage = { promptTokens: null as number | null, completionTokens: null as number | null, reasoningTokens: null as number | null };

  let parsed: { entities: ParsedEntity[]; rejectedLines: string[]; ok: boolean } = {
    entities: [],
    rejectedLines: [],
    ok: true,
  };
  let llmCalled = false;

  if (options.callLlm ?? true) {
    llmCalled = true;
    const materials = [
      'КАРТА ПЕРСОНАЖА:',
      `имя: ${sources.character.name}`,
      `описание: ${sources.character.description}`,
      `характер: ${sources.character.personality}`,
      `системный промпт: ${sources.character.system_prompt}`,
      `первое приветствие: ${sources.character.greeting?.slice(0, 2000)}`,
      '',
      'ГЛАВНЫЙ ГЕРОЙ:',
      `имя: ${sources.hero.name}`,
      sources.hero.profile,
    ].join('\n');

    // Посев - самый долгий вспомогательный проход: на reasoning 8192 он идёт
    // минутами. Дедлайн сторожит только префилл: первый выданный токен снимает
    // таймер (обрывать генерацию посреди размышления нельзя), а эндпоинт,
    // который так и не начал отвечать, падает с текстом, видимым в ленте.
    const deadline = withDeadline(settings.aux_timeout_ms, 'посев мира', options.signal);
    let answer: string;
    try {
      answer = await llmService.generateFromPrompt('', {
        messages: [
          { role: 'system', content: SEED_SYSTEM },
          { role: 'user', content: materials },
        ],
        temperature: 0,
        // Потолок вывода обязан превышать бюджет размышления: иначе модель
        // упирается в max_tokens в середине thinking и отдаёт пустой content.
        maxTokens: settings.reasoning_budget_merge + ANSWER_MARGIN_TOKENS,
        reasoningBudgetTokens: settings.reasoning_budget_merge,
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
      });
    } finally {
      deadline.done();
    }
    parsed = parseSeedOutput(answer);
  }

  let entitiesCreated = 0;
  const heroBrief = heroBriefFromProfile(sources.hero.profile);
  let heroSeen = false;
  for (const entity of parsed.entities) {
    const isHero = entity.kind === 'hero';
    if (isHero) heroSeen = true;
    const result = memoryEntities.upsert({
      chatId,
      kind: entity.kind,
      name: entity.name,
      aliases: entity.aliases,
      brief: isHero && heroBrief ? heroBrief : entity.descriptor,
      source: 'card',
      sourceHash: sourcesHash,
    });
    if (result.created) entitiesCreated += 1;
  }

  // ГГ обязана существовать и быть описанной даже если модель упустила её строку:
  // иначе карточка героя пустая, а весь смысл профиля теряется (§8.2).
  if (!heroSeen && (sources.hero.profile || sources.hero.name)) {
    const created = memoryEntities.upsert({
      chatId,
      kind: 'hero',
      name: sources.hero.name || 'ГГ',
      aliases: [],
      brief: heroBrief || 'главный герой',
      source: 'card',
      sourceHash: sourcesHash,
    });
    if (created.created) entitiesCreated += 1;
  }

  const seed = memorySeeds.create({
    chatId,
    promptText,
    promptHash: sha256(promptText),
    sources,
    sourcesHash,
    droppedRules: [],
    conflicts: [],
    model: llmCalled ? llmConnectionRepository.getActiveByUserId(userId)?.model ?? undefined : undefined,
    status: options.autoLock || settings.seed_auto_lock ? 'locked' : 'draft',
  });

  return {
    seed,
    entitiesCreated,
    entitiesTotal: memoryEntities.list(chatId, { limit: 5000 }).length,
    rejectedLines: parsed.rejectedLines,
    parseOk: parsed.ok,
    llmCalled,
    elapsedMs: Date.now() - startedAt,
    usage,
  };
}

/** Текст, который реально уходит в модель как системный (сид + пометка о памяти). */
export function seedForPrompt(seed: MemorySeedRecord): string {
  return seed.prompt_text;
}
