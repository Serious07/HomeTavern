/**
 * Чтение переписки для режима.
 *
 * Отдельный модуль, потому что область и контекст (§8.1.1) и окно (§4.4) -
 * разные выборки, и текст реплики для промпта тоже один и тот же: пользователь
 * пишет по-русски, в модель иногда уходит английский вариант
 * (translated_content), и это правило должно быть в одном месте.
 */

import db from '../config/database';

export interface ChatMessageRow {
  id: number;
  role: string;
  content: string;
  translated_content: string | null;
  hidden: number;
}

/** Текст реплики для промпта: для пользователя предпочтителен перевод. */
export function promptText(row: { role: string; content: string; translated_content?: string | null }): string {
  if (row.role === 'user' && row.translated_content && row.translated_content.trim()) {
    return row.translated_content;
  }
  return row.content;
}

export function renderMessage(
  row: { id: number; role: string; content: string; translated_content?: string | null },
  maxChars = 700
): string {
  const who = row.role === 'user' ? 'ГГ' : 'персонаж';
  const text = promptText(row);
  return `[${row.id}] ${who}: ${text.length > maxChars ? `${text.slice(0, maxChars)}…` : text}`;
}

export function readWindow(chatId: number, limit: number, beforeId?: number | null): ChatMessageRow[] {
  if (beforeId) {
    return db
      .prepare(
        `SELECT id, role, content, translated_content, hidden FROM messages
         WHERE chat_id = ? AND hidden = 0 AND id < ? ORDER BY id DESC LIMIT ?`
      )
      .all(chatId, beforeId, limit) as ChatMessageRow[];
  }
  return db
    .prepare(
      `SELECT id, role, content, translated_content, hidden FROM messages
       WHERE chat_id = ? AND hidden = 0 ORDER BY id DESC LIMIT ?`
    )
    .all(chatId, limit) as ChatMessageRow[];
}

export function readByIds(ids: number[]): ChatMessageRow[] {
  const unique = [...new Set(ids)].filter((id) => Number.isFinite(id));
  if (!unique.length) return [];
  const placeholders = unique.map(() => '?').join(',');
  return db
    .prepare(
      `SELECT id, role, content, translated_content, hidden FROM messages WHERE id IN (${placeholders}) AND hidden = 0 ORDER BY id ASC`
    )
    .all(...unique) as ChatMessageRow[];
}

/** Окно хронологически (по возрастанию id) - именно так оно и идёт в промпт. */
export function readWindowChronological(chatId: number, limit: number, beforeId?: number | null): ChatMessageRow[] {
  return readWindow(chatId, limit, beforeId).reverse();
}
