import { Router, Response } from 'express';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
import { chatService } from '../services/chat.service';
import { messageService } from '../services/message.service';
import { llmService, StreamTimingContext, replaceUserPlaceholders } from '../services/llm.service';
import {
  translateForUser,
  detectLanguage,
  getTranslationService,
  translationService,
  resolveTranslationLlmConnection,
  getSelectedLlmConnectionId,
} from '../services/translation.service';
import { messageRepository } from '../repositories/message.repository';
import { chatRepository } from '../repositories/chat.repository';
import { heroVariationRepository } from '../repositories/hero.variation.repository';
import { Message } from '../types';
import { stripThoughtTags } from '../utils/text';
import db from '../config/database';
import { prepareMemoryTurn, scheduleExtractionAfterTurn } from '../memory/turn';
import { memoryQueue } from '../memory/queue';
import { memoryChat, memoryJobs } from '../memory/repository';
import { memoryEventsHub } from '../memory/events';
import { MemoryStreamAssembly } from '../services/llm.service';

// (removed - now using getTranslationService(userId).settings.enabled)

const router = Router();

// Все роуты требуют аутентификации
router.use(authenticate);

/**
 * SSE Event types
 */
interface SSEEvent {
  event: string;
  data: string;
}

/**
 * Форматирование SSE сообщения
 */
function formatSSEEvent(eventType: string, data: any): string {
  return `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Отправка SSE события
 */
function sendSSEEvent(res: Response, eventType: string, data: any): void {
  // Клиент мог закрыть/обновить страницу (или генерация прервана по закрытию
  // сокета): запись в мёртвый response не должна бросать.
  if (res.writableEnded || res.destroyed) return;
  res.write(formatSSEEvent(eventType, data));
}

/**
 * GET /api/chats
 * Получение списка чатов текущего пользователя
 */
router.get('/', (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const chats = chatService.getAllChats(userId);
    // Логирование updated_at для отладки
    console.log('[ChatsRoute] Loading chats for user', userId, '- chats count:', chats.length);
    chats.forEach(chat => {
      console.log('[ChatsRoute] Chat', chat.id, 'updated_at:', chat.updated_at);
    });
    res.status(200).json(chats);
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/chats/:chatId/stream
 * SSE поток для генерации ответа на последнее сообщение пользователя в чате
 * Token передается через query параметр: ?token=<jwt_token>
 * ВАЖНО: Этот роут должен быть ДО /:id чтобы не конфликтовать
 */
router.get('/:chatId/stream', async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.userId;
  const chatId = parseInt(req.params.chatId, 10);

  if (isNaN(chatId)) {
    return res.status(400).json({ error: 'Invalid chatId' });
  }

  // Настройка SSE заголовков
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  let fullContent = '';
  let fullReasoning = '';
   let translatedText = '';
   let startTime = 0;
   let contentTokenCount = 0;
   let reasoningTokenCount = 0;
   /** Модель скопировала собственный предыдущий ход и после ретрая - генерацию отменяем */
   let repetitionAborted = false;

   // Контекст для отслеживания времени первого токена.
   // firstTokenTime устанавливается при получении первого токена от LLM,
   // что исключает время предпроцессинга из расчёта скорости генерации.
    const timingContext: StreamTimingContext = { firstTokenTime: 0 };

    // Клиент закрыл/обновил страницу: генерацию и пустую заготовку ответа
    // дорабатывать нельзя - прерываем по закрытию соединения (см. onClose ниже).
    let clientDisconnected = false;
    let onClientClose: (() => void) | null = null;

    try {
     // 1. Проверяем доступ к чату
     const chatHeader = chatRepository.getChatById(chatId);
     if (!chatHeader || chatHeader.user_id !== userId) {
       sendSSEEvent(res, 'error', { message: 'Chat not found or access denied' });
       res.end();
       return;
     }

     // Memory-режим не должен тянуть всю историю: `getChatWithMessages`
     // выбирает все сообщения чата и запускает ленивый перевод каждого (§18.2),
     // а режиму нужны только последние реплики - остальное берёт память.
     const contextMode = (chatHeader as any).context_mode === 'memory' ? 'memory' : 'full';
     const chat: any = contextMode === 'memory'
       ? { ...chatHeader, messages: messageRepository.getWindowByChatId(chatId, 40) }
       : await chatService.getChatWithMessages(chatId, userId);

     if (!chat) {
       sendSSEEvent(res, 'error', { message: 'Chat not found or access denied' });
       res.end();
       return;
     }

     if (contextMode === 'memory') {
       // Мягкий лок preempt'ится приходом сообщения: фон уходит в paused с
       // checkpoint и продолжится в простое (§12).
       memoryQueue.preempt(chatId);
     }


    // 2. Находим последнее сообщение пользователя
    const userMessages = chat.messages.filter((m: any) => m.role === 'user');
    if (userMessages.length === 0) {
      sendSSEEvent(res, 'error', { message: 'No user messages found in chat' });
      res.end();
      return;
    }
    const lastUserMessage = userMessages[userMessages.length - 1];

    // 3. Используем контент сообщения (уже может быть переведен на английский)
    console.log('[ChatsRoute] Last user message content:', lastUserMessage.content);
    console.log('[ChatsRoute] Last user message translated_content:', lastUserMessage.translated_content);
    
    // 2.6: Per-user translation settings
    const { settings: userSettings } = getTranslationService(userId);
    const translationEnabled = userSettings.enabled;

    // 4. Создаём AbortController для возможности отмены генерации и переводов.
    //    Регистрируется ДО перевода сообщения пользователя: дисконнект клиента
    //    (закрытие/обновление вкладки, отмена в модалке перевода) должен обрывать
    //    и предпроцессинг памяти (prepareMemoryTurn), и генерацию LLM, и переводы,
    //    иначе токены тратятся впустую на стороне LLM endpoint.
    const abortController = new AbortController();

    // Сохраняю AbortController в LLMService для возможности отмены
    llmService.setAbortController(chatId, abortController);

    // Отмена по закрытию сокета
    onClientClose = () => {
      clientDisconnected = true;
      abortController.abort();
    };
    req.on('close', onClientClose);

    let messageText: string;
    let messageInEnglish: string;

    if (translationEnabled) {
      // Используем оригинальный контент для определения языка и стриминга перевода
      // translated_content может быть уже сохранён из messages.ts, но нам нужен оригинал для UI
      const originalContent = lastUserMessage.content;
      // Для LLM используем уже сохранённый перевод (если есть), чтобы не переводить дважды
      messageInEnglish = lastUserMessage.translated_content || originalContent;
      
      console.log('[ChatsRoute] Original content:', originalContent);
      console.log('[ChatsRoute] Translated content (for LLM):', messageInEnglish);
      
      const detectedLang = await detectLanguage(originalContent);
      console.log('[ChatsRoute] Detected language:', detectedLang);

      if (detectedLang !== 'en' && !lastUserMessage.translated_content) {
        // Отправляем событие начала перевода сообщения пользователя (для UI)
        // Пропускаем повторный перевод если translated_content уже есть в БД
        sendSSEEvent(res, 'user_translation_start', {
          from: detectedLang,
          to: 'en',
          text: originalContent
        });
        
        // Для LLM провайдера - стримим перевод сообщения пользователя (для UI)
        if (userSettings.provider === 'llm') {
          const { LlmTranslator } = require('translation-library');
          // Читаем llmReasoning напрямую из БД, чтобы избежать stale cache
          const reasoningRow = db.prepare(
            "SELECT value FROM settings WHERE user_id = ? AND key = 'translation_llm_reasoning'"
          ).get(userId) as { value?: string | null } | undefined;
          const llmReasoning = reasoningRow?.value !== 'false';
          // Разрешаем подключение для перевода (выбранное в настройках или активное)
          // ДО создания переводчика: LlmTranslator фиксирует model/reasoningEffort в
          // конструкторе, иначе запрос уходит с дефолтной моделью вместо выбранной.
          const connection = resolveTranslationLlmConnection(userId, getSelectedLlmConnectionId(userId));
          const llmTranslator = new LlmTranslator({
            systemPrompt: userSettings.llmSystemPrompt,
            timeout: 300000,
            reasoning: llmReasoning, // Передаем настройку reasoning
            ...(connection ? {
              model: connection.model,
              reasoningEffort: connection.reasoning_effort || 'medium',
            } : {}),
          });
          
          // Инжектируем LLMClient выбранного (или активного) подключения
          try {
            if (connection) {
              const { LLMClient } = require('llm-client');
              const injectedClient = new LLMClient({
                baseURL: connection.base_url,
                apiKey: connection.api_key_decrypted,
                timeout: 900000,
              });
              llmTranslator.setLlmClient(injectedClient);
            }
          } catch (error) {
            console.error('[ChatsRoute] Error injecting LLMClient for user message translation:', error);
          }
          
          // Очищаем оригинальный контент от thinking тегов перед отправкой на перевод
          const cleanContent = stripThoughtTags(originalContent);
          
          // Стримим перевод сообщения пользователя (для UI)
          const userTranslationStream = llmTranslator.translateStream(cleanContent, {
            sourceLanguage: detectedLang,
            targetLanguage: 'en',
            signal: abortController.signal,
          });
          
          let userTranslatedText = '';
          try {
            for await (const chunk of userTranslationStream) {
              if (clientDisconnected || res.writableEnded) break;
              
              const c = chunk as any;
              if (c.done && c.fullText !== undefined) {
                userTranslatedText = c.fullText;
                sendSSEEvent(res, 'user_translation_done', { translatedText: userTranslatedText });
              } else if (c.isReasoning) {
                // Reasoning токен (мысли модели при переводе) — отправляем отдельно
                sendSSEEvent(res, 'user_translation_reasoning_token', { token: c.token });
              } else if (c.token) {
                userTranslatedText += c.token;
                sendSSEEvent(res, 'user_translation_token', { token: c.token });
              }
            }
            
            // Если стрим закончился без done сигнала
            if (!userTranslatedText) {
              userTranslatedText = originalContent;
              sendSSEEvent(res, 'user_translation_done', { translatedText: userTranslatedText });
            }
          } catch (streamError) {
            if (clientDisconnected) {
              console.log('[ChatsRoute] User message translation aborted: client disconnected');
            } else {
              console.error('[ChatsRoute] User message translation stream error:', streamError);
            }
            // Частичный перевод не сохраняем: оригинал остаётся в БД как есть
            userTranslatedText = originalContent;
            sendSSEEvent(res, 'user_translation_done', { translatedText: userTranslatedText });
          }
          
          // Сохраняем результат перевода в БД для последующего использования
          if (userTranslatedText && userTranslatedText !== originalContent) {
            messageRepository.updateMessage(lastUserMessage.id, {
              translated_content: userTranslatedText,
            });
            // Обновляем messageInEnglish для использования в LLM
            messageInEnglish = userTranslatedText;
          }
          console.log(`Streamed user translation for UI: "${originalContent}" -> "${userTranslatedText}"`);
        } else {
          // Для не-LLM провайдеров - переводим целиком (для UI)
          const translatedForUI = await translateForUser(userId, originalContent, detectedLang, 'en');
          sendSSEEvent(res, 'user_translation_done', { translatedText: translatedForUI });
          console.log(`Translated user message for UI: "${originalContent}" -> "${translatedForUI}"`);
          
          // Сохраняем результат перевода в БД и обновляем messageInEnglish для LLM
          if (translatedForUI && translatedForUI !== originalContent) {
            messageRepository.updateMessage(lastUserMessage.id, {
              translated_content: translatedForUI,
            });
            messageInEnglish = translatedForUI;
          }
        }
      } else {
        console.log('[ChatsRoute] Message is already in English, no translation needed');
      }
    } else {
      messageText = lastUserMessage.content;
      messageInEnglish = messageText;
      console.log('[ChatsRoute] Translation disabled, using original content for LLM:', messageText);
    }

    // 4. (AbortController и обработка дисконнекта клиента перенесены выше — до
    //     перевода пользовательского сообщения, чтобы отмена обрывала и перевод)

    // 4.5. Фильтруем последнее сообщение пользователя из истории, чтобы избежать дублирования
     // т.к. currentMessage (messageInEnglish) будет добавлен отдельно в formatMessagesForQwen
     const allUserMessages = chat.messages.filter((m: any) => m.role === 'user');
     let filteredHistory: any[] = chat.messages;
     if (allUserMessages.length > 0) {
       const lastUserMsgId = allUserMessages[allUserMessages.length - 1].id;
       filteredHistory = chat.messages.filter((m: any) => m.id !== lastUserMsgId);
       console.log(`[ChatsRoute] Filtered out last user message (id=${lastUserMsgId}) from history to prevent duplication`);
     }
     
      // 4.9. Режим «Память»: вместо всей истории собираем сид + [ПАМЯТЬ] + окно.
      // Отказ памяти не отменяет ответ (§16): если собрать нечего, чат честно
      // говорит почему, но не падает с ошибкой генерации.
      let memoryAssembly: MemoryStreamAssembly | undefined;
      if (contextMode === 'memory') {
        const sendPhase = (phase: string, detail?: string) => {
          memoryEventsHub.emit(chatId, 'phase', { phase, detail });
          if (!res.writableEnded) sendSSEEvent(res, 'memory_phase', { phase, detail });
        };

        const turn = await prepareMemoryTurn(chatId, userId, messageInEnglish, {
          signal: abortController.signal,
          onPhase: sendPhase,
        });

        if (!turn.ok) {
          sendSSEEvent(res, 'memory_unavailable', { reason: turn.reason, message: turn.message });
          sendSSEEvent(res, 'error', { message: turn.message });
          res.end();
          return;
        }

        memoryAssembly = turn.assembly;
        if (!res.writableEnded) {
          sendSSEEvent(res, 'memory_context', {
            planId: turn.planId,
            iterations: turn.composed.meta.iterations,
            fallbackReason: turn.composed.meta.fallbackReason,
            tokensSeed: turn.assembled.tokensSeed,
            tokensMemory: turn.assembled.tokensMemory,
            tokensWindow: turn.assembled.tokensWindow,
            memoryBudget: turn.assembled.memoryBudget,
            contextLimit: turn.contextLimit,
            entities: turn.composed.material.activated.map((card) => ({ id: card.id, name: card.name, kind: card.kind })),
            readMessages: turn.composed.material.readMessages.map((row) => row.id),
            trimmed: turn.assembled.trimmed,
          });
        }
      }

      // 5. Генерируем поток ответа от LLM с отфильтрованной историей (timingContext передаётся для точного измерения скорости)
      console.log('[ChatsRoute] Sending to LLM:', messageInEnglish);
      const stream = llmService.generateStream(userId, chatId, messageInEnglish, abortController.signal, timingContext, filteredHistory, memoryAssembly);

    // 5. Создаем сообщение ассистента в БДО НЕ перед потоком (чтобы получить ID)
     const createdAt = new Date().toISOString();  // Сохраняем время создания в UTC ISO 8601
     startTime = Date.now();  // Для fallback если timingContext не сработал
    const tempMessage = messageRepository.createMessage(
      chatId,
      'assistant',
      '',
      undefined,
      undefined,
      createdAt
    );
    const newMessageId = String(tempMessage.id);
    
    // Отправляем ID сообщения сразу
    sendSSEEvent(res, 'message_id', { messageId: newMessageId });

    // Keep-alive таймер: отправляет SSE комментарии для поддержания соединения
    // когда модель делает паузы между токенами. Это предотвращает разрыв соединения
    // из-за таймаутов прокси, firewall или Node.js при длительной генерации.
    let lastActivity = Date.now();
    const keepAliveInterval = setInterval(() => {
      if (!res.writableEnded && Date.now() - lastActivity > 2000) {
        try {
          res.write(': keepalive\n\n');
        } catch {
          /* ignore - соединение закрыто */
        }
      }
    }, 2000);

    try {
      // 6. Обрабатываем поток
      for await (const chunk of stream) {
        lastActivity = Date.now();
        if (chunk.type === 'reasoning_token') {
          reasoningTokenCount++;
          fullReasoning += chunk.token;
          sendSSEEvent(res, 'reasoning_token', { token: chunk.token });
        } else if (chunk.type === 'content_token') {
          sendSSEEvent(res, 'content_token', { token: chunk.token });
          fullContent += chunk.token;
          contentTokenCount++;
        } else if (chunk.type === 'prefill') {
          // Префилл: запрос принят эндпоинтом, токенов ещё нет
          sendSSEEvent(res, 'prefill', {});
        } else if (chunk.type === 'repetition_detected') {
          // Сервер оборвал генерацию: она повторяет предыдущий ход ассистента
          sendSSEEvent(res, 'repetition_detected', chunk.meta ?? {});
        } else if (chunk.type === 'stream_restart') {
          // Накопленный дубликат не должен уйти ни клиенту, ни в историю
          fullContent = '';
          fullReasoning = '';
          sendSSEEvent(res, 'stream_restart', chunk.meta ?? {});
        } else if (chunk.type === 'repetition_warning') {
          fullContent = '';
          fullReasoning = '';
          repetitionAborted = true;
          sendSSEEvent(res, 'repetition_warning', chunk.meta ?? {});
        }
      }
    } catch (streamError) {
      // Дисконнект клиента абортит генерацию: пустая заготовка ассистента в
      // истории не нужна (тот же контракт, что и у проверки normal-выхода ниже)
      if (clientDisconnected) {
        console.log(`[ChatsRoute] Generation aborted for chat ${chatId} (client disconnected); removing empty assistant message`);
        messageRepository.deleteMessage(tempMessage.id);
        return;
      }
      throw streamError;
    } finally {
      clearInterval(keepAliveInterval);
    }

    // Клиент ушёл, а реплики не успело родиться: пустой ассистент в истории не
    // нужен, и извлечение по пустому ходу тоже. Пишется только непустой ответ.
    if (clientDisconnected && !fullContent.trim()) {
      console.log(`[ChatsRoute] Client disconnected with empty reply for chat ${chatId}; removing empty assistant message`);
      messageRepository.deleteMessage(tempMessage.id);
      return;
    }

    // Если модель упорно копирует собственный предыдущий ход, пустую запись в
    // истории оставлять нельзя: дубликат только закрепил бы цикл в следующих
    // генерациях (именно так в чате 734 появились три одинаковых сообщения).
    if (repetitionAborted && !fullContent.trim()) {
      console.log(`[ChatsRoute] Generation aborted due to repetition for chat ${chatId}; removing empty assistant message`);
      messageRepository.deleteMessage(tempMessage.id);
      sendSSEEvent(res, 'error', {
        message: 'Генерация остановлена: модель повторила собственный предыдущий ответ. Попробуйте повторить или поднять temperature в настройках подключения.',
      });
      return;
    }

    // 7. Вычисляем метрики генерации
     // ВАЖНО: используем timingContext.firstTokenTime вместо startTime,
     // чтобы исключить время предпроцессинга из расчёта скорости.
     const endTime = Date.now();
     const firstTokenTimestamp = timingContext.firstTokenTime > 0 ? timingContext.firstTokenTime : startTime;
     const durationSecs = firstTokenTimestamp > 0 ? (endTime - firstTokenTimestamp) / 1000 : 0;
    
    // Рассчитываем общую скорость (content + reasoning)
    const totalTokenCount = contentTokenCount + reasoningTokenCount;
    const tokensPerSec = durationSecs > 0 ? totalTokenCount / durationSecs : 0;
    console.log(`[ChatsRoute] Generation stats: ${contentTokenCount} content + ${reasoningTokenCount} reasoning = ${totalTokenCount} tokens, ${durationSecs.toFixed(2)}s, ${tokensPerSec.toFixed(2)} tokens/sec`);

    // 7.5. Удаляем теги <thought> и их содержимое из ответа
    fullContent = stripThoughtTags(fullContent);

     // 7.6. Заменяем плейсхолдеры {{User}}, {user} и т.д. на реальное имя героя
     // Используем display_name (отображаемое имя в чате), фоллбэк на name
     const activeHeroStream = heroVariationRepository.getActiveHeroVariationByUserId(userId);
     const heroNameStream = activeHeroStream?.display_name || activeHeroStream?.name || null;
     fullContent = replaceUserPlaceholders(fullContent, heroNameStream);

     // 7.7. Если контент пустой, а мысли есть — переносим мысли в контент.
     // В reasoning_content оставляем заглушку «Мысли:», чтобы в UI появилась
     // пунктирная линия-разделитель, которой можно воспользоваться для разделения.
     if (!fullContent.trim() && fullReasoning.trim()) {
       fullContent = fullReasoning;
       fullReasoning = 'Мысли:\n';
     }

    // 2.7: Переводим ответ на displayLang (если оригинал на английском и перевод включен)
    // Для LLM провайдера - стримим перевод токенами через SSE
    if (translationEnabled) {
      const responseLang = await detectLanguage(fullContent);
      if (responseLang !== userSettings.displayLang) {
        // Отправляем событие начала перевода
        sendSSEEvent(res, 'translation_start', {
          type: 'assistant_message_translation',
          from: responseLang,
          to: userSettings.displayLang,
          text: fullContent
        });
        
        // Для LLM провайдера - стримим перевод
        if (userSettings.provider === 'llm') {
          const { LlmTranslator } = require('translation-library');
          // Читаем llmReasoning напрямую из БД, чтобы избежать stale cache
          const reasoningRow = db.prepare(
            "SELECT value FROM settings WHERE user_id = ? AND key = 'translation_llm_reasoning'"
          ).get(userId) as { value?: string | null } | undefined;
          const llmReasoning = reasoningRow?.value !== 'false';
          // Разрешаем подключение для перевода (выбранное в настройках или активное)
          // ДО создания переводчика: LlmTranslator фиксирует model/reasoningEffort в
          // конструкторе, иначе запрос уходит с дефолтной моделью вместо выбранной.
          const connection = resolveTranslationLlmConnection(userId, getSelectedLlmConnectionId(userId));
          const llmTranslator = new LlmTranslator({
            systemPrompt: userSettings.llmSystemPrompt,
            timeout: 30000,
            reasoning: llmReasoning, // Передаем настройку reasoning
            ...(connection ? {
              model: connection.model,
              reasoningEffort: connection.reasoning_effort || 'medium',
            } : {}),
          });
          
          // Инжектируем LLMClient выбранного (или активного) подключения
          try {
            if (connection) {
              const { LLMClient } = require('llm-client');
              const injectedClient = new LLMClient({
                baseURL: connection.base_url,
                apiKey: connection.api_key_decrypted,
                timeout: 900000,
              });
              llmTranslator.setLlmClient(injectedClient);
            }
          } catch (error) {
            console.error('[ChatsRoute] Error injecting LLMClient for translation:', error);
          }
          
          // Очищаем fullContent от thinking тегов перед отправкой на перевод
          // Иначе модель при переводе тоже генерирует thinking в своём ответе
          const cleanContent = stripThoughtTags(fullContent);
          
          // Стримим перевод токенами
          const translationStream = llmTranslator.translateStream(cleanContent, {
            sourceLanguage: responseLang,
            targetLanguage: userSettings.displayLang,
            signal: abortController.signal,
          });
          
          try {
            for await (const chunk of translationStream) {
              if (clientDisconnected || res.writableEnded) break;
              
              const c = chunk as any;
              if (c.done && c.fullText !== undefined) {
                translatedText = c.fullText;
                sendSSEEvent(res, 'translation_done', { translatedText });
              } else if (c.isReasoning) {
                // Reasoning токен (мысли модели при переводе) — отправляем отдельно
                sendSSEEvent(res, 'translation_reasoning_token', { token: c.token });
              } else if (c.token) {
                translatedText += c.token;
                sendSSEEvent(res, 'translation_token', { token: c.token });
              }
            }
            
            // Если стрим закончился без done сигнала
            if (!translatedText) {
              translatedText = fullContent;
              sendSSEEvent(res, 'translation_done', { translatedText });
            }
          } catch (streamError) {
            if (clientDisconnected) {
              console.log('[ChatsRoute] Assistant translation aborted: client disconnected');
            } else {
              console.error('[ChatsRoute] Translation stream error:', streamError);
            }
            // translatedText === fullContent → translated_content не сохранится,
            // но сам сгенерированный контент сохранится как обычно
            translatedText = fullContent;
            sendSSEEvent(res, 'translation_done', { translatedText });
          }
        } else {
          // Для не-LLM провайдеров - переводим целиком
          translatedText = await translateForUser(userId, fullContent, responseLang, userSettings.displayLang);
          sendSSEEvent(res, 'translation_done', { translatedText });
        }
        
        console.log(`Translated assistant response: "${fullContent}" -> "${translatedText}"`);
      } else {
        translatedText = fullContent;
      }
    } else {
      translatedText = fullContent;
      console.log('[ChatsRoute] Translation disabled, assistant response saved as-is');
    }

    // 9. Обновляем сообщение ассистента в БД с полным контентом, переводом и метриками
    messageRepository.updateMessage(tempMessage.id, {
      content: fullContent,
      reasoning_content: fullReasoning || null,
      translated_content: translationEnabled && translatedText !== fullContent ? translatedText : undefined,
      generated_at: new Date().toISOString(),
      tokens_per_sec: tokensPerSec,
      total_tokens: totalTokenCount,
      reasoning_tokens: reasoningTokenCount
    });

    // 10. Обновляем updated_at чата
    chatRepository.updateChatUpdatedAt(chatId);
    console.log('[ChatsRoute] Updated updated_at for chat', chatId);

    // 11. Отправляем финальное событие
    sendSSEEvent(res, 'done', { 
      messageId: newMessageId,
      translatedText
    });

    // 11.5. Память: ход состоялся - фоновое извлечение догоняет ленту. Ставится
    // после done, чтобы не занимать очередь до того, как пользователь увидит ответ.
    if (contextMode === 'memory') {
      scheduleExtractionAfterTurn(chatId, userId);
    }

  } catch (error) {
    console.error('Error in /api/chats/:chatId/stream:', error);
    sendSSEEvent(res, 'error', { 
      message: error instanceof Error ? error.message : 'Unknown error'
    });
  } finally {
    if (onClientClose) req.removeListener('close', onClientClose);
    // Очищаем AbortController
    llmService.setAbortController(chatId, null);
    res.end();
  }
});

/**
 * POST /api/chats/:chatId/cancel
 * Отмена генерации для чата - прерывает генерацию на стороне LLM
 */
router.post('/:chatId/cancel', (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const chatId = parseInt(req.params.chatId, 10);

    if (isNaN(chatId)) {
      return res.status(400).json({ error: 'Invalid chatId' });
    }

    // Проверяем доступ к чату
    const chat = chatRepository.getChatById(chatId);
    if (!chat || chat.user_id !== userId) {
      return res.status(404).json({ error: 'Chat not found or access denied' });
    }

    // Отменяем генерацию на стороне LLM
    const cancelled = llmService.cancelGeneration(chatId);

    res.status(200).json({ 
      cancelled,
      message: cancelled ? 'Generation cancelled' : 'No active generation to cancel' 
    });
  } catch (error) {
    console.error('Error in POST /api/chats/:chatId/cancel:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GET /api/chats/:id
 * Получение чата по ID
 */
router.get('/:id', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const chatId = parseInt(req.params.id, 10);

    if (isNaN(chatId)) {
      return res.status(400).json({ error: 'Invalid chat ID' });
    }

    const chat = await chatService.getChatWithMessages(chatId, userId);

    if (!chat) {
      return res.status(404).json({ error: 'Chat not found or access denied' });
    }

    res.status(200).json(chat);
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/chats
 * Создание чата
 * Body: { character_id: number, title?: string, greeting_index?: number, context_mode?: 'full'|'memory' }
 */
router.post('/', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const { character_id, title, greeting_index, context_mode } = req.body;

    if (!character_id) {
      return res.status(400).json({ error: 'character_id is required' });
    }

    // Режим выбирается явно при создании (§15.0), автоопределения по длине нет.
    const memoryMode = context_mode === 'memory';

    const chat = await chatService.createChat(userId, character_id, title, greeting_index);

    if (memoryMode) {
      memoryChat.setMode(chat.id, 'memory');
      // Сид запускается сразу, но не в этом запросе: генерация сида - это вызов
      // модели, а создание чата обязано отвечать мгновенно.
      memoryJobs.enqueue({
        chatId: chat.id,
        userId,
        kind: 'reseed',
        payload: { callLlm: true, autoLock: true },
        dedupe: true,
      });
    }

    res.status(201).json({ ...chat, context_mode: memoryMode ? 'memory' : 'full', memory_seed_id: null });
  } catch (error) {
    const error_ = error as Error & { statusCode?: number };
    const statusCode = error_.statusCode || 400;
    res.status(statusCode).json({ error: error_.message });
  }
});

/**
 * PUT /api/chats/:id
 * Обновление чата
 * Body: { title?: string, character_id?: number }
 */
router.put('/:id', (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const chatId = parseInt(req.params.id, 10);
    const updates = req.body;

    if (isNaN(chatId)) {
      return res.status(400).json({ error: 'Invalid chat ID' });
    }

    const chat = chatService.updateChat(chatId, userId, updates);

    if (!chat) {
      return res.status(404).json({ error: 'Chat not found or access denied' });
    }

    res.status(200).json(chat);
  } catch (error) {
    const error_ = error as Error & { statusCode?: number };
    const statusCode = error_.statusCode || 400;
    res.status(statusCode).json({ error: error_.message });
  }
});

/**
 * DELETE /api/chats/:id
 * Удаление чата
 */
router.delete('/:id', (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const chatId = parseInt(req.params.id, 10);

    if (isNaN(chatId)) {
      return res.status(400).json({ error: 'Invalid chat ID' });
    }

    const deleted = chatService.deleteChat(chatId, userId);

    if (!deleted) {
      return res.status(404).json({ error: 'Chat not found or access denied' });
    }

    // Память чата удаляется каскадом в БД; чистим и in-memory ленту SSE-хаба,
    // иначе на каждый удалённый чат остаётся буфер событий на век процесса.
    memoryEventsHub.forget(chatId);

    res.status(200).json({ message: 'Chat deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /api/chats/generate
 * Генерация ответа от LLM с SSE потоком
 * Body: { chatId: number, message: string }
 */
router.post('/generate', async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.userId;
  const { chatId, message } = req.body;

  // Валидация входных данных
  if (!chatId || !message) {
    return res.status(400).json({ error: 'chatId and message are required' });
  }

  const chatIdNum = parseInt(chatId, 10);
  if (isNaN(chatIdNum)) {
    return res.status(400).json({ error: 'Invalid chatId' });
  }

  // Настройка SSE заголовков
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  let messageId: string | null = null;
  let fullContent = '';
  let genFullReasoning = '';
  let translatedText = '';
  let genStartTime = 0;
  let genContentTokenCount = 0;
  let genReasoningTokenCount = 0;
  /** Модель скопировала собственный предыдущий ход и после ретрая - генерацию отменяем */
  let genRepetitionAborted = false;

  try {
    // 1. Проверяем доступ к чату
    const chat = await chatService.getChatWithMessages(chatIdNum, userId);
    if (!chat) {
      sendSSEEvent(res, 'error', { message: 'Chat not found or access denied' });
      res.end();
      return;
    }

    // 2. Переводим сообщение пользователя на английский (если на русском и перевод включен)
    console.log('[ChatsRoute] Original message:', message);
    
    // 2.6: Per-user translation settings (generate endpoint)
    const { settings: genUserSettings } = getTranslationService(userId);
    const translationEnabled = genUserSettings.enabled;

    let messageInEnglish: string;
    let detectedLang: string;

    if (translationEnabled) {
      detectedLang = await detectLanguage(message);
      console.log('[ChatsRoute] Detected language:', detectedLang);
      messageInEnglish = message;

      if (detectedLang !== 'en') {
        sendSSEEvent(res, 'translation', {
          type: 'user_message_translation',
          from: detectedLang,
          to: 'en'
        });
        messageInEnglish = await translateForUser(userId, message, detectedLang, 'en');
        console.log(`Translated user message: "${message}" -> "${messageInEnglish}"`);
      } else {
        console.log('[ChatsRoute] Message is already in English, no translation needed');
      }
    } else {
      messageInEnglish = message;
      detectedLang = await detectLanguage(message);
      console.log('[ChatsRoute] Translation disabled, using original content for LLM:', message);
    }

    // 3. Сохраняем сообщение пользователя в БД
    const shouldSaveTranslation = translationEnabled && messageInEnglish !== message && messageInEnglish.trim() !== '';
    console.log('[ChatsRoute] Should save translation:', shouldSaveTranslation, '- messageInEnglish:', messageInEnglish);
    const createdAt = new Date().toISOString();  // Сохраняем время создания в UTC ISO 8601
    const userMessage = messageRepository.createMessage(
      chatIdNum,
      'user',
      message,
      shouldSaveTranslation ? messageInEnglish : undefined,
      undefined,
      createdAt
    );
    const savedUserMessageId = userMessage.id;

    // 3.5. Перезагружаем историю из БД после сохранения пользовательского сообщения
    // и фильтруем последнее user сообщение чтобы избежать дублирования
    // т.к. currentMessage (messageInEnglish) будет добавлен отдельно в formatMessagesForQwen
    const refreshedChat = chatRepository.getChatWithMessages(chatIdNum);
    let filteredHistory: any[] = refreshedChat?.messages || [];
    if (refreshedChat && refreshedChat.messages.length > 0) {
      const allUserMsgs = refreshedChat.messages.filter((m: any) => m.role === 'user');
      if (allUserMsgs.length > 0) {
        const lastUserMsgId = allUserMsgs[allUserMsgs.length - 1].id;
        filteredHistory = refreshedChat.messages.filter((m: any) => m.id !== lastUserMsgId);
        console.log(`[ChatsRoute /generate] Filtered out last user message (id=${lastUserMsgId}) from history to prevent duplication`);
      }
    }

    // 4. Создаём контекст для отслеживания времени первого токена
     const genTimingContext: StreamTimingContext = { firstTokenTime: 0 };
     
     // 5. Генерируем поток ответа от LLM с отфильтрованной историей (timingContext передаётся для точного измерения скорости)
     const stream = llmService.generateStream(userId, chatIdNum, messageInEnglish, undefined, genTimingContext, filteredHistory);

    // Keep-alive таймер для /generate endpoint
    let genLastActivity = Date.now();
    const genKeepAliveInterval = setInterval(() => {
      if (!res.writableEnded && Date.now() - genLastActivity > 2000) {
        try {
          res.write(': keepalive\n\n');
        } catch {
          /* ignore - соединение закрыто */
        }
      }
    }, 2000);

    try {
      // 6. Обрабатываем поток
      for await (const chunk of stream) {
        genLastActivity = Date.now();
        if (chunk.type === 'reasoning_token') {
          genReasoningTokenCount++;
          genFullReasoning += chunk.token;
          sendSSEEvent(res, 'reasoning_token', { token: chunk.token });
        } else if (chunk.type === 'content_token') {
          sendSSEEvent(res, 'content_token', { token: chunk.token });
          fullContent += chunk.token;
          genContentTokenCount++;
        } else if (chunk.type === 'prefill') {
          sendSSEEvent(res, 'prefill', {});
        } else if (chunk.type === 'repetition_detected') {
          sendSSEEvent(res, 'repetition_detected', chunk.meta ?? {});
        } else if (chunk.type === 'stream_restart') {
          fullContent = '';
          genFullReasoning = '';
          sendSSEEvent(res, 'stream_restart', chunk.meta ?? {});
        } else if (chunk.type === 'repetition_warning') {
          fullContent = '';
          genFullReasoning = '';
          genRepetitionAborted = true;
          sendSSEEvent(res, 'repetition_warning', chunk.meta ?? {});
        }
      }
    } finally {
      clearInterval(genKeepAliveInterval);
    }

    // Дословный повтор предыдущего хода ассистента: сообщение не сохраняем,
    // иначе дубликат осядет в истории и будет провоцировать повтор снова.
    if (genRepetitionAborted && !fullContent.trim()) {
      console.log(`[ChatsRoute] Generation aborted due to repetition for chat ${chatIdNum}`);
      sendSSEEvent(res, 'error', {
        message: 'Генерация остановлена: модель повторила собственный предыдущий ответ. Попробуйте повторить или поднять temperature в настройках подключения.',
      });
      return;
    }

    // 7. Вычисляем метрики генерации
     // ВАЖНО: используем genTimingContext.firstTokenTime вместо genStartTime,
     // чтобы исключить время предпроцессинга из расчёта скорости.
     const genEndTime = Date.now();
     const genFirstTokenTimestamp = genTimingContext.firstTokenTime > 0 ? genTimingContext.firstTokenTime : genStartTime;
     const genDurationSecs = genFirstTokenTimestamp > 0 ? (genEndTime - genFirstTokenTimestamp) / 1000 : 0;
    
    // Рассчитываем общую скорость (content + reasoning)
    const genTotalTokenCount = genContentTokenCount + genReasoningTokenCount;
    const genTokensPerSec = genDurationSecs > 0 ? genTotalTokenCount / genDurationSecs : 0;
    console.log(`[ChatsRoute] Generation stats: ${genContentTokenCount} content + ${genReasoningTokenCount} reasoning = ${genTotalTokenCount} tokens, ${genDurationSecs.toFixed(2)}s, ${genTokensPerSec.toFixed(2)} tokens/sec`);

    // 7.5. Удаляем теги <thought> и их содержимое из ответа
    fullContent = stripThoughtTags(fullContent);

     // 7.6. Заменяем плейсхолдеры {{User}}, {user} и т.д. на реальное имя героя
     // Используем display_name (отображаемое имя в чате), фоллбэк на name
     const activeHeroGen = heroVariationRepository.getActiveHeroVariationByUserId(userId);
     const heroNameGen = activeHeroGen?.display_name || activeHeroGen?.name || null;
     fullContent = replaceUserPlaceholders(fullContent, heroNameGen);

     // 7.7. Если контент пустой, а мысли есть — переносим мысли в контент.
     // В reasoning_content оставляем заглушку «Мысли:», чтобы в UI появилась
     // пунктирная линия-разделитель, которой можно воспользоваться для разделения.
     if (!fullContent.trim() && genFullReasoning.trim()) {
       fullContent = genFullReasoning;
       genFullReasoning = 'Мысли:\n';
     }

    // 2.7: Переводим ответ на displayLang (если оригинал на английском и перевод включен)
    if (translationEnabled) {
      const responseLang = await detectLanguage(fullContent);
      if (responseLang !== genUserSettings.displayLang) {
        sendSSEEvent(res, 'translation', {
          type: 'assistant_message_translation',
          from: responseLang,
          to: genUserSettings.displayLang
        });
        translatedText = await translateForUser(userId, fullContent, responseLang, genUserSettings.displayLang);
        console.log(`Translated assistant response: "${fullContent}" -> "${translatedText}"`);
      } else {
        translatedText = fullContent;
      }
    } else {
      translatedText = fullContent;
      console.log('[ChatsRoute] Translation disabled, assistant response saved as-is');
    }

    // 9. Сохраняем сообщение ассистента в БД с метриками
    const assistantMessageCreatedAt = new Date().toISOString();  // Время создания в UTC ISO 8601
    const assistantMessage = messageRepository.createMessage(
      chatIdNum,
      'assistant',
      fullContent,
      translationEnabled && translatedText !== fullContent ? translatedText : undefined,
      undefined,
      assistantMessageCreatedAt
    );
    messageId = String(assistantMessage.id);
    
    // Обновляем сообщение с метриками и содержимым мыслей
    messageRepository.updateMessage(assistantMessage.id, {
      reasoning_content: genFullReasoning || null,
      generated_at: new Date().toISOString(),
      tokens_per_sec: genTokensPerSec,
      total_tokens: genTotalTokenCount,
      reasoning_tokens: genReasoningTokenCount
    });

    // 10. Обновляем updated_at чата
    chatRepository.updateChatUpdatedAt(chatIdNum);
    console.log('[ChatsRoute] Updated updated_at for chat', chatIdNum);

    // 11. Отправляем финальное событие
    sendSSEEvent(res, 'done', { 
      messageId,
      translatedText
    });

  } catch (error) {
    console.error('Error in /api/chats/generate:', error);
    sendSSEEvent(res, 'error', { 
      message: error instanceof Error ? error.message : 'Unknown error'
    });
  } finally {
    res.end();
  }
});

export default router;
