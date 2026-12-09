import { describe, expect, it } from 'vitest';
import { GeminiCoordinatorClient, OllamaCoordinatorClient } from '../src/v2/model-client.js';
import type { ModelTurnRequest } from '../src/v2/types.js';

const request: ModelTurnRequest = {
  systemPrompt: 'You are a coding assistant',
  messages: [{ role: 'user', text: 'Inspect the source' }],
  tools: [],
};

function chunks(...parts: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });
}

describe('V2 Gemini and Ollama coordinator incremental responses', () => {
  it('streams Gemini SSE text, buffers partial frames and preserves function-call metadata', async () => {
    const text: string[] = [];
    let observedUrl = '';
    const event1 = 'data: ' + JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Inspect ' }] } }],
    }) + '\n\n';
    const event2 = 'data: ' + JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'complete' }, {
        functionCall: { name: 'read_file', args: { path: 'README.md' } },
        thoughtSignature: 'token-123',
      }] } }],
      usageMetadata: { promptTokenCount: 42, candidatesTokenCount: 6, totalTokenCount: 48 },
    }) + '\n\n';
    const client = new GeminiCoordinatorClient({
      apiKey: 'fake', model: 'gemini-test', baseUrl: 'https://example.invalid/v1beta',
      fetchFn: async (url) => {
        observedUrl = String(url);
        return new Response(chunks(event1.slice(0, 9), event1.slice(9) + event2.slice(0, 12), event2.slice(12)),
          { headers: { 'Content-Type': 'text/event-stream' } });
      },
    });
    const result = await client.generateTurn({ ...request, onTextDelta: (d) => text.push(d) });
    expect(observedUrl).toContain('streamGenerateContent?alt=sse');
    expect(text).toEqual(['Inspect ', 'complete']);
    expect(result.text).toBe('Inspect complete');
    expect(result.toolCalls).toMatchObject([{
      name: 'read_file', args: { path: 'README.md' },
      providerMeta: { thoughtSignature: 'token-123' },
    }]);
    expect(result.usage?.totalTokens).toBe(48);
  });

  it('streams Ollama NDJSON without losing tool calls or final usage', async () => {
    const text: string[] = [];
    let observedBody: { stream?: boolean } | undefined;
    const first = JSON.stringify({ message: { content: 'Inspect ' } }) + '\n';
    const second = JSON.stringify({ message: {
      content: 'complete',
      tool_calls: [{ function: { name: 'read_file', arguments: { path: 'README.md' } } }],
    }, prompt_eval_count: 14, eval_count: 9, done: true }) + '\n';
    const client = new OllamaCoordinatorClient({
      model: 'qwen-test', baseUrl: 'http://localhost:11434',
      fetchFn: async (_url, init) => {
        observedBody = JSON.parse(String(init?.body)) as { stream?: boolean };
        return new Response(chunks(first.slice(0, 7), first.slice(7) + second.slice(0, 13), second.slice(13)),
          { headers: { 'Content-Type': 'application/x-ndjson' } });
      },
    });
    const result = await client.generateTurn({ ...request, onTextDelta: (d) => text.push(d) });
    expect(observedBody?.stream).toBe(true);
    expect(text).toEqual(['Inspect ', 'complete']);
    expect(result.text).toBe('Inspect complete');
    expect(result.toolCalls[0]).toMatchObject({ name: 'read_file', args: { path: 'README.md' } });
    expect(result.usage?.totalTokens).toBe(23);
  });

  it('preserves non-stream JSON fallback for both providers', async () => {
    const gemini = new GeminiCoordinatorClient({
      apiKey: 'fake', model: 'gemini-test', baseUrl: 'https://example.invalid/v1beta',
      fetchFn: async () => Response.json({ candidates: [{ content: { parts: [{ text: 'Gemini answer' }] } }] }),
    });
    const ollama = new OllamaCoordinatorClient({
      model: 'qwen-test', baseUrl: 'http://localhost:11434',
      fetchFn: async () => Response.json({ message: { content: 'Ollama answer' }, prompt_eval_count: 1, eval_count: 2 }),
    });
    expect((await gemini.generateTurn(request)).text).toBe('Gemini answer');
    expect((await ollama.generateTurn(request)).text).toBe('Ollama answer');
  });
});
