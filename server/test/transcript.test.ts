import test from 'node:test';
import assert from 'node:assert/strict';

import { AppendOnlyTranscript } from '../src/memory/transcript';

/**
 * Контур A: инвариант append-only (§9.5.1). Единственная дешёвая защита KV-префикса:
 * если хоть одна итерация переставила или переписала отданное, стоимость цикла
 * становится квадратичной, а ощущается это как «тупит», а не как сломанное правило.
 */

function buildLoop(iterations: number): { transcript: AppendOnlyTranscript; prefixes: string[]; hashes: string[] } {
  const transcript = new AppendOnlyTranscript('система: инструкция агента');
  transcript.append('user', 'индекс сущностей и окно');

  const prefixes: string[] = [];
  const hashes: string[] = [];

  for (let iteration = 1; iteration <= iterations; iteration++) {
    prefixes.push(transcript.fingerprint());
    hashes.push(transcript.hash());
    transcript.append('assistant', `{"read_messages":[${iteration}]}`);
    transcript.append('user', `РЕЗУЛЬТАТ ЗАПРОСА:\nтекст прочитанного №${iteration}`);
  }

  return { transcript, prefixes, hashes };
}

test('пять итераций: префикс неизменный, рост только в хвосте', () => {
  const { transcript, prefixes, hashes } = buildLoop(5);

  for (let i = 1; i < prefixes.length; i++) {
    assert.ok(
      AppendOnlyTranscript.startsWith(prefixes[i - 1], prefixes[i]),
      `префикс итерации ${i + 1} разошёлся с ${i} - KV-кэш придётся пересчитывать`
    );
  }

  assert.equal(transcript.length, 12, 'system + user + 5 пар');
  assert.ok(transcript.chars > prefixes[0].length);

  const unique = new Set(hashes);
  assert.equal(unique.size, hashes.length, 'хеш префикса обязан меняться с каждой итерацией');
});

test('пустой ответ модели всё равно дописывается как отдельная реплика', () => {
  const transcript = new AppendOnlyTranscript('система');
  const before = transcript.fingerprint();

  transcript.append('assistant', '');
  assert.ok(AppendOnlyTranscript.startsWith(before, transcript.fingerprint()));
  assert.equal(transcript.length, 2);
});

test('снимок описывает состояние, а не намерение', () => {
  const transcript = new AppendOnlyTranscript('система');
  const empty = transcript.snapshot();
  transcript.append('user', 'окно');
  const grown = transcript.snapshot();

  assert.equal(empty.entries, 1);
  assert.equal(grown.entries, 2);
  assert.ok(grown.chars > empty.chars);
  assert.notEqual(grown.hash, empty.hash);
});

test('сравнение префиксов: пустой префикс подходит любому, чужой - нет', () => {
  assert.ok(AppendOnlyTranscript.startsWith('', 'что угодно'));
  assert.ok(AppendOnlyTranscript.startsWith('abc', 'abcd'));
  assert.equal(AppendOnlyTranscript.startsWith('abd', 'abcd'), false);
});
