import test from 'node:test';
import assert from 'node:assert/strict';

import db from '../src/config/database';
import { extractNextBatch } from '../src/memory/extract';
import { memoryChat, memoryEntities, memoryFacts } from '../src/memory/repository';

/**
 * Контур A: область извлечения и ретрай при нераспарсенном выводе (§8.1.1).
 * Вызов модели подставляется через `call` - тесты не трогают эндпоинт:
 * проверяется логика (ретрай, курсор, whitelist), а не модель.
 */

const owner = db
  .prepare(`INSERT INTO users (username, email, password_hash) VALUES ('extract-test', 'x@t.local', 'x') RETURNING id`)
  .get() as { id: number };
const persona = db
  .prepare('INSERT INTO characters (user_id, name) VALUES (?, ?) RETURNING id')
  .get(owner.id, 'Персонаж экстракции') as { id: number };

let chatCounter = 0;
function newChat(): number {
  chatCounter += 1;
  const row = db
    .prepare('INSERT INTO chats (user_id, character_id, title, context_mode) VALUES (?, ?, ?, ?) RETURNING id')
    .get(owner.id, persona.id, `extract-chat ${chatCounter}`, 'memory') as { id: number };
  return row.id;
}

/** Пара user+assistant длиннее порога extract_min_chars (дефолт 80 символов). */
function addPair(chatId: number, index: number): [number, number] {
  const ins = db.prepare('INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)');
  const user = Number(
    ins
      .run(chatId, 'user', `Пара ${index}: главный герой спрашивает, помнит ли Анастасия мелодию заговора и куда она её записала.`)
      .lastInsertRowid
  );
  const assistant = Number(
    ins
      .run(chatId, 'assistant', `Пара ${index}: Анастасия отвечает, что записала мелодию на диктофон телефона, и запись ещё цела.`)
      .lastInsertRowid
  );
  return [user, assistant];
}

/** Полный валидный вывод экстрактора: все обязательные разделы на месте. */
function validAnswer(factMsgId: number): string {
  return [
    'СУЩНОСТИ:',
    '+ npc: Анастасия | дескриптор: свидетельница, помнящая мелодию',
    'ОБНОВЛЕНИЯ:',
    'ИДЕНТИЧНОСТЬ:',
    'ФАКТЫ:',
    `- npc=Анастасия | state | помнит мелодию заговора, записала на диктофон | сообщения: ${factMsgId}`,
    'СВЯЗИ:',
    'СОБЫТИЯ:',
    'СОСТОЯНИЕ ГГ:',
  ].join('\n');
}

test('экстрактор: мусорный вывод получает один ретрай, факты ретрая записаны', async () => {
  const chatId = newChat();
  const [m1, m2] = addPair(chatId, 1);

  let calls = 0;
  const outcome = await extractNextBatch(chatId, owner.id, {
    call: async () => {
      calls += 1;
      if (calls === 1) return 'Я языковая модель и не могу выполнить этот запрос.';
      return validAnswer(m1);
    },
  });

  assert.equal(calls, 2, 'нераспарсенный вывод получил ровно один повтор');
  assert.equal(outcome.parseOk, true);
  // ГГ из ensureHero + Анастасия из секции СУЩНОСТИ:
  assert.equal(outcome.entitiesCreated, 2);
  assert.equal(outcome.factsAppended, 1);
  assert.equal(memoryChat.state(chatId)!.memory_last_message_id, m2, 'курсор сдвинут на конец области');

  const anastasia = memoryEntities.byKey(chatId, 'npc', 'Анастасия');
  assert.ok(anastasia, 'сущность из секции СУЩНОСТИ заведена');
  const facts = memoryFacts.forEntity(anastasia!.id);
  assert.equal(facts.length, 1);
  assert.deepEqual(facts[0].source_message_ids, [m1], 'факт держится за источник из whitelist');
});

test('экстрактор: двойной мусор - курсор двигается, parseOk=false, без исключения', async () => {
  const chatId = newChat();
  const [, m2] = addPair(chatId, 1);

  let calls = 0;
  const outcome = await extractNextBatch(chatId, owner.id, {
    call: async () => {
      calls += 1;
      return 'совершенно другой текст без разделов и строк формата';
    },
  });

  assert.equal(calls, 2, 'повтор всё равно сделан - один, не больше');
  assert.equal(outcome.parseOk, false);
  assert.equal(outcome.processedMessages, 2);
  assert.equal(
    memoryChat.state(chatId)!.memory_last_message_id,
    m2,
    'здоровье очереди: курсор двигается и при провале парсинга'
  );
});

test('экстрактор: частичный разбор не повторяется - rejected видны в результате', async () => {
  const chatId = newChat();
  const [m1] = addPair(chatId, 1);

  let calls = 0;
  const outcome = await extractNextBatch(chatId, owner.id, {
    call: async () => {
      calls += 1;
      return [
        'СУЩНОСТИ:',
        '+ npc: Анастасия | дескриптор: свидетельница',
        'ФАКТЫ:',
        `- npc=Анастасия | state | помнит мелодию | сообщения: ${m1}`,
        'эта строка - мусор, который не разбирается',
        'СВЯЗИ:',
        'СОБЫТИЯ:',
        'СОСТОЯНИЕ ГГ:',
      ].join('\n');
    },
  });

  assert.equal(calls, 1, 'есть годные строки - минуты повторного прохода не тратим');
  assert.equal(outcome.parseOk, false);
  assert.equal(outcome.rejectedLines.length, 1, 'нераспознанная строка видна в результате задачи');
  assert.equal(outcome.factsAppended, 1, 'годная часть разбора записана');
});