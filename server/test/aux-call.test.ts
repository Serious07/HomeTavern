import test from 'node:test';
import assert from 'node:assert/strict';

import db from '../src/config/database';
import { llmService } from '../src/services/llm.service';

/**
 * Контур A: примитив вспомогательного вызова и состояние базы.
 *
 * Первая проверка здесь - не «работает ли память», а «не сломан ли полный
 * режим»: generateFromPrompt с пустыми options обязан отправлять ровно тот же
 * запрос, что и до появления режима «Память». Единственный боевой вызов этого
 * метода - генерация краткого описания персонажа (routes/characters.ts).
 */

interface Captured {
  body: any;
  opts: any;
}

function useFakeClient(response: any): Captured[] {
  const captured: Captured[] = [];
  (llmService as any).client = {
    chatCompletionsCreate: async (body: any, opts: any) => {
      captured.push({ body, opts });
      return response;
    },
  };
  return captured;
}

test('вызов без options отправляет ровно прежний запрос: одна user-реплика, temperature 0.7, без стрима', async () => {
  process.env.LLM_MAX_TOKENS = '4242';
  const captured = useFakeClient({ choices: [{ message: { content: 'готово' } }] });

  const answer = await llmService.generateFromPrompt('сделай краткое описание персонажа');

  assert.equal(answer, 'готово');
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0].body.messages, [{ role: 'user', content: 'сделай краткое описание персонажа' }]);
  assert.equal(captured[0].body.stream, false);
  assert.equal(captured[0].body.temperature, 0.7);
  assert.equal(captured[0].body.max_tokens, 4242);
  assert.equal('reasoning_budget_tokens' in captured[0].body, false, 'бюджет размышления не должен течь в основной путь');
});

test('вспомогательный проход: стрим, свой бюджет, размышление и content порознь, usage наружу', async () => {
  async function* fakeStream(): AsyncGenerator<any> {
    yield { choices: [{ delta: { reasoning: 'обдумаю формат' } }] };
    yield { choices: [{ delta: { content: '{"enoug' } }] };
    yield { choices: [{ delta: { content: 'h": true}' } }] };
    yield { usage: { prompt_tokens: 10, completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 1 } } };
  }

  const captured = useFakeClient(fakeStream());

  const tokens: string[] = [];
  let reasoningChunks = 0;
  let firstTokenSeen = false;
  let usage: any = null;

  const answer = await llmService.generateFromPrompt(
    '',
    {
      messages: [
        { role: 'system', content: 'инструкция' },
        { role: 'user', content: 'окно' },
      ],
      maxTokens: 300,
      temperature: 0,
      reasoningBudgetTokens: 32000,
      onToken: (token) => tokens.push(token),
      onReasoning: () => {
        reasoningChunks++;
      },
      onFirstToken: () => {
        firstTokenSeen = true;
      },
      onUsage: (value) => {
        usage = value;
      },
    }
  );

  assert.equal(captured.length, 1);
  assert.equal(captured[0].body.stream, true);
  assert.equal(captured[0].body.max_tokens, 300);
  assert.equal(captured[0].body.temperature, 0);
  assert.equal(captured[0].body.reasoning_budget_tokens, 32000);
  assert.equal(captured[0].body.messages.length, 2);

  assert.equal(answer, '{"enough": true}');
  assert.equal(tokens.join(''), answer, 'лента обязана получить ровно тот же текст, что видит парсер');
  assert.equal(reasoningChunks, 1, 'размышление не должно примешиваться к content');
  assert.ok(firstTokenSeen);
  assert.equal(usage.prompt_tokens, 10);
});

test('индексы по чату созданы и повторный прогон миграции не бросает', () => {
  const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='messages'").all() as { name: string }[]).map((r) => r.name);

  assert.ok(indexes.includes('idx_messages_chat_id'), `индексы: ${indexes.join(', ')}`);
  assert.ok(indexes.includes('idx_messages_chat_hidden'), `индексы: ${indexes.join(', ')}`);

  assert.doesNotThrow(() =>
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages(chat_id);
      CREATE INDEX IF NOT EXISTS idx_messages_chat_hidden ON messages(chat_id, hidden);
    `)
  );
});

test('окно сообщений опирается на индекс и не сортируется через временное дерево', () => {
  const plan = (db.prepare('EXPLAIN QUERY PLAN SELECT * FROM messages WHERE chat_id = ? AND hidden = 0 ORDER BY id DESC LIMIT ?').all(1, 20) as { detail: string }[]).map((r) => r.detail);
  const text = plan.join(' | ');

  assert.match(text, /idx_messages_chat_hidden/);
  assert.doesNotMatch(text, /TEMP B-TREE/);
});
