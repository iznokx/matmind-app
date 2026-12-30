/**
 * The in-app AI on Cloudflare Workers AI (SPEC §6): GLM-4.7-Flash through the
 * `AI` binding, within the account's free daily allocation (past it Cloudflare
 * answers an error; nothing is billed on the free plan). It answers whenever
 * ANTHROPIC_API_KEY is unset.
 *
 * The routes build their calls once, in the Messages API's shape: this module
 * turns such a call into GLM's and its answer back, so every prompt, guard and
 * filter of routes/ai.ts holds for both.
 */
import type Anthropic from '@anthropic-ai/sdk';

type CreateParams = Anthropic.Messages.MessageCreateParamsNonStreaming;

export const MODEL_GLM = '@cf/zai-org/glm-4.7-flash';

/**
 * Its reasoning counts as output: 4,096 cut concept suggestions off, and a
 * higher cap only lets a runaway answer last longer (trial 2026-12-30).
 */
export const GLM_MIN_TOKENS = 6_000;

/** The prompts are in English, and GLM translated French notes into it without this. */
const KEEP_LANGUAGE = `Language: write every text in the language the user's own notes are written in, French
notes in French. Never translate the user's words. Only the technique terms they use
themselves, ids and enum values stay as they are.`;

/** The part of a message the routes read. */
export interface GlmMessage {
  model: string;
  stop_reason: 'end_turn' | 'max_tokens' | 'refusal';
  content: { type: 'text'; text: string }[];
}

interface GlmChoice {
  message?: { content?: string | null; refusal?: string | null };
  delta?: { content?: string | null };
  finish_reason?: string | null;
}

type Run = (
  model: string,
  input: Record<string, unknown>,
  options?: { signal?: AbortSignal },
) => Promise<unknown>;

const runner = (env: Env): Run => env.AI.run.bind(env.AI) as unknown as Run;

function textOf(content: string | readonly { type: string }[] | undefined): string {
  if (content === undefined) return '';
  if (typeof content === 'string') return content;
  return content
    .flatMap((block) => ('text' in block && typeof block.text === 'string' ? [block.text] : []))
    .join('\n\n');
}

/** A Messages API call as GLM's input. */
export function glmInput(params: CreateParams): Record<string, unknown> {
  const schema = params.output_config?.format?.schema;
  const system = `${textOf(params.system)}\n\n${KEEP_LANGUAGE}`;
  return {
    messages: [
      {
        role: 'system',
        // The schema is also said in words: Workers AI does not promise to hold to it.
        content:
          schema === undefined
            ? system
            : `${system}\n\nAnswer with one JSON object and nothing else, matching this JSON schema:\n${JSON.stringify(schema)}`,
      },
      ...params.messages.map(({ role, content }) => ({ role, content: textOf(content) })),
    ],
    max_completion_tokens: Math.max(params.max_tokens, GLM_MIN_TOKENS),
    // Lower (0.2), one trial note in seven looped until the cap.
    temperature: 0.7,
    // Always: without it, 2 of 7 trial notes were filed right, against 7 of 7.
    chat_template_kwargs: { enable_thinking: true },
    ...(schema === undefined
      ? {}
      : { response_format: { type: 'json_schema', json_schema: { name: 'answer', schema } } }),
  };
}

function stopReason(choice: GlmChoice | undefined): GlmMessage['stop_reason'] {
  if (choice?.finish_reason === 'length') return 'max_tokens';
  if (choice?.finish_reason === 'content_filter' || choice?.message?.refusal) return 'refusal';
  return 'end_turn';
}

/** The answer alone: no reasoning left in the text, no code fence around the JSON. */
export function answerText(content: string, json: boolean): string {
  const said = content.replace(/^[\s\S]*<\/think>/u, '').trim();
  if (!json) return said;
  return /^```(?:json)?\s*([\s\S]*?)\s*```$/u.exec(said)?.[1] ?? said;
}

export async function glmMessage(
  env: Env,
  params: CreateParams,
  signal?: AbortSignal,
): Promise<GlmMessage> {
  const answer = (await runner(env)(MODEL_GLM, glmInput(params), signal ? { signal } : {})) as {
    choices?: GlmChoice[];
  };
  const choice = answer.choices?.[0];
  const text = answerText(
    choice?.message?.content ?? '',
    params.output_config?.format !== undefined,
  );
  return {
    model: MODEL_GLM,
    stop_reason: stopReason(choice),
    content: text === '' ? [] : [{ type: 'text', text }],
  };
}

/** The answer as it is written: each text piece to `onText`, then how it ended. */
export async function glmStream(
  env: Env,
  params: CreateParams,
  onText: (chunk: string) => Promise<void>,
  signal?: AbortSignal,
): Promise<GlmMessage> {
  const body = (await runner(env)(
    MODEL_GLM,
    { ...glmInput(params), stream: true },
    signal ? { signal } : {},
  )) as ReadableStream<Uint8Array>;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let last: GlmChoice | undefined;
  const read = async (line: string): Promise<void> => {
    const data = /^data:\s*(\{.*)$/u.exec(line.trim())?.[1];
    if (data === undefined) return; // a blank line, a comment, [DONE]
    const choice = (JSON.parse(data) as { choices?: GlmChoice[] }).choices?.[0];
    if (choice === undefined) return;
    if (choice.finish_reason) last = choice;
    if (choice.delta?.content) await onText(choice.delta.content);
  };
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = pending.split('\n');
      pending = done ? '' : (lines.pop() ?? '');
      for (const line of lines) await read(line);
      if (done) break;
    }
  } finally {
    // Gone (or done): stop the model writing for nobody.
    await reader.cancel().catch(() => undefined);
  }
  return { model: MODEL_GLM, stop_reason: stopReason(last), content: [] };
}
