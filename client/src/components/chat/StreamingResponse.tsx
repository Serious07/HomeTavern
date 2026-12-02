import React, { useEffect, useState, useRef, useCallback } from 'react';
import { Message } from '../../types';
import { STORAGE_KEYS } from '../../constants/storage';
import { MarkdownRenderer } from '../common/MarkdownRenderer';
import { diagLog } from '../../utils/diagnostics';

interface StreamingResponseProps {
  chatId: number;
  onStop?: () => void;
  onComplete?: (message: Message) => void;
  onError?: (error: string) => void;
  showThinking?: boolean;  // Внешнее состояние showThinking (опционально для обратной совместимости)
  onToggleThinking?: () => void;  // Callback для переключения состояния
  onTranslationStart?: (data: { from: string; to: string; text: string }) => void;
  onTranslationToken?: (token: string) => void;
  onTranslationReasoningToken?: (token: string) => void;
  onTranslationDone?: (translatedText: string) => void;
  onUserTranslationStart?: (data: { from: string; to: string; text: string }) => void;
  onUserTranslationToken?: (token: string) => void;
  onUserTranslationReasoningToken?: (token: string) => void;
  onUserTranslationDone?: (translatedText: string) => void;
  onMessageId?: (messageId: number) => void;
}

const StreamingResponse: React.FC<StreamingResponseProps> = ({
  chatId,
  onStop,
  onComplete,
  onError,
  showThinking: externalShowThinking,
  onToggleThinking,
  onTranslationStart,
  onTranslationToken,
  onTranslationReasoningToken,
  onTranslationDone,
  onUserTranslationStart,
  onUserTranslationToken,
  onUserTranslationReasoningToken,
  onUserTranslationDone,
  onMessageId,
}) => {
  const [isStreaming, setIsStreaming] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [content, setContent] = useState('');
  const [reasoningContent, setReasoningContent] = useState('');
  /**
   * «Идёт префилл…»: сервер присылает событие prefill сразу после отправки
   * запроса; первый же токен снимает флаг. Пока эндпоинт молчит, честно
   * показывать не «Печатает...», а прогрев контекста.
   */
  const [prefilling, setPrefilling] = useState(false);
  /**
   * Предупреждение о дословном повторе: сервер прерывает такую генерацию и
   * один раз перезапускает её. Пользователь должен видеть, что происходит,
   * иначе «исчезнувший» текст выглядит как баг клиента.
   */
  const [repetitionNotice, setRepetitionNotice] = useState<string | null>(null);
  // Что сейчас делает режим «Память» до первого токена (§13): собрать индекс,
  // прогнать композер, подогнать окно. Покажем это вместо «Печатает...», чтобы
  // пауза в несколько секунд не выглядела зависшим стримом.
  const [memoryPhase, setMemoryPhase] = useState<string | null>(null);
  // Локальное состояние только если не передано внешнее
  const [internalShowThinking, setInternalShowThinking] = useState(false);
  
  // Используем внешнее или внутреннее состояние
  const actualShowThinking = externalShowThinking !== undefined 
    ? externalShowThinking 
    : internalShowThinking;
  
  // Ref для отслеживания того, что reasoningContent был получен (чтобы показывать кнопку если есть мысли)
  const hasReasoningContentRef = useRef(false);
  
  // Ref для отслеживания ошибки (чтобы eventSource.onerror мог видеть обновлённое значение)
  const errorRef = useRef<string | null>(null);
  useEffect(() => {
    errorRef.current = error;
  }, [error]);

  // Бегущая строка размышления: прижим viewport к правому краю - новые токены
  // появляются справа, и последний всегда виден (скрипт RTL не ломает: просто
  // держим scrollLeft на конце строки).
  useEffect(() => {
    const el = thinkingTickerRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [reasoningContent, actualShowThinking]);
  
  // Ref для скролла к стриминговому сообщению и к концу контента
  const streamingMessageRef = useRef<HTMLDivElement>(null);
  const contentEndRef = useRef<HTMLDivElement>(null);

  // Viewport бегущей строки «думает»: скроллим вправо при каждом обновлении,
  // чтобы последний сгенерированный токен оставался видимым.
  const thinkingTickerRef = useRef<HTMLSpanElement>(null);
  
  // Ref для chatId (чтобы использовать в handleStop)
  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;
  
  // Ref для callbacks чтобы предотвратить повторное создание EventSource при re-render
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onTranslationStartRef = useRef(onTranslationStart);
  onTranslationStartRef.current = onTranslationStart;
  const onTranslationTokenRef = useRef(onTranslationToken);
  onTranslationTokenRef.current = onTranslationToken;
  const onTranslationReasoningTokenRef = useRef(onTranslationReasoningToken);
  onTranslationReasoningTokenRef.current = onTranslationReasoningToken;
  const onTranslationDoneRef = useRef(onTranslationDone);
  onTranslationDoneRef.current = onTranslationDone;
  const onUserTranslationStartRef = useRef(onUserTranslationStart);
  onUserTranslationStartRef.current = onUserTranslationStart;
  const onUserTranslationTokenRef = useRef(onUserTranslationToken);
  onUserTranslationTokenRef.current = onUserTranslationToken;
  const onUserTranslationReasoningTokenRef = useRef(onUserTranslationReasoningToken);
  onUserTranslationReasoningTokenRef.current = onUserTranslationReasoningToken;
  const onUserTranslationDoneRef = useRef(onUserTranslationDone);
  onUserTranslationDoneRef.current = onUserTranslationDone;
  const onMessageIdRef = useRef(onMessageId);
  onMessageIdRef.current = onMessageId;
  
  const eventSourceRef = useRef<EventSource | null>(null);
  const messageIdRef = useRef<number>(0);
  const translatedTextRef = useRef<string | null>(null);
  const contentRef = useRef<string>('');
  const reasoningContentRef = useRef<string>('');
  // ===== Пакетный вывод токенов =====
  // Раньше КАЖДЫЙ токен вызывал setContent/setReasoningContent, то есть полный
  // ре-рендер стримящегося сообщения. Теперь токены накапливаются в ref-ах выше,
  // а в состояние попадают не чаще одного раза за кадр.
  const flushRafRef = useRef<number | null>(null);

  const flushTokens = useCallback(() => {
    if (flushRafRef.current !== null) return;
    flushRafRef.current = requestAnimationFrame(() => {
      flushRafRef.current = null;
      setContent(contentRef.current);
      setReasoningContent(reasoningContentRef.current);
    });
  }, []);

  // Принудительный синхронный сброс — на done/stop/error, чтобы ни один токен
  // не потерялся в еще не наступившем кадре.
  const flushTokensNow = useCallback(() => {
    if (flushRafRef.current !== null) {
      cancelAnimationFrame(flushRafRef.current);
      flushRafRef.current = null;
    }
    setContent(contentRef.current);
    setReasoningContent(reasoningContentRef.current);
  }, []);

  useEffect(() => {
    return () => {
      if (flushRafRef.current !== null) {
        cancelAnimationFrame(flushRafRef.current);
        flushRafRef.current = null;
      }
    };
  }, []);
  
  // Эффект для автоматического скролла к стриминговому сообщению при изменении контента
  useEffect(() => {
    // Скроллим к концу контента при каждом изменении content или reasoningContent
    // Используем contentEndRef чтобы скроллить точно к концу контента, а не к началу сообщения
    const scrollToContentEnd = () => {
      if (contentEndRef.current) {
        // Используем scrollMarginBottom чтобы скролл останавливался чуть выше кнопок внизу
        contentEndRef.current.style.scrollMarginBottom = '80px';
        contentEndRef.current.scrollIntoView({ behavior: 'auto', block: 'end' });
      } else if (streamingMessageRef.current) {
        // Fallback к старому поведению если contentEndRef не доступен
        streamingMessageRef.current.scrollIntoView({ behavior: 'auto', block: 'end' });
      }
    };
    
    // Вызываем скролл с небольшим задержкой чтобы дать браузеру время на рендеринг нового контента
    const timeoutId = setTimeout(scrollToContentEnd, 0);
    return () => clearTimeout(timeoutId);
  }, [content, reasoningContent]);

  useEffect(() => {
    const token = localStorage.getItem(STORAGE_KEYS.TOKEN);
    const url = token 
      ? `/api/chats/${chatId}/stream?token=${token}`
      : `/api/chats/${chatId}/stream`;
    
    const eventSource = new EventSource(url);
    eventSourceRef.current = eventSource;

    // Слушаем named events (server использует format: event: eventName)
    eventSource.addEventListener('reasoning_token', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        // Токен копится в ref; в состояние попадёт пакетом на ближайшем кадре.
        reasoningContentRef.current += data.token;
        hasReasoningContentRef.current = true;
        flushTokens();
      } catch (err) {
        // Ignore parse errors
      }
    });

    eventSource.addEventListener('content_token', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        // Токен копится в ref; в состояние попадёт пакетом на ближайшем кадре.
        contentRef.current += data.token;
        flushTokens();
      } catch (err) {
        // Ignore parse errors
      }
    });

    // Запрос ушёл на эндпоинт, токенов ещё нет - до первого токена показываем
    // «Идёт префилл…» вместо «Печатает...».
    eventSource.addEventListener('prefill', () => {
      setPrefilling(true);
    });

    const endPrefill = () => {
      setPrefilling(false);
      // Первый токен - память уже не «готовится»: фаза сборки больше не нужна.
      setMemoryPhase(null);
    };
    eventSource.addEventListener('reasoning_token', endPrefill);
    eventSource.addEventListener('content_token', endPrefill);

    eventSource.addEventListener('message_id', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        messageIdRef.current = data.messageId;
        if (onMessageIdRef.current) {
          onMessageIdRef.current(data.messageId);
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    eventSource.addEventListener('translation', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        if (data.translatedText) {
          translatedTextRef.current = data.translatedText;
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    // Новые SSE events для стриминга перевода
    eventSource.addEventListener('translation_start', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        if (onTranslationStartRef.current) {
          onTranslationStartRef.current({ from: data.from, to: data.to, text: data.text });
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    eventSource.addEventListener('translation_token', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        if (data.token) {
          translatedTextRef.current = (translatedTextRef.current || '') + data.token;
          if (onTranslationTokenRef.current) {
            onTranslationTokenRef.current(data.token);
          }
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    // Reasoning токены при переводе (мысли модели)
    eventSource.addEventListener('translation_reasoning_token', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        if (data.token) {
          if (onTranslationReasoningTokenRef.current) {
            onTranslationReasoningTokenRef.current(data.token);
          }
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    // === События перевода сообщения пользователя ===
    eventSource.addEventListener('user_translation_start', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        if (onUserTranslationStartRef.current) {
          onUserTranslationStartRef.current({ from: data.from, to: data.to, text: data.text });
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    eventSource.addEventListener('user_translation_token', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        if (data.token) {
          if (onUserTranslationTokenRef.current) {
            onUserTranslationTokenRef.current(data.token);
          }
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    eventSource.addEventListener('user_translation_reasoning_token', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        if (data.token) {
          if (onUserTranslationReasoningTokenRef.current) {
            onUserTranslationReasoningTokenRef.current(data.token);
          }
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    eventSource.addEventListener('user_translation_done', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        if (data.translatedText) {
          if (onUserTranslationDoneRef.current) {
            onUserTranslationDoneRef.current(data.translatedText);
          }
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    eventSource.addEventListener('translation_done', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        if (data.translatedText) {
          translatedTextRef.current = data.translatedText;
          if (onTranslationDoneRef.current) {
            onTranslationDoneRef.current(data.translatedText);
          }
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    // === Защита от дословных повторов на стороне сервера ===
    // Генерация скопировала предыдущий ход ассистента и будет перезапущена
    eventSource.addEventListener('repetition_detected', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        diagLog('stream-repetition', `attempt=${data.attempt} detected=${data.detectedChars} prev=${data.previousChars}`);
        setRepetitionNotice(
          'Модель начала повторять собственный предыдущий ответ - генерация перезапущена с другими параметрами.'
        );
      } catch (err) {
        // Ignore parse errors
      }
    });

    // Новая попытка начинается с чистого листа: накопленный дубликат стираем,
    // иначе он останется на экране и попадёт в сохраняемое сообщение
    eventSource.addEventListener('stream_restart', () => {
      contentRef.current = '';
      reasoningContentRef.current = '';
      setMemoryPhase(null);
      flushTokensNow();
    });

    // Повтор остался и после перезапуска - генерация остановлена на сервере
    eventSource.addEventListener('repetition_warning', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        diagLog('stream-repetition-final', `attempt=${data.attempt} detected=${data.detectedChars}`);
        setRepetitionNotice(
          'Модель упорно повторяет предыдущий ответ - генерация остановлена, чтобы не засорять историю.'
        );
      } catch (err) {
        // Ignore parse errors
      }
    });

    // === События режима «Память» (§13) ===
    eventSource.addEventListener('memory_phase', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        setMemoryPhase(data.detail || data.phase || 'готовлю память');
      } catch {
        /* ignore */
      }
    });

    eventSource.addEventListener('memory_unavailable', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        setMemoryPhase(`память недоступна: ${data.message || data.reason}`);
      } catch {
        /* ignore */
      }
    });

    eventSource.addEventListener('error', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        console.error('[SSE error] Server reported error:', data.message);
        const errorMessage = data.message || 'Ошибка генерации ответа на сервере';
        diagLog('stream-err', errorMessage);
        setError(errorMessage);
        setIsStreaming(false);
        eventSource.close();
        eventSourceRef.current = null;

        // Notify parent of the error (используем ref)
        if (onErrorRef.current) {
          onErrorRef.current(errorMessage);
        }
      } catch (err) {
        // If we can't parse the error event, treat it as a connection error
        console.error('[SSE error] Error parsing error event or connection error:', err);
      }
    });

    eventSource.addEventListener('done', (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        // Логируем ТОЛЬКО длины, а не сами тексты. console.log удерживает ссылку на
        // аргумент, поэтому дамп всего ответа и всех размышлений мешает сборщику
        // мусора: на длинной сессии это напрямую приближает OOM-крах вкладки.
        console.log('[SSE done] content:', contentRef.current.length, 'симв., reasoning:', reasoningContentRef.current.length, 'симв.');
        diagLog('stream-done', `content=${contentRef.current.length} reasoning=${reasoningContentRef.current.length}`);
        // Синхронный сброс накопленного: иначе последние токены, ожидающие кадра,
        // не попали бы в сообщение, передаваемое родителю.
        flushTokensNow();
        setIsStreaming(false);
        eventSource.close();
        eventSourceRef.current = null;

        // Call onComplete with the final message (используем ref)
        if (onCompleteRef.current) {
          onCompleteRef.current({
            id: messageIdRef.current || (data.messageId ? parseInt(data.messageId) : 0),
            chat_id: chatId,
            user_id: 0,
            content: contentRef.current,
            role: 'assistant',
            reasoning_content: reasoningContentRef.current,
            translated_content: translatedTextRef.current || data.translatedText || null,
            created_at: new Date().toISOString(),
          } as Message);
        }
      } catch (err) {
        console.error('[SSE done] Error in done handler:', err);
        // Ignore parse errors
      }
    });

    eventSource.onerror = (err) => {
      // Only handle as connection error if we haven't already received a server error
      if (!errorRef.current) {
        console.error('SSE Connection Error:', err);
        console.error('EventSource readyState:', eventSource.readyState);
        console.error('EventSource url:', eventSource.url);
        
        setIsStreaming(false);
        eventSource.close();
        eventSourceRef.current = null;

        const errorMessage = 'Ошибка соединения с потоком ответа. Проверьте консоль сервера.';
        setError(errorMessage);

        if (onErrorRef.current) {
          onErrorRef.current(errorMessage);
        }
      }
    };

    return () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, [chatId]); // Только chatId в зависимостях - callbacks через ref

  // Функция остановки генерации
  const handleStop = async () => {
    console.log('[handleStop] Stopping generation');
    diagLog('stream-stop', `content=${contentRef.current.length} reasoning=${reasoningContentRef.current.length}`);
    
    // Сначала закрываем SSE соединение
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    
    // Отправляем запрос на сервер для отмены генерации на стороне LLM
    try {
      const token = localStorage.getItem(STORAGE_KEYS.TOKEN);
      const cancelUrl = `/api/chats/${chatIdRef.current}/cancel`;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      
      console.log('[handleStop] Sending cancel request to:', cancelUrl);
      await fetch(cancelUrl, {
        method: 'POST',
        headers,
      });
      console.log('[handleStop] Cancel request sent successfully');
    } catch (err) {
      console.error('[handleStop] Error sending cancel request:', err);
      // Не блокируем остановку если отмена не удалась
    }
    
    // Синхронный сброс накопленных токенов перед передачей частичного сообщения.
    flushTokensNow();
    setIsStreaming(false);
    
    // Вызываем onComplete с текущим контентом (используем refs)
    if (onComplete && (contentRef.current || reasoningContentRef.current)) {
      console.log('[handleStop] Calling onComplete with partial message');
      onComplete({
        id: messageIdRef.current,
        chat_id: chatIdRef.current,
        user_id: 0,
        content: contentRef.current,
        role: 'assistant',
        reasoning_content: reasoningContentRef.current,
        translated_content: translatedTextRef.current,
        created_at: new Date().toISOString(),
      } as Message);
    }
    
    if (onStop) {
      console.log('[handleStop] Calling onStop callback');
      onStop();
    }
  };

  return (
    <div ref={streamingMessageRef} className="bg-gray-700/50 rounded-2xl p-4 animate-fadeIn">
      {/* Typing indicator */}
      {isStreaming && (
        <div className="flex items-center gap-2 mb-3">
          <div className="flex gap-1">
              <span className="w-2 h-2 bg-gray-400 rounded-full animate-bounce"></span>
              <span className="w-2 h-2 bg-gray-400 rounded-full animate-bounce delay-100"></span>
              <span className="w-2 h-2 bg-gray-400 rounded-full animate-bounce delay-200"></span>
            </div>
          <span className={`text-sm ${!content && memoryPhase ? 'text-emerald-400' : 'text-gray-400'}`}>
            {prefilling && !content
              ? 'Идёт префилл…'
              : (!content && memoryPhase ? memoryPhase : 'Печатает...')}
          </span>
        </div>
      )}

      {/* Reasoning content: компактная «бегущая строка» мысли вместо громоздкого
          дропдауна (§14). По умолчанию видно хвост latest-мысли в одну строку;
          шеврон разворачивает полный текст со скроллом. Мобильно-дружелюбно. */}
      {reasoningContent && hasReasoningContentRef.current && (
        <div className="mb-3 pb-3 border-b border-gray-600">
          <button
            onClick={onToggleThinking || (() => setInternalShowThinking(!actualShowThinking))}
            className="flex items-center gap-2 w-full text-left text-gray-500 hover:text-gray-300 transition"
          >
            <span className="inline-block w-1.5 h-1.5 rounded-full bg-violet-400 animate-pulse shrink-0" />
            <span className="text-xs shrink-0">думает</span>
            {!actualShowThinking && (
              /*
               * Бегущая строка: последние ~400 символов размышления в viewport
               * без text-overflow: ellipsis. `truncate` прятал ПРАЙЦНЫЙ край под
               * многоточие - то есть ровно последний сгенерированный токен,
               * который и есть самое свежее. Здесь строка скроллится вправо на
               * каждом обновлении: новый токен всегда виден, старые уходят за
               * левый край.
               */
              <span
                ref={thinkingTickerRef}
                className="flex-1 min-w-0 overflow-hidden whitespace-nowrap text-xs italic text-gray-500"
              >
                {(() => {
                  const tailSrc = reasoningContent.length > 400 ? reasoningContent.slice(-400) : reasoningContent;
                  return tailSrc.replace(/\s+/g, ' ');
                })()}
              </span>
            )}
            <svg
              className={`w-4 h-4 shrink-0 transition-transform ${actualShowThinking ? 'rotate-180' : ''}`}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          {actualShowThinking && (
            <div className="mt-2 p-3 bg-gray-800/50 rounded-lg text-sm text-gray-400 whitespace-pre-wrap max-h-64 overflow-y-auto">
              {reasoningContent}
            </div>
          )}
        </div>
      )}

      {/* Streaming content */}
      <div className="text-white">
        <MarkdownRenderer streaming>{content}</MarkdownRenderer>
      </div>
      {/* Ref для скролла к концу контента */}
      <div ref={contentEndRef} className="scroll-mb-20" />

      {/* Error message */}
      {repetitionNotice && !error && (
        <div className="mt-3 p-3 bg-amber-900/30 border border-amber-700 rounded-lg">
          <p className="text-amber-400 text-sm">{repetitionNotice}</p>
        </div>
      )}

      {error && (
        <div className="mt-3 p-3 bg-red-900/30 border border-red-700 rounded-lg">
          <p className="text-red-400 text-sm">{error}</p>
          <button
            onClick={() => {
              // Перезапускаем SSE подключение для повторной попытки
              setError(null);
              setIsStreaming(true);
              
              const token = localStorage.getItem(STORAGE_KEYS.TOKEN);
              const url = token 
                ? `/api/chats/${chatId}/stream?token=${token}`
                : `/api/chats/${chatId}/stream`;
              
              const retrySource = new EventSource(url);
              eventSourceRef.current = retrySource;

              // Повторная подписка на события
              retrySource.addEventListener('reasoning_token', (event: MessageEvent) => {
                try {
                  const data = JSON.parse(event.data);
                  // Тот же пакетный вывод, что и в основном подключении:
                  // раньше retry-путь на каждый токен делал отдельный ре-рендер.
                  reasoningContentRef.current += data.token;
                  hasReasoningContentRef.current = true;
                  flushTokens();
                } catch (err) {
                  // Ignore parse errors
                }
              });

              retrySource.addEventListener('content_token', (event: MessageEvent) => {
                try {
                  const data = JSON.parse(event.data);
                  contentRef.current += data.token;
                  flushTokens();
                } catch (err) {
                  // Ignore parse errors
                }
              });

              retrySource.addEventListener('message_id', (event: MessageEvent) => {
                try {
                  const data = JSON.parse(event.data);
                  messageIdRef.current = data.messageId;
                } catch (err) {
                  // Ignore parse errors
                }
              });

              retrySource.addEventListener('translation', (event: MessageEvent) => {
                try {
                  const data = JSON.parse(event.data);
                  if (data.translatedText) {
                    translatedTextRef.current = data.translatedText;
                  }
                } catch (err) {
                  // Ignore parse errors
                }
              });

              retrySource.addEventListener('done', (event: MessageEvent) => {
                try {
                  const data = JSON.parse(event.data);
                  // Синхронно отдаём накопленное, чтобы ни один токен не потерялся
                  // в ещё не наступившем кадре перед передачей сообщения родителю.
                  flushTokensNow();
                  diagLog('stream-done', `retry content=${contentRef.current.length} reasoning=${reasoningContentRef.current.length}`);
                  setIsStreaming(false);
                  retrySource.close();
                  eventSourceRef.current = null;

                  if (onComplete) {
                    onComplete({
                      id: messageIdRef.current || (data.messageId ? parseInt(data.messageId) : 0),
                      chat_id: chatId,
                      user_id: 0,
                      content: contentRef.current,
                      role: 'assistant',
                      reasoning_content: reasoningContentRef.current,
                      translated_content: translatedTextRef.current || data.translatedText || null,
                      created_at: new Date().toISOString(),
                    } as Message);
                  }
                } catch (err) {
                  // Ignore parse errors
                }
              });

              retrySource.addEventListener('error', (event: MessageEvent) => {
                try {
                  const data = JSON.parse(event.data);
                  console.error('[SSE error retry] Server reported error:', data.message);
                  const errorMessage = data.message || 'Ошибка генерации ответа на сервере';
                  setError(errorMessage);
                  setIsStreaming(false);
                  retrySource.close();
                  eventSourceRef.current = null;

                  if (onError) {
                    onError(errorMessage);
                  }
                } catch (err) {
                  console.error('[SSE error retry] Error parsing error event:', err);
                }
              });

              retrySource.onerror = (err) => {
                if (!errorRef.current) {
                  console.error('SSE Connection Error (retry):', err);
                  setIsStreaming(false);
                  retrySource.close();
                  eventSourceRef.current = null;

                  const errorMessage = 'Ошибка соединения с потоком ответа. Проверьте консоль сервера.';
                  setError(errorMessage);

                  if (onError) {
                    onError(errorMessage);
                  }
                }
              };
            }}
            className="mt-2 px-3 py-1 bg-red-700 hover:bg-red-600 rounded text-sm text-white transition flex items-center gap-1"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            Повторить
          </button>
        </div>
      )}

      {/* Stop button и кнопка сворачивания размышлений - внизу сообщения */}
      {isStreaming && (
        <div className="mt-4 flex justify-start gap-2">
          <button
            onClick={handleStop}
            className="px-4 py-2 bg-red-600 hover:bg-red-500 active:bg-red-700 rounded-none text-sm font-semibold text-white transition flex items-center gap-2 ring-1 ring-red-400/60"
          >
            <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
              <rect x="6" y="6" width="12" height="12" />
            </svg>
            Прервать генерацию
          </button>
          {reasoningContent && hasReasoningContentRef.current && (
            <button
              onClick={onToggleThinking || (() => setInternalShowThinking(!actualShowThinking))}
              className="px-4 py-2 bg-gray-600 hover:bg-gray-500 rounded-lg text-sm text-white transition flex items-center gap-2"
            >
              <svg
                className={`w-4 h-4 transition-transform ${actualShowThinking ? 'rotate-180' : ''}`}
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M19 9l-7 7-7-7"
                />
              </svg>
              {actualShowThinking ? 'Свернуть размышления' : 'Развернуть размышления'}
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default StreamingResponse;
