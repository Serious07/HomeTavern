import test from 'node:test';
import assert from 'node:assert/strict';

import { withDeadline, ANSWER_MARGIN_TOKENS } from '../src/memory/deadline';

/**
 * Контур A: дедлайн вспомогательного вызова.
 *
 * Проверяется не «сработал ли таймер», а два свойства, на которых держится
 * очередь: причина отмены читаема человеком (по ней задача падает с внятным
 * текстом в ленте) и `done()` не оставляет висячих таймеров и слушателей -
 * иначе на бэкфилле в тысячи батчей они накапливаются в процессе.
 */

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test('дедлайн не задан - сигнал родителя проходит как есть и done безопасен', () => {
  const parent = new AbortController();
  const first = withDeadline(undefined, 'посев мира', parent.signal);
  const second = withDeadline(0, 'посев мира', parent.signal);

  assert.equal(first.signal, parent.signal);
  assert.equal(second.signal, parent.signal);
  assert.doesNotThrow(() => {
    first.done();
    first.done();
  });
});

test('дедлайн прерывает вызов с причиной, понятной пользователю', async () => {
  const deadline = withDeadline(20, 'батч извлечения');
  try {
    await wait(60);
    assert.ok(deadline.signal!.aborted, 'по истечении потолок обязан быть снят');
    assert.match(String((deadline.signal!.reason as Error).message), /батч извлечения/);
    assert.match(String((deadline.signal!.reason as Error).message), /не уложился/);
  } finally {
    deadline.done();
  }
});

test('отмена родителя отменяет дедлайн и сохраняет причину родителя', () => {
  const parent = new AbortController();
  const deadline = withDeadline(60_000, 'ход агента', parent.signal);
  const reason = new Error('пользователь нажал стоп');

  parent.abort(reason);

  assert.ok(deadline.signal!.aborted);
  assert.equal(deadline.signal!.reason, reason);
  deadline.done();
});

test('родитель уже отменён - дедлайн рождается отменённым, а не вечно ждущим', () => {
  const parent = new AbortController();
  parent.abort();

  const deadline = withDeadline(60_000, 'посев мира', parent.signal);
  assert.ok(deadline.signal!.aborted);
  deadline.done();
});

test('после done таймер не стреляет, а слушатель родителя снимается', async () => {
  const parent = new AbortController();
  const deadline = withDeadline(20, 'батч извлечения', parent.signal);
  deadline.done();

  await wait(60);
  assert.equal(deadline.signal!.aborted, false, 'снятый таймер не имеет права отменить живой вызов');

  parent.abort();
  assert.equal(deadline.signal!.aborted, false, 'после done слушатель родителя обязан быть снят');
});

test('потолок вывода обязан перекрывать бюджет размышления с запасом', () => {
  assert.ok(ANSWER_MARGIN_TOKENS >= 500, 'запас на тело ответа не может быть символическим');
});
