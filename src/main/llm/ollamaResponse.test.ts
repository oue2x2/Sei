/**
 * sei#62: Ollama /api/chat body parsing. Bodies follow Ollama's documented
 * format (docs/api.md, "Chat request (with tools)" and streaming responses).
 */
import { describe, it, expect } from 'vitest';
import { extractTextToolCalls, ollamaToolArguments, parseOllamaChatBody } from './ollamaResponse';

const at = '2026-12-06T05:00:00.000Z';

describe('parseOllamaChatBody', () => {
  it('reads a plain stream:false body', () => {
    const b = parseOllamaChatBody(
      JSON.stringify({
        model: 'qwen3.5:9b',
        created_at: at,
        message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'search', arguments: { query: 'headlines' } } }] },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 3000,
        eval_count: 20,
      }),
    );
    expect(b.chunks).toBe(1);
    expect(b.message.tool_calls).toEqual([{ function: { name: 'search', arguments: { query: 'headlines' } } }]);
    expect(b.done_reason).toBe('stop');
    expect(b.prompt_eval_count).toBe(3000);
  });

  it('merges NDJSON chunks: text in order, tool_calls from a non-final chunk, done_reason from the last', () => {
    const lines = [
      { model: 'm', created_at: at, message: { role: 'assistant', content: 'one ' }, done: false },
      { model: 'm', created_at: at, message: { role: 'assistant', content: 'sec' }, done: false },
      { model: 'm', created_at: at, message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'visit', arguments: { ref: 'https://x.org' } } }] }, done: false },
      { model: 'm', created_at: at, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', eval_count: 40 },
    ];
    const b = parseOllamaChatBody(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    expect(b.chunks).toBe(4);
    expect(b.message.content).toBe('one sec');
    expect(b.message.tool_calls).toHaveLength(1);
    expect(b.done_reason).toBe('stop');
    expect(b.eval_count).toBe(40);
  });

  it('throws on a mid-stream error chunk and on an unreadable body', () => {
    const body = [JSON.stringify({ message: { content: 'a' }, done: false }), JSON.stringify({ error: 'model runner crashed' })].join('\n');
    expect(() => parseOllamaChatBody(body)).toThrow(/model runner crashed/);
    expect(() => parseOllamaChatBody('<html>bad gateway</html>')).toThrow(SyntaxError);
  });
});

describe('ollamaToolArguments', () => {
  it('takes an object, or a JSON string in the OpenAI shape', () => {
    expect(ollamaToolArguments({ ref: 'a' })).toEqual({ ref: 'a' });
    expect(ollamaToolArguments('{"ref":"a","page":2}')).toEqual({ ref: 'a', page: 2 });
    expect(ollamaToolArguments('not json')).toEqual({});
    expect(ollamaToolArguments(undefined)).toEqual({});
  });
});

describe('extractTextToolCalls', () => {
  const offered = new Set(['search', 'visit']);

  it('reads a Hermes JSON <tool_call> block and removes it from the text', () => {
    const r = extractTextToolCalls('lemme check\n<tool_call>\n{"name": "search", "arguments": {"query": "news today"}}\n</tool_call>', offered);
    expect(r.calls).toEqual([{ name: 'search', input: { query: 'news today' } }]);
    expect(r.text).toBe('lemme check');
  });

  it('reads the Qwen XML function form', () => {
    const r = extractTextToolCalls(
      '<tool_call>\n<function=visit>\n<parameter=ref>\nhttps://github.com/sei-studio/sei/issues/61\n</parameter>\n<parameter=page>\n2\n</parameter>\n</function>\n</tool_call>',
      offered,
    );
    expect(r.calls).toEqual([{ name: 'visit', input: { ref: 'https://github.com/sei-studio/sei/issues/61', page: 2 } }]);
    expect(r.text).toBe('');
  });

  it('ignores a tool that was not offered and a cut-off block, but still strips the markup', () => {
    const r = extractTextToolCalls('ok <tool_call>{"name": "rm_rf", "arguments": {}}</tool_call> and <tool_call>{"name": "search", "argu', offered);
    expect(r.calls).toEqual([]);
    expect(r.found).toBe(2);
    expect(r.text).toBe('ok  and');
  });

  it('leaves text without markup alone', () => {
    const r = extractTextToolCalls('i looked it up, it is a chat fix', offered);
    expect(r).toEqual({ calls: [], text: 'i looked it up, it is a chat fix', found: 0 });
  });
});
