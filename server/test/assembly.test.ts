import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

import db from '../src/config/database';
import { assemblePrompt, estimateTokens, fitWindow, renderMemoryBlock } from '../src/memory/assembly';
import { composeMemory, mentionsEntities, AuxCall } from '../src/memory/composer';
import { MEMORY_BLOCK_OPEN, STATIC_DYNAMIC_BOUNDARY } from '../src/memory/prompts';
import { memoryEntities, memoryFacts, memoryLinks, memoryJobs, memoryPlans } from '../src/memory/repository';
import { refreshProjection } from '../src/memory/resolver';
import { MEMORY_SETTINGS_DEFAULTS, MemorySettings } from '../src/memory/settings';
import { ChatMessageRow } from '../src/memory/messages';

/**
 * Контур A: детерминизм сборки промпта и сходимость цикла агента.
 *
 * Golden-тест - единственная дешёвая защита KV-префикса (§12 старт-записки).
 * Он ловит не «некрасивый текст», а то, что статичная часть перестала быть
 * статичной: после этого каждый ход переваривает весь префикс заново, и
 * наблюдается как «тупит», а не как нарушенное правило.
 *
 * Цикл прогоняется с подставным `call`: сходимость, whitelist и фоллбэки -
 * свойства кода, а не модели.
 */

const GOLDEN = path.resolve(__dirname, 'fixtures', 'assembly-golden.txt');

const owner = db
  .prepare(`INSERT INTO users (username, email, password_hash) VALUES ('asm-test', 'a@t.local', 'x') RETURNING id`)
  .get() as { id: number };
const persona = db
  .prepare('INSERT INTO characters (user_id, name) VALUES (?, ?) RETURNING id')
  .get(owner.id, 'Персонаж сборки') as { id: number };

let counter = 0;
function newChat(): number {
  counter += 1;
  return (db
    .prepare('INSERT INTO chats (user_id, character_id, title, context_mode) VALUES (?, ?, ?, ?) RETURNING id')
    .get(owner.id, persona.id, `asm ${counter}`, 'memory') as { id: number }).id;
}

function addMessage(chatId: number, role: 'user' | 'assistant', content: string, idSequenceStart = 1): ChatMessageRow {
  const row = db
    .prepare('INSERT INTO messages (chat_id, role, content, created_at) VALUES (?, ?, ?, ?) RETURNING id, role, content, translated_content, hidden')
    .get(chatId, role, content, '2026-01-01 00:00:00') as ChatMessageRow;
  void idSequenceStart;
  return row;
}

function settings(overrides: Partial<MemorySettings> = {}): MemorySettings {
  return { ...MEMORY_SETTINGS_DEFAULTS, ...overrides };
}

const SEED = [
  '[СИД МИРА · чат 42]',
  'Это постоянная часть контекста.',
  '',
  'КАРТА ПЕРСОНАЖА:',
  'имя: Марта Ветров',
  'описание: странница, которая знает тропу',
  '',
  'ГЛАВНЫЙ ГЕРОЙ:',
  'имя: ГГ',
  'Странник без роду.',
  '',
  'Пиши по-русски. Не решай за главного героя.',
].join('\n');

function materialFixture() {
  return {
    index: 'Марта Ветров · странница\nбашня Ворон · разрушенная башня',
    counters: 'npc: всего 3, активных 3; location: всего 1, активных 1',
    activated: [
      {
        id: 1,
        kind: 'npc',
        name: 'Марта Ветров',
        brief: 'странница',
        projection: { state: 'левая рука обожжена до локтя', goal: 'найти кузнеца' },
        facts: [
          { id: 10, kind: 'state', text: 'левая рука обожжена до локтя', refs: [40122, 40123] },
          { id: 11, kind: 'secret', text: 'умеет читать чужие сны', refs: [40130] },
        ],
        links: [{ kind: 'betrayed', direction: 'из' as const, other: 'Кром Молот' }],
      },
      {
        id: 2,
        kind: 'location',
        name: 'башня Ворон',
        brief: 'разрушенная башня на утёсе',
        projection: {},
        facts: [{ id: 20, kind: 'state', text: 'крыша обвалась', refs: [39900] }],
        links: [],
      },
    ],
    readMessages: [
      {
        id: 40122,
        role: 'user',
        content: 'ГГ протягивает медальон и ждёт, не отводя глаз.',
        translated_content: null,
        hidden: 0,
      },
    ],
    timeline: [
      {
        name: 'Предательство у башни',
        when_label: 'ночь 4',
        lead_up: 'сделка у весов',
        outcome: 'Кром узнал правду',
        refs: [40126],
      },
    ],
    heroState: [{ kind: 'goal', text: 'найти того, кто сжёг Белый Яр' }],
    brief: 'не хватало подробности про ожог - нашлось в сообщении 40122',
    excerpts: ['«мы договорились о троих, а не о семерых» (40126)'],
  };
}

function windowFixture(): ChatMessageRow[] {
  return [
    { id: 500, role: 'user', content: 'Ты шла за мной третий день.', translated_content: null, hidden: 0 },
    { id: 501, role: 'assistant', content: '*Марта не оборачивается.* Считай, что дорогу.', translated_content: null, hidden: 0 },
    { id: 502, role: 'user', content: 'Что с твоей рукой?', translated_content: null, hidden: 0 },
    { id: 503, role: 'assistant', content: '*Марта прячет левую руку в плащ.* Старое.', translated_content: null, hidden: 0 },
  ];
}

test('сборка промпта детерминирована: одинаковый вход - байт в байт', () => {
  const input = {
    seedText: SEED,
    material: materialFixture(),
    window: windowFixture(),
    userMessage: 'Так это ты подожгла Белый Яр?',
    contextLimit: 131072,
    settings: settings(),
  };

  const first = assemblePrompt(input);
  const second = assemblePrompt({ ...input, material: materialFixture(), window: windowFixture() });

  assert.equal(first.memoryBlock, second.memoryBlock, 'блок памяти разъехался между сборками');
  assert.deepEqual(first.messages, second.messages, 'промпт разъехался между сборками');

  const serialized = JSON.stringify(first.messages, null, 1);
  if (process.env.UPDATE_GOLDEN === '1') {
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, serialized, 'utf8');
  }

  assert.ok(fs.existsSync(GOLDEN), `нет эталона ${GOLDEN} - создай UPDATE_GOLDEN=1 ./scripts/test.sh`);
  assert.equal(serialized, fs.readFileSync(GOLDEN, 'utf8'), 'эталон промпта не совпал: правь план, не тест');
});

test('структура контекста: сид → граница → [ПАМЯТЬ] внутри system, окно после', () => {
  const assembled = assemblePrompt({
    seedText: SEED,
    material: materialFixture(),
    window: windowFixture(),
    userMessage: 'Так это ты подожгла Белый Яр?',
    contextLimit: 131072,
    settings: settings(),
  });

  const system = assembled.messages[0];
  assert.equal(system.role, 'system');
  assert.ok(system.content.startsWith('[СИД МИРА'), 'сид обязан открывать промпт - он общий префикс');
  assert.ok(system.content.indexOf(STATIC_DYNAMIC_BOUNDARY) < system.content.indexOf(MEMORY_BLOCK_OPEN), 'память идёт после границы стабильной части');

  // §4.5: память - секция внутри system, а не отдельное сообщение.
  assert.equal(assembled.messages.filter((message) => message.role === 'system').length, 1);

  const tail = assembled.messages.slice(1);
  assert.deepEqual(
    tail.map((message) => message.role),
    ['user', 'assistant', 'user', 'assistant', 'user'],
    'окно с текущим сообщением обязаны давать чередование ролей'
  );
  assert.equal(assembled.messages[assembled.messages.length - 1].content, 'Так это ты подожгла Белый Яр?');
});

test('каждая подтянутая запись помечена как память и как прошлое (§4.1)', () => {
  const block = renderMemoryBlock(materialFixture() as any, 100_000, { asOfMessageId: 503 }).text;

  assert.ok(block.includes(MEMORY_BLOCK_OPEN));
  assert.match(block, /\[ХРОНОЛОГИЯ: события до сообщения 503\]/);
  assert.match(block, /\[СУЩНОСТИ: текущее состояние\]/);
  assert.match(block, /\[СООБЩЕНИЯ 40122 ИЗ ПАМЯТИ — НЕ ТЕКУЩИЙ ДИАЛОГ\]/);
  assert.match(block, /сообщения 40122, 40123/, 'у факта обязано быть происхождение');
});

test('урезка по бюджету идёт в порядке §9.4 и не трогает окно', () => {
  const material = materialFixture();
  const roomy = estimateTokens(renderMemoryBlock(material as any, 100_000).text);

  const tight = renderMemoryBlock(material as any, Math.floor(roomy * 0.55));
  assert.ok(tight.trimmed.length, 'при малом бюджете что-то обязано отвалиться');
  assert.ok(tight.trimmed.includes('readMessages'), 'целые сообщения отбрасываются первыми');
  assert.ok(!tight.text.includes('НЕ ТЕКУЩИЙ ДИАЛОГ'));
  assert.ok(tight.tokens <= Math.floor(roomy * 0.55) || tight.trimmed.includes('cards'));

  const desperate = renderMemoryBlock(material as any, 40);
  assert.ok(desperate.trimmed.some((entry) => entry.startsWith('cards')), 'супер-узкий бюджет доходит до карточек');

  const window = windowFixture();
  const fitted = fitWindow(window, settings({ window_max_tokens: 40 }));
  assert.ok(fitted.rows.length >= 2, 'окно не режется ниже пола и не схлопывается в ноль');
  assert.equal(fitted.rows[0].role, 'user', 'отсечка только по границе реплики пользователя');
});

test('дедупликация §4.2: сообщение из памяти не дублируется в окне', () => {
  const material = materialFixture();
  material.readMessages = [windowFixture()[0]];

  const assembled = assemblePrompt({
    seedText: SEED,
    material: material as any,
    window: windowFixture(),
    userMessage: 'Что дальше?',
    contextLimit: 131072,
    settings: settings(),
  });

  assert.ok(!assembled.memoryBlock.includes('СООБЩЕНИЯ 500 ИЗ ПАМЯТИ'), 'подтянутое сообщение всё ещё в блоке памяти');
  assert.ok(assembled.trimmed.some((entry) => entry.startsWith('dedup')), 'факт дедупликации должен попасть в план');
});

test('вход в генерацию меряется тысячами токенов, а не всей историей', () => {
  const assembled = assemblePrompt({
    seedText: SEED,
    material: materialFixture(),
    window: windowFixture(),
    userMessage: 'Так это ты подожгла Белый Яр?',
    contextLimit: 131072,
    settings: settings(),
  });

  const total = assembled.messages.reduce((sum, message) => sum + estimateTokens(message.content), 0);
  assert.ok(total < 4000, `вход ${total} токенов - слишком много для эталонного состояния`);
  assert.ok(assembled.memoryBudget > 0);
});

/* ------------------------------ цикл агента ------------------------------ */

function seedComposerChat(): { chatId: number; marfaId: number } {
  const chatId = newChat();
  const marfa = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Марта Ветров', aliases: ['ведьма'], brief: 'странница' }).entity;
  memoryEntities.upsert({ chatId, kind: 'hero', name: 'ГГ', brief: 'странник' });

  memoryFacts.append({ chatId, entityId: marfa.id, kind: 'state', text: 'левая рука обожжена', messageIds: [11] });
  memoryFacts.append({ chatId, entityId: marfa.id, kind: 'goal', text: 'найти кузнеца', messageIds: [11] });
  const krome = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Кром Молот', brief: 'кузнец' }).entity;
  memoryLinks.add({ chatId, fromEntityId: marfa.id, toEntityId: krome.id, kind: 'betrayed', asOfMessageId: 12 });
  refreshProjection(chatId, [marfa.id]);

  addMessage(chatId, 'user', 'Марта, что с твоей рукой?');
  addMessage(chatId, 'assistant', '*ведьма прячет руку.* Старое.');
  addMessage(chatId, 'user', 'Кром говорил, что ты его предала.');

  return { chatId, marfaId: marfa.id };
}

test('цикл агента: две итерации до enough, префикс транскрипта только растёт', async () => {
  const { chatId } = seedComposerChat();

  const answers = [
    JSON.stringify({ entities: ['Кром Молот'], read_messages: [], want: { timeline: [], links: false, scene_state: true }, notes: 'кто такой' }),
    JSON.stringify({ enough: true, brief: 'данных достаточно: ожог и связь с Кромом' }),
  ];
  const calls: string[] = [];
  const call: AuxCall = async (messages) => {
    calls.push(JSON.stringify(messages));
    return answers[calls.length - 1] ?? answers[answers.length - 1];
  };

  const result = await composeMemory(chatId, owner.id, 'Так это ты подожгла Белый Яр?', {
    call,
    settings: settings({ loop_max_iterations: 5 }),
  });

  assert.equal(result.meta.iterations, 2);
  assert.equal(result.meta.fallbackReason, null);
  assert.equal(result.material.brief, 'данных достаточно: ожог и связь с Кромом');
  assert.ok(result.material.activated.some((card) => card.name === 'Кром Молот'), 'запрошенная сущность обязана добавиться');

  const firstTranscript = JSON.parse(calls[0]) as Array<{ content: string }>;
  const secondTranscript = JSON.parse(calls[1]) as Array<{ content: string }>;
  assert.ok(secondTranscript.length > firstTranscript.length, 'транскрипт обязан расти');
  for (let index = 0; index < firstTranscript.length; index += 1) {
    assert.equal(
      JSON.stringify(secondTranscript[index]),
      JSON.stringify(firstTranscript[index]),
      `запись ${index} переписана между итерациями - KV-кэш придётся пересчитывать`
    );
  }
});

test('whitelist §9.3: выдуманный id сообщения отбрасывается, а не читается', async () => {
  const { chatId } = seedComposerChat();

  const call: AuxCall = async () =>
    JSON.stringify({ entities: [], read_messages: [999999], want: { timeline: [], links: false, scene_state: false }, notes: '' });

  const result = await composeMemory(chatId, owner.id, 'Что было в том сообщении?', {
    call,
    settings: settings({ loop_max_iterations: 2 }),
  });

  assert.ok(result.meta.rejectedMessageIds.includes(999999), 'чужой id обязан попасть в rejected');
  assert.equal(result.material.readMessages.length, 0, 'сообщение вне whitelist не должно читаться');
});

test('нераспарсившийся ответ - фоллбэк, а не ошибка ответа (§16)', async () => {
  const { chatId } = seedComposerChat();
  let attempts = 0;

  const call: AuxCall = async () => {
    attempts += 1;
    return attempts === 1 ? 'я думаю, памяти хватит' : '{{{ битый json';
  };

  const result = await composeMemory(chatId, owner.id, 'Продолжай', { call, settings: settings({ loop_max_iterations: 4 }) });

  assert.equal(result.meta.fallbackReason, 'parse');
  assert.ok(result.material.activated.length >= 1, 'фоллбэк не отменяет то, что уже собрано из активации по упоминанию');
});

test('предел итераций фиксируется как fallback_reason=iterations', async () => {
  const { chatId } = seedComposerChat();
  let iteration = 0;

  const call: AuxCall = async () => {
    iteration += 1;
    return JSON.stringify({
      entities: [],
      read_messages: [],
      want: { timeline: [], links: false, scene_state: true },
      notes: `итерация ${iteration}`,
    });
  };

  const result = await composeMemory(chatId, owner.id, 'Что дальше?', { call, settings: settings({ loop_max_iterations: 3 }) });
  assert.equal(result.meta.iterations, 3);
  assert.equal(result.meta.fallbackReason, 'iterations');
});

test('повторный запрос уже отданного останавливает цикл (§9.5.2)', async () => {
  const { chatId } = seedComposerChat();

  const call: AuxCall = async () =>
    JSON.stringify({ entities: [], read_messages: [], want: { timeline: [], links: false, scene_state: false }, notes: '' });

  const result = await composeMemory(chatId, owner.id, 'Дальше?', { call, settings: settings({ loop_max_iterations: 8 }) });
  assert.equal(result.meta.iterations, 1);
  assert.equal(result.meta.requestsRepeated, true, 'пустой запрос после первой итерации - сигнал достаточности');
});

test('активация по упоминанию: целое слово, а не подстрока', () => {
  const entities = [
    { name_norm: 'лес шептов', aliases: ['лес'] },
    { name_norm: 'марта ветров', aliases: ['ведьма'] },
    { name_norm: 'ил', aliases: [] },
  ];

  assert.deepEqual(
    mentionsEntities('В лесу шептов было тихо. Ведьма молчала.', entities).map((entity) => entity.name_norm),
    ['лес шептов', 'марта ветров'],
    'многословное имя узнаётся по основе слов («в лесу шептов»)'
  );
  assert.deepEqual(mentionsEntities('челесь была ведьма', entities).map((entity) => entity.name_norm), ['марта ветров']);
  assert.deepEqual(
    mentionsEntities('был illum и лесом', entities).map((entity) => entity.name_norm),
    [],
    'короткое имя активируется только совпадением токена целиком: «illum» и «лесом» - не «ил» и не «лес»'
  );
});

test('план хода пишется в memory_plans вместе с тем, что реально попало', async () => {
  const { chatId } = seedComposerChat();

  const call: AuxCall = async () => JSON.stringify({ enough: true, brief: 'хватит' });
  const result = await composeMemory(chatId, owner.id, 'Ну?', { call, settings: settings() });

  const assembled = assemblePrompt({
    seedText: SEED,
    material: result.material,
    window: result.window,
    userMessage: 'Ну?',
    contextLimit: 131072,
    settings: settings(),
  });

  const plan = memoryPlans.create({
    chatId,
    composer: { iterations: result.meta.iterations, brief: result.material.brief },
    injected: { entities: result.material.activated.map((card) => card.name), trimmed: assembled.trimmed },
    tokensMemory: assembled.tokensMemory,
    tokensWindow: assembled.tokensWindow,
    fallbackReason: result.meta.fallbackReason,
  });

  assert.ok(plan.tokens_memory > 0);
  assert.equal(memoryPlans.latest(chatId)!.id, plan.id);
  assert.ok(memoryJobs.stats(chatId).total === 0, 'композер не плодит фоновых задач сам по себе');
});
