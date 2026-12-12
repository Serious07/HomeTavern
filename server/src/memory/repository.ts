/**
 * Репозитории режима «Память» (§10 схемы, §8 записи).
 *
 * Правила, которые держит этот файл, а не вызывающий код:
 *
 * - лента фактов только дополняется: обновление = новый факт +
 *   `supersedes_fact_id` + старый уходит в `superseded` (§8.1.2). Правки
 *   исторических строк нет нигде;
 * - `source_message_ids` пишется вместе с фактом и в обратный индекс
 *   `memory_fact_refs` сразу, одной транзакцией - иначе инвалидация по правке
 *   сообщения (§16) молча пропускает факты;
 * - сущность определяется по `UNIQUE (chat_id, kind, name_norm)`; слияние -
 *   `status='merged'` + `merged_into_id`, обратимо (§8.2.5).
 */

import db from '../config/database';
import { EntityKind, normalizeName } from './contracts';

export type FactKind = 'state' | 'relation' | 'trait' | 'possession' | 'goal' | 'secret' | 'event_ref';
export type JobKind = 'extract' | 'backfill' | 'brief' | 'reseed' | 'project' | 'compose';
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'paused';
/**
 * Причина paused-задачи - от неё зависит, кто имеет право её поднять:
 * - `preempt` (и NULL - строки до введения колонки): автоматический подъём
 *   в простое, пока чат не генерит (queue.resumeIdle);
 * - `unwatched`: чат остался без вкладок - подъём только при возврате
 *   наблюдателя (SSE-подключение);
 * - `manual`: явная пауза пользователя - только явный resume (кнопка/API).
 */
export type JobPauseReason = 'preempt' | 'unwatched' | 'manual';

export interface MemoryEntity {
  id: number;
  chat_id: number;
  kind: string;
  name: string;
  name_norm: string;
  aliases: string[];
  brief: string | null;
  profile: string | null;
  profile_en: string | null;
  state_projection: Record<string, string> | null;
  salience: number;
  open_threads: number;
  first_seen_message_id: number | null;
  last_seen_message_id: number | null;
  status: string;
  merged_into_id: number | null;
  source: string;
}

export interface MemoryFact {
  id: number;
  chat_id: number;
  entity_id: number;
  kind: string;
  text: string;
  text_en: string | null;
  as_of_message_id: number | null;
  source_message_ids: number[];
  confidence: number;
  overridable: number;
  supersedes_fact_id: number | null;
  status: string;
  created_at: string;
}

export interface UpsertEntityInput {
  chatId: number;
  kind: EntityKind;
  name: string;
  aliases?: string[];
  brief?: string;
  profile?: string;
  source?: 'auto' | 'card' | 'manual' | 'copy';
  sourceHash?: string;
  firstSeenMessageId?: number | null;
  lastSeenMessageId?: number | null;
}

export interface AppendFactInput {
  chatId: number;
  entityId: number;
  kind: string;
  text: string;
  messageIds?: number[];
  asOfMessageId?: number | null;
  confidence?: number;
  overridable?: boolean;
}

const parseJsonArray = (raw: unknown): string[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
};

const parseJsonObject = (raw: unknown): Record<string, string> | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
};

/**
 * Как parseJsonArray, но для массивов id: числа, а не строки. parseJsonArray
 * (map(String)) молча превращал source_message_ids в строки, хотя тип
 * объявлен number[]: ссылки фактов в whitelist композера (Set<number>)
 * переставали совпадать с read_messages, и законные запросы агента прочитать
 * сообщение, закреплённое за фактом, уходили в rejected.
 */
const parseIdArray = (raw: unknown): number[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) return [];
    return parsed.map((value) => Number(value)).filter((value) => Number.isFinite(value));
  } catch {
    return [];
  }
};

const mapEntity = (row: any): MemoryEntity => ({
  ...row,
  aliases: parseJsonArray(row.aliases),
  state_projection: parseJsonObject(row.state_projection),
});

const mapFact = (row: any): MemoryFact => ({
  ...row,
  source_message_ids: parseIdArray(row.source_message_ids),
});

function dedupeNames(names: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of names) {
    const name = (raw ?? '').trim();
    if (!name) continue;
    const key = normalizeName(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(name);
  }
  return result;
}

export class MemoryEntitiesRepository {
  upsert(input: UpsertEntityInput): { entity: MemoryEntity; created: boolean } {
    const nameNorm = normalizeName(input.name);
    const existing = db
      .prepare('SELECT * FROM memory_entities WHERE chat_id = ? AND kind = ? AND name_norm = ?')
      .get(input.chatId, input.kind, nameNorm) as any;

    if (existing) {
      const aliases = dedupeNames([...parseJsonArray(existing.aliases), ...(input.aliases ?? [])]);
      db.prepare(
        `UPDATE memory_entities
         SET aliases = ?,
             brief = COALESCE(NULLIF(?, ''), brief),
             profile = COALESCE(NULLIF(?, ''), profile),
             source_hash = COALESCE(?, source_hash),
             first_seen_message_id = COALESCE(first_seen_message_id, ?),
             last_seen_message_id = MAX(COALESCE(last_seen_message_id, 0), COALESCE(?, 0)),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(
        JSON.stringify(aliases),
        input.brief ?? '',
        input.profile ?? '',
        input.sourceHash ?? null,
        input.firstSeenMessageId ?? null,
        input.lastSeenMessageId ?? null,
        existing.id
      );
      return { entity: this.byId(existing.id)!, created: false };
    }

    const info = db
      .prepare(
        `INSERT INTO memory_entities
           (chat_id, kind, name, name_norm, aliases, brief, profile, source, source_hash,
            first_seen_message_id, last_seen_message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.chatId,
        input.kind,
        input.name.trim(),
        nameNorm,
        JSON.stringify(dedupeNames(input.aliases ?? [])),
        input.brief ?? null,
        input.profile ?? null,
        input.source ?? 'auto',
        input.sourceHash ?? null,
        input.firstSeenMessageId ?? null,
        input.lastSeenMessageId ?? null
      );

    return { entity: this.byId(Number(info.lastInsertRowid))!, created: true };
  }

  byId(id: number): MemoryEntity | null {
    const row = db.prepare('SELECT * FROM memory_entities WHERE id = ?').get(id);
    return row ? mapEntity(row) : null;
  }

  byKey(chatId: number, kind: string, name: string): MemoryEntity | null {
    const row = db
      .prepare('SELECT * FROM memory_entities WHERE chat_id = ? AND kind = ? AND name_norm = ?')
      .get(chatId, kind, normalizeName(name));
    return row ? mapEntity(row) : null;
  }

  /** Все записи чата по нормализованному имени - алиасы и «Марта» против «Марты Ветрова». */
  byName(chatId: number, name: string, options: { includeMerged?: boolean } = {}): MemoryEntity[] {
    const nameNorm = normalizeName(name);
    if (!nameNorm) return [];

    const rows = db
      .prepare(
        `SELECT * FROM memory_entities
         WHERE chat_id = ? AND (name_norm = ? OR aliases LIKE ?)`
      )
      .all(chatId, nameNorm, `%${nameNorm}%`) as any[];

    const merged = options.includeMerged ? rows : rows.filter((row) => row.status !== 'merged');
    return merged.map(mapEntity);
  }

  list(chatId: number, options: { kind?: string; status?: string; limit?: number } = {}): MemoryEntity[] {
    const status = options.status ?? 'active';
    const rows = db
      .prepare(
        `SELECT * FROM memory_entities
         WHERE chat_id = ? AND status = ? AND (? = '' OR kind = ?)
         ORDER BY salience DESC, last_seen_message_id DESC
         LIMIT ?`
      )
      .all(chatId, status, options.kind ?? '', options.kind ?? '', options.limit ?? 500) as any[];
    return rows.map(mapEntity);
  }

  counts(chatId: number): Array<{ kind: string; status: string; count: number }> {
    return db
      .prepare(
        `SELECT kind, status, COUNT(*) AS count FROM memory_entities
         WHERE chat_id = ? GROUP BY kind, status ORDER BY kind, status`
      )
      .all(chatId) as Array<{ kind: string; status: string; count: number }>;
  }

  /** Активные сущности чата: число, без загрузки строк (для частого /state). */
  countActive(chatId: number): number {
    const row = db
      .prepare("SELECT COUNT(*) AS c FROM memory_entities WHERE chat_id = ? AND status = 'active'")
      .get(chatId) as { c: number };
    return row.c;
  }

  addAliases(entityId: number, aliases: string[]): MemoryEntity | null {
    const entity = this.byId(entityId);
    if (!entity) return null;
    const merged = dedupeNames([...entity.aliases, ...aliases].filter((alias) => normalizeName(alias) !== entity.name_norm));
    db.prepare('UPDATE memory_entities SET aliases = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
      JSON.stringify(merged),
      entityId
    );
    return this.byId(entityId);
  }

  setProjection(entityId: number, projection: Record<string, string>, salience: number, openThreads: number): void {
    db.prepare(
      `UPDATE memory_entities
       SET state_projection = ?, salience = ?, open_threads = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(JSON.stringify(projection), salience, openThreads, entityId);
  }

  /**
   * Слияние обратимо (§8.2.5): исходная запись остаётся, но выпадает из
   * активных. Факты и связи, снятые слиянием, помечаются `merge_superseded` -
   * этот флаг отличает их от вытесненных заменой state (история ленты), и
   * только они возвращаются в active при unmerge.
   */
  merge(fromEntityId: number, intoEntityId: number): { ok: boolean; error?: string } {
    const from = this.byId(fromEntityId);
    const into = this.byId(intoEntityId);
    if (!from || !into) return { ok: false, error: 'нет такой сущности' };
    if (from.chat_id !== into.chat_id) return { ok: false, error: 'сущности из разных чатов' };
    if (from.id === into.id) return { ok: false, error: 'слияние сущности с самой собой' };

    db.transaction(() => {
      db.prepare("UPDATE memory_entities SET status = 'merged', merged_into_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(
        into.id,
        from.id
      );
      db.prepare('UPDATE memory_entities SET aliases = ? WHERE id = ?').run(
        JSON.stringify(dedupeNames([...into.aliases, from.name, ...from.aliases])),
        into.id
      );
      db.prepare(
        "UPDATE memory_facts SET status = 'superseded', merge_superseded = 1 WHERE entity_id = ? AND status = 'active'"
      ).run(from.id);
      db.prepare(
        "UPDATE memory_links SET status = 'superseded', merge_superseded = 1 WHERE from_entity_id = ? AND status = 'active'"
      ).run(from.id);
      db.prepare(
        "UPDATE memory_links SET status = 'superseded', merge_superseded = 1 WHERE to_entity_id = ? AND status = 'active'"
      ).run(from.id);
    })();

    return { ok: true };
  }

  /**
   * Обратимость слияния (§8.2.5): сущность становится активной снова, и
   * возвращаются ТОЛЬКО те факты и связи, которые сняло само слияние
   * (`merge_superseded = 1`). Вытесненные заменой state до слияния остаются
   * superseded - лента фактов не переписывается задним числом.
   *
   * Факт возвращается, только если все его опорные сообщения снова видимы
   * (то же правило, что у restoreForMessage): скрытое или удалённое сообщение
   * во время слияния не даёт стёртому факту воскреснуть. У связей индекса
   * ссылок на сообщения нет, они возвращаются безусловно.
   *
   * Алиасы, всосанные слиянием в целевую сущность, не откатываются: они
   * удерживают старые ссылки на имя и после unmerge (иначе запись снова
   * стала бы невидимой для разрешения имён).
   */
  unmerge(entityId: number): { ok: boolean; error?: string } {
    const entity = this.byId(entityId);
    if (!entity) return { ok: false, error: 'нет такой сущности' };
    if (entity.status !== 'merged') return { ok: false, error: 'сущность не была слита' };

    db.transaction(() => {
      db.prepare("UPDATE memory_entities SET status = 'active', merged_into_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(
        entityId
      );
      db.prepare(
        `UPDATE memory_facts
         SET status = 'active', merge_superseded = 0
         WHERE entity_id = ? AND merge_superseded = 1
           AND (SELECT COUNT(*) FROM memory_fact_refs r WHERE r.fact_id = memory_facts.id)
             = (SELECT COUNT(*) FROM memory_fact_refs r
                  JOIN messages m ON m.id = r.message_id
                 WHERE r.fact_id = memory_facts.id AND m.hidden = 0)`
      ).run(entityId);
      db.prepare(
        "UPDATE memory_links SET status = 'active', merge_superseded = 0 WHERE (from_entity_id = ? OR to_entity_id = ?) AND merge_superseded = 1"
      ).run(entityId, entityId);
    })();

    return { ok: true };
  }

  deleteForChat(chatId: number): void {
    db.prepare('DELETE FROM memory_entities WHERE chat_id = ?').run(chatId);
  }

  /**
   * Переименование сущности (§8.2.4). Прежнее имя и алиасы остаются алиасами,
   * чтобы старые ссылки и последующие упоминания продолжали попадать в запись.
   * Отказывается, если новое имя уже занято другой активной сущностью того же
   * чата и вида: это случай слияния, а не переименования, и он решается
   * отдельно (через предложение), иначе столкнулись бы уникальные индексы.
   */
  rename(entityId: number, newName: string, addAliases: string[] = []): { ok: boolean; entity?: MemoryEntity; error?: string } {
    const entity = this.byId(entityId);
    if (!entity) return { ok: false, error: 'нет такой сущности' };
    const nameNorm = normalizeName(newName);
    if (!nameNorm) return { ok: false, error: 'пустое имя' };
    if (nameNorm === entity.name_norm) {
      // Имя то же, но могли добавиться алиасы.
      if (addAliases.length) this.addAliases(entityId, addAliases);
      return { ok: true, entity: this.byId(entityId)! };
    }

    const clash = db
      .prepare('SELECT id FROM memory_entities WHERE chat_id = ? AND kind = ? AND name_norm = ? AND id <> ? AND status <> ?')
      .get(entity.chat_id, entity.kind, nameNorm, entityId, 'merged') as { id: number } | undefined;
    if (clash) return { ok: false, error: 'такое имя уже занято другой сущностью' };

    const aliases = dedupeNames([entity.name, ...entity.aliases, ...addAliases].filter((a) => normalizeName(a) !== nameNorm));
    db.prepare(
      `UPDATE memory_entities
       SET name = ?, name_norm = ?, aliases = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(newName.trim(), nameNorm, JSON.stringify(aliases), entityId);

    return { ok: true, entity: this.byId(entityId)! };
  }
}

export class MemoryFactsRepository {
  /**
   * Лента фактов. Для `state`-факта с тем же слотом старый активный факт
   * помечается `superseded` и ссылается новый на старый - историю не
   * перезаписываем (§8.1.2).
   */
  append(input: AppendFactInput): { fact: MemoryFact; supersededFactId: number | null } {
    const messageIds = [...new Set((input.messageIds ?? []).map(Number).filter(Number.isFinite))];
    const asOf = input.asOfMessageId ?? (messageIds.length ? Math.max(...messageIds) : null);

    const previous = db
      .prepare(
        `SELECT id FROM memory_facts
         WHERE entity_id = ? AND kind = ? AND status = 'active'
         ORDER BY as_of_message_id DESC, id DESC LIMIT 1`
      )
      .get(input.entityId, input.kind) as { id: number } | undefined;

    const isState = input.kind === 'state';

    const info = db
      .prepare(
        `INSERT INTO memory_facts
           (chat_id, entity_id, kind, text, as_of_message_id, source_message_ids, confidence,
            overridable, supersedes_fact_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.chatId,
        input.entityId,
        input.kind,
        input.text.trim(),
        asOf,
        JSON.stringify(messageIds),
        input.confidence ?? 0.8,
        input.overridable ? 1 : 0,
        isState && previous ? previous.id : null
      );

    if (isState && previous) {
      db.prepare("UPDATE memory_facts SET status = 'superseded' WHERE id = ?").run(previous.id);
    }

    const insertRef = db.prepare('INSERT OR IGNORE INTO memory_fact_refs (fact_id, message_id) VALUES (?, ?)');
    for (const messageId of messageIds) {
      insertRef.run(Number(info.lastInsertRowid), messageId);
    }

    return { fact: this.byId(Number(info.lastInsertRowid))!, supersededFactId: isState ? previous?.id ?? null : null };
  }

  byId(id: number): MemoryFact | null {
    const row = db.prepare('SELECT * FROM memory_facts WHERE id = ?').get(id);
    return row ? mapFact(row) : null;
  }

  forEntity(entityId: number, options: { includeSuperseded?: boolean; limit?: number } = {}): MemoryFact[] {
    const rows = db
      .prepare(
        `SELECT * FROM memory_facts
         WHERE entity_id = ? AND (? = 1 OR status = 'active')
         ORDER BY as_of_message_id DESC, id DESC
         LIMIT ?`
      )
      .all(entityId, options.includeSuperseded ? 1 : 0, options.limit ?? 200) as any[];
    return rows.map(mapFact);
  }

  forChat(chatId: number, options: { asOfMessageId?: number | null; kinds?: string[]; limit?: number } = {}): MemoryFact[] {
    const limit = options.limit ?? 400;
    const kinds = options.kinds ?? [];
    const rows = db
      .prepare(
        `SELECT * FROM memory_facts
         WHERE chat_id = ? AND status = 'active'
           AND (? IS NULL OR as_of_message_id IS NULL OR as_of_message_id <= ?)
           AND (? = 0 OR kind IN (${kinds.length ? kinds.map(() => '?').join(',') : "''"}))
         ORDER BY as_of_message_id DESC, id DESC
         LIMIT ?`
      )
      .all(
        chatId,
        options.asOfMessageId ?? null,
        options.asOfMessageId ?? null,
        kinds.length ? 1 : 0,
        ...kinds,
        limit
      ) as any[];
    return rows.map(mapFact);
  }

  /** Инвалидация: какие факты держатся за это сообщение (§16). */
  forMessage(messageId: number): MemoryFact[] {
    const rows = db
      .prepare(
        `SELECT f.* FROM memory_facts f
         JOIN memory_fact_refs r ON r.fact_id = f.id
         WHERE r.message_id = ?`
      )
      .all(messageId) as any[];
    return rows.map(mapFact);
  }

  /** Откат (retcon): факт уходит в `retracted`, текст остаётся - историю не правим. */
  retract(factId: number): void {
    db.prepare("UPDATE memory_facts SET status = 'retracted' WHERE id = ?").run(factId);
  }

  /**
   * Откат (retcon): факт уходит в `retracted`, текст остаётся - историю не
   * правим. Трогаем ТОЛЬКО активные: `superseded`-строки - история ленты
   * (вытеснены заменой state), и скрытие сообщения не имеет их права касаться:
   * иначе `show` воскресил бы вытесненный факт рядом с более новым активным -
   * два активных state на один слот.
   */
  retractForMessage(messageId: number): number {
    const info = db
      .prepare(
        "UPDATE memory_facts SET status = 'retracted' WHERE status = 'active' AND id IN (SELECT fact_id FROM memory_fact_refs WHERE message_id = ?)"
      )
      .run(messageId);
    return info.changes;
  }

  /**
   * Отмена ретракта при возврате сообщения в вид (§16): факт снова активен,
   * только если ВСЕ его ссылки снова указывают на видимые сообщения. Сравнение
   * идёт по строкам-ссылкам, а не по source_message_ids: если одна из опорных
   * сообщений была удалена (строка-ссылка осталась, а сообщения нет), факт не
   * воскресает - иначе вернёмся к факту, подкреплённому стёртым сообщением.
   */
  restoreForMessage(messageId: number): number {
    const candidates = db
      .prepare(
        `SELECT DISTINCT r.fact_id AS id
         FROM memory_fact_refs r
         WHERE r.message_id = ?
           AND r.fact_id IN (SELECT id FROM memory_facts WHERE status = 'retracted')`
      )
      .all(messageId) as Array<{ id: number }>;

    const visibility = db.prepare(
      `SELECT (SELECT COUNT(*) FROM memory_fact_refs WHERE fact_id = f.id) AS total_refs,
              (SELECT COUNT(*) FROM memory_fact_refs r
                 JOIN messages m ON m.id = r.message_id
                WHERE r.fact_id = f.id AND m.hidden = 0) AS visible_refs
       FROM memory_facts f WHERE f.id = ?`
    );
    const activate = db.prepare("UPDATE memory_facts SET status = 'active' WHERE id = ?");

    let changed = 0;
    for (const candidate of candidates) {
      const row = visibility.get(candidate.id) as { total_refs: number; visible_refs: number } | undefined;
      if (row && row.total_refs > 0 && row.total_refs === row.visible_refs) {
        activate.run(candidate.id);
        changed += 1;
      }
    }
    return changed;
  }

  counts(chatId: number): { total: number; active: number } {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active
         FROM memory_facts WHERE chat_id = ?`
      )
      .get(chatId) as { total: number; active: number | null };
    return { total: row.total ?? 0, active: row.active ?? 0 };
  }
}

export interface MemoryLink {
  id: number;
  from_entity_id: number;
  to_entity_id: number;
  kind: string;
  note: string | null;
  as_of_message_id: number | null;
  source_message_ids: number[];
}

export class MemoryLinksRepository {
  add(input: {
    chatId: number;
    fromEntityId: number;
    toEntityId: number;
    kind: string;
    note?: string;
    asOfMessageId: number;
    messageIds?: number[];
  }): MemoryLink {
    const messageIds = [...new Set((input.messageIds ?? []).map(Number).filter(Number.isFinite))];
    const info = db
      .prepare(
        `INSERT INTO memory_links (chat_id, from_entity_id, to_entity_id, kind, note, as_of_message_id, source_message_ids)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.chatId,
        input.fromEntityId,
        input.toEntityId,
        input.kind,
        input.note ?? null,
        input.asOfMessageId,
        JSON.stringify(messageIds)
      );
    return db.prepare('SELECT * FROM memory_links WHERE id = ?').get(Number(info.lastInsertRowid)) as MemoryLink;
  }

  forEntity(entityId: number, limit = 50): Array<MemoryLink & { direction: 'out' | 'in' }> {
    const rows = db
      .prepare(
        `SELECT *, 'out' AS direction FROM memory_links WHERE from_entity_id = ? AND status = 'active'
         UNION ALL
         SELECT *, 'in' AS direction FROM memory_links WHERE to_entity_id = ? AND status = 'active'
         ORDER BY as_of_message_id DESC LIMIT ?`
      )
      .all(entityId, entityId, limit) as any[];
    return rows.map((row) => ({ ...row, source_message_ids: parseIdArray(row.source_message_ids) }));
  }

  counts(chatId: number): number {
    const row = db
      .prepare("SELECT COUNT(*) AS count FROM memory_links WHERE chat_id = ? AND status = 'active'")
      .get(chatId) as { count: number };
    return row.count;
  }
}

export class MemoryEventsRepository {
  /** Событие - сущность kind='event' плюс «клей» причинности в details. */
  add(input: {
    chatId: number;
    title: string;
    whenLabel?: string;
    leadUp?: string;
    outcome?: string;
    participantIds?: number[];
    asOfMessageId: number;
    messageIds?: number[];
  }): { eventId: number; entityId: number } {
    const entities = new MemoryEntitiesRepository();
    const { entity } = entities.upsert({
      chatId: input.chatId,
      kind: 'event',
      name: input.title,
      brief: input.outcome ?? input.leadUp ?? undefined,
      firstSeenMessageId: input.asOfMessageId,
      lastSeenMessageId: input.asOfMessageId,
    });

    const messageIds = [...new Set((input.messageIds ?? []).map(Number).filter(Number.isFinite))];
    db.prepare(
      `INSERT INTO memory_event_details (entity_id, when_label, lead_up, outcome, participants)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(entity_id) DO UPDATE SET
         when_label = COALESCE(excluded.when_label, memory_event_details.when_label),
         lead_up = COALESCE(excluded.lead_up, memory_event_details.lead_up),
         outcome = COALESCE(excluded.outcome, memory_event_details.outcome),
         participants = excluded.participants`
    ).run(
      entity.id,
      input.whenLabel ?? null,
      input.leadUp ?? null,
      input.outcome ?? null,
      JSON.stringify(input.participantIds ?? [])
    );

    // Обратимый индекс события: сначала чистим (событие могло прийти повторно с
    // другим набором), затем пишем участников.
    const participantIds = [...new Set((input.participantIds ?? []).map(Number).filter(Number.isFinite))].filter(
      (id) => id !== entity.id
    );
    db.prepare('DELETE FROM memory_event_participants WHERE event_entity_id = ?').run(entity.id);
    const insertParticipant = db.prepare(
      'INSERT OR IGNORE INTO memory_event_participants (event_entity_id, entity_id) VALUES (?, ?)'
    );
    for (const participantId of participantIds) insertParticipant.run(entity.id, participantId);

    const facts = new MemoryFactsRepository();
    if (input.outcome || input.leadUp) {
      facts.append({
        chatId: input.chatId,
        entityId: entity.id,
        kind: 'event_ref',
        text: [input.whenLabel, input.leadUp, input.outcome].filter(Boolean).join(' · '),
        messageIds,
        asOfMessageId: input.asOfMessageId,
      });
    }

    return { eventId: entity.id, entityId: entity.id };
  }

  timeline(chatId: number, limit = 60): Array<{ id: number; name: string; brief: string | null; as_of_message_id: number | null; when_label: string | null; lead_up: string | null; outcome: string | null; participants: number[] }> {
    const rows = db
      .prepare(
        `SELECT e.id, e.name, e.brief, e.last_seen_message_id AS as_of_message_id,
                d.when_label, d.lead_up, d.outcome, d.participants
         FROM memory_entities e
         LEFT JOIN memory_event_details d ON d.entity_id = e.id
         WHERE e.chat_id = ? AND e.kind = 'event' AND e.status = 'active'
         ORDER BY e.last_seen_message_id DESC
         LIMIT ?`
      )
      .all(chatId, limit) as any[];
    return rows.map((row) => ({ ...row, participants: parseIdArray(row.participants) }));
  }

  /** События, в которых сущность участвует (для хронологии сущности, §8.3). */
  forEntity(entityId: number, limit = 60): Array<{ id: number; name: string; brief: string | null; as_of_message_id: number | null; when_label: string | null; lead_up: string | null; outcome: string | null; participants: number[] }> {
    const rows = db
      .prepare(
        `SELECT e.id, e.name, e.brief, e.last_seen_message_id AS as_of_message_id,
                d.when_label, d.lead_up, d.outcome, d.participants
         FROM memory_event_participants p
         JOIN memory_entities e ON e.id = p.event_entity_id AND e.status = 'active'
         LEFT JOIN memory_event_details d ON d.entity_id = e.id
         WHERE p.entity_id = ?
         ORDER BY e.last_seen_message_id DESC
         LIMIT ?`
      )
      .all(entityId, limit) as any[];
    return rows.map((row) => ({ ...row, participants: parseIdArray(row.participants) }));
  }

  counts(chatId: number): number {
    const row = db
      .prepare("SELECT COUNT(*) AS count FROM memory_entities WHERE chat_id = ? AND kind = 'event' AND status = 'active'")
      .get(chatId) as { count: number };
    return row.count;
  }
}

export interface MemorySuggestion {
  id: number;
  chat_id: number;
  kind: 'merge' | 'rename';
  entity_id: number;
  target_entity_id: number | null;
  suggested_name: string | null;
  reason: string | null;
  message_ids: number[];
  status: 'pending' | 'accepted' | 'dismissed';
  created_at: string;
}

export class MemorySuggestionsRepository {
  add(input: {
    chatId: number;
    kind: 'merge' | 'rename';
    entityId: number;
    targetEntityId?: number | null;
    suggestedName?: string | null;
    reason?: string;
    messageIds?: number[];
  }): MemorySuggestion | null {
    // Дедуп: одинаковое незакрытое подозрение не плодим на каждый проход.
    const existing = db
      .prepare(
        `SELECT * FROM memory_entity_suggestions
         WHERE chat_id = ? AND kind = ? AND entity_id = ?
           AND IFNULL(target_entity_id, -1) = IFNULL(?, -1)
           AND IFNULL(suggested_name, '') = IFNULL(?, '')
           AND status = 'pending'`
      )
      .get(input.chatId, input.kind, input.entityId, input.targetEntityId ?? null, input.suggestedName ?? null) as any;
    if (existing) return this.map(existing);

    const messageIds = [...new Set((input.messageIds ?? []).map(Number).filter(Number.isFinite))];
    const info = db
      .prepare(
        `INSERT INTO memory_entity_suggestions (chat_id, kind, entity_id, target_entity_id, suggested_name, reason, message_ids)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.chatId,
        input.kind,
        input.entityId,
        input.targetEntityId ?? null,
        input.suggestedName ?? null,
        input.reason ?? null,
        JSON.stringify(messageIds)
      );
    return this.byId(Number(info.lastInsertRowid));
  }

  private map(row: any): MemorySuggestion {
    return { ...row, message_ids: parseIdArray(row.message_ids) };
  }

  byId(id: number): MemorySuggestion | null {
    const row = db.prepare('SELECT * FROM memory_entity_suggestions WHERE id = ?').get(id);
    return row ? this.map(row) : null;
  }

  list(chatId: number, status = 'pending'): MemorySuggestion[] {
    const rows = db
      .prepare('SELECT * FROM memory_entity_suggestions WHERE chat_id = ? AND status = ? ORDER BY created_at DESC')
      .all(chatId, status) as any[];
    return rows.map((row) => this.map(row));
  }

  setStatus(id: number, status: 'accepted' | 'dismissed'): void {
    db.prepare("UPDATE memory_entity_suggestions SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(status, id);
  }
}

export interface MemoryJob {
  id: number;
  chat_id: number;
  user_id: number;
  kind: string;
  payload: any;
  status: JobStatus;
  attempts: number;
  checkpoint: any;
  error: string | null;
  run_after: string;
}

export class MemoryJobsRepository {
  enqueue(input: {
    chatId: number;
    userId: number;
    kind: JobKind;
    payload?: unknown;
    runAfterMs?: number;
    /** Одна незавершённая задача такого рода на чат: очередь не должна плодить дубли. */
    dedupe?: boolean;
  }): MemoryJob | null {
    if (input.dedupe) {
      const existing = db
        .prepare("SELECT * FROM memory_jobs WHERE chat_id = ? AND kind = ? AND status IN ('queued', 'paused')")
        .get(input.chatId, input.kind) as any;
      if (existing) return null;
    }

    const runAfter = input.runAfterMs
      ? new Date(Date.now() + input.runAfterMs).toISOString().replace('T', ' ').slice(0, 19)
      : null;

    const info = db
      .prepare('INSERT INTO memory_jobs (chat_id, user_id, kind, payload, run_after) VALUES (?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))')
      .run(input.chatId, input.userId, input.kind, input.payload ? JSON.stringify(input.payload) : null, runAfter);

    return this.byId(Number(info.lastInsertRowid))!;
  }

  byId(id: number): MemoryJob | null {
    const row = db.prepare('SELECT * FROM memory_jobs WHERE id = ?').get(id) as any;
    if (!row) return null;
    return { ...row, payload: row.payload ? JSON.parse(row.payload) : null, checkpoint: row.checkpoint ? JSON.parse(row.checkpoint) : null };
  }

  /** Индексная форма: run_after NOT NULL, порядок по тому же индексу (см. §10). */
  pickNext(excludeChatIds: number[] = []): MemoryJob | null {
    const rows = db
      .prepare(
        `SELECT * FROM memory_jobs
         WHERE status = 'queued' AND run_after <= CURRENT_TIMESTAMP
         ORDER BY run_after, id LIMIT 20`
      )
      .all() as any[];
    const picked = rows.find((row) => !excludeChatIds.includes(row.chat_id));
    return picked ? this.byId(picked.id) : null;
  }

  claim(jobId: number): boolean {
    const info = db
      .prepare("UPDATE memory_jobs SET status = 'running', attempts = attempts + 1, error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'queued'")
      .run(jobId);
    return info.changes === 1;
  }

  complete(jobId: number): void {
    db.prepare("UPDATE memory_jobs SET status = 'done', checkpoint = NULL, error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(jobId);
  }

  fail(jobId: number, error: string): void {
    db.prepare("UPDATE memory_jobs SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(error.slice(0, 500), jobId);
  }

  /**
   * Преэмепция (§12): фоновая задача уходит в paused с checkpoint. `reason`
   * определяет, кто имеет право задачу поднять (см. JobPauseReason); по
   * умолчанию - preempt, то есть автоматический подъём в простое.
   */
  pause(chatId: number, checkpoint?: unknown, reason: JobPauseReason = 'preempt'): number {
    const info = db
      .prepare(
        `UPDATE memory_jobs
         SET status = 'paused',
             pause_reason = ?,
             checkpoint = COALESCE(?, checkpoint),
             updated_at = CURRENT_TIMESTAMP
         WHERE chat_id = ? AND status IN ('queued', 'running')`
      )
      .run(reason, checkpoint === undefined ? null : JSON.stringify(checkpoint), chatId);
    return info.changes;
  }

  /**
   * Возврат paused в queued. `reasons` ограничивает, какие причины паузы
   * снимаются (NULL в колонке - легаси-строки, трактуется как 'preempt');
   * без списка снимаются все. Checkpoint не стирается: продолжение идёт с
   * курсора `memory_last_message_id`, а checkpoint - справочная точка.
   */
  resume(chatId: number, runAfterMs = 0, reasons?: JobPauseReason[]): number {
    const runAfter = runAfterMs
      ? new Date(Date.now() + runAfterMs).toISOString().replace('T', ' ').slice(0, 19)
      : null;
    const filter = reasons?.length
      ? `AND IFNULL(pause_reason, 'preempt') IN (${reasons.map(() => '?').join(', ')})`
      : '';
    const info = db
      .prepare(
        `UPDATE memory_jobs
         SET status = 'queued',
             pause_reason = NULL,
             run_after = COALESCE(?, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE chat_id = ? AND status = 'paused' ${filter}`
      )
      .run(runAfter, chatId, ...(reasons ?? []));
    return info.changes;
  }

  /** Фактический статус задачи: queue сверяет его после execute, чтобы не
   *  пометить done задачу, снятую в paused на середине выполнения. */
  statusOf(jobId: number): JobStatus | null {
    const row = db.prepare('SELECT status FROM memory_jobs WHERE id = ?').get(jobId) as { status: JobStatus } | undefined;
    return row?.status ?? null;
  }

  /** Paused-задачи с автоматической причиной (preempt и легаси-NULL) - для
   *  подъёма в простое. Чаты-фильтры применяет вызывающий: у него есть
   *  knowledge о busy-множестве и генерации. */
  autoResumablePaused(limit = 50): Array<{ id: number; chat_id: number }> {
    return db
      .prepare(
        `SELECT id, chat_id FROM memory_jobs
         WHERE status = 'paused' AND IFNULL(pause_reason, 'preempt') = 'preempt'
         ORDER BY id LIMIT ?`
      )
      .all(limit) as Array<{ id: number; chat_id: number }>;
  }

  /** Жива ли ещё взятая в работу задача (не снята ли в paused/failed извне). */
  isRunning(jobId: number): boolean {
    return db.prepare("SELECT 1 FROM memory_jobs WHERE id = ? AND status = 'running'").get(jobId) !== undefined;
  }

  setCheckpoint(jobId: number, checkpoint: unknown): void {
    db.prepare('UPDATE memory_jobs SET checkpoint = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
      JSON.stringify(checkpoint),
      jobId
    );
  }

  stats(chatId: number): Record<JobStatus, number> & { total: number } {
    const rows = db.prepare('SELECT status, COUNT(*) AS count FROM memory_jobs WHERE chat_id = ? GROUP BY status').all(chatId) as Array<{
      status: JobStatus;
      count: number;
    }>;
    const stats = { queued: 0, running: 0, done: 0, failed: 0, paused: 0, total: 0 } as Record<JobStatus, number> & {
      total: number;
    };
    for (const row of rows) {
      stats[row.status] = row.count;
      stats.total += row.count;
    }
    return stats;
  }

  /** Сироты после падения процесса: running без владельца больше не существует. */
  recoverOrphanRunning(): number {
    const info = db
      .prepare("UPDATE memory_jobs SET status = 'queued', updated_at = CURRENT_TIMESTAMP WHERE status = 'running'")
      .run();
    return info.changes;
  }
}

export interface MemoryPlanRecord {
  id: number;
  chat_id: number;
  user_message_id: number | null;
  composer_json: any;
  injected_json: any;
  tokens_memory: number | null;
  tokens_window: number | null;
  fallback_reason: string | null;
  created_at: string;
}

export class MemoryPlansRepository {
  create(input: {
    chatId: number;
    userMessageId?: number | null;
    composer: unknown;
    injected: unknown;
    tokensMemory?: number;
    tokensWindow?: number;
    fallbackReason?: string | null;
  }): MemoryPlanRecord {
    const info = db
      .prepare(
        `INSERT INTO memory_plans
           (chat_id, user_message_id, composer_json, injected_json, tokens_memory, tokens_window, fallback_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.chatId,
        input.userMessageId ?? null,
        JSON.stringify(input.composer ?? {}),
        JSON.stringify(input.injected ?? {}),
        input.tokensMemory ?? null,
        input.tokensWindow ?? null,
        input.fallbackReason ?? null
      );
    return this.byId(Number(info.lastInsertRowid))!;
  }

  byId(id: number): MemoryPlanRecord | null {
    const row = db.prepare('SELECT * FROM memory_plans WHERE id = ?').get(id) as any;
    if (!row) return null;
    return {
      ...row,
      composer_json: JSON.parse(row.composer_json ?? '{}'),
      injected_json: JSON.parse(row.injected_json ?? '{}'),
    };
  }

  latest(chatId: number): MemoryPlanRecord | null {
    const row = db.prepare('SELECT id FROM memory_plans WHERE chat_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(
      chatId
    ) as { id: number } | undefined;
    return row ? this.byId(row.id) : null;
  }

  history(chatId: number, limit = 20): MemoryPlanRecord[] {
    const rows = db
      .prepare('SELECT id FROM memory_plans WHERE chat_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(chatId, limit) as Array<{ id: number }>;
    return rows.map((row) => this.byId(row.id)!).filter(Boolean);
  }

  fallbackStats(chatId: number): { total: number; fallbacks: number } {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN fallback_reason IS NOT NULL THEN 1 ELSE 0 END) AS fallbacks
         FROM memory_plans WHERE chat_id = ?`
      )
      .get(chatId) as { total: number; fallbacks: number | null };
    return { total: row.total ?? 0, fallbacks: row.fallbacks ?? 0 };
  }
}

export interface MemorySeedRecord {
  id: number;
  chat_id: number;
  version: number;
  prompt_text: string;
  prompt_hash: string;
  sources_json: any;
  sources_hash: string;
  dropped_rules: string[];
  conflicts: string[];
  status: 'draft' | 'locked';
  model: string | null;
  updated_at: string;
}

export class MemorySeedsRepository {
  create(input: {
    chatId: number;
    promptText: string;
    promptHash: string;
    sources: unknown;
    sourcesHash: string;
    droppedRules?: string[];
    conflicts?: string[];
    model?: string;
    status?: 'draft' | 'locked';
  }): MemorySeedRecord {
    const last = db.prepare('SELECT MAX(version) AS version FROM memory_seeds WHERE chat_id = ?').get(input.chatId) as {
      version: number | null;
    };
    const info = db
      .prepare(
        `INSERT INTO memory_seeds
           (chat_id, version, prompt_text, prompt_hash, sources_json, sources_hash, dropped_rules,
            conflicts, status, model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.chatId,
        (last.version ?? 0) + 1,
        input.promptText,
        input.promptHash,
        JSON.stringify(input.sources ?? {}),
        input.sourcesHash,
        JSON.stringify(input.droppedRules ?? []),
        JSON.stringify(input.conflicts ?? []),
        input.status ?? 'draft',
        input.model ?? null
      );
    db.prepare('UPDATE chats SET memory_seed_id = ?, memory_updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
      Number(info.lastInsertRowid),
      input.chatId
    );
    return this.byId(Number(info.lastInsertRowid))!;
  }

  byId(id: number): MemorySeedRecord | null {
    const row = db.prepare('SELECT * FROM memory_seeds WHERE id = ?').get(id) as any;
    if (!row) return null;
    return {
      ...row,
      sources_json: JSON.parse(row.sources_json ?? '{}'),
      dropped_rules: parseJsonArray(row.dropped_rules),
      conflicts: parseJsonArray(row.conflicts),
    };
  }

  current(chatId: number): MemorySeedRecord | null {
    const row = db
      .prepare('SELECT id FROM memory_seeds WHERE chat_id = ? ORDER BY version DESC, id DESC LIMIT 1')
      .get(chatId) as { id: number } | undefined;
    return row ? this.byId(row.id) : null;
  }

  locked(chatId: number): MemorySeedRecord | null {
    const row = db
      .prepare("SELECT id FROM memory_seeds WHERE chat_id = ? AND status = 'locked' ORDER BY version DESC, id DESC LIMIT 1")
      .get(chatId) as { id: number } | undefined;
    return row ? this.byId(row.id) : null;
  }

  lock(seedId: number): MemorySeedRecord | null {
    db.prepare("UPDATE memory_seeds SET status = 'locked', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(seedId);
    const seed = this.byId(seedId);
    if (seed) {
      db.prepare('UPDATE chats SET memory_seed_id = ?, memory_updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(seed.id, seed.chat_id);
    }
    return seed;
  }

  updatePrompt(seedId: number, promptText: string, promptHash: string): MemorySeedRecord | null {
    db.prepare("UPDATE memory_seeds SET prompt_text = ?, prompt_hash = ?, status = 'draft', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(
      promptText,
      promptHash,
      seedId
    );
    return this.byId(seedId);
  }
}

/**
 * Состояние чата как его видит режим. Отдельный репозиторий, а не поля
 * `Chat` в `chat.repository`: колонки памяти живут в своём модуле, и типы
 * существующего репозитория под новую фичу не правятся (§2.1).
 */
export interface MemoryChatState {
  id: number;
  user_id: number;
  character_id: number;
  title: string | null;
  context_mode: 'full' | 'memory';
  memory_seed_id: number | null;
  memory_hero_variation_id: number | null;
  memory_last_message_id: number | null;
  memory_brief: string | null;
  memory_brief_version: number;
  memory_brief_hash: string | null;
  memory_updated_at: string | null;
}

export class MemoryChatRepository {
  state(chatId: number): MemoryChatState | null {
    return (db
      .prepare(
        `SELECT id, user_id, character_id, title, context_mode, memory_seed_id, memory_hero_variation_id,
                memory_last_message_id, memory_brief, memory_brief_version, memory_brief_hash, memory_updated_at
         FROM chats WHERE id = ?`
      )
      .get(chatId) as MemoryChatState) ?? null;
  }

  setMode(chatId: number, mode: 'full' | 'memory'): void {
    db.prepare('UPDATE chats SET context_mode = ?, memory_updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(mode, chatId);
  }

  setLastMessageId(chatId: number, messageId: number): void {
    db.prepare('UPDATE chats SET memory_last_message_id = ?, memory_updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
      messageId,
      chatId
    );
  }

  setHeroVariation(chatId: number, variationId: number | null): void {
    db.prepare('UPDATE chats SET memory_hero_variation_id = ?, memory_updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
      variationId,
      chatId
    );
  }

  setBrief(chatId: number, brief: string, hash: string): number {
    const row = db
      .prepare(
        `UPDATE chats
         SET memory_brief = ?,
             memory_brief_hash = ?,
             memory_brief_version = memory_brief_version + 1,
             memory_updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
         RETURNING memory_brief_version AS version`
      )
      .get(brief, hash, chatId) as { version: number } | undefined;
    return row?.version ?? 0;
  }
}

export const memoryEntities = new MemoryEntitiesRepository();
export const memoryChat = new MemoryChatRepository();
export const memoryFacts = new MemoryFactsRepository();
export const memoryLinks = new MemoryLinksRepository();
export const memoryEvents = new MemoryEventsRepository();
export const memorySuggestions = new MemorySuggestionsRepository();
export const memoryJobs = new MemoryJobsRepository();
export const memoryPlans = new MemoryPlansRepository();
export const memorySeeds = new MemorySeedsRepository();
