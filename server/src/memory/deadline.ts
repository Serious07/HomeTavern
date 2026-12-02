/**
 * Дедлайн одного вызова модели (режим «Память», §11/§17).
 *
 * Транспортный потолок llm-client настраивается окружением и он намеренно
 * большой: реальные проходы считаются минутами. Но полагаться только на него
 * нельзя - зависший вызов блокирует всю очередь (одна задача на процесс), а
 * пользователь видит «бегущую строку» вместо ответа. Поэтому каждый вспомога-
 * тельный проход получает собственный потолок и честную причину отмены: по ней
 * задача в очереди и падает с внятным текстом, а не с «This operation was aborted».
 *
 * `done()` обязателен: он снимает таймер и слушателя родительского сигнала,
 * иначе на тысячах батчей бэкфилла накопятся висячие таймеры.
 */

export interface Deadline {
  /** Сигнал для LLM-вызова: undefined, если дедлайн не задан и родителя нет. */
  signal?: AbortSignal;
  /** Снять таймер и слушателя. Идемпотентен. */
  done: () => void;
  /**
   * Отметить, что модель начала выдавать токены: с этого момента дедлайн
   * снимается. Решение человека 2026-12-02: обрывать генерацию по таймеру
   * посреди размышления нельзя - оборванный на середине «мыслительный процесс»
   * портит и ответ, и доверие к режиму; лучше ждать до конца (транспортный
   * потолок bodyTimeout и кнопка отмены остаются). Дедлайн сторожит только
   * префилл: генерация, которая так и не началась, - это зависший эндпоинт.
   */
  progress: () => void;
}

/**
 * Запас потолка вывода поверх бюджета размышления, токенов.
 *
 * `reasoning_budget_tokens` ограничивает только thinking. Если `max_tokens` не
 * больше бюджета, модель доходит до потолка в размышлении и отдаёт пустой
 * content ("reached max tokens while still thinking") - весь structured-output
 * контракт превращается в ноль распарсенных ответов. Отсюда правило:
 * max_tokens = reasoning_budget + этот запас.
 */
export const ANSWER_MARGIN_TOKENS = 2000;

export function withDeadline(timeoutMs: number | undefined, label: string, parent?: AbortSignal): Deadline {
  if (!timeoutMs || timeoutMs <= 0) {
    return { signal: parent, done: () => undefined, progress: () => undefined };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`${label} не начал отдавать токены за ${Math.round(timeoutMs / 1000)} с - увеличь таймаут в настройках режима`));
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  const onParentAbort = () => controller.abort(parent!.reason ?? new Error(`${label}: отменено`));
  if (parent) {
    if (parent.aborted) onParentAbort();
    else parent.addEventListener('abort', onParentAbort, { once: true });
  }

  let closed = false;
  return {
    signal: controller.signal,
    progress: () => {
      // Первый токен: эндпоинт жив, он генерирует. Таймер-сторож префилла
      // больше не нужен - дальше обрывать генерацию нечем.
      if (closed) return;
      clearTimeout(timer);
    },
    done: () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (parent) parent.removeEventListener('abort', onParentAbort);
    },
  };
}
