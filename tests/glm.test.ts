/**
 * GLM on Workers AI (SPEC §6 "Which model answers"): the call it gets, its
 * answers as the routes read them, and which model answers when.
 */
import { describe, expect, it } from 'vitest';
import { answerText, GLM_MIN_TOKENS, glmInput, glmStream, MODEL_GLM } from '../src/worker/ai/glm';
import { createAiRoutes } from '../src/worker/routes/ai';

const params = {
  model: 'claude-opus-4-8',
  max_tokens: 100,
  messages: [{ role: 'user' as const, content: 'hello' }],
};

function envWith(answer: unknown, calls: unknown[][] = []): Env {
  return {
    AI: {
      run: (...args: unknown[]) => {
        calls.push(args);
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
    },
  } as unknown as Env;
}

const said = (content: string, finish_reason = 'stop') => ({
  choices: [{ message: { content }, finish_reason }],
});

const grade = (env: Env) =>
  createAiRoutes().request(
    '/recall-grade',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ techniqueName: 'Armbar', notesMd: '- Hips up', recalledText: 'hips' }),
    },
    env,
  );

describe('the call', () => {
  it('carries the system text, the schema both ways, the user’s language, and room to think', () => {
    const schema = { type: 'object' };
    const input = glmInput({
      ...params,
      system: [{ type: 'text', text: 'Rules', cache_control: { type: 'ephemeral' } }],
      output_config: { format: { type: 'json_schema', schema } },
    });
    expect(input).toMatchObject({
      max_completion_tokens: GLM_MIN_TOKENS,
      chat_template_kwargs: { enable_thinking: true },
      response_format: { type: 'json_schema', json_schema: { schema } },
    });
    const messages = input.messages as { role: string; content: string }[];
    expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(messages[0]?.content).toContain('Rules');
    expect(messages[0]?.content).toContain('Never translate');
    expect(messages[0]?.content).toContain('{"type":"object"}');
    expect(glmInput(params)).not.toHaveProperty('response_format');
  });
});

describe('the answer', () => {
  it('loses its reasoning and its fence', () => {
    expect(answerText('hmm</think>\n```json\n{"a":1}\n```', true)).toBe('{"a":1}');
    expect(answerText('{"a":1}', true)).toBe('{"a":1}');
    expect(answerText('```\ncode\n```', false)).toBe('```\ncode\n```');
  });

  it('goes through the route like Claude’s: good, cut off, declined, failed', async () => {
    const good = { suggestedQuality: 3, missedPoints: [], gotPoints: ['hips'], comment: 'Good.' };
    const calls: unknown[][] = [];
    const ok = await grade(envWith(said(JSON.stringify(good)), calls));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(good);
    expect(calls[0]?.[0]).toBe(MODEL_GLM);
    expect((await grade(envWith(said('{"a', 'length')))).status).toBe(502);
    expect((await grade(envWith(said('', 'content_filter')))).status).toBe(422);
    expect((await grade(envWith(said('no json')))).status).toBe(502);
    expect((await grade(envWith(new Error('3036: daily allocation')))).status).toBe(502);
    expect((await grade({} as Env)).status).toBe(503);
  });

  it('streams text split anywhere, and says when it was cut', async () => {
    const line = (choice: object) => `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
    const bytes = new TextEncoder().encode(
      line({ delta: { reasoning_content: 'hmm' } }) +
        line({ delta: { content: 'Dé' } }) +
        line({ delta: { content: 'but' }, finish_reason: 'length' }) +
        'data: [DONE]\n\n',
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });
    let text = '';
    const end = await glmStream(envWith(stream), params, async (chunk) => {
      text += chunk;
    });
    expect(text).toBe('Début');
    expect(end.stop_reason).toBe('max_tokens');
  });
});
