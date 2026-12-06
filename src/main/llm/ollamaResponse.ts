/**
 * Reading an Ollama /api/chat response body (261206, sei-studio/sei#62). PURE.
 *
 * The report: Qwen3.5 9B on native Ollama, chat surface, a turn that should
 * have searched made ONE /api/chat request and the reply claimed a lookup
 * that never happened. Sei sends stream:false and the plain single-object
 * body has always been parsed correctly, so these helpers cover the shapes a
 * local server can hand back around that:
 *
 *   - NDJSON. Ollama streams by default and some Ollama-compatible servers
 *     and proxies stream even when asked not to. A streamed body puts the
 *     tool_calls in an EARLY chunk (Ollama emits them as soon as its parser
 *     closes the call) and done/done_reason in the LAST one, so reading only
 *     the last chunk, or calling resp.json() on the whole body, loses them.
 *   - `function.arguments` as a JSON string (the OpenAI shape) instead of an
 *     object. Treated as {} before, so visit() ran with no ref.
 *   - A tool call left in `content` as text. When Ollama's parser for a model
 *     does not recognize the call (template mismatch, text written before the
 *     call, a cut-off close tag) the raw `<tool_call>` markup comes back as
 *     the reply and the tool never runs. Both Qwen formats are read: Hermes
 *     JSON (`{"name": ..., "arguments": {...}}`) and the XML function form
 *     (`<function=name><parameter=key>value</parameter></function>`). Only
 *     names of tools this request offered are accepted, and the markup is
 *     removed from the reply text either way (markup is never something the
 *     player should read).
 */

export type OllamaToolCall = { id?: unknown; function?: { name?: unknown; arguments?: unknown } };

export type OllamaChatBody = {
  message: { content: string; thinking: string; tool_calls: OllamaToolCall[] };
  done_reason?: string | null;
  prompt_eval_count?: number;
  eval_count?: number;
  /** How many NDJSON chunks the body held (1 for a plain stream:false body). */
  chunks: number;
};

type RawChunk = {
  message?: { content?: unknown; thinking?: unknown; tool_calls?: unknown };
  done?: unknown;
  done_reason?: unknown;
  prompt_eval_count?: unknown;
  eval_count?: unknown;
  error?: unknown;
};

/**
 * Parse a /api/chat body: one JSON object, or NDJSON chunks merged into one.
 * Content and thinking concatenate in order; tool_calls are collected from
 * every chunk; done_reason and the token counts come from the chunk that has
 * them (the final one). Throws when nothing in the body parses, or when a
 * chunk carries Ollama's mid-stream `error`.
 */
export function parseOllamaChatBody(raw: string): OllamaChatBody {
  const chunks: RawChunk[] = [];
  const whole = raw.trim();
  try {
    const one = JSON.parse(whole) as RawChunk;
    if (one && typeof one === 'object') chunks.push(one);
  } catch {
    for (const line of whole.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const c = JSON.parse(t) as RawChunk;
        if (c && typeof c === 'object') chunks.push(c);
      } catch {
        /* a partial trailing line; the chunks before it still count */
      }
    }
  }
  // A SyntaxError, as resp.json() threw before: surfaceErrorClass reads it as bad_response.
  if (!chunks.length) throw new SyntaxError(`ollama: response body is not valid JSON (${whole.length} bytes)`);
  const out: OllamaChatBody = { message: { content: '', thinking: '', tool_calls: [] }, chunks: chunks.length };
  for (const c of chunks) {
    if (typeof c.error === 'string' && c.error) throw new Error(`ollama API error: ${c.error.slice(0, 500)}`);
    const m = c.message ?? {};
    if (typeof m.content === 'string') out.message.content += m.content;
    if (typeof m.thinking === 'string') out.message.thinking += m.thinking;
    if (Array.isArray(m.tool_calls)) out.message.tool_calls.push(...(m.tool_calls as OllamaToolCall[]));
    if (typeof c.done_reason === 'string') out.done_reason = c.done_reason;
    if (typeof c.prompt_eval_count === 'number') out.prompt_eval_count = c.prompt_eval_count;
    if (typeof c.eval_count === 'number') out.eval_count = c.eval_count;
  }
  return out;
}

/** Tool arguments as an object: Ollama sends an object, the OpenAI shape a JSON string. */
export function ollamaToolArguments(args: unknown): Record<string, unknown> {
  if (args && typeof args === 'object' && !Array.isArray(args)) return args as Record<string, unknown>;
  if (typeof args === 'string' && args.trim()) {
    try {
      const parsed = JSON.parse(args) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      /* not JSON */
    }
  }
  return {};
}

const TOOL_CALL_BLOCK_RE = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g;
const XML_FUNCTION_RE = /<function=([^>\s]+)>([\s\S]*?)(?:<\/function>|$)/;
const XML_PARAM_RE = /<parameter=([^>\s]+)>\n?([\s\S]*?)\n?(?:<\/parameter>|(?=<parameter=)|$)/g;

function xmlParamValue(v: string): unknown {
  const t = v.trim();
  if (/^-?\d+$/.test(t)) return Number(t);
  return t;
}

/** One `<tool_call>` body as {name, input}, or null when it does not parse. */
function parseToolCallBody(body: string): { name: string; input: Record<string, unknown> } | null {
  const t = body.trim();
  const fn = XML_FUNCTION_RE.exec(t);
  if (fn) {
    const input: Record<string, unknown> = {};
    for (const p of fn[2].matchAll(XML_PARAM_RE)) input[p[1]] = xmlParamValue(p[2]);
    return { name: fn[1], input };
  }
  try {
    const parsed = JSON.parse(t) as { name?: unknown; arguments?: unknown; parameters?: unknown };
    if (parsed && typeof parsed.name === 'string') {
      return { name: parsed.name, input: ollamaToolArguments(parsed.arguments ?? parsed.parameters) };
    }
  } catch {
    /* cut off or not JSON */
  }
  return null;
}

/**
 * Tool calls a model wrote into its reply text as `<tool_call>` markup. Returns
 * the calls whose name is in `offered` and the text with every such block
 * removed. `found` counts the blocks seen (parsed or not), for the diagnostic.
 */
export function extractTextToolCalls(
  text: string,
  offered: ReadonlySet<string>,
): { calls: Array<{ name: string; input: Record<string, unknown> }>; text: string; found: number } {
  if (!text.includes('<tool_call>')) return { calls: [], text, found: 0 };
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  let found = 0;
  const rest = text.replace(TOOL_CALL_BLOCK_RE, (_m, body: string) => {
    found++;
    const call = parseToolCallBody(body);
    if (call && offered.has(call.name)) calls.push(call);
    return '';
  });
  return { calls, text: rest.replace(/[ \t]+\n/g, '\n').trim(), found };
}
