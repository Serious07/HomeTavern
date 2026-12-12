import test from 'node:test';
import assert from 'node:assert/strict';

import db from '../src/config/database';
import {
  memoryEntities,
  memoryEvents,
  memoryFacts,
  memoryJobs,
  memoryLinks,
  memoryPlans,
  memorySeeds,
  memorySuggestions,
} from '../src/memory/repository';
import { buildNameDictionary, projectEntity, refreshProjection, resolveEntityName } from '../src/memory/resolver';
import { memoryEventsHub } from '../src/memory/events';
import { memoryQueue } from '../src/memory/queue';

/**
 * Контур A: репозитории и разрешение сущностей. Это та часть режима, где ошибка
 * не видна в интерфейсе, но через месяц даёт склеенные биографии NPC или факт,
 * переписавший историю (§8.1.2, §8.2).
 */

const owner = db
  .prepare(`INSERT INTO users (username, email, password_hash) VALUES ('repo-test', 'r@t.local', 'x') RETURNING id`)
  .get() as { id: number };
const persona = db
  .prepare('INSERT INTO characters (user_id, name) VALUES (?, ?) RETURNING id')
  .get(owner.id, 'Персонаж репозитория') as { id: number };

let chatCounter = 0;
function newChat(title = 'repo-chat'): number {
  chatCounter += 1;
  const row = db
    .prepare('INSERT INTO chats (user_id, character_id, title, context_mode) VALUES (?, ?, ?, ?) RETURNING id')
    .get(owner.id, persona.id, `${title} ${chatCounter}`, 'memory') as { id: number };
  return row.id;
}

test('сущность заводится один раз, повторный upsert дописывает алиасы и двигает last_seen', () => {
  const chatId = newChat();

  const first = memoryEntities.upsert({
    chatId,
    kind: 'npc',
    name: 'Марта Ветров',
    aliases: ['ведьма'],
    brief: 'странница',
    firstSeenMessageId: 100,
    lastSeenMessageId: 120,
  });
  const second = memoryEntities.upsert({
    chatId,
    kind: 'npc',
    name: 'марта ветров',
    aliases: ['девушка у костра'],
    lastSeenMessageId: 140,
  });

  assert.equal(first.created, true);
  assert.equal(second.created, false, 'нормализация не должна заводить вторую запись');
  assert.equal(second.entity.id, first.entity.id);
  assert.deepEqual(second.entity.aliases.sort(), ['девушка у костра', 'ведьма'].sort());
  assert.equal(second.entity.last_seen_message_id, 140);
  assert.equal(second.entity.first_seen_message_id, 100, 'первое появление не сдвигается');
});

test('правка сущности из раздела ОБНОВЛЕНИЯ: непустой дескриптор заменяет, пустой не затирает', () => {
  const chatId = newChat();

  const seeded = memoryEntities.upsert({ chatId, kind: 'npc', name: 'незнакомка', brief: 'женщина в плаще у кузницы' });
  assert.equal(seeded.created, true);

  const edited = memoryEntities.upsert({ chatId, kind: 'npc', name: 'незнакомка', brief: 'Марта, дочь Громиллы' });
  assert.equal(edited.created, false);
  assert.equal(edited.entity.brief, 'Марта, дочь Громиллы', 'суть записи обновляется, а не накапливается');

  const aliasesOnly = memoryEntities.upsert({ chatId, kind: 'npc', name: 'незнакомка', aliases: ['Марта'] });
  assert.equal(aliasesOnly.entity.brief, 'Марта, дочь Громиллы', 'правка без дескриптора не имеет права стирать прежний');
});

test('разрешение имён: точное, по алиасу, по единственному первому слову', () => {
  const chatId = newChat();
  memoryEntities.upsert({ chatId, kind: 'npc', name: 'Марта Ветров', aliases: ['ведьма'] });
  memoryEntities.upsert({ chatId, kind: 'npc', name: 'Кром Молот', aliases: ['кузнец'] });

  const reordered = resolveEntityName(chatId, 'Ветров Марта', 'npc');
  assert.ok(reordered.status === 'resolved' && reordered.how === 'stem', 'перестановка слов - то же лицо');
  assert.equal(reordered.status === 'resolved' ? reordered.entity.name : '', 'Марта Ветров');

  const alias = resolveEntityName(chatId, 'ведьма');
  assert.equal(alias.status, 'resolved');
  assert.equal(alias.status === 'resolved' ? alias.entity.name : '', 'Марта Ветров');
  assert.equal(alias.status === 'resolved' ? alias.how : '', 'alias');

  const prefix = resolveEntityName(chatId, 'марта');
  assert.equal(prefix.status, 'resolved', 'единственный кандидат по первому слову берётся');
  assert.equal(prefix.status === 'resolved' ? prefix.entity.name : '', 'Марта Ветров');

  const fresh = resolveEntityName(chatId, 'Капитан Рыж');
  assert.equal(fresh.status, 'new');
});

test('разрешение по основе слова: падежные окончания не плодят дублей', () => {
  const chatId = newChat();
  memoryEntities.upsert({ chatId, kind: 'npc', name: 'брат Галеф' });

  for (const variant of ['брата Галефа', 'брату Галеф', 'Брат Галефа']) {
    const resolved = resolveEntityName(chatId, variant, 'npc');
    assert.equal(resolved.status === 'resolved' ? resolved.entity.name : resolved.status, 'брат Галеф', variant);
  }
});

test('разрешение не угадывает: два кандидата - ambiguous, факт не цепляется', () => {
  const chatId = newChat();
  memoryEntities.upsert({ chatId, kind: 'npc', name: 'Тень Восточная' });
  memoryEntities.upsert({ chatId, kind: 'npc', name: 'Тень Западная' });

  const ambiguous = resolveEntityName(chatId, 'тень');
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.status === 'ambiguous' ? ambiguous.candidates.length : 0, 2);
});

test('разрешение по алиасу не зависит от регистра: кириллица не проскальзывает сквозь LIKE SQLite', () => {
  const chatId = newChat();
  memoryEntities.upsert({ chatId, kind: 'npc', name: 'Громилла', aliases: ['Анастасия'] });

  // LIKE в SQLite сворачивает регистр только для ASCII: aliases LIKE
  // '%анастасия%' не сматчит «Анастасия», запись не попадёт в пул byName,
  // и шаг byAlias по пулу её не увидит - скан активных это добирает.
  // (LIKE in SQLite case-folds ASCII only: aliases LIKE '%анастасия%' won't
  // match "Анастасия", the record won't enter the byName pool - the active
  // rescan picks it up.)
  const resolved = resolveEntityName(chatId, 'анастасия');
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.status === 'resolved' ? resolved.entity.name : null, 'Громилла');
  assert.equal(resolved.status === 'resolved' ? resolved.how : null, 'alias');

  // Двусмысленность по-прежнему не угадывается: две сущности с одним
  // алиасом в разном регистре - ambiguous, а не «первый попавшийся».
  // (Ambiguity is still not guessed: two entities with the same alias in
  // different case - ambiguous, not "the first one found".)
  const chatId2 = newChat();
  memoryEntities.upsert({ chatId: chatId2, kind: 'npc', name: 'Альфа', aliases: ['Свидетель'] });
  memoryEntities.upsert({ chatId: chatId2, kind: 'npc', name: 'Бета', aliases: ['СВИДЕТЕЛЬ'] });
  const ambiguous = resolveEntityName(chatId2, 'свидетель');
  assert.equal(ambiguous.status, 'ambiguous');
});

test('лента фактов: обновление state перекрывает, а не переписывает (§8.1.2)', () => {
  const chatId = newChat();
  const { entity } = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Исольд' });

  const before = memoryFacts.append({
    chatId,
    entityId: entity.id,
    kind: 'state',
    text: 'лечит ожог без спросу',
    messageIds: [10, 11],
  });
  const after = memoryFacts.append({
    chatId,
    entityId: entity.id,
    kind: 'state',
    text: 'лечит ожог только за медальон',
    messageIds: [40],
  });

  assert.equal(before.supersededFactId, null);
  assert.equal(after.supersededFactId, before.fact.id);

  const old = memoryFacts.byId(before.fact.id)!;
  assert.equal(old.status, 'superseded', 'старый факт обязан остаться в базе');
  assert.equal(old.text, 'лечит ожог без спросу', 'текст исторической строки не меняется');
  assert.equal(after.fact.supersedes_fact_id, before.fact.id);

  const active = memoryFacts.forEntity(entity.id);
  assert.equal(active.length, 1);
  assert.equal(active[0].text, 'лечит ожог только за медальон');

  const history = memoryFacts.forEntity(entity.id, { includeSuperseded: true });
  assert.equal(history.length, 2);
});

test('обратный индекс факт↔сообщение: инвалидация по правке находит все факты', () => {
  const chatId = newChat();
  const { entity } = memoryEntities.upsert({ chatId, kind: 'item', name: 'медальон без имени' });

  const a = memoryFacts.append({ chatId, entityId: entity.id, kind: 'possession', text: 'у ГГ', messageIds: [7, 8] });
  const b = memoryFacts.append({ chatId, entityId: entity.id, kind: 'trait', text: 'на обороте стёрто имя', messageIds: [9] });

  assert.deepEqual(
    memoryFacts.forMessage(8).map((fact) => fact.id).sort((x, y) => x - y),
    [a.fact.id]
  );

  const retracted = memoryFacts.retractForMessage(9);
  assert.equal(retracted, 1);
  assert.equal(memoryFacts.byId(b.fact.id)!.status, 'retracted');
  assert.notEqual(memoryFacts.byId(b.fact.id)!.text, null, 'ретракт не стирает текст');
});

test('привязки фактов переживают удаление чата каскадом, висячих ссылок нет', () => {
  const chatId = newChat();
  const { entity } = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Лира Пепел' });
  const fact = memoryFacts.append({ chatId, entityId: entity.id, kind: 'goal', text: 'молчать', messageIds: [3] });

  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM memory_fact_refs WHERE fact_id = ?').get(fact.fact.id).c, 1);

  db.prepare('DELETE FROM chats WHERE id = ?').run(chatId);

  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM memory_fact_refs WHERE fact_id = ?').get(fact.fact.id).c, 0);
});

test('связи: видны в обе стороны и различают направление', () => {
  const chatId = newChat();
  const marfa = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Марта Ветров' }).entity;
  const crome = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Кром Молот' }).entity;

  memoryLinks.add({
    chatId,
    fromEntityId: marfa.id,
    toEntityId: crome.id,
    kind: 'betrayed',
    asOfMessageId: 500,
    messageIds: [500],
  });

  const fromMarfa = memoryLinks.forEntity(marfa.id);
  const fromCrome = memoryLinks.forEntity(crome.id);

  assert.equal(fromMarfa.length, 1);
  assert.equal(fromMarfa[0].direction, 'out');
  assert.equal(fromCrome.length, 1);
  assert.equal(fromCrome[0].direction, 'in');
});

test('событие заводится сущностью kind=event с клеем причинности и фактом-ссылкой', () => {
  const chatId = newChat();
  const marfa = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Марта Ветров' }).entity;

  const created = memoryEvents.add({
    chatId,
    title: 'Предательство у башни',
    whenLabel: 'ночь 4',
    leadUp: 'сделка у весов',
    outcome: 'Кром узнал правду',
    participantIds: [marfa.id],
    asOfMessageId: 600,
    messageIds: [599, 600],
  });

  const event = memoryEntities.byId(created.entityId)!;
  assert.equal(event.kind, 'event');

  const timeline = memoryEvents.timeline(chatId);
  assert.equal(timeline.length, 1);
  assert.equal(timeline[0].when_label, 'ночь 4');
  assert.deepEqual(timeline[0].participants, [marfa.id]);

  const facts = memoryFacts.forEntity(event.id);
  assert.ok(facts.some((fact) => fact.kind === 'event_ref'), 'событие обязано иметь факт-ссылку');
});

test('разрешение сущностей: слияние обратимо и не оставляет активных следов', () => {
  const chatId = newChat();
  const insMsg = db.prepare('INSERT INTO messages (chat_id, role, content, hidden) VALUES (?, ?, ?, 0)');
  const m1 = Number(insMsg.run(chatId, 'user', 'реплика про выпивку').lastInsertRowid);
  const primary = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Кром Молот' }).entity;
  const duplicate = memoryEntities.upsert({ chatId, kind: 'npc', name: 'кузнец Кром' }).entity;
  const fact = memoryFacts.append({ chatId, entityId: duplicate.id, kind: 'state', text: 'пьёт', messageIds: [m1] });

  const merged = memoryEntities.merge(duplicate.id, primary.id);
  assert.equal(merged.ok, true);
  assert.equal(memoryEntities.byId(duplicate.id)!.status, 'merged');
  assert.ok(
    memoryEntities.byId(primary.id)!.aliases.includes('кузнец Кром'),
    'имя слитой сущности становится алиасом, иначе старые ссылки теряются'
  );
  assert.equal(memoryFacts.forEntity(duplicate.id).length, 0, 'факты слитой сущности уходят из активных');

  const resolved = resolveEntityName(chatId, 'кузнец Кром');
  assert.equal(resolved.status === 'resolved' ? resolved.entity.id : null, primary.id, 'слияние прозрачно');

  assert.equal(memoryEntities.unmerge(duplicate.id).ok, true);
  assert.equal(memoryEntities.byId(duplicate.id)!.status, 'active');
  assert.equal(
    memoryFacts.byId(fact.fact.id)!.status,
    'active',
    'unmerge возвращает слитые merge-ем факты обратно в ленту (§8.2.5)'
  );
});

test('unmerge возвращает только merge-снятое: история ленты и скрытый источник не воскресают', () => {
  const chatId = newChat();
  const insMsg = db.prepare('INSERT INTO messages (chat_id, role, content, hidden) VALUES (?, ?, ?, 0)');
  const m1 = Number(insMsg.run(chatId, 'user', 'первая').lastInsertRowid);
  const m2 = Number(insMsg.run(chatId, 'assistant', 'вторая').lastInsertRowid);
  const m3 = Number(insMsg.run(chatId, 'user', 'третья').lastInsertRowid);

  const a = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Свидетель А' }).entity;
  const b = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Свидетель Б' }).entity;
  memoryLinks.add({ chatId, fromEntityId: a.id, toEntityId: b.id, kind: 'knows', asOfMessageId: m3, messageIds: [m3] });

  // Лента state: старый факт вытесняется новым ЗАМЕНОЙ (merge_superseded=0) -
  // это история ленты, а не след слияния.
  // (State ribbon: the old fact is superseded by REPLACEMENT (merge_superseded=0) -
  // this is ribbon history, not a merge trace.)
  memoryFacts.append({ chatId, entityId: a.id, kind: 'state', text: 'старое состояние', messageIds: [m1] });
  const fresh = memoryFacts.append({ chatId, entityId: a.id, kind: 'state', text: 'новое состояние', messageIds: [m2] });
  // Факт на m3: его снимет merge, а m3 скроем до unmerge.
  // (Fact on m3: merge will remove it, and m3 will be hidden before unmerge.)
  const mergeFact = memoryFacts.append({ chatId, entityId: a.id, kind: 'trait', text: 'черта', messageIds: [m3] });

  memoryEntities.merge(a.id, b.id);
  db.prepare('UPDATE messages SET hidden = 1 WHERE id = ?').run(m3);
  memoryEntities.unmerge(a.id);

  assert.equal(
    memoryFacts.byId(fresh.fact.id)!.status,
    'active',
    'факт, снятый merge-ем, вернулся: его источник видим'
    // (The fact removed by merge came back: its source is visible.)
  );
  assert.equal(
    memoryFacts.byId(mergeFact.fact.id)!.status,
    'superseded',
    'скрытый источник во время слияния блокирует возврат факта'
    // (A hidden source during merge blocks the fact from returning.)
  );
  const oldState = memoryFacts.forEntity(a.id, { includeSuperseded: true }).find((f) => f.text === 'старое состояние');
  assert.equal(oldState!.status, 'superseded', 'вытесненный ЗАМЕНОЙ факт остаётся историей ленты');
  // (A fact superseded by REPLACEMENT remains as ribbon history.)
  assert.ok(
    memoryLinks.forEntity(a.id).length >= 1,
    'связь, снятая merge-ем, возвращается безусловно: у связей нет индекса ссылок на сообщения'
    // (A link removed by merge is returned unconditionally: links have no index of references to messages.)
  );
});

test('проекция считается из ленты: свежий факт на слот, старые не попадают', () => {
  const chatId = newChat();
  const { entity } = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Вдовиха Соня' });

  memoryFacts.append({ chatId, entityId: entity.id, kind: 'state', text: 'сдаёт комнату под лестницей', messageIds: [1] });
  memoryFacts.append({ chatId, entityId: entity.id, kind: 'state', text: 'отказывает братству в ночлеге', messageIds: [2] });
  memoryFacts.append({ chatId, entityId: entity.id, kind: 'goal', text: 'не остаться одной', messageIds: [3] });

  const projected = projectEntity(entity.id);
  assert.equal(projected.projection.state, 'отказывает братству в ночлеге');
  assert.equal(projected.projection.goal, 'не остаться одной');
  assert.ok(projected.salience > 0);
  assert.equal(projected.openThreads, 1);

  refreshProjection(chatId, [entity.id]);
  const stored = memoryEntities.byId(entity.id)!;
  assert.equal(stored.state_projection?.state, 'отказывает братству в ночлеге');
  assert.ok(stored.salience > 0);
});

test('словарь имён для экстрактора перечисляет алиасы и счётчики по видам', () => {
  const chatId = newChat();
  memoryEntities.upsert({ chatId, kind: 'npc', name: 'Марта Ветров', aliases: ['ведьма'] });
  memoryEntities.upsert({ chatId, kind: 'location', name: 'башня Ворон' });

  const dictionary = buildNameDictionary(chatId);
  assert.match(dictionary, /npc: Марта Ветров \| алиасы: ведьма/);
  assert.match(dictionary, /location: башня Ворон/);
  assert.match(dictionary, /всего по видам -[^)]*npc: 1/);
  assert.match(dictionary, /всего по видам -[^)]*location: 1/);
  assert.match(buildNameDictionary(newChat()), /сущностей пока нет/);
});

test('очередь: дедупликация, порядок выбора, claim ровно один раз', () => {
  const chatId = newChat();

  const first = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'extract', dedupe: true });
  const duplicate = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'extract', dedupe: true });
  assert.ok(first);
  assert.equal(duplicate, null, 'вторая такая же незавершённая задача не заводится');

  const later = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'brief', runAfterMs: 60_000 });
  assert.ok(later);

  const next = memoryJobs.pickNext();
  assert.ok(next, 'есть готовая задача');
  assert.equal(next!.id, first!.id, 'первой берётся задача без паузы');

  assert.equal(memoryJobs.claim(first!.id), true);
  assert.equal(memoryJobs.claim(first!.id), false, 'задачу не возьмут дважды');
  assert.equal(memoryJobs.byId(first!.id)!.status, 'running');
});

test('очередь: преэмепция в paused с checkpoint и возврат в queued (§12)', () => {
  const chatId = newChat();
  const job = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'backfill', payload: { from: 1 } })!;
  memoryJobs.claim(job.id);
  memoryJobs.setCheckpoint(job.id, { lastMessageId: 4210 });

  const pausedCount = memoryJobs.pause(chatId);
  assert.equal(pausedCount, 1);
  const paused = memoryJobs.byId(job.id)!;
  assert.equal(paused.status, 'paused');
  assert.deepEqual(paused.checkpoint, { lastMessageId: 4210 }, 'точка продолжения обязана сохраниться');

  assert.equal(memoryJobs.resume(chatId, 5_000), 1);
  const resumed = memoryJobs.byId(job.id)!;
  assert.equal(resumed.status, 'queued');
  assert.deepEqual(resumed.checkpoint, { lastMessageId: 4210 }, 'resume не стирает checkpoint');
  assert.equal(memoryJobs.pickNext()?.id ?? job.id, job.id);
});

test('очередь: сироты после падения процесса возвращаются в queued', () => {
  const chatId = newChat();
  const job = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'project' })!;
  memoryJobs.claim(job.id);

  assert.ok(memoryJobs.recoverOrphanRunning() >= 1);
  assert.equal(memoryJobs.byId(job.id)!.status, 'queued');
});

test('статистика задач по чату не путает статусы', () => {
  const chatId = newChat();
  const a = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'extract' })!;
  memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'brief' });
  memoryJobs.claim(a.id);
  memoryJobs.complete(a.id);
  const failed = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'reseed' })!;
  memoryJobs.claim(failed.id);
  memoryJobs.fail(failed.id, 'эндпоинт недоступен');

  const stats = memoryJobs.stats(chatId);
  assert.equal(stats.done, 1);
  assert.equal(stats.failed, 1);
  assert.equal(stats.queued, 1);
  assert.equal(stats.total, 3);
});

test('план композера сохраняется целиком и читается последним', () => {
  const chatId = newChat();

  const plan = memoryPlans.create({
    chatId,
    userMessageId: 900,
    composer: { entities: ['Марта Ветров'], iterations: 2 },
    injected: { entities: [{ id: 1, name: 'Марта Ветров', reason: 'упомянута' }], rejected: [] },
    tokensMemory: 1200,
    tokensWindow: 2600,
  });
  memoryPlans.create({
    chatId,
    userMessageId: 910,
    composer: { entities: [] },
    injected: { entities: [] },
    fallbackReason: 'iterations',
  });

  const latest = memoryPlans.latest(chatId)!;
  assert.equal(latest.user_message_id, 910);
  assert.equal(latest.fallback_reason, 'iterations');
  assert.equal(latest.composer_json.entities.length, 0);

  const history = memoryPlans.history(chatId);
  assert.equal(history.length, 2);
  assert.equal(history[0].id, latest.id);

  const stats = memoryPlans.fallbackStats(chatId);
  assert.deepEqual(stats, { total: 2, fallbacks: 1 });

  assert.equal(plan.tokens_memory, 1200);
});

test('сид: версия растёт, лок фиксирует выбор и прописывает чату', () => {
  const chatId = newChat();

  const draft = memorySeeds.create({
    chatId,
    promptText: 'мир такой-то',
    promptHash: 'hash-1',
    sources: { card: 'карта', hero: 'ГГ' },
    sourcesHash: 'src-1',
    droppedRules: ['правило про луну'],
    model: 'Qwen3.8-27B-exl3-4bpw',
  });
  assert.equal(draft.status, 'draft');
  assert.equal(draft.version, 1);
  assert.deepEqual(draft.dropped_rules, ['правило про луну']);

  const second = memorySeeds.create({
    chatId,
    promptText: 'мир такой-то, уточнено',
    promptHash: 'hash-2',
    sources: { card: 'карта', hero: 'ГГ' },
    sourcesHash: 'src-2',
  });
  assert.equal(second.version, 2);
  assert.equal(memorySeeds.current(chatId)!.id, second.id);
  assert.equal(memorySeeds.locked(chatId), null, 'пока нет зафиксированного');

  memorySeeds.lock(draft.id);
  assert.equal(memorySeeds.locked(chatId)!.id, draft.id);
  assert.equal((db.prepare('SELECT memory_seed_id AS id FROM chats WHERE id = ?').get(chatId) as { id: number }).id, draft.id);

  memorySeeds.updatePrompt(draft.id, 'правь руками', 'hash-3');
  assert.equal(memorySeeds.byId(draft.id)!.status, 'draft', 'ручная правка снимает лок (§5.3)');
});

test('переименование сохраняет прежнее имя алиасом и отказывает на занятое (§8.2.4)', () => {
  const chatId = newChat();
  const anon = memoryEntities.upsert({ chatId, kind: 'npc', name: 'незнакомка', aliases: ['девушка у костра'] }).entity;

  const renamed = memoryEntities.rename(anon.id, 'Алиса', ['незнакомка']);
  assert.equal(renamed.ok, true);
  assert.equal(renamed.entity!.name, 'Алиса');
  assert.ok(renamed.entity!.aliases.includes('незнакомка'), 'прежнее имя остаётся алиасом');
  assert.ok(renamed.entity!.aliases.includes('девушка у костра'));

  const byAlias = resolveEntityName(chatId, 'незнакомка', 'npc');
  assert.equal(byAlias.status === 'resolved' ? byAlias.entity.id : null, anon.id, 'старое имя ведёт к той же записи');

  memoryEntities.upsert({ chatId, kind: 'npc', name: 'Виктор' });
  const clash = memoryEntities.rename(anon.id, 'Виктор');
  assert.equal(clash.ok, false, 'занятое имя - это слияние, а не переименование');
  assert.match(clash.error!, /занято/);
});

test('хронология сущности: события по обратному индексу участников, свежие сверху (§8.3)', () => {
  const chatId = newChat();
  const hero = memoryEntities.upsert({ chatId, kind: 'hero', name: 'ГГ' }).entity;
  const npc = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Алиса' }).entity;

  memoryEvents.add({ chatId, title: 'Знакомство у моста', participantIds: [hero.id, npc.id], asOfMessageId: 100, messageIds: [100] });
  memoryEvents.add({ chatId, title: 'Ссора', participantIds: [npc.id], asOfMessageId: 200, messageIds: [200] });

  assert.deepEqual(memoryEvents.forEntity(hero.id).map((e) => e.name), ['Знакомство у моста'], 'ГГ был только на знакомстве');
  assert.deepEqual(memoryEvents.forEntity(npc.id).map((e) => e.name), ['Ссора', 'Знакомство у моста']);
});

test('предложения: дедуп незакрытого подозрения, список pending и статус', () => {
  const chatId = newChat();
  const a = memoryEntities.upsert({ chatId, kind: 'npc', name: 'незнакомка' }).entity;
  const b = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Алиса' }).entity;

  const first = memorySuggestions.add({ chatId, kind: 'merge', entityId: a.id, targetEntityId: b.id, reason: 'возможно, одно лицо', messageIds: [10, 11] });
  assert.ok(first);
  const again = memorySuggestions.add({ chatId, kind: 'merge', entityId: a.id, targetEntityId: b.id, messageIds: [12] });
  assert.equal(again!.id, first!.id, 'то же незакрытое подозрение не плодится на каждый проход');
  assert.deepEqual(again!.message_ids, [10, 11]);

  assert.equal(memorySuggestions.list(chatId).length, 1);
  memorySuggestions.setStatus(first!.id, 'dismissed');
  assert.equal(memorySuggestions.byId(first!.id)!.status, 'dismissed');
  assert.equal(memorySuggestions.list(chatId).length, 0, 'после закрытия в pending пусто');

  const againAfter = memorySuggestions.add({ chatId, kind: 'merge', entityId: a.id, targetEntityId: b.id });
  assert.notEqual(againAfter!.id, first!.id, 'после закрытия подозрение можно завести заново');
});

test('откат/возврат факта по скрытию: show поднимает retracted, hide отзывает (§16)', () => {
  const chatId = newChat();
  const insMsg = db.prepare('INSERT INTO messages (chat_id, role, content, hidden) VALUES (?, ?, ?, 0)');
  const m1 = Number(insMsg.run(chatId, 'user', 'первая реплика').lastInsertRowid);
  const m2 = Number(insMsg.run(chatId, 'assistant', 'ответ').lastInsertRowid);
  const { entity } = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Свидетель' });

  const single = memoryFacts.append({ chatId, entityId: entity.id, kind: 'state', text: 'видел всё', messageIds: [m1] });
  const double = memoryFacts.append({ chatId, entityId: entity.id, kind: 'trait', text: 'опора на два', messageIds: [m1, m2] });

  db.prepare('UPDATE messages SET hidden = 1 WHERE id = ?').run(m1);
  assert.ok(memoryFacts.retractForMessage(m1) >= 2);
  assert.equal(memoryFacts.byId(single.fact.id)!.status, 'retracted');

  db.prepare('UPDATE messages SET hidden = 0 WHERE id = ?').run(m1);
  assert.equal(memoryFacts.restoreForMessage(m1), 2, 'оба факта возвращаются, когда ссылки снова видны');
  assert.equal(memoryFacts.byId(single.fact.id)!.status, 'active');
  assert.equal(memoryFacts.byId(double.fact.id)!.status, 'active');

  db.prepare('UPDATE messages SET hidden = 1 WHERE id = ?').run(m2);
  memoryFacts.retractForMessage(m2);
  assert.equal(memoryFacts.byId(double.fact.id)!.status, 'retracted');
  assert.equal(memoryFacts.restoreForMessage(m2), 0, 'пока m2 скрыт, факт на нём не возвращается');
  assert.equal(memoryFacts.byId(single.fact.id)!.status, 'active', 'одиночный факт на видимом m1 не затронут');
});

test('hide не трогает superseded-факты: show не воскрешает вытесненное состояние', () => {
  const chatId = newChat();
  const insMsg = db.prepare('INSERT INTO messages (chat_id, role, content, hidden) VALUES (?, ?, ?, 0)');
  const m1 = Number(insMsg.run(chatId, 'user', 'первое состояние').lastInsertRowid);
  const m2 = Number(insMsg.run(chatId, 'assistant', 'второе состояние').lastInsertRowid);
  const { entity } = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Свидетель' });

  // Лента вытесняет старый state новым: F1 уходит в superseded ЗАМЕНОЙ,
  // а не слиянием (merge_superseded=0).
  // (The ribbon supersedes the old state with the new: F1 goes to superseded
  // by REPLACEMENT, not by merge.)
  const old = memoryFacts.append({ chatId, entityId: entity.id, kind: 'state', text: 'старое состояние', messageIds: [m1] });
  const fresh = memoryFacts.append({ chatId, entityId: entity.id, kind: 'state', text: 'новое состояние', messageIds: [m2] });
  assert.equal(memoryFacts.byId(old.fact.id)!.status, 'superseded');

  // Скрытие источника уже вытесненного факта не должно его трогать:
  // иначе show вернул бы два активных state на один слот.
  // (Hiding the source of an already-superseded fact must not touch it:
  // otherwise show would bring back two active states for one slot.)
  db.prepare('UPDATE messages SET hidden = 1 WHERE id = ?').run(m1);
  assert.equal(memoryFacts.retractForMessage(m1), 0, 'superseded-строка не отзывается');
  assert.equal(memoryFacts.byId(old.fact.id)!.status, 'superseded');

  db.prepare('UPDATE messages SET hidden = 0 WHERE id = ?').run(m1);
  assert.equal(memoryFacts.restoreForMessage(m1), 0, 'restore поднимает только retracted');
  assert.equal(memoryFacts.byId(old.fact.id)!.status, 'superseded', 'вытесненный заменой факт остаётся историей ленты');
  assert.equal(memoryFacts.byId(fresh.fact.id)!.status, 'active');
});

test('счёт активных сущностей идёт через COUNT и не включает merged', () => {
  const chatId = newChat();
  memoryEntities.upsert({ chatId, kind: 'npc', name: 'Альфа' });
  memoryEntities.upsert({ chatId, kind: 'npc', name: 'Бета' });
  const dup = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Дубль' }).entity;
  const keep = memoryEntities.upsert({ chatId, kind: 'npc', name: 'Гамма' }).entity;

  assert.equal(memoryEntities.countActive(chatId), 4);
  memoryEntities.merge(dup.id, keep.id);
  assert.equal(memoryEntities.countActive(chatId), 3, 'слитая сущность уходит из активных');
});

// === Жизненный цикл paused-задач (§12: «продолжится в простое») ===
//
// Пауза без продуманного подъёма - мёртвый тупик: queued-задача, снятая в
// paused, навсегда блокирует dedupe-постановку новой задачи того же вида, а
// прерванная на середине бэкфилл-догонка помечалась complete() как done - и
// остаток истории некому было дочитывать. Тесты держат три правила: причину
// паузы снимает только уполномоченный подъём; paused на середине выполнения
// не превращается в done; подъём в простое не трогает чужие чаты.

/** Очистка очереди между тестами жизненного цикла: тик выбирает ГЛОБАЛЬНО
 *  первую queued-задачу, и остатки предыдущих тестов перехватили бы
 *  выполнение вместо задачи теста. */
function drainJobs(): void {
  db.prepare("UPDATE memory_jobs SET status = 'done' WHERE status <> 'done'").run();
}

test('очередь: resume с фильтром причин снимает только указанные paused', () => {
  const chatId = newChat();
  const preempted = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'project' })!;
  const manual = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'project' })!;
  const unwatched = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'project' })!;
  for (const job of [preempted, manual, unwatched]) memoryJobs.claim(job.id);
  memoryJobs.pause(chatId, undefined, 'preempt');
  db.prepare("UPDATE memory_jobs SET pause_reason = 'manual' WHERE id = ?").run(manual.id);
  db.prepare("UPDATE memory_jobs SET pause_reason = 'unwatched' WHERE id = ?").run(unwatched.id);

  // Возврат наблюдателя снимает preempt- и unwatched-паузы, ручную - нет.
  // (Viewer return lifts preempt and unwatched pauses, not the manual one.)
  assert.equal(memoryJobs.resume(chatId, 0, ['preempt', 'unwatched']), 2);
  assert.equal(memoryJobs.byId(preempted.id)!.status, 'queued');
  assert.equal(memoryJobs.byId(unwatched.id)!.status, 'queued');
  assert.equal(memoryJobs.byId(manual.id)!.status, 'paused', 'ручную паузу возврат вкладки не снимает');

  // Явный resume без фильтра снимает всё остальное.
  // (Explicit resume without filter lifts everything else.)
  assert.equal(memoryJobs.resume(chatId, 0), 1);
  assert.equal(memoryJobs.byId(manual.id)!.status, 'queued');
});

test('очередь: idle-resume поднимает preempt и легаси-NULL, не трогая manual/unwatched', () => {
  drainJobs();
  const chatId = newChat();
  const auto = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'project' })!;
  const legacy = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'project' })!;
  const manual = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'project' })!;
  const unwatched = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'project' })!;
  for (const job of [auto, legacy, manual, unwatched]) memoryJobs.claim(job.id);
  memoryJobs.pause(chatId, undefined, 'preempt');
  // Легаси-строка: поставлена на паузу до введения колонки (NULL).
  // (Legacy row: paused before the column was introduced (NULL).)
  db.prepare('UPDATE memory_jobs SET pause_reason = NULL WHERE id = ?').run(legacy.id);
  db.prepare("UPDATE memory_jobs SET pause_reason = 'manual' WHERE id = ?").run(manual.id);
  db.prepare("UPDATE memory_jobs SET pause_reason = 'unwatched' WHERE id = ?").run(unwatched.id);

  const resumed = memoryQueue.resumeIdle();
  assert.ok(resumed >= 2, `preempt и легаси-NULL поднимаются автоматически (resumed=${resumed})`);
  // (preempt and legacy NULL are resumed automatically.)
  assert.equal(memoryJobs.byId(auto.id)!.status, 'queued');
  assert.equal(memoryJobs.byId(legacy.id)!.status, 'queued', 'NULL-причина трактуется как preempt');
  // (NULL reason is treated as preempt.)
  assert.equal(memoryJobs.byId(manual.id)!.status, 'paused', 'ручная пауза ждёт кнопки');
  // (manual pause waits for the button.)
  assert.equal(memoryJobs.byId(unwatched.id)!.status, 'paused', 'unwatched ждёт возврата вкладки');
  // (unwatched waits for tab return.)

  // Кнопка «Возобновить» (resume без фильтра) снимает и ручную паузу.
  // (The "Resume" button (resume without filter) also lifts the manual pause.)
  memoryQueue.resume(chatId);
  assert.equal(memoryJobs.byId(manual.id)!.status, 'queued');
  assert.equal(memoryJobs.byId(unwatched.id)!.status, 'queued');
});

test('очередь: задача, снятая в paused на середине execute, не помечается done', async () => {
  drainJobs();
  const chatId = newChat();
  const job = memoryJobs.enqueue({ chatId, userId: owner.id, kind: 'project' })!;

  // Подписчик на job.started снимает задачу в paused «посреди выполнения»:
  // execute('project') преэмепцию не проверяет, а тик - статус после неё.
  // (A subscriber on job.started removes the task to paused "mid-execution":
  // execute('project') does not check for preemption, but the tick does.)
  let pausedOnce = false;
  const unsubscribe = memoryEventsHub.subscribe(chatId, (event) => {
    if (event.type === 'job.started' && !pausedOnce) {
      pausedOnce = true;
      memoryJobs.pause(chatId, undefined, 'preempt');
    }
  });
  try {
    await memoryQueue.tick();
  } finally {
    unsubscribe();
  }
  assert.equal(
    memoryJobs.byId(job.id)!.status,
    'paused',
    'снятая на полпути задача остаётся paused, а не done - checkpoint не стёрт'
    // (a task removed midway stays paused, not done - checkpoint not erased.)
  );

  // Подъём в простое возвращает её в очередь и доводит до конца.
  // (Idle resume returns it to the queue and completes it.)
  await memoryQueue.tick();
  assert.equal(memoryJobs.byId(job.id)!.status, 'done');
});
