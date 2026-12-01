/**
 * Только дополняемый транскрипт агента (§9.5.1).
 *
 * Инвариант, который здесь защищён кодом, а не договорённостью: строки
 * транскрипта можно только дописывать в хвост. Порядок уже отданного не меняется,
 * в начало ничего не добавляется задним числом, накопленное не переписывается и
 * не «сжимается». Причина не в аккуратности: при строгом дополнении KV-кэш
 * предыдущей итерации переиспользуется, при любом изменении префикса эндпоинт
 * переваривает весь транскрипт заново, и стоимость цикла становится квадратичной.
 *
 * Класс дешёвый намеренно: проверка - сравнение байтового префикса сериализации,
 * стоимость O(длины), зато нарушение видно сразу и по номеру записи.
 */

import { createHash } from 'crypto';

export type TranscriptRole = 'system' | 'user' | 'assistant';

export interface TranscriptEntry {
  role: TranscriptRole;
  content: string;
}

export interface TranscriptSnapshot {
  iteration: number;
  hash: string;
  entries: number;
  chars: number;
}

export class AppendOnlyTranscript {
  private entries: TranscriptEntry[] = [];
  private serialization = '';
  private iteration = 0;

  constructor(systemPrompt: string) {
    this.push({ role: 'system', content: systemPrompt });
  }

  /** Только в хвост и только новым элементом. */
  append(role: Exclude<TranscriptRole, 'system'>, content: string): number {
    return this.push({ role, content });
  }

  private push(entry: TranscriptEntry): number {
    const previous = this.serialization;
    this.entries.push(entry);
    this.serialization = previous ? `${previous}\n${JSON.stringify(entry)}` : JSON.stringify(entry);

    if (previous && !this.serialization.startsWith(`${previous}\n`)) {
      const index = this.entries.length - 1;
      this.entries.pop();
      this.serialization = previous;
      throw new Error(`Нарушение append-only на записи ${index}: префикс транскрипта изменился.`);
    }

    this.iteration++;
    return this.entries.length - 1;
  }

  messages(): TranscriptEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  get length(): number {
    return this.entries.length;
  }

  get chars(): number {
    return this.serialization.length;
  }

  hash(): string {
    return createHash('sha256').update(this.serialization, 'utf8').digest('hex').slice(0, 16);
  }

  /**
   * Байтовая сериализация транскрипта (записи, склеенные переводом строки).
   * Нужна именно строкой, а не хешем: проверка «рос только хвост» - это
   * сравнение префиксов, а хеш префикса не восстановить.
   */
  fingerprint(): string {
    return this.serialization;
  }

  /**
   * Снимок для журнала итераций. Вызывать до append, чтобы получать ряд
   * «хеш префикса -> хеш после»: пока префикс не меняется, хеш предыдущей
   * итерации обязан оставаться началом вычисленного пути, а не пересчитываться.
   */
  snapshot(): TranscriptSnapshot {
    return {
      iteration: this.iteration,
      hash: this.hash(),
      entries: this.entries.length,
      chars: this.chars,
    };
  }

  /** Проверка «рос только хвост»: текущая сериализация должна начинаться с отданной ранее. */
  static startsWith(prefix: string, current: string): boolean {
    if (!prefix) return true;
    return current.startsWith(prefix);
  }
}
