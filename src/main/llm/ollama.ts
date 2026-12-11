/**
 * Ollama local adapter — the native `/api/chat` route (NOT /v1/chat/completions:
 * Ollama's OpenAI-compat endpoint drops tool_calls under streaming, the same
 * pitfall the bot's adapter documents), stream:false. No API key. Non-streaming
 * v1: an onTextDelta sink gets the whole text at completion. Ollama has no
 * tool_choice; a forced tool rides the prompt note + JSON fallback parse.
 * Messages go through anthropicToOllamaMessages (string content + `images`,
 * object tool arguments), NOT the OpenAI mapper: the native route 400s on the
 * OpenAI shape (261010, "Ollama vision models all not working").
 */
import { randomUUID } from 'node:crypto';
import type { ProviderKind } from '../../shared/llmCatalog';
import { modelVision } from '../../shared/llmCatalog';
import type { LlmCallParams, LlmProvider, LlmResult, LlmToolUse } from './types';
import { requestDeadline, timeoutOr } from './timeout';
import { chooseOllamaNumCtx, estimateOllamaPromptTokens } from './ollamaContext';
import { extractTextToolCalls, ollamaToolArguments, parseOllamaChatBody } from './ollamaResponse';
import {
  anthropicToOllamaMessages,
  anthropicToolsToOpenAITools,
  flattenSystem,
  forcedToolPromptNote,
  normalizeOllamaStopReason,
  normalizeOllamaUsage,
  parseToolJsonFallback,
  synthesizeContent,
} from './messageMappers';

export const OLLAMA_DEFAULT_BASE_URL = 'http://localhost:11434';
const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * Local floor (260915). The chat surfaces pass CHAT_TIMEOUT_MS (30s), sized for
 * a cloud API. A local model on a machine without a usable GPU evaluates a
 * multi-thousand-token Sei prompt at tens of tokens per second, so the first
 * turn (cold load + full prompt eval) routinely takes longer than that while
 * the 1-token settings connection test still answers in seconds: the reply
 * was aborted mid-generation and the companion just stopped "typing". The
 * caller's abort signal (a newer send superseding this turn) still cuts a
 * long generation short, so a longer ceiling costs nothing interactively.
 * Exported for testing.
 */
export const LOCAL_TIMEOUT_FLOOR_MS = 120_000;
export function effectiveTimeoutMs(requested: number | undefined): number {
  return Math.max(requested ?? DEFAULT_TIMEOUT_MS, LOCAL_TIMEOUT_FLOOR_MS);
}
const KIND: ProviderKind = 'ollama';

/**
 * base|model keys Ollama refused tools for this app run ("does not support
 * tools"). Module-level so every surface's provider instance skips the
 * doomed first request after the first refusal. Exported for tests.
 */
export const NO_TOOLS_MODELS = new Set<string>();

/**
 * For a model that cannot take tools: its chat template drops `tool` messages
 * and `tool_calls`, so earlier hops (a forced-tool fallback's synthesized
 * call, a result) would vanish. Fold them into plain text turns instead.
 */
export function flattenToolTurns(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return messages.map((m) => {
    if (m.role === 'tool') {
      const name = typeof m.tool_name === 'string' ? m.tool_name : 'tool';
      return { role: 'user', content: `(${name} result) ${String(m.content ?? '')}` };
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      const calls = (m.tool_calls as Array<{ function?: { name?: string; arguments?: unknown } }>)
        .map((c) => `(called ${c.function?.name ?? 'tool'} ${JSON.stringify(c.function?.arguments ?? {})})`)
        .join('\n');
      const text = typeof m.content === 'string' && m.content ? `${m.content}\n${calls}` : calls;
      return { role: 'assistant', content: text };
    }
    return m;
  });
}

/**
 * sei#62: appended to the system prompt when the model cannot take tools, so a
 * prompt that describes search() and the other tools does not lead it to
 * claim it used them. Exported for tests.
 */
export const NO_TOOLS_PROMPT_NOTE =
  '\n\nNote: this model cannot use tools in Sei, so you cannot search the web, open a page, or call any other tool right now. ' +
  'Do not say you looked something up or did any of those things. If they ask for something that needs a lookup, tell them you cannot check it right now and answer only from what you already know, saying when you are not sure.';

/**
 * Ollama's 404 for a model it does not have ("model \"x\" not found, try
 * pulling it first"). A bare "404 page not found" is a wrong base URL, not a
 * missing model. Exported for the capability check.
 */
export const OLLAMA_MODEL_NOT_FOUND_RE = /model[^\n]{0,120}not found|try pulling/i;

/** Sentinels the chat surface reads to tell the user what is wrong (261010). */
export const OLLAMA_UNREACHABLE = 'OLLAMA_UNREACHABLE';
export const OLLAMA_MODEL_MISSING = 'OLLAMA_MODEL_MISSING';

function ollamaUnreachableError(baseUrl: string, cause: unknown): Error {
  const why = cause instanceof Error ? (cause.cause instanceof Error ? cause.cause.message : cause.message) : String(cause);
  return new Error(`${OLLAMA_UNREACHABLE}: couldn't reach Ollama at ${baseUrl} (${why}). Make sure the Ollama app is running.`, {
    cause,
  });
}

/**
 * sei#62: tool names for the diagnostics line, comma separated. A called name
 * comes from the model, so anything that is not a plain identifier is logged
 * as `?` and never as the text the model wrote. Exported for tests.
 */
export function toolNamesForLog(names: readonly string[]): string {
  return names.map((n) => (/^[A-Za-z0-9_.-]{1,64}$/.test(n) ? n : '?')).join(',');
}

export function createOllamaProvider(opts: {
  model: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): LlmProvider {
  const { model } = opts;
  const baseUrl = opts.baseUrl ?? OLLAMA_DEFAULT_BASE_URL;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;

  async function call(p: LlmCallParams): Promise<LlmResult> {
    let systemText = flattenSystem(p.system);
    if (p.toolChoice) systemText += forcedToolPromptNote(p.toolChoice.name);
    const tools = anthropicToolsToOpenAITools(p.tools);
    const toolsKey = `${baseUrl}|${model}`;
    // sei#62: a model already known to refuse tools gets none, but the prompt
    // above still describes search() and visit(). Say plainly that they are
    // not there, so the model does not answer as if it had used them.
    if (tools && NO_TOOLS_MODELS.has(toolsKey) && !p.toolChoice) systemText += NO_TOOLS_PROMPT_NOTE;
    const body: Record<string, unknown> = {
      model,
      stream: false,
      // Thinking OFF (260915). Ollama turns thinking ON by default for every
      // model that supports it (qwen3, deepseek-r1, gemma4, ...) and the
      // reasoning is charged against num_predict. The chat surfaces run
      // 200-token turns, so the model spent the budget in message.thinking and
      // handed back an EMPTY content, which every turn runner reads as
      // "nothing to say": the live report (Discord, 260915) was qwen3 behind
      // Ollama "typing... then radio silence" on text AND calls, while the
      // settings connection test (1 token) passed. Measured on qwen3:1.7b with
      // a Sei-shaped prompt: thinking took 100-170 of the 200 tokens and 5x the
      // latency (on a CPU-only box that alone crosses CHAT_TIMEOUT_MS); with
      // think:false the same turn is 15-50 tokens. Ollama accepts `think` on
      // models without the capability too (verified on qwen2.5 and qwen3-vl
      // instruct), so it is sent unconditionally.
      think: false,
      options: {
        num_predict: p.maxTokens,
        ...(p.stopSequences?.length ? { stop: p.stopSequences } : {}),
      },
    };
    const messages = anthropicToOllamaMessages(p.messages, systemText);
    if (tools && !NO_TOOLS_MODELS.has(toolsKey)) {
      body.tools = tools;
      body.messages = messages;
    } else {
      body.messages = tools ? flattenToolTurns(messages) : messages;
    }
    // Context window sized to this prompt (261010, ollamaContext.ts). Without
    // it Ollama runs a 4096-token window and silently drops the front of any
    // longer prompt: the system prompt and persona.
    (body.options as Record<string, unknown>).num_ctx = await chooseOllamaNumCtx({
      baseUrl,
      model,
      promptTokens: estimateOllamaPromptTokens(body as { messages?: unknown[]; tools?: unknown[] }),
      maxTokens: p.maxTokens,
      fetchImpl,
    });
    const send = (): Promise<Response> =>
      fetchImpl(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

    const controller = new AbortController();
    const onParentAbort = (): void => controller.abort();
    if (p.signal) {
      if (p.signal.aborted) controller.abort();
      else p.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timeoutMs = effectiveTimeoutMs(p.timeoutMs);
    const deadline = requestDeadline(controller, timeoutMs);
    let resp: Response;
    let errText: string | null = null;
    try {
      resp = await send();
      // Many Ollama VISION models have no tool support (qwen2.5vl, gemma3,
      // llava, llama3.2-vision, minicpm-v, ...) and Ollama refuses the whole
      // request when `tools` is present: 400 "<model> does not support tools".
      // Every surface that offers a tool (chat's web search + remember,
      // backseat's remember, Draw!'s pen) therefore failed outright on them.
      // Retry once without tools and remember the model for the rest of the
      // app run; a forced tool still works through the prompt note + JSON
      // fallback parse below (261010).
      if (!resp.ok && resp.status === 400 && body.tools) {
        errText = await resp.text().catch(() => '');
        if (/does not support tools/i.test(errText)) {
          NO_TOOLS_MODELS.add(toolsKey);
          console.warn(`[sei] ollama ${model}: model does not support tools; retrying without them`);
          delete body.tools;
          body.messages = flattenToolTurns(
            p.toolChoice ? messages : anthropicToOllamaMessages(p.messages, systemText + NO_TOOLS_PROMPT_NOTE),
          );
          errText = null;
          resp = await send();
        }
      }
    } catch (err) {
      const mapped = timeoutOr(err, deadline, p.signal, 'ollama', timeoutMs);
      // Connection refused / DNS / reset: say it is Ollama that is missing,
      // not a generic "couldn't reply" (261010).
      if (mapped === err && !p.signal?.aborted && !(err instanceof Error && err.name === 'AbortError')) {
        throw ollamaUnreachableError(baseUrl, err);
      }
      throw mapped;
    } finally {
      deadline.clear();
      if (p.signal) p.signal.removeEventListener('abort', onParentAbort);
    }
    if (!resp.ok) {
      const text = errText ?? (await resp.text().catch(() => ''));
      // 404 "model "x" not found, try pulling it first": the picked model was
      // never pulled (or was removed). Tagged so chat can say so plainly.
      if (resp.status === 404 && OLLAMA_MODEL_NOT_FOUND_RE.test(text)) {
        throw new Error(`${OLLAMA_MODEL_MISSING}: Ollama has no model named ${model}. Run "ollama pull ${model}" or pick another model in Settings.`);
      }
      throw new Error(`ollama API ${resp.status}: ${text.slice(0, 500)}`);
    }
    // sei#62: read the body as text and merge NDJSON chunks when the server
    // streamed anyway (tool_calls ride an early chunk, done_reason the last).
    const data = parseOllamaChatBody(await resp.text());
    const msg = data.message;
    let text = msg.content;
    // Diagnostic for the failure mode `think: false` exists to prevent: if a
    // model still reasons and the reply came back empty, say so in the log
    // instead of letting the turn vanish as a silent "no reply".
    if (!text.trim() && msg.thinking.trim()) {
      console.warn(
        `[sei] ollama ${model}: empty reply with ${msg.thinking.length} chars of thinking ` +
          `(done_reason=${data.done_reason ?? '?'}); the token budget went to reasoning`,
      );
    }
    let toolUses: LlmToolUse[] = [];
    for (const call of msg.tool_calls) {
      // Ollama's arguments arrive as an OBJECT; a JSON string is accepted too.
      const fn = call?.function ?? {};
      toolUses.push({
        id: typeof call?.id === 'string' && call.id ? call.id : `toolu_${randomUUID()}`,
        name: typeof fn.name === 'string' ? fn.name : '',
        input: ollamaToolArguments(fn.arguments),
      });
    }
    // sei#62: a tool call the server did not parse comes back as `<tool_call>`
    // markup in the reply text. Run it as the call it is (offered tools only)
    // and keep the markup out of the reply.
    const sentTools = Array.isArray(body.tools) ? (body.tools as unknown[]).length : 0;
    let textToolCalls = 0;
    if (toolUses.length === 0 && text.includes('<tool_call>')) {
      const offered = new Set(sentTools ? (p.tools ?? []).map((t) => t.name) : []);
      const leaked = extractTextToolCalls(text, offered);
      text = leaked.text;
      textToolCalls = leaked.calls.length;
      for (const c of leaked.calls) toolUses.push({ id: `toolu_${randomUUID()}`, name: c.name, input: c.input });
      if (leaked.found > leaked.calls.length) {
        console.warn(`[sei] ollama ${model}: ${leaked.found - leaked.calls.length} tool call(s) in the reply text could not be read`);
      }
    }
    if (p.toolChoice && toolUses.length === 0 && text) {
      const input = parseToolJsonFallback(text);
      if (input) {
        toolUses = [{ id: `toolu_fallback_${Date.now()}`, name: p.toolChoice.name, input }];
        text = '';
      }
    }
    // Stage and outcome only (sei#62): never the prompt, reply or tool input.
    // Tool NAMES are listed so offered vs called is visible in a user's log
    // (sei#62 follow-up, 261209); arguments never are.
    const offeredNames = (p.tools ?? []).map((t) => t.name);
    console.log(
      `[sei] ollama call model=${model} tools_offered=${tools?.length ?? 0} tools_sent=${sentTools} ` +
        `tool_calls=${msg.tool_calls.length} text_tool_calls=${textToolCalls} chunks=${data.chunks} ` +
        `done_reason=${data.done_reason ?? '?'} reply=${text.trim() ? 'text' : 'empty'} ` +
        `offered=[${toolNamesForLog(sentTools ? offeredNames : [])}] called=[${toolNamesForLog(toolUses.map((u) => u.name))}]`,
    );
    const trimmed = text.trim();
    if (p.onTextDelta && trimmed) await p.onTextDelta(trimmed);
    return {
      content: synthesizeContent(trimmed, toolUses),
      toolUses,
      text: trimmed,
      usage: normalizeOllamaUsage(data),
      stopReason: toolUses.length > 0 ? 'tool_use' : normalizeOllamaStopReason(data.done_reason),
    };
  }

  return {
    call,
    backend: 'local',
    kind: KIND,
    model,
    vision: modelVision(KIND, model),
    streaming: false,
  };
}
