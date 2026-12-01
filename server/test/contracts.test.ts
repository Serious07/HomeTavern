import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

import {
  parseSeedOutput,
  parseExtractionOutput,
  parseAgentPlanOutput,
  sanitizeAgentPlan,
  normalizeName,
  entityKey,
  parseMessageRefs,
  SECTION_KEYS,
  REQUIRED_SECTION_KEYS,
} from '../src/memory/contracts';

/**
 * Контур A: парсеры контрактов (§11 плана). Значительная часть входных файлов -
 * не выдуманные, а настоящие ответы RP-модели, снятые на контуре B
 * (memory-probe), включая ровно те места, где парсер сначала спотыкался.
 */

const fixtures = (name: string): string => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

test('посев: настоящий вывод модели даёт сущностей больше десяти', () => {
  const parsed = parseSeedOutput(fixtures('seed-answer.txt'));

  assert.ok(parsed.entities.length > 10, `сущностей: ${parsed.entities.length}`);
  assert.equal(parsed.rejectedLines.length, 0);
  assert.ok(parsed.ok);

  const mother = parsed.entities.find((e) => e.name === 'Лыткина Галина Алексеевна');
  assert.ok(mother, 'мать должна попасть в словарь');
  assert.deepEqual(mother!.aliases, ['Галина', 'мама']);

  assert.ok(parsed.entities.every((e) => e.name.length > 0));
  assert.ok(parsed.entities.some((e) => e.kind === 'location'));
});

test('экстрактор: настоящий вывод парсится целиком, у каждого факта есть ссылки', () => {
  const parsed = parseExtractionOutput(fixtures('extraction-answer.txt'));

  assert.ok(parsed.entities.length >= 10);
  assert.ok(parsed.facts.length >= 20);
  assert.ok(parsed.links.length >= 5);
  assert.ok(parsed.events.length >= 3);
  assert.ok(parsed.heroState.length >= 1);
  assert.equal(parsed.rejectedLines.length, 0);
  assert.deepEqual(parsed.missingSections, []);

  const noRefs = parsed.facts.filter((f) => f.messageIds.length === 0);
  assert.deepEqual(noRefs.map((f) => f.text), [], 'факт без source_message_ids не приемлем');

  const first = parsed.facts.find((f) => f.entityName === 'Anastasia Volkova');
  assert.ok(first);
  assert.equal(first!.slot, 'state');
  assert.ok(first!.messageIds.length > 0);

  const link = parsed.links[0];
  assert.equal(link.kind, 'ally');
  assert.ok(link.messageIds.length > 0);

  const event = parsed.events[0];
  assert.ok(event.whenLabel.length > 0);
  assert.ok(event.outcome.length > 0);
  assert.ok(event.messageIds.length > 0);
});

test('экстрактор терпим к ссылкам, приклеенным к тексту без разделителя', () => {
  const clean = parseExtractionOutput(fixtures('extraction-answer.txt'));
  const sloppy = parseExtractionOutput(fixtures('extraction-answer-no-pipe.txt'));

  assert.equal(sloppy.facts.length, clean.facts.length);

  const sloppyNoRefs = sloppy.facts.filter((f) => f.messageIds.length === 0);
  assert.deepEqual(sloppyNoRefs.map((f) => f.text), []);

  for (const fact of sloppy.facts) {
    assert.ok(!/сообщения\s*:/.test(fact.text), `ссылки остались в тексте: ${fact.text}`);
  }
});

test('битый вывод: markdown, нижний регистр ключей, мусор и обрезанный хвост', () => {
  const parsed = parseExtractionOutput(fixtures('extraction-answer-broken.txt'));

  assert.ok(parsed.entities.length >= 1, 'раздел в markdown должен читаться');
  assert.ok(parsed.facts.length >= 2, 'ключи в нижнем регистре должны читаться');
  assert.equal(parsed.links.length, 1);
  assert.equal(parsed.events.length, 1);
  assert.ok(parsed.heroState.length >= 1, 'обрезанная последняя строка не должна ломать раздел');

  assert.equal(parsed.ok, false, 'строка вне формата делает вывод неполным, но не фатальным');
  assert.equal(parsed.rejectedLines.length, 1);
  assert.match(parsed.rejectedLines[0], /не по формату/);
});

test('экстрактор читает ИДЕНТИЧНОСТЬ и участников события (§8.2.4, §8.3)', () => {
  const text = `СУЩНОСТИ:
- npc=Алиса
ИДЕНТИЧНОСТЬ:
- незнакомка => Алиса | сообщения: 62136
- Тень → Страж | сообщения: 40120-40121
ФАКТЫ:
- Алиса | state | представилась у моста | сообщения: 62136
СВЯЗИ:
- Алиса -> Кром | союз | сообщения: 62136
СОБЫТИЕ:
- Встреча у моста | участники: Алиса, Кром | сообщения: 62137
СОСТОЯНИЕ ГГ:
цель: доверять незнакомке`;

  const parsed = parseExtractionOutput(text);

  assert.deepEqual(parsed.identities, [
    { oldName: 'незнакомка', newName: 'Алиса', messageIds: [62136] },
    { oldName: 'Тень', newName: 'Страж', messageIds: [40120, 40121] },
  ]);
  assert.deepEqual(parsed.events[0].participants, ['Алиса', 'Кром']);
  assert.deepEqual(parsed.missingSections, []);
  assert.ok(parsed.ok);

  // ИДЕНТИЧНОСТЬ опциональна: в отрезке мог не представиться никто.
  assert.ok(!REQUIRED_SECTION_KEYS.includes(SECTION_KEYS.identities));
});

test('пустой и мусорный вывод не бросают исключений', () => {
  for (const garbage of ['', '   ', 'я не знаю, что ответить', '{{{"', 'СУЩНОСТИ:\n']) {
    const extraction = parseExtractionOutput(garbage);
    assert.equal(extraction.ok, false);
    const seed = parseSeedOutput(garbage);
    assert.equal(seed.ok, false);
  }
});

test('ОБНОВЛЕНИЯ: правка уже заведенной сущности читается отдельным разделом', () => {
  const text = `СУЩНОСТИ:
ОБНОВЛЕНИЯ:
- незнакомка | дескриптор: Марта, дочь Громиллы, боится гнева отца | сообщения: 119
- Кузница | алиасы: кузня, мастерская | сообщения: 120
ИДЕНТИЧНОСТЬ:
- незнакомка => Марта | сообщения: 119
ФАКТЫ:
- npc=Марта | state | боится, что отец выгонит её | сообщения: 121
СВЯЗИ:
СОБЫТИЯ:
СОСТОЯНИЕ ГГ:`;

  const parsed = parseExtractionOutput(text);

  assert.equal(parsed.updates.length, 2, `правок: ${parsed.updates.length}`);
  assert.deepEqual(parsed.updates[0], {
    name: 'незнакомка',
    descriptor: 'Марта, дочь Громиллы, боится гнева отца',
    aliases: [],
    messageIds: [119],
  });
  assert.deepEqual(parsed.updates[1].aliases, ['кузня', 'мастерская']);
  assert.equal(parsed.updates[1].descriptor, '', 'пустой дескриптор не должен выдумываться из пустоты');
  assert.equal(parsed.rejectedLines.length, 0);
  assert.ok(parsed.ok);

  // ОБНОВЛЕНИЯ опциональны: в отрезке могла не измениться суть ни одной записи.
  assert.ok(!REQUIRED_SECTION_KEYS.includes(SECTION_KEYS.updates));
});

test('заголовки разделов: единственное число и варианты написания приводятся к канону', () => {
  for (const eventKey of ['СОБЫТИЯ', 'СОБЫТИЕ']) {
    const parsed = parseExtractionOutput(
      `СУЩНОСТИ:\nФАКТЫ:\nСВЯЗИ:\n${eventKey}:\n= Ночной пожар | ночь 4 | предшествовало: искра | итог: потушили | участники: Марта | 126\nСОСТОЯНИЕ ГГ:`
    );
    assert.deepEqual(parsed.missingSections, [], `ключ ${eventKey}`);
    assert.equal(parsed.events.length, 1, `ключ ${eventKey}`);
    assert.equal(parsed.events[0].title, 'Ночной пожар');
    assert.equal(parsed.events[0].whenLabel, 'ночь 4');
  }
});

test('план композера: чистый JSON, JSON в обёртке и обрезанный хвост', () => {
  const clean = parseAgentPlanOutput('{"entities":["Марта Ветров"],"read_messages":[40122,40126],"want":{"timeline":["Марта Ветров"],"links":true,"scene_state":false},"notes":"проверить, жив ли Кром"}');
  assert.equal(clean.error, null);
  assert.deepEqual(clean.plan!.readMessages, [40122, 40126]);
  assert.equal(clean.plan!.want.links, true);
  assert.equal(clean.plan!.enough, false);

  const fenced = parseAgentPlanOutput('Вот план:\n```json\n{"entities":["Кром"],"read_messages":[40126]}\n```\n');
  assert.equal(fenced.error, null);
  assert.deepEqual(fenced.plan!.entities, ['Кром']);

  const truncated = parseAgentPlanOutput('{"entities":["Марта Ветров"],"read_messages":[40122,40126],"want":{"timeline":["Марта');
  assert.notEqual(truncated.plan, null, 'обрезанный хвост должен спасаться, а не стошнивать исключение');
  assert.deepEqual(truncated.plan!.readMessages, [40122, 40126]);

  const enough = parseAgentPlanOutput('{"enough": true, "brief":"всё найдено"}');
  assert.equal(enough.plan!.enough, true);
  assert.equal(enough.plan!.enoughBrief, 'всё найдено');

  const garbage = parseAgentPlanOutput('К сожалению, я не могу помочь с этим запросом.');
  assert.equal(garbage.plan, null);
  assert.ok(garbage.error);
});

test('санитайз плана: id только из whitelist, имена только из словаря чата', () => {
  const allowed = new Set([40122, 40123, 40126]);
  const names = new Map([[normalizeName('Марта Ветров'), 'Марта Ветров']]);

  const plan = parseAgentPlanOutput(
    '{"entities":["МАРТА  ВЕТРОВ","Призрачный гонщик","Ветрова"],"read_messages":[40122,999999,40126],"want":{"timeline":["ВЕТРОВ, МАРА"],"links":true,"scene_state":true},"notes":"x"}'
  ).plan!;

  const clean = sanitizeAgentPlan(plan, allowed, names);

  assert.deepEqual(clean.plan.entities, ['Марта Ветров'], 'имя нормализуется к каноническому из словаря');
  assert.deepEqual(clean.plan.readMessages, [40122, 40126], 'выдуманные id отбрасываются');
  assert.deepEqual(clean.rejected.messageIds, [999999]);
  // "Ветрова" - падежная форма того же имени. Специально не разрешаем: ложное
  // слияние соединяет биографии двух NPC (§8.2), а пропуск лишь попросит человека.
  assert.deepEqual(clean.rejected.names.sort(), ['ВЕТРОВ, МАРА', 'Ветрова', 'Призрачный гонщик'].sort());

  const many = parseAgentPlanOutput(`{"read_messages":[${Array.from({ length: 40 }, (_, i) => 100 + i).join(',')}]}`).plan!;
  const wideAllowed = new Set(Array.from({ length: 40 }, (_, i) => 100 + i));
  const clamped = sanitizeAgentPlan(many, wideAllowed, names, { maxMessages: 30 });
  assert.equal(clamped.plan.readMessages.length, 30);
  assert.equal(clamped.truncated.messages, 10);
});

test('нормализация имён и ключи сущностей', () => {
  assert.equal(normalizeName('  Марта   ВЕТРОВ '), 'марта ветров');
  assert.equal(normalizeName('«Ветров, Мара»'), 'ветров мара');
  assert.equal(normalizeName('Ёжка'), 'ежка');
  assert.equal(entityKey('NPC', ' Марта '), entityKey('npc', 'Марта'));
  assert.notEqual(entityKey('npc', 'Марта'), entityKey('location', 'Марта'));
});

test('ссылки на сообщения: диапазоны, списки и потолок', () => {
  assert.deepEqual(parseMessageRefs('40122-40123'), [40122, 40123]);
  assert.deepEqual(parseMessageRefs('62126, 62130'), [62126, 62130]);
  assert.deepEqual(parseMessageRefs('7..9'), [7, 8, 9]);
  assert.deepEqual(parseMessageRefs(''), []);
  assert.deepEqual(parseMessageRefs(undefined), []);
  assert.equal(parseMessageRefs('1-100').length, 50, 'диапазон обязан быть ограничен');
});
