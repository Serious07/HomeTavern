/**
 * useMemoryWorker - живой наблюдатель за фоновым воркером режима «Память».
 *
 * Даёт три вещи, которых не хватало в UX (§14, отзыв пользователя):
 * - tail: последние токены модели («бегущая строка») пока строится сид или
 *   идёт извлечение - чтобы было видно, что LLM работает, а не зависло;
 * - busy/ready: можно ли отправлять сообщение (нельзя, пока идёт задача памяти
 *   или сид не зафиксирован);
 * - phase: короткая подпись текущей стадии («сею мир», «извлекаю…»).
 *
 * Источник busy - опрос состояния (счётчики задач на чат), потому что после
 * переподключения SSE по кольцевому буферу нельзя честно вывести «в работе».
 * SSE даёт только токен-хвост, живую фазу и сигнал немедленно переспросить
 * состояние по завершении задачи.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { memoryApi } from '../services/api';
import { MemoryState } from '../types';

const TAIL_LIMIT = 600;

const KIND_LABEL: Record<string, string> = {
  compose: 'ищу в памяти',
  reseed: 'формирую первые воспоминания',
  backfill: 'читаю историю в память',
  extract: 'извлекаю из последних реплик',
  project: 'пересобираю состояние',
  brief: 'обновляю бриф',
};

export interface UseMemoryWorkerReturn {
  enabled: boolean;
  state: MemoryState | null;
  loaded: boolean;
  busy: boolean;
  ready: boolean;
  phase: string | null;
  tail: string;
  /** Нельзя отправлять сообщение: память занята или сид не зафиксирован. */
  blockSend: boolean;
  /** Задача запущена, но эндпоинт ещё не отдал ни одного токена (префилл). */
  prefilling: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

export function useMemoryWorker(chatId: number | null, enabled: boolean): UseMemoryWorkerReturn {
  const [state, setState] = useState<MemoryState | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [phase, setPhase] = useState<string | null>(null);
  const [tail, setTail] = useState('');
  const [liveBusy, setLiveBusy] = useState(false);
  const [prefilling, setPrefilling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * Текст упавшей фоновой задачи. Отдельно от `error`: опрос состояния чистит
   * `error` при каждом успешном `/state`, а задача могла упасть минуту назад -
   * на одном общем поле сообщение о падении исчезало бы через секунду.
   */
  const [jobError, setJobError] = useState<string | null>(null);
  const tailRef = useRef('');

  const refresh = useCallback(async () => {
    if (!chatId || !enabled) return;
    try {
      const response = await memoryApi.state(chatId);
      setState(response.data);
      setError(null);
    } catch (err: any) {
      setError(err.response?.data?.error || 'память недоступна');
    } finally {
      setLoaded(true);
    }
  }, [chatId, enabled]);

  // Опрос состояния: авторитетный busy/ready + подстраховка, если SSE упал.
  useEffect(() => {
    if (!chatId || !enabled) {
      setState(null);
      setLoaded(false);
      return;
    }
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [chatId, enabled, refresh]);

  // Лента процессов: токены + живая фаза + мгновенный переспрос по финалу задачи.
  useEffect(() => {
    if (!chatId || !enabled) return;

    tailRef.current = '';
    setTail('');
    setPhase(null);
    setLiveBusy(false);
    setPrefilling(false);
    setJobError(null);

    // Последняя запущенная задача: по неё подписываем подпись прогресса (у
    // job.progress нет своего kind) и по ней же снимаем ошибку при успехе.
    let kind: string | null = null;

    const source = new EventSource(memoryApi.streamUrl(chatId));

    source.addEventListener('memory', (event: MessageEvent) => {
      let evt: { type: string; payload: any };
      try {
        evt = JSON.parse(event.data);
      } catch {
        return;
      }
      const { type, payload } = evt;

      if (type === 'token') {
        tailRef.current = (tailRef.current + (payload?.text ?? '')).slice(-TAIL_LIMIT);
        setTail(tailRef.current);
        setLiveBusy(true);
        setPrefilling(false);
      } else if (type === 'job.started') {
        tailRef.current = '';
        setTail('');
        kind = payload?.kind ?? null;
        setPhase(KIND_LABEL[kind ?? ''] ?? kind ?? 'работает');
        setLiveBusy(true);
        // От старта до первого токена эндпоинт «греет» контекст - это префилл.
        setPrefilling(true);
        setJobError(null);
      } else if (type === 'phase') {
        setPhase(payload?.detail ?? payload?.phase ?? 'работает');
      } else if (type === 'job.progress') {
        // Догонка истории идёт минутами: счётчик в подписи отличает «работает»
        // от «зависло» лучше, чем неподвижная бегущая строка.
        const label = (kind && KIND_LABEL[kind]) || 'читаю историю в память';
        setPhase(`${label} · батчей ${payload?.batches ?? 0}, сообщений ${payload?.messages ?? 0}`);
      } else if (type === 'job.failed') {
        // Текст падения обязан дойти до пользователя: без него длинная задача
        // «молча» возвращается в очередь, и выглядит это как зависание памяти.
        setLiveBusy(false);
        setPrefilling(false);
        setJobError(payload?.error ? `память: ${payload.error}` : 'память: задача упала');
        void refresh();
      } else if (type === 'job.done') {
        setLiveBusy(false);
        setPrefilling(false);
        setJobError(null);
        void refresh();
      } else if (type === 'job.paused') {
        setLiveBusy(false);
        setPrefilling(false);
        void refresh();
      } else if (type === 'seed.updated' || type === 'seed.locked' || type === 'memory.updated') {
        void refresh();
      }
    });

    source.addEventListener('error', () => {
      // EventSource сам переподключается; живую занятость на это время снимает опрос.
      setLiveBusy(false);
    });

    return () => source.close();
  }, [chatId, enabled, refresh]);

  const ready = Boolean(state?.ready);
  // Занятость считаем только по задачам ЭТОГО чата. queue.running глобален
  // (memoryQueue.status().running - размер busy-множества по всем чатам):
  // фоновая задача в чате A блокировала отправку в memory-чате B, что
  // противоречит preempt-дизайну - фон уступает месту пользователя, а не
  // запрещает ему печатать. queued тоже даёт занятость: цепочка
  // «сид → бэкфилл → извлечение» ставит следующую задачу в очередь до финала
  // текущей, и без queued лента мигала бы пустотой между задачами.
  const stateBusy =
    (state?.counts.jobs.running ?? 0) > 0 ||
    (state?.counts.jobs.queued ?? 0) > 0;
  const busy = enabled && (liveBusy || stateBusy);
  // Отправка блокируется только пока сид не зафиксирован - та фаза «формирую
  // первые воспоминания», ради которой блокировку и просили (§14, п.5). Во
  // время бэкфилла/извлечения отправку НЕ блокируем: очередь уступает -
  // сообщение пользователя preempt'ит фон (preempt), а фон поднимается в
  // простое (resumeIdle). До первого опроса состояние неизвестно (state=null →
  // ready=false) - на этом неведении не блокируем: иначе на обновлении готового
  // чата на мгновение вспыхивает «Память готовит мир».
  const blockSend = enabled && loaded && !ready;

  // Осели - убираем хвост и подпись, чтобы «бегущая строка» не висела после
  // завершения LLM. Ошибку не трогаем: её пользователь должен разбирать.
  useEffect(() => {
    if (!busy) {
      tailRef.current = '';
      setTail('');
      setPhase(null);
    }
  }, [busy]);

  return { enabled, state, loaded, busy, ready, phase, tail, blockSend, prefilling, error: jobError ?? error, refresh };
}
