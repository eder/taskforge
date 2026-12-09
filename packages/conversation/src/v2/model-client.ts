import { randomUUID } from 'node:crypto';
import {
  DEFAULT_OLLAMA_BASE_URL,
  resolveCoordinatorModel,
  resolveGeminiApiKey,
  resolveGeminiBaseUrl,
  resolveOpenAIApiKey,
  resolveOpenAIBaseUrl,
  type TaskForgeConfig,
} from '@taskforge/shared';
import { AgentQuotaTracker, type AgentAdapter, type AgentRegistry } from '@taskforge/agents';
import type {
  CoordinatorMessage,
  CoordinatorModelClient,
  ModelTurnRequest,
  ModelTurnResponse,
  ReasoningEffort,
  ToolCall,
  ToolDefinition,
  ToolJsonSchemaProperty,
} from './types.js';

export type FetchLike = typeof fetch;

function withTimeoutSignal(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Coordinator model timed out after ${timeoutMs}ms`)), timeoutMs);
  const onAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onAbort);
    },
  };
}

function toGeminiSchema(prop: ToolJsonSchemaProperty): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: prop.type.toUpperCase(),
  };
  if (prop.description) out.description = prop.description;
  if (prop.enum && prop.enum.length > 0) out.enum = prop.enum;
  if (prop.type === 'array' && prop.items) {
    out.items = toGeminiSchema(prop.items);
  }
  if (prop.type === 'object' && prop.properties) {
    const mapped: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(prop.properties)) {
      mapped[key] = toGeminiSchema(val);
    }
    out.properties = mapped;
    if (prop.required && prop.required.length > 0) {
      out.required = prop.required;
    }
  }
  return out;
}

function toGeminiToolDeclaration(tool: ToolDefinition): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(tool.parameters.properties)) {
    properties[key] = toGeminiSchema(val);
  }
  return {
    name: tool.name,
    description: tool.description,
    parameters: {
      type: 'OBJECT',
      properties,
      ...(tool.parameters.required && tool.parameters.required.length > 0
        ? { required: tool.parameters.required }
        : {}),
    },
  };
}

function toGeminiContents(messages: readonly CoordinatorMessage[]): Array<Record<string, unknown>> {
  const contents: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      contents.push({
        role: 'user',
        parts: [{ text: msg.text }],
      });
    } else if (msg.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (msg.text.trim()) {
        parts.push({ text: msg.text });
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const call of msg.toolCalls) {
          const part: Record<string, unknown> = {
            functionCall: {
              name: call.name,
              args: call.args,
            },
          };
          if (call.providerMeta?.thoughtSignature) {
            part.thoughtSignature = call.providerMeta.thoughtSignature;
          }
          parts.push(part);
        }
      }
      if (parts.length > 0) {
        contents.push({ role: 'model', parts });
      }
    } else if (msg.role === 'tool') {
      const parts = msg.results.map((r) => ({
        functionResponse: {
          name: r.name,
          response: {
            ok: r.ok,
            output: r.output,
          },
        },
      }));
      if (parts.length > 0) {
        contents.push({ role: 'user', parts });
      }
    }
  }
  return contents;
}

interface GeminiResponsePayload {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        thought?: boolean;
        thoughtSignature?: string;
        functionCall?: {
          name?: string;
          args?: Record<string, unknown>;
        };
      }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

/** Parse Gemini SSE chunks without executing incomplete function-call arguments. */
async function readGeminiSse(response: Response, onTextDelta: (delta: string) => void): Promise<GeminiResponsePayload> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Gemini streaming response has no readable body.');
  const decoder = new TextDecoder();
  const parts: NonNullable<NonNullable<GeminiResponsePayload['candidates']>[number]['content']>['parts'] = [];
  let usage: GeminiResponsePayload['usageMetadata'];
  let buffer = '';
  let totalBytes = 0;
  const consume = (event: string) => {
    const json = event.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
    if (!json || json === '[DONE]') return;
    let chunk: GeminiResponsePayload;
    try { chunk = JSON.parse(json) as GeminiResponsePayload; }
    catch { throw new Error('Invalid JSON in Gemini streaming response.'); }
    for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
      parts.push(part);
      if (!part.thought && typeof part.text === 'string' && part.text.length) onTextDelta(part.text);
    }
    if (chunk.usageMetadata) usage = chunk.usageMetadata;
  };
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (!next.value) continue;
      totalBytes += next.value.byteLength;
      if (totalBytes > 4 * 1024 * 1024) throw new Error('Gemini stream exceeded its response size limit.');
      buffer += decoder.decode(next.value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let split = buffer.indexOf('\n\n');
      while (split >= 0) {
        consume(buffer.slice(0, split));
        buffer = buffer.slice(split + 2);
        split = buffer.indexOf('\n\n');
      }
      if (buffer.length > 512 * 1024) throw new Error('Gemini SSE event exceeded its size limit.');
    }
    buffer += decoder.decode();
    if (buffer.trim()) consume(buffer);
  } finally { reader.releaseLock(); }
  return { candidates: [{ content: { parts } }], usageMetadata: usage };
}

/**
 * Primary v2 Coordinator brain using Google Gemini native function-calling REST API.
 */
export class GeminiCoordinatorClient implements CoordinatorModelClient {
  readonly id = 'gemini';
  private readonly fetchFn: FetchLike;

  constructor(
    private readonly options: {
      apiKey: string;
      model: string;
      baseUrl: string;
      timeoutMs?: number;
      fetchFn?: FetchLike;
    },
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async describe() {
    return {
      provider: 'Gemini',
      model: this.options.model,
      ready: Boolean(this.options.apiKey),
    };
  }

  async generateTurn(request: ModelTurnRequest): Promise<ModelTurnResponse> {
    const url = `${this.options.baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(this.options.model)}:${request.onTextDelta ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
    const body: Record<string, unknown> = {
      systemInstruction: {
        parts: [{ text: request.systemPrompt }],
      },
      contents: toGeminiContents(request.messages),
      generationConfig: {
        temperature: 0.2,
      },
    };
    if (request.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: request.tools.map(toGeminiToolDeclaration),
        },
      ];
      body.toolConfig = {
        functionCallingConfig: {
          mode: 'AUTO',
        },
      };
    }

    const { signal, cleanup } = withTimeoutSignal(this.options.timeoutMs ?? 60_000, request.abortSignal);
    try {
      const response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.options.apiKey,
        },
        body: JSON.stringify(body),
        signal,
      });
      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(`Gemini API HTTP ${response.status}: ${errText.slice(0, 300)}`);
      }
      const data = request.onTextDelta
        ? await readGeminiSse(response, request.onTextDelta)
        : (await response.json()) as GeminiResponsePayload;
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      const textChunks: string[] = [];
      const toolCalls: ToolCall[] = [];

      for (const part of parts) {
        if (part.thought) continue;
        if (typeof part.text === 'string' && part.text.length > 0) {
          textChunks.push(part.text);
        }
        if (part.functionCall?.name) {
          toolCalls.push({
            id: `call-${randomUUID().slice(0, 8)}`,
            name: part.functionCall.name,
            ...safeParseArgs(part.functionCall.args),
            ...(part.thoughtSignature ? { providerMeta: { thoughtSignature: part.thoughtSignature } } : {}),
          });
        }
      }

      return {
        text: textChunks.join('').trim(),
        toolCalls,
        providerLabel: `Gemini (${this.options.model})`,
        usage: data.usageMetadata
          ? {
              inputTokens: data.usageMetadata.promptTokenCount,
              cachedInputTokens: data.usageMetadata.cachedContentTokenCount,
              outputTokens: data.usageMetadata.candidatesTokenCount,
              totalTokens: data.usageMetadata.totalTokenCount,
            }
          : undefined,
      };
    } finally {
      cleanup();
    }
  }
}

function toOpenAIMessages(
  systemPrompt: string,
  messages: readonly CoordinatorMessage[],
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [{ role: 'system', content: systemPrompt }];
  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.text });
    } else if (msg.role === 'assistant') {
      const entry: Record<string, unknown> = {
        role: 'assistant',
        content: msg.text || null,
      };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        entry.tool_calls = msg.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: JSON.stringify(call.args),
          },
        }));
      }
      out.push(entry);
    } else if (msg.role === 'tool') {
      for (const r of msg.results) {
        out.push({
          role: 'tool',
          tool_call_id: r.toolCallId,
          content: JSON.stringify({ ok: r.ok, output: r.output }),
        });
      }
    }
  }
  return out;
}

function toOpenAITools(tools: readonly ToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function safeParseArgs(raw: unknown): Pick<ToolCall, 'args' | 'argumentError'> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { args: raw as Record<string, unknown> };
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { args: parsed as Record<string, unknown> };
      }
    } catch {
      return { args: {}, argumentError: 'Tool arguments contain invalid JSON. Send a complete JSON object.' };
    }
  }
  return { args: {}, argumentError: 'Tool arguments must be a JSON object.' };
}

interface OpenAIChatPayload {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
}

function isReasoningModel(model: string): boolean {
  return /^(?:o1|o3|o4|gpt-5)(?:$|-|\.)/i.test(model.trim());
}

/**
 * OpenAI `/v1/chat/completions` rejects non-`none` `reasoning_effort` combined with function `tools`
 * on the `gpt-5.4+` family (requiring either `reasoning_effort: "none"` or the Responses API).
 */
function supportsReasoningEffortWithChatTools(model: string): boolean {
  const m = model.trim().toLowerCase();
  if (!isReasoningModel(m)) return false;
  if (/^gpt-5\.(?:[4-9]|[1-9]\d)/i.test(m)) return false;
  return true;
}

function supportsCustomTemperature(model: string): boolean {
  return !isReasoningModel(model);
}

/**
 * OpenAI-compatible coordinator client (primary default when OPENAI_API_KEY is configured).
 * Automatically omits `temperature` for reasoning families (`gpt-5*`, `o1*`, `o3*`, `o4*`),
 * sends `reasoning_effort` where supported (with automatic self-healing retry if an endpoint
 * rejects `reasoning_effort` alongside function tools), and forwards `prompt_cache_key` for
 * high automatic prompt-cache hit rates.
 */
export class OpenAICoordinatorClient implements CoordinatorModelClient {
  readonly id = 'openai';
  private readonly fetchFn: FetchLike;
  private model: string;
  private reasoningEffort: ReasoningEffort;
  private readonly modelsWithoutToolReasoning = new Set<string>();

  constructor(
    private readonly options: {
      apiKey: string;
      model: string;
      baseUrl: string;
      reasoningEffort?: ReasoningEffort;
      timeoutMs?: number;
      fetchFn?: FetchLike;
    },
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.model = options.model;
    this.reasoningEffort = options.reasoningEffort ?? 'low';
  }

  setModel(model: string): void {
    this.model = model.trim();
  }

  setReasoningEffort(effort: ReasoningEffort): void {
    this.reasoningEffort = effort;
  }

  getReasoningEffort(): ReasoningEffort {
    return this.reasoningEffort;
  }

  async describe() {
    return {
      provider: 'OpenAI',
      model: this.model,
      ready: Boolean(this.options.apiKey),
      ...(isReasoningModel(this.model) ? { detail: `effort=${this.reasoningEffort}` } : {}),
    };
  }

  private buildRequestBody(request: ModelTurnRequest, includeReasoning: boolean): Record<string, unknown> {
    const effectiveEffort = request.reasoningEffort ?? this.reasoningEffort;
    const isOpenAIEndpoint = this.options.baseUrl.includes('api.openai.com');
    const hasTools = request.tools.length > 0;

    let effortToSend: ReasoningEffort | undefined;
    if (includeReasoning && isReasoningModel(this.model) && isOpenAIEndpoint) {
      if (!hasTools) {
        effortToSend = effectiveEffort;
      } else if (
        !this.modelsWithoutToolReasoning.has(this.model) &&
        supportsReasoningEffortWithChatTools(this.model)
      ) {
        effortToSend = effectiveEffort;
      } else {
        // gpt-5.4+ on /chat/completions with tools only allows `reasoning_effort: "none"` (fastest & zero hidden reasoning tokens).
        effortToSend = 'none';
      }
    }

    const body: Record<string, unknown> = {
      model: this.model,
      messages: toOpenAIMessages(request.systemPrompt, request.messages),
      ...(supportsCustomTemperature(this.model) ? { temperature: 0.2 } : {}),
      ...(effortToSend ? { reasoning_effort: effortToSend } : {}),
      ...(request.cacheKey && isOpenAIEndpoint ? { prompt_cache_key: request.cacheKey } : {}),
    };
    if (hasTools) {
      body.tools = toOpenAITools(request.tools);
      body.tool_choice = 'auto';
    }
    if (request.onTextDelta) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    return body;
  }

  private async parseSseResponse(
    response: Response,
    onTextDelta: (delta: string) => void,
  ): Promise<ModelTurnResponse> {
    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('OpenAI streaming response had no readable body.');
    }
    const decoder = new TextDecoder();
    let buffer = '';
    const textParts: string[] = [];
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    let usage: OpenAIChatPayload['usage'] | undefined;

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let chunk: {
        choices?: Array<{
          delta?: {
            content?: string | null;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
        usage?: OpenAIChatPayload['usage'];
      };
      try {
        chunk = JSON.parse(payload);
      } catch {
        return;
      }
      if (chunk.usage) {
        usage = chunk.usage;
      }
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) return;
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        textParts.push(delta.content);
        onTextDelta(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          const prev = toolAcc.get(idx) ?? {
            id: tc.id || `call-${randomUUID().slice(0, 8)}`,
            name: '',
            args: '',
          };
          if (tc.id) prev.id = tc.id;
          if (tc.function?.name) prev.name += tc.function.name;
          if (tc.function?.arguments) prev.args += tc.function.arguments;
          toolAcc.set(idx, prev);
        }
      }
    };

    try {
      let done = false;
      while (!done) {
        const next = await reader.read();
        done = next.done;
        if (next.value) {
          buffer += decoder.decode(next.value, { stream: !done });
          let nl = buffer.indexOf('\n');
          while (nl !== -1) {
            processLine(buffer.slice(0, nl));
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf('\n');
          }
        }
      }
      if (buffer.trim()) {
        processLine(buffer);
      }
    } finally {
      reader.releaseLock();
    }

    const toolCalls: ToolCall[] = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, tc]) => Boolean(tc.name))
      .map(([, tc]) => ({
        id: tc.id,
        name: tc.name,
        ...safeParseArgs(tc.args),
      }));

    return {
      text: textParts.join('').trim(),
      toolCalls,
      providerLabel: `OpenAI (${this.model})`,
      usage: usage
        ? {
            inputTokens: usage.prompt_tokens,
            cachedInputTokens: usage.prompt_tokens_details?.cached_tokens,
            outputTokens: usage.completion_tokens,
            totalTokens: usage.total_tokens,
          }
        : undefined,
    };
  }

  async generateTurn(request: ModelTurnRequest): Promise<ModelTurnResponse> {
    const url = `${this.options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const { signal, cleanup } = withTimeoutSignal(this.options.timeoutMs ?? 180_000, request.abortSignal);
    try {
      const send = async (body: Record<string, unknown>) =>
        this.fetchFn(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.options.apiKey}`,
          },
          body: JSON.stringify(body),
          signal,
        });

      let body = this.buildRequestBody(request, true);
      let response = await send(body);
      if (!response.ok && response.status === 400 && 'reasoning_effort' in body) {
        const errText = await response.text().catch(() => '');
        if (/reasoning_effort/i.test(errText)) {
          if (request.tools.length > 0) {
            this.modelsWithoutToolReasoning.add(this.model);
          }
          body = this.buildRequestBody(request, false);
          response = await send(body);
        } else {
          throw new Error(`OpenAI API HTTP ${response.status}: ${errText.slice(0, 300)}`);
        }
      }
      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(`OpenAI API HTTP ${response.status}: ${errText.slice(0, 300)}`);
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (request.onTextDelta && contentType.includes('text/event-stream')) {
        return await this.parseSseResponse(response, request.onTextDelta);
      }
      const data = (await response.json()) as OpenAIChatPayload;
      const msg = data.choices?.[0]?.message;
      const toolCalls: ToolCall[] = (msg?.tool_calls ?? [])
        .filter((tc) => Boolean(tc.function?.name))
        .map((tc) => ({
          id: tc.id || `call-${randomUUID().slice(0, 8)}`,
          name: tc.function!.name!,
          ...safeParseArgs(tc.function?.arguments),
        }));

      return {
        text: (msg?.content ?? '').trim(),
        toolCalls,
        providerLabel: `OpenAI (${this.model})`,
        usage: data.usage
          ? {
              inputTokens: data.usage.prompt_tokens,
              cachedInputTokens: data.usage.prompt_tokens_details?.cached_tokens,
              outputTokens: data.usage.completion_tokens,
              totalTokens: data.usage.total_tokens,
            }
          : undefined,
      };
    } finally {
      cleanup();
    }
  }
}

interface OllamaChatPayload {
  message?: {
    content?: string;
    tool_calls?: Array<{
      function?: {
        name?: string;
        arguments?: Record<string, unknown> | string;
      };
    }>;
  };
  prompt_eval_count?: number;
  eval_count?: number;
}

/** Ollama uses newline-delimited JSON chunks; tool calls are not executed until completion. */
async function readOllamaNdjson(response: Response, onTextDelta: (delta: string) => void): Promise<OllamaChatPayload> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Ollama streaming response has no readable body.');
  const decoder = new TextDecoder();
  let buffer = '', content = '';
  const usage: Pick<OllamaChatPayload, 'prompt_eval_count' | 'eval_count'> = {};
  const toolCalls: NonNullable<NonNullable<OllamaChatPayload['message']>['tool_calls']> = [];
  let totalBytes = 0;
  const consume = (line: string) => {
    if (!line.trim()) return;
    let chunk: OllamaChatPayload;
    try { chunk = JSON.parse(line) as OllamaChatPayload; }
    catch { throw new Error('Invalid JSON in Ollama NDJSON response.'); }
    if (typeof chunk.message?.content === 'string' && chunk.message.content.length) {
      content += chunk.message.content;
      onTextDelta(chunk.message.content);
    }
    if (chunk.message?.tool_calls) toolCalls.push(...chunk.message.tool_calls);
    if (chunk.prompt_eval_count !== undefined) usage.prompt_eval_count = chunk.prompt_eval_count;
    if (chunk.eval_count !== undefined) usage.eval_count = chunk.eval_count;
  };
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (!next.value) continue;
      totalBytes += next.value.byteLength;
      if (totalBytes > 4 * 1024 * 1024) throw new Error('Ollama stream exceeded the size limit.');
      buffer += decoder.decode(next.value, { stream: true });
      let i = buffer.indexOf('\n');
      while (i !== -1) {
        consume(buffer.slice(0, i).trim());
        buffer = buffer.slice(i + 1);
        i = buffer.indexOf('\n');
      }
      if (buffer.length > 512 * 1024) throw new Error('Ollama NDJSON record exceeded the size limit.');
    }
    buffer += decoder.decode();
    if (buffer.trim()) consume(buffer.trim());
  } finally { reader.releaseLock(); }
  return { message: { content, tool_calls: toolCalls }, ...usage };
}

/**
 * Local Ollama coordinator client (`/api/chat` with native tool calling).
 */
export class OllamaCoordinatorClient implements CoordinatorModelClient {
  readonly id = 'ollama';
  private readonly fetchFn: FetchLike;
  private availabilityCache?: { available: boolean; checkedAt: number };

  constructor(
    private readonly options: {
      model: string;
      baseUrl?: string;
      timeoutMs?: number;
      fetchFn?: FetchLike;
    },
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private get baseUrl(): string {
    return (this.options.baseUrl || process.env.OLLAMA_HOST || DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, '');
  }

  async isAvailable(): Promise<boolean> {
    if (this.availabilityCache && Date.now() - this.availabilityCache.checkedAt < 30_000) {
      return this.availabilityCache.available;
    }
    const { signal, cleanup } = withTimeoutSignal(1_500);
    try {
      const res = await this.fetchFn(`${this.baseUrl}/api/tags`, { method: 'GET', signal });
      const ok = res.ok;
      this.availabilityCache = { available: ok, checkedAt: Date.now() };
      return ok;
    } catch {
      this.availabilityCache = { available: false, checkedAt: Date.now() };
      return false;
    } finally {
      cleanup();
    }
  }

  async describe() {
    const ready = await this.isAvailable();
    return {
      provider: 'Ollama',
      model: this.options.model,
      ready,
      detail: ready ? 'local' : 'not reachable',
    };
  }

  async generateTurn(request: ModelTurnRequest): Promise<ModelTurnResponse> {
    const messages: Array<Record<string, unknown>> = [{ role: 'system', content: request.systemPrompt }];
    for (const msg of request.messages) {
      if (msg.role === 'user') {
        messages.push({ role: 'user', content: msg.text });
      } else if (msg.role === 'assistant') {
        messages.push({
          role: 'assistant',
          content: msg.text || '',
          ...(msg.toolCalls && msg.toolCalls.length > 0
            ? {
                tool_calls: msg.toolCalls.map((call) => ({
                  function: { name: call.name, arguments: call.args },
                })),
              }
            : {}),
        });
      } else if (msg.role === 'tool') {
        for (const r of msg.results) {
          messages.push({
            role: 'tool',
            content: JSON.stringify({ ok: r.ok, name: r.name, output: r.output }),
          });
        }
      }
    }

    const { signal, cleanup } = withTimeoutSignal(this.options.timeoutMs ?? 90_000, request.abortSignal);
    try {
      const response = await this.fetchFn(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.options.model,
          stream: Boolean(request.onTextDelta),
          messages,
          ...(request.tools.length > 0 ? { tools: toOpenAITools(request.tools) } : {}),
        }),
        signal,
      });
      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(`Ollama API HTTP ${response.status}: ${errText.slice(0, 300)}`);
      }
      const data = request.onTextDelta
        ? await readOllamaNdjson(response, request.onTextDelta)
        : (await response.json()) as OllamaChatPayload;
      const toolCalls: ToolCall[] = (data.message?.tool_calls ?? [])
        .filter((tc) => Boolean(tc.function?.name))
        .map((tc) => ({
          id: `call-${randomUUID().slice(0, 8)}`,
          name: tc.function!.name!,
          ...safeParseArgs(tc.function?.arguments),
        }));

      return {
        text: (data.message?.content ?? '').trim(),
        toolCalls,
        providerLabel: `Ollama (${this.options.model})`,
        usage: {
          inputTokens: data.prompt_eval_count,
          outputTokens: data.eval_count,
          totalTokens:
            data.prompt_eval_count !== undefined && data.eval_count !== undefined
              ? data.prompt_eval_count + data.eval_count
              : undefined,
        },
      };
    } finally {
      cleanup();
    }
  }
}

const CLI_COORDINATOR_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    message: { type: 'string' },
    toolCalls: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          argsJson: { type: 'string' },
        },
        required: ['name', 'argsJson'],
        additionalProperties: false,
      },
    },
  },
  required: ['message', 'toolCalls'],
  additionalProperties: false,
};

// Only CLI adapters with an implemented structured-query bridge belong here.
// Antigravity remains an execution worker; Ollama has its own local HTTP client.
const CLI_PREFERENCE = ['claude', 'codex'];

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Request aborted.');
}

function notifyFailover(
  observer: ((message: string) => void) | undefined,
  message: string,
): void {
  try {
    // UI/log observers are observational; neither a synchronous throw nor an
    // asynchronous rejection may stop the next eligible provider from running.
    void Promise.resolve(observer?.(message)).catch(() => {});
  } catch {
    // Preserve model failover when a renderer or listener fails.
  }
}

/**
 * Fallback coordinator backed by the user's already-authenticated coding CLI
 * (`claude` / `codex`) when selected explicitly or no HTTP model is configured.
 * Uses read-only `structuredQuery` so the CLI only proposes tool calls while
 * TaskForge's deterministic PolicyGate controls every execution.
 */
export class CliFallbackCoordinatorClient implements CoordinatorModelClient {
  readonly id = 'cli';

  constructor(
    private readonly options: {
      agentRegistry: AgentRegistry;
      repoRoot: string;
      timeoutMs?: number;
      onFailover?: (message: string) => void;
    },
  ) {}

  private async readyAgents(abortSignal?: AbortSignal): Promise<Array<{
    agent: AgentAdapter;
    signedIn: boolean;
  }>> {
    const quota = AgentQuotaTracker.getInstance();
    const ready: Array<{ agent: AgentAdapter; signedIn: boolean }> = [];
    for (const id of CLI_PREFERENCE) {
      assertNotAborted(abortSignal);
      const agent = this.options.agentRegistry.get(id);
      if (!agent || typeof agent.structuredQuery !== 'function') continue;
      try {
        if (!(await agent.detect())) continue;
      } catch {
        // Failure to detect one CLI must not hide another installed CLI.
        assertNotAborted(abortSignal);
        continue;
      }
      assertNotAborted(abortSignal);
      // Optional/failed auth probes mean unknown, not signed out. Some CLI
      // versions do not expose a status command; only explicit denial excludes it.
      let auth: Awaited<ReturnType<NonNullable<AgentAdapter['authStatus']>>> | undefined;
      try {
        auth = await agent.authStatus?.();
      } catch {
        auth = { state: 'unknown' };
      }
      assertNotAborted(abortSignal);
      if (auth?.state === 'signed_out') continue;
      if (auth?.state === 'signed_in') quota.clearAuthFailure(agent.id);
      if (quota.isAvailable(agent.id)) ready.push({ agent, signedIn: auth?.state === 'signed_in' });
    }
    return ready;
  }

  async describe() {
    const ready = (await this.readyAgents())[0];
    const agent = ready?.agent;
    return {
      provider: 'CLI fallback',
      model: agent ? `${agent.name} (${agent.id})` : 'none',
      ready: Boolean(agent),
      detail: ready?.signedIn
        ? 'authenticated local CLI'
        : agent ? 'installed local CLI; authentication status unknown' : 'no ready Claude Code or Codex structured CLI',
    };
  }

  async generateTurn(request: ModelTurnRequest): Promise<ModelTurnResponse> {
    assertNotAborted(request.abortSignal);
    const ready = await this.readyAgents(request.abortSignal);
    if (ready.length === 0) {
      throw new Error(
        'No ready structured CLI coordinator is available. Install and authenticate Claude Code or Codex CLI; no API key is required.',
      );
    }

    const toolCatalog = request.tools
      .map((t) => `- ${t.name}: ${t.description}\n  parameters: ${JSON.stringify(t.parameters)}`)
      .join('\n');

    const transcript = request.messages
      .map((m) => {
        if (m.role === 'user') return `USER:\n${m.text}`;
        if (m.role === 'assistant') {
          const calls = m.toolCalls?.length
            ? `\nTOOL_CALLS: ${JSON.stringify(m.toolCalls.map((c) => ({ name: c.name, args: c.args })))}`
            : '';
          return `ASSISTANT:\n${m.text}${calls}`;
        }
        return `TOOL_RESULTS:\n${JSON.stringify(m.results.map((r) => ({ name: r.name, ok: r.ok, output: r.output.slice(0, 4000) })))}`;
      })
      .join('\n\n');

    const prompt = [
      request.systemPrompt,
      '',
      'AVAILABLE TOOLS (PROPOSED TO THE TASKFORGE HOST; SESSION MODE AND POLICY CONTROL EXECUTION):',
      toolCatalog,
      '',
      'CONVERSATION SO FAR:',
      transcript,
      '',
      'CRITICAL PROTOCOL:',
      '- You are the planning brain outputting a JSON object: { "message": "<reply or empty string if calling tools>", "toolCalls": [{ "name": "<toolName>", "argsJson": "<JSON object string>" }] }.',
      '- Your CLI transport is read-only. It may propose host tool calls, but a proposal does not authorize or guarantee execution: the host validates arguments, session mode, and approval policy.',
      '- Follow the current Agent Session mode in the conversation. In plan mode, inspect the project and use update_plan only; do not propose file writes, mutating shell commands, worktree execution, or delivery.',
      '- Changes require code mode and the applicable host approval. Respect denied actions and returned tool errors; never try to bypass the host policy through another tool.',
    ].join('\n');

    const errors: string[] = [];
    for (let index = 0; index < ready.length; index++) {
      assertNotAborted(request.abortSignal);
      const { agent } = ready[index];
      try {
        const result = await agent.structuredQuery!({
          prompt,
          schema: CLI_COORDINATOR_SCHEMA,
          cwd: this.options.repoRoot,
          timeoutMs: this.options.timeoutMs ?? 90_000,
          abortSignal: request.abortSignal,
        });
        assertNotAborted(request.abortSignal);
        const payload = result.value as { message?: unknown; toolCalls?: unknown } | null;
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
            typeof payload.message !== 'string' || !Array.isArray(payload.toolCalls)) {
          throw new Error('CLI returned an invalid coordinator response.');
        }
        const toolCalls: ToolCall[] = [];
        for (const item of payload.toolCalls) {
          const rec = item as { name?: unknown; argsJson?: unknown } | null;
          if (!rec || typeof rec !== 'object' || typeof rec.name !== 'string' || !rec.name.trim()) {
            throw new Error('CLI returned an invalid tool call.');
          }
          toolCalls.push({
            id: `call-${randomUUID().slice(0, 8)}`,
            name: rec.name.trim(),
            ...safeParseArgs(rec.argsJson),
          });
        }
        return {
          text: payload.message.trim(),
          toolCalls,
          providerLabel: `CLI fallback (${agent.name})`,
          usage: result.tokens !== undefined ? { totalTokens: result.tokens } : undefined,
        };
      } catch (error) {
        assertNotAborted(request.abortSignal);
        const message = error instanceof Error ? error.message : String(error);
        errors.push(`${agent.id}: ${message}`);
        const next = ready[index + 1]?.agent;
        if (next) notifyFailover(this.options.onFailover, `CLI coordinator "${agent.id}" failed; trying "${next.id}".`);
      }
    }
    throw new Error(`All CLI coordinators failed:\n${errors.map((error) => `  - ${error}`).join('\n')}`);
  }
}

export interface AutoCoordinatorOptions {
  config: TaskForgeConfig;
  agentRegistry: AgentRegistry;
  repoRoot: string;
  fetchFn?: FetchLike;
  onFailover?: (message: string) => void;
}

/**
 * Resolves the Coordinator brain according to ADR-1 & ADR-2:
 *   OpenAI (primary) -> Gemini (if key set) -> Ollama (local) -> Authenticated CLI fallback.
 * If an explicit `coordinator.provider` is configured, honors it first.
 */
export class AutoCoordinatorClient implements CoordinatorModelClient {
  readonly id = 'auto';
  private readonly gemini?: GeminiCoordinatorClient;
  private readonly openai?: OpenAICoordinatorClient;
  private readonly ollama: OllamaCoordinatorClient;
  private readonly cli: CliFallbackCoordinatorClient;
  private readonly preferredProvider: TaskForgeConfig['coordinator']['provider'];
  private readonly onFailover?: (message: string) => void;

  constructor(options: AutoCoordinatorOptions) {
    const { config, agentRegistry, repoRoot, fetchFn, onFailover } = options;
    const timeoutMs = (config.coordinator?.timeoutSeconds ?? 180) * 1000;
    this.preferredProvider = config.coordinator?.provider ?? 'auto';
    this.onFailover = onFailover;

    const geminiKey = this.preferredProvider === 'cli' ? undefined : resolveGeminiApiKey(config);
    if (geminiKey) {
      this.gemini = new GeminiCoordinatorClient({
        apiKey: geminiKey,
        model: resolveCoordinatorModel('gemini', config),
        baseUrl: resolveGeminiBaseUrl(config),
        timeoutMs,
        fetchFn,
      });
    }

    const openAiKey =
      this.preferredProvider === 'cli' || config.router?.provider === 'ollama'
        ? undefined : resolveOpenAIApiKey(config);
    if (openAiKey) {
      this.openai = new OpenAICoordinatorClient({
        apiKey: openAiKey,
        model: resolveCoordinatorModel('openai', config),
        baseUrl: resolveOpenAIBaseUrl(config),
        reasoningEffort: config.coordinator?.reasoningEffort ?? 'low',
        timeoutMs,
        fetchFn,
      });
    }

    this.ollama = new OllamaCoordinatorClient({
      model: resolveCoordinatorModel('ollama', config),
      timeoutMs: Math.max(timeoutMs, 90_000),
      fetchFn,
    });

    this.cli = new CliFallbackCoordinatorClient({
      agentRegistry,
      repoRoot,
      timeoutMs: Math.max(timeoutMs, 90_000),
      onFailover,
    });
  }

  private async orderedClients(): Promise<CoordinatorModelClient[]> {
    // An explicit subscription-CLI selection must not start HTTP requests or
    // silently spend API credits when the CLI is unavailable or fails.
    if (this.preferredProvider === 'cli') return [this.cli];
    const list: CoordinatorModelClient[] = [];
    const add = (c?: CoordinatorModelClient) => {
      if (c && !list.includes(c)) list.push(c);
    };

    if (this.preferredProvider === 'openai') add(this.openai);
    else if (this.preferredProvider === 'gemini') add(this.gemini);
    else if (this.preferredProvider === 'ollama') {
      if (await this.ollama.isAvailable()) add(this.ollama);
    }

    // Default ADR-1 / ADR-2 failover chain: OpenAI -> Gemini -> Ollama -> CLI
    add(this.openai);
    add(this.gemini);
    if (await this.ollama.isAvailable()) {
      add(this.ollama);
    }
    add(this.cli);
    return list;
  }

  setModel(model: string): void {
    const trimmed = model.trim();
    if (!trimmed) return;
    if (this.openai && (/^(?:gpt-|o1|o3|o4)/i.test(trimmed) || this.preferredProvider === 'openai' || this.preferredProvider === 'auto')) {
      this.openai.setModel(trimmed);
    }
  }

  setReasoningEffort(effort: ReasoningEffort): void {
    this.openai?.setReasoningEffort(effort);
  }

  getReasoningEffort(): ReasoningEffort | undefined {
    return this.openai?.getReasoningEffort();
  }

  async describe(): Promise<{ provider: string; model: string; ready: boolean; detail?: string }> {
    if (this.preferredProvider === 'cli') return this.cli.describe();
    const clients = await this.orderedClients();
    for (const client of clients) {
      const info = await client.describe();
      if (info.ready) return info;
    }
    return {
      provider: 'OpenAI',
      model: 'unconfigured',
      ready: false,
      detail: 'set OPENAI_API_KEY (or GEMINI_API_KEY / start Ollama / authenticate Claude or Codex CLI)',
    };
  }

  async generateTurn(request: ModelTurnRequest): Promise<ModelTurnResponse> {
    assertNotAborted(request.abortSignal);
    const clients = await this.orderedClients();
    const errors: string[] = [];

    for (let i = 0; i < clients.length; i++) {
      const client = clients[i];
      if (request.abortSignal?.aborted) {
        throw new Error('Request aborted.');
      }
      try {
        return await client.generateTurn(request);
      } catch (err) {
        assertNotAborted(request.abortSignal);
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${client.id}: ${msg}`);
        const next = clients[i + 1];
        if (next) {
          notifyFailover(this.onFailover, `⚠ Coordinator "${client.id}" failed (${msg.slice(0, 120)}); failing over to "${next.id}"...`);
        }
      }
    }

    throw new Error(
      `All coordinator providers failed:\n${errors.map((e) => `  - ${e}`).join('\n')}`,
    );
  }
}
