import db from '../config/database';
import { tryBuildPairsFromTexts, serializeSegments } from '../utils/text-segments';

export interface Message {
  id: number;
  chat_id: number;
  role: string;
  content: string;
  translated_content: string | null;
  translation_segments?: string | null;
  message_id: string | null;
  hidden: number;
  created_at: string;
  generated_at?: string | null;
  tokens_per_sec?: number | null;
  total_tokens?: number | null;
  reasoning_tokens?: number | null;
  reasoning_content?: string | null;
}

export interface CreateMessageParams {
  chat_id: number;
  role: string;
  content: string;
  translated_content?: string;
  message_id?: string;
  created_at?: string;  // ISO 8601 UTC формат
}

export interface UpdateMessageParams {
  role?: string;
  content?: string;
  translated_content?: string;
  translation_segments?: string | null;
  message_id?: string;
  hidden?: number;
  generated_at?: string;
  tokens_per_sec?: number;
  total_tokens?: number;
  reasoning_tokens?: number;
  reasoning_content?: string | null;
}

export class MessageRepository {
  /**
   * Получение всех сообщений чата
   */
  getMessagesByChatId(chatId: number): Message[] {
    const stmt = db.prepare(`
      SELECT * FROM messages
      WHERE chat_id = ?
      ORDER BY created_at ASC
    `);
    return stmt.all(chatId) as Message[];
  }

  /**
   * Окно последних видимых сообщений чата.
   *
   * Чем отличается от getMessagesByChatId(): тот выбирает всю историю и на
   * больших чатах платит и временем, и памятью. Окно читает только нужное и
   * опирается на idx_messages_chat_hidden (chat_id, hidden), поэтому
   * ORDER BY id DESC — обратная прокрутка индекса, без сортировки.
   *
   * beforeId — сдвиг окна: вернуть сообщения строго раньше этого id.
   * Порядок возврата — хронологический (ASC), как у остальных методов.
   */
  getWindowByChatId(chatId: number, limit: number, beforeId?: number): Message[] {
    const rows = beforeId === undefined
      ? db.prepare(`
          SELECT * FROM messages
          WHERE chat_id = ? AND hidden = 0
          ORDER BY id DESC
          LIMIT ?
        `).all(chatId, limit)
      : db.prepare(`
          SELECT * FROM messages
          WHERE chat_id = ? AND hidden = 0 AND id < ?
          ORDER BY id DESC
          LIMIT ?
        `).all(chatId, beforeId, limit);

    return (rows as Message[]).reverse();
  }

  /**
   * Получение сообщения по ID
   */
  getMessageById(id: number): Message | undefined {
    const stmt = db.prepare(`
      SELECT * FROM messages
      WHERE id = ?
    `);
    return stmt.get(id) as Message | undefined;
  }

  /**
   * Создание сообщения
   */
  createMessage(
    chatId: number,
    role: string,
    content: string,
    translatedContent?: string,
    messageId?: string,
    createdAt?: string  // Явно передаем created_at в формате ISO 8601 UTC
  ): Message {
    const stmt = db.prepare(`
      INSERT INTO messages (chat_id, role, content, translated_content, message_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const createdAtUTC = createdAt || new Date().toISOString();
    const result = stmt.run(chatId, role, content, translatedContent || null, messageId || null, createdAtUTC);
    return this.syncSegmentsIfNeeded(result.lastInsertRowid as number)!;
  }

  /**
 * Обновление сообщения
 */
  updateMessage(id: number, updates: UpdateMessageParams): Message | undefined {
    const { role, content, translated_content, translation_segments, message_id, hidden, generated_at, tokens_per_sec, total_tokens, reasoning_tokens, reasoning_content } = updates;

    // reasoning_content: undefined = не менять, null = явно очистить (NULL), string = установить
    // (COALESCE(?, col) не умеет записывать NULL, поэтому отдельный CASE-флаг)
    const clearReasoning = reasoning_content === null;

    // Изменение content/translated_content без явного translation_segments делает
    // старые пары невалидными - сбрасываем их, связка перестроится автоматически
    const invalidateSegments =
      (content !== undefined || translated_content !== undefined) && translation_segments === undefined;

    const stmt = db.prepare(`
      UPDATE messages
      SET role = COALESCE(?, role),
          content = COALESCE(?, content),
          translated_content = COALESCE(?, translated_content),
          translation_segments = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, translation_segments) END,
          message_id = COALESCE(?, message_id),
          hidden = COALESCE(?, hidden),
          generated_at = COALESCE(?, generated_at),
          tokens_per_sec = COALESCE(?, tokens_per_sec),
          total_tokens = COALESCE(?, total_tokens),
          reasoning_tokens = COALESCE(?, reasoning_tokens),
          reasoning_content = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, reasoning_content) END
      WHERE id = ?
    `);
    stmt.run(
      role || null,
      content || null,
      translated_content !== undefined ? translated_content : null,
      invalidateSegments ? 1 : 0,
      translation_segments !== undefined ? translation_segments : null,
      message_id || null,
      hidden !== undefined ? hidden : null,
      generated_at !== undefined ? generated_at : null,
      tokens_per_sec !== undefined ? tokens_per_sec : null,
      total_tokens !== undefined ? total_tokens : null,
      reasoning_tokens !== undefined ? reasoning_tokens : null,
      clearReasoning ? 1 : 0,
      clearReasoning ? null : (reasoning_content !== undefined ? reasoning_content : null),
      id
    );

    return this.syncSegmentsIfNeeded(id);
  }

  /**
   * Если у сообщения есть обе стороны перевода, но связка абзацев отсутствует -
   * пытаемся вывести её из текущих текстов (без обращений к переводчику).
   * При несовпадении структуры строк связка остаётся NULL (полный перевод как fallback).
   */
  private syncSegmentsIfNeeded(id: number): Message | undefined {
    const message = this.getMessageById(id);
    if (!message || message.translation_segments || !message.translated_content) {
      return message;
    }
    const pairs = tryBuildPairsFromTexts(message.content, message.translated_content);
    if (!pairs) {
      return message;
    }
    const stmt = db.prepare('UPDATE messages SET translation_segments = ? WHERE id = ?');
    stmt.run(serializeSegments(pairs), id);
    return this.getMessageById(id);
  }

  /**
   * Удаление сообщения
   */
  deleteMessage(id: number): boolean {
    const stmt = db.prepare(`
      DELETE FROM messages
      WHERE id = ?
    `);
    const result = stmt.run(id);
    return result.changes > 0;
  }

  /**
   * Скрытие сообщения
   */
  hideMessage(id: number): Message | undefined {
    return this.updateMessage(id, { hidden: 1 });
  }

  /**
   * Показ сообщения
   */
  showMessage(id: number): Message | undefined {
    return this.updateMessage(id, { hidden: 0 });
  }

  /**
   * Обновление перевода сообщения
   */
  updateTranslatedMessage(id: number, translatedContent: string): Message | undefined {
    return this.updateMessage(id, { translated_content: translatedContent });
  }

  /**
   * Перевод сообщения на русский язык
   */
  translateMessage(id: number, translateFn: (text: string) => Promise<string>): Promise<Message | undefined> {
    const message = this.getMessageById(id);
    if (!message) {
      return Promise.resolve(undefined);
    }

    return new Promise((resolve, reject) => {
      translateFn(message.content)
        .then((translatedText) => {
          resolve(this.updateMessage(id, { translated_content: translatedText }));
        })
        .catch(reject);
    });
  }
}

export const messageRepository = new MessageRepository();
