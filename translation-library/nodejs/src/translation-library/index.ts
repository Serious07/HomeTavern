/**
 * Translation Library - Универсальная библиотека перевода
 * 
 * Поддерживаемые провайдеры:
 * - Google Translate
 * - Yandex Translate
 * - LibreTranslate
 * 
 * @example
 * ```typescript
 * import { TranslationLibrary } from 'translation-library';
 * 
 * const translator = new TranslationLibrary({
 *   provider: 'google',
 * });
 * 
 * const result = await translator.translate('Hello, world!', 'ru');
 * console.log(result.text); // Привет, мир!
 * ```
 */

import {
  TranslationOptions,
  TranslationResult,
  TranslationError,
  TranslatorProvider,
  TranslationLibraryConfig,
  LanguageInfo,
  SUPPORTED_LANGUAGES,
  LANGUAGE_CODES,
  normalizeLanguageCode,
  isValidLanguageCode,
} from './types';
import { BaseTranslator } from './translators/base';
import { GoogleTranslator } from './translators/google';
import { YandexTranslator } from './translators/yandex';
import { LibreTranslator } from './translators/libre';
import { LlmTranslator } from './translators/llm';

/**
 * Фабрика для создания переводчиков
 */
export interface TranslationLibraryConfigExtended extends TranslationLibraryConfig {
  systemPrompt?: string;
  /** Enable reasoning/thinking mode for LLM translator */
  reasoning?: boolean;
  /** Reasoning effort for LLM translator: low | medium | high | xhigh */
  reasoningEffort?: string;
}

function createTranslator(provider: TranslatorProvider, config: TranslationLibraryConfigExtended): BaseTranslator {
  switch (provider) {
    case 'google':
      return new GoogleTranslator({
        apiKey: config.apiKey,
        endpoint: config.endpoint,
        timeout: config.timeout,
        retries: config.retries,
      });
    case 'yandex':
      return new YandexTranslator({
        apiKey: config.apiKey,
        endpoint: config.endpoint,
        timeout: config.timeout,
        retries: config.retries,
      });
    case 'libre':
      return new LibreTranslator({
        apiKey: config.apiKey,
        endpoint: config.endpoint,
        timeout: config.timeout,
        retries: config.retries,
      });
    case 'llm':
      return new LlmTranslator({
        apiKey: config.apiKey,
        endpoint: config.endpoint,
        timeout: config.timeout,
        retries: config.retries,
        systemPrompt: (config as any).systemPrompt,
        reasoning: (config as any).reasoning,
        reasoningEffort: (config as any).reasoningEffort,
      });
    default:
      throw new TranslationError(
        `Unknown provider: ${provider}`,
        provider
      );
  }
}

/**
 * Основная библиотека перевода
 */
export class TranslationLibrary {
  private readonly translator: BaseTranslator;

  constructor(config: TranslationLibraryConfig) {
    this.translator = createTranslator(config.provider, config);
  }

  /**
   * Выполняет перевод текста
   * @param text Текст для перевода
   * @param targetLanguage Целевой язык
   * @param options Дополнительные опции
   * @returns Результат перевода
   * 
   * @example
   * ```typescript
   * const result = await translator.translate('Hello, world!', 'ru');
   * console.log(result.text); // Привет, мир!
   * ```
   */
  async translate(
    text: string,
    targetLanguage: string,
    options?: Partial<TranslationOptions>
  ): Promise<TranslationResult> {
    const translationOptions: TranslationOptions = {
      targetLanguage,
      sourceLanguage: options?.sourceLanguage,
      provider: options?.provider || this.translator.provider,
      chunkSize: options?.chunkSize,
      apiKey: options?.apiKey || this.translator.apiKey,
      endpoint: options?.endpoint || this.translator.endpoint,
      timeout: options?.timeout || this.translator.timeout,
      retries: options?.retries || this.translator.retries,
      signal: options?.signal,
    };

    return await this.translator.translate(text, translationOptions);
  }

  /**
   * Поддерживает ли текущий переводчик потоковый перевод (LLM)
   */
  supportsStreaming(): boolean {
    return typeof (this.translator as any).translateStream === 'function';
  }

  /**
   * Потоковый перевод: делегирует переводчику, если тот умеет стримить.
   * Для провайдеров без стриминга отдаёт результат одним куском.
   */
  async *translateStream(
    text: string,
    targetLanguage: string,
    options?: Partial<TranslationOptions>
  ): AsyncGenerator<{ token: string; done?: boolean; fullText?: string; isReasoning?: boolean }, void, undefined> {
    const streamingTranslator = this.translator as any;
    if (typeof streamingTranslator.translateStream !== 'function') {
      const result = await this.translate(text, targetLanguage, options);
      yield { token: result.text, done: true, fullText: result.text };
      return;
    }

    const translationOptions: TranslationOptions = {
      targetLanguage,
      sourceLanguage: options?.sourceLanguage,
      provider: options?.provider || this.translator.provider,
      chunkSize: options?.chunkSize,
      apiKey: options?.apiKey || this.translator.apiKey,
      endpoint: options?.endpoint || this.translator.endpoint,
      timeout: options?.timeout || this.translator.timeout,
      retries: options?.retries || this.translator.retries,
      signal: options?.signal,
    };

    yield* streamingTranslator.translateStream(text, translationOptions);
  }

  /**
   * Определяет язык текста
   * @param text Текст для определения языка
   * @returns Код языка
   * 
   * @example
   * ```typescript
   * const lang = await translator.detectLanguage('Bonjour le monde');
   * console.log(lang); // fr
   * ```
   */
  async detectLanguage(text: string): Promise<string> {
    return await this.translator.detectLanguage(text);
  }

  /**
   * Получает список поддерживаемых языков
   * @returns Список языков
   * 
   * @example
   * ```typescript
   * const languages = await translator.getSupportedLanguages();
   * console.log(languages); // ['en', 'ru', 'de', ...]
   * ```
   */
  async getSupportedLanguages(): Promise<string[]> {
    return await this.translator.getSupportedLanguages();
  }

  /**
   * Получает информацию о текущем провайдере
   * @returns Информация о провайдере
   */
  getProviderInfo(): {
    provider: TranslatorProvider;
    hasApiKey: boolean;
    hasEndpoint: boolean;
  } {
    return {
      provider: this.translator.provider,
      hasApiKey: !!this.translator.apiKey,
      hasEndpoint: !!this.translator.endpoint,
    };
  }

  /**
   * Inject an external LLMClient instance to avoid dependency issues
   */
  setLlmClient(client: any): void {
    if (this.translator instanceof LlmTranslator) {
      this.translator.setLlmClient(client);
    }
  }
}

// Экспорт типов
export {
  TranslationOptions,
  TranslationResult,
  TranslationError,
  TranslatorProvider,
  TranslationLibraryConfig,
  LanguageInfo,
  SUPPORTED_LANGUAGES,
  LANGUAGE_CODES,
  normalizeLanguageCode,
  isValidLanguageCode,
};

export { BaseTranslator } from './translators/base';
export { GoogleTranslator } from './translators/google';
export { YandexTranslator } from './translators/yandex';
export { LibreTranslator } from './translators/libre';
export { LlmTranslator } from './translators/llm';

export {
  chunkText,
  splitBySentences,
  mergeChunks,
  chunkWithLinks,
  restoreTextWithLinks,
  normalizeText,
  isValidText,
} from './chunker';

// Tag protection module
export {
  PROTECTED_TAG_PATTERNS,
  extractTags,
  restoreTags,
  translateWithTagProtection,
  hasProtectedTags,
  getFoundTags,
} from './tag-protector';

export type { TagInfo } from './tag-protector';
