/**
 * Разрешение сущностей (§8.2) - «ахиллесова пята» режима.
 *
 * Модель выдаёт имена; решение, та ли это сущность, принимает сервер. Ложное
 * слияние молча соединяет биографии двух NPC и не обнаруживается годами, поэтому
 * порядок такой, от самого надёжного к самому рискованному:
 *
 * 1. точное совпадение `name_norm` (с приоритетом того же kind);
 * 2. совпадение алиаса;
 * 3. совпадение по первому слову - только если кандидат ровно один;
 * 4. иначе `ambiguous`: факт к сущности не цепляется, а задача уходит в
 *    `rejected` с причиной. Молча угадывать нельзя.
 *
 * Слитая сущность прозрачно перенаправляется в ту, в которую её слили, -
 * иначе старые ссылки начинают показывать в неактивную запись.
 */

import { EntityKind, normalizeName } from './contracts';
import { MemoryEntity, memoryEntities, memoryFacts } from './repository';

export type Resolution =
  | {
      status: 'resolved';
      entity: MemoryEntity;
      how: 'exact' | 'alias' | 'unique_prefix' | 'stem';
      candidates: number;
    }
  | { status: 'ambiguous'; candidates: MemoryEntity[] }
  | { status: 'new'; nameNorm: string };

const tokenOf = (nameNorm: string): string => nameNorm.split(/\s+/)[0] ?? nameNorm;

function redirect(entity: MemoryEntity, depth = 0): MemoryEntity {
  if (entity.status !== 'merged' || !entity.merged_into_id || depth > 4) return entity;
  const target = memoryEntities.byId(entity.merged_into_id);
  return target ? redirect(target, depth + 1) : entity;
}

function rank(candidates: MemoryEntity[], kind?: EntityKind): MemoryEntity[] {
  const active = candidates.filter((entity) => entity.status !== 'archived');
  const byScore = (entity: MemoryEntity): number =>
    (kind && entity.kind === kind ? 0 : 1) * 1000 - entity.salience;
  return [...active].sort((a, b) => byScore(a) - byScore(b));
}

const ENTITY_SCAN_LIMIT = 4000;

/**
 * Одна и та же основа у слов разной длины: «Ветров»/«Ветрова», «брат»/«брата»,
 * «ключ»/«ключа». Сравнение по префиксу длиной min(длина)-1 и не короче трёх
 * символов: русское окончание обычно один-два символа, а на словах короче
 * четырёх такой тест начинает склеивать несвязанное.
 */
export const stemCompatible = (a: string, b: string): boolean => {
  if (a === b) return true;
  const shortest = Math.min(a.length, b.length);
  if (shortest < 3) return false;
  // Для трёхбуквенных слов («лес»/«лесу») префикс вынужденно короткий: само
  // сравнение защищено тем, что применяется только к совпадению всех слов
  // имени сразу, а одиночные имена resolvятся точным токеном.
  const prefix = shortest === 3 ? 2 : Math.max(3, shortest - 1);
  return a.slice(0, prefix) === b.slice(0, prefix);
};

const tokensOf = (nameNorm: string): string[] => nameNorm.split(/[\s-]+/).filter(Boolean);

/**
 * Совпадение по составу имени: тот же набор слов в любом порядке, и каждое
 * слово согласовано по основе. Порядок слов модель меняет часто («Ветров
 * Марта»), падеж окончаний - ещё чаще. Спорные случаи этот уровень не
 * разрешает: если кандидатов больше одного, он возвращает ambiguous.
 */
function matchesTokenProfile(candidate: string, target: string): boolean {
  const cs = tokensOf(candidate);
  const ts = tokensOf(target);
  if (cs.length !== ts.length) return false;

  const used = new Set<number>();
  for (const token of ts) {
    const index = cs.findIndex((candidate, position) => !used.has(position) && stemCompatible(candidate, token));
    if (index < 0) return false;
    used.add(index);
  }
  return true;
}

export function resolveEntityName(chatId: number, name: string, kind?: EntityKind): Resolution {
  const nameNorm = normalizeName(name);
  if (!nameNorm) return { status: 'new', nameNorm: '' };

  // Слитые записи участвуют в поиске: старая ссылка должна приходить к той
  // сущности, в которую её слили, а не в неактивный хвост.
  const pool = memoryEntities.byName(chatId, nameNorm, { includeMerged: true });

  const exact = pool.filter((entity) => entity.name_norm === nameNorm);
  if (exact.length === 1) {
    return { status: 'resolved', entity: redirect(exact[0]), how: 'exact', candidates: 1 };
  }
  if (exact.length > 1) {
    const preferred = kind ? exact.filter((entity) => entity.kind === kind && entity.status !== 'merged') : [];
    if (preferred.length === 1) {
      return { status: 'resolved', entity: redirect(preferred[0]), how: 'exact', candidates: exact.length };
    }
    return { status: 'ambiguous', candidates: rank(exact, kind) };
  }

  const byAlias = pool.filter(
    (entity) => entity.status !== 'merged' && entity.aliases.some((alias) => normalizeName(alias) === nameNorm)
  );
  if (byAlias.length === 1) {
    return { status: 'resolved', entity: redirect(byAlias[0]), how: 'alias', candidates: 1 };
  }
  if (byAlias.length > 1) return { status: 'ambiguous', candidates: rank(byAlias, kind) };

  const active = memoryEntities.list(chatId, { status: 'active', limit: ENTITY_SCAN_LIMIT });

  const single = (
    matcher: (entity: MemoryEntity) => boolean,
    how: 'alias' | 'unique_prefix' | 'stem'
  ): Resolution | null => {
    const found = active.filter(matcher);
    if (found.length === 1) return { status: 'resolved', entity: found[0], how, candidates: 1 };
    if (found.length > 1) return { status: 'ambiguous', candidates: rank(found, kind) };
    return null;
  };

  // Точное совпадение по нормализованному алиасу среди всех активных: пул из
  // byName отбирает алиасы через LIKE, а SQLite не сворачивает регистр для
  // кириллицы (только ASCII) - запись с алиасом «Анастасия» не попадёт в пул
  // кандидатов по запросу «анастасия», и шаг byAlias выше её не увидит.
  // Скан in-memory: `active` уже загружен для шагов префикса/основы. Слитые
  // записи не сканируются: их алиасы всосаны в цель слияния и уже есть в её
  // списке.
  const byAliasScan = single((entity) => entity.aliases.some((alias) => normalizeName(alias) === nameNorm), 'alias');
  if (byAliasScan) return byAliasScan;

  const byFirstToken = single((entity) => tokenOf(entity.name_norm) === nameNorm, 'unique_prefix');
  if (byFirstToken) return byFirstToken;

  const byProfile = single((entity) => matchesTokenProfile(entity.name_norm, nameNorm), 'stem');
  if (byProfile) return byProfile;

  return { status: 'new', nameNorm };
}

/**
 * Словарь имён для промпта экстрактора (§8.2, §11): модель обязана попадать в
 * уже заведённые имена, а не изобретать новые написания.
 */
export function buildNameDictionary(chatId: number, limit = 200): string {
  const entities = memoryEntities.list(chatId, { status: 'active', limit });
  if (!entities.length) return '(сущностей пока нет)';

  const lines = entities.map((entity) => {
    const aliases = entity.aliases.length ? ` | алиасы: ${entity.aliases.join(', ')}` : '';
    // Дескриптор помогает модели узнать описательную запись («незнакомка») и
    // связать её с именем через ИДЕНТИЧНОСТЬ, а не заводить дубль.
    const brief = entity.brief ? ` — ${entity.brief}` : '';
    return `${entity.kind}: ${entity.name}${brief}${aliases}`;
  });

  const counts = new Map<string, number>();
  for (const entity of entities) {
    counts.set(entity.kind, (counts.get(entity.kind) ?? 0) + 1);
  }
  const counters = [...counts.entries()].map(([kind, count]) => `${kind}: ${count}`).join(', ');

  return `${lines.join('\n')}\n(всего по видам - ${counters})`;
}

export interface ProjectedEntity {
  projection: Record<string, string>;
  salience: number;
  openThreads: number;
}

/**
 * Текущая проекция состояния из ленты (§8.1.2): по одному самому свежему
 * активному факту на слот. Считается, а не хранится как истина - истина в ленте.
 */
export function projectEntity(
  entityId: number,
  options: { asOfMessageId?: number | null; nowMs?: number } = {}
): ProjectedEntity {
  const facts = memoryFactsForProjection(entityId, options.asOfMessageId ?? null);

  const projection: Record<string, string> = {};
  for (const fact of facts) {
    if (!projection[fact.kind]) projection[fact.kind] = fact.text;
  }

  const now = options.nowMs ?? Date.now();
  let salience = 0;
  for (const fact of facts) {
    const recency = Math.max(0, 1 - (now - Date.parse(fact.created_at)) / (1000 * 60 * 60 * 24 * 90));
    salience += 0.1 + 0.4 * recency;
  }

  const openThreads = facts.filter((fact) => fact.kind === 'goal' || fact.kind === 'secret').length;

  return { projection, salience: Math.min(10, Number(salience.toFixed(3))), openThreads };
}

function memoryFactsForProjection(entityId: number, asOfMessageId: number | null) {
  return memoryFacts
    .forEntity(entityId, { includeSuperseded: false, limit: 500 })
    .filter((fact) => asOfMessageId === null || fact.as_of_message_id === null || fact.as_of_message_id <= asOfMessageId);
}

export function refreshProjection(chatId: number, entityIds: number[]): void {
  for (const entityId of entityIds) {
    const entity = memoryEntities.byId(entityId);
    if (!entity || entity.chat_id !== chatId) continue;
    const projected = projectEntity(entityId);
    memoryEntities.setProjection(entityId, projected.projection, projected.salience, projected.openThreads);
  }
}

export type EntityKindInput = EntityKind;
