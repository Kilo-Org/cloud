import * as z from 'zod';
import type OpenAI from 'openai';
import type Anthropic from '@anthropic-ai/sdk';
import { createParser } from 'eventsource-parser';
import type {
  GatewayRequest,
  GeminiPart,
  GeminiTool,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

export const toolCallArgumentErrorSchema = z.discriminatedUnion('kind', [
  z.object({
    tool_call_id: z.string(),
    tool_name: z.string(),
    kind: z.literal('unparseable_json'),
    details: z.string(),
  }),
  z.object({
    tool_call_id: z.string(),
    tool_name: z.string(),
    kind: z.literal('schema_mismatch'),
    details: z.unknown(),
  }),
  z.object({
    tool_call_id: z.string(),
    tool_name: z.string(),
    kind: z.literal('unknown_tool'),
  }),
]);

export const apiRequestLogErrorSchema = z.object({
  invalid_tool_call_arguments: z.array(toolCallArgumentErrorSchema),
});

export type ApiRequestLogError = z.infer<typeof apiRequestLogErrorSchema>;

type ToolCallError = z.infer<typeof toolCallArgumentErrorSchema>;

type CompiledToolSchema = ReturnType<typeof z.fromJSONSchema> | null;

type CompiledToolSchemaCacheEntry = {
  schema: CompiledToolSchema;
  expiresAt: number;
};

const COMPILED_TOOL_SCHEMA_CACHE_MAX_ENTRIES = 128;
const COMPILED_TOOL_SCHEMA_CACHE_TTL_MS = 5 * 60_000;

const compiledToolSchemaCache = new Map<object, CompiledToolSchemaCacheEntry>();

/** Clears the compiled JSON-schema cache. */
export function invalidateCompiledToolSchemaCache(): void {
  compiledToolSchemaCache.clear();
}

function compileToolSchema(parameters: unknown): CompiledToolSchema {
  try {
    return z.fromJSONSchema(parameters as Parameters<typeof z.fromJSONSchema>[0]);
  } catch {
    // Unsupported schema features — skip validation for this tool
    return null;
  }
}

function getCompiledToolSchema(parameters: unknown): CompiledToolSchema {
  if (typeof parameters !== 'object' || parameters === null) {
    return compileToolSchema(parameters);
  }
  const now = Date.now();
  const cached = compiledToolSchemaCache.get(parameters);
  if (cached !== undefined) {
    if (cached.expiresAt > now) {
      // Refresh LRU order.
      compiledToolSchemaCache.delete(parameters);
      compiledToolSchemaCache.set(parameters, cached);
      return cached.schema;
    }
    compiledToolSchemaCache.delete(parameters);
  }
  const schema = compileToolSchema(parameters);
  compiledToolSchemaCache.set(parameters, {
    schema,
    expiresAt: now + COMPILED_TOOL_SCHEMA_CACHE_TTL_MS,
  });
  if (compiledToolSchemaCache.size > COMPILED_TOOL_SCHEMA_CACHE_MAX_ENTRIES) {
    const oldest = compiledToolSchemaCache.keys().next().value;
    if (oldest !== undefined) compiledToolSchemaCache.delete(oldest);
  }
  return schema;
}

function checkKnownTool(
  knownToolNames: Set<string>,
  toolCallId: string,
  toolName: string,
  errors: ToolCallError[]
): boolean {
  if (knownToolNames.has(toolName)) return true;
  errors.push({
    tool_call_id: toolCallId,
    tool_name: toolName,
    kind: 'unknown_tool',
  });
  return false;
}

function validateAgainstSchema(
  parsedArgs: unknown,
  parameters: unknown,
  toolCallId: string,
  toolName: string,
  errors: ToolCallError[]
): void {
  if (parameters == null) return;
  const zodSchema = getCompiledToolSchema(parameters);
  if (zodSchema === null) return;
  const result = zodSchema.safeParse(parsedArgs);
  if (!result.success) {
    errors.push({
      tool_call_id: toolCallId,
      tool_name: toolName,
      kind: 'schema_mismatch',
      details: z.treeifyError(result.error),
    });
  }
}

function parseArgsString(
  argsStr: string,
  toolCallId: string,
  toolName: string,
  errors: ToolCallError[]
): { parsed: unknown; ok: true } | { ok: false } {
  try {
    return { parsed: JSON.parse(argsStr), ok: true };
  } catch (e) {
    errors.push({
      tool_call_id: toolCallId,
      tool_name: toolName,
      kind: 'unparseable_json',
      details: e instanceof Error ? e.message : String(e),
    });
    return { ok: false };
  }
}

/**
 * Returns the JSON payload strings from SSE `data:` events, excluding `[DONE]`.
 * Returns an empty array if the text does not look like an SSE stream.
 */
function parseSseDataLines(text: string): string[] {
  const payloads: string[] = [];
  const parser = createParser({
    onEvent(event) {
      if (event.data !== '[DONE]') payloads.push(event.data);
    },
  });
  parser.feed(text);
  return payloads;
}

type ToolAccumulator = { id: string; name: string; arguments: string };

type ToolSchemaMaps = {
  knownToolNames: Set<string>;
  toolSchemaByName: Map<string, unknown>;
};

function toErrorResult(errors: ToolCallError[]): ApiRequestLogError | null {
  return errors.length === 0 ? null : { invalid_tool_call_arguments: errors };
}

export type ToolCallArgumentErrorAccumulator = {
  /** Adds one decoded SSE event payload. */
  addEvent(event: unknown): void;
  /** Marks the stream as unparseable, so `finalize` reports no errors. */
  markParseError(): void;
  /** Returns the collected tool-call errors, or null when there are none. */
  finalize(): ApiRequestLogError | null;
};

function createChatCompletionsAccumulator(
  tools: OpenAI.Chat.ChatCompletionTool[] | null | undefined
): ToolCallArgumentErrorAccumulator {
  const errors: ToolCallError[] = [];
  let parseError = false;
  let finalized: ApiRequestLogError | null | undefined;
  let toolMaps: ToolSchemaMaps | null = null;
  let byIndex: Map<number, ToolAccumulator> | null = null;

  const ensureToolMaps = (): ToolSchemaMaps => {
    if (toolMaps) return toolMaps;
    const knownToolNames = new Set<string>();
    const toolSchemaByName = new Map<string, unknown>();
    for (const tool of tools ?? []) {
      if (tool.type === 'function') {
        knownToolNames.add(tool.function.name);
        toolSchemaByName.set(tool.function.name, tool.function.parameters);
      }
    }
    toolMaps = { knownToolNames, toolSchemaByName };
    return toolMaps;
  };

  return {
    addEvent(event) {
      if (parseError) return;
      try {
        const chunk = event as OpenAI.Chat.Completions.ChatCompletionChunk;
        const choice = chunk.choices.find(c => c.index === 0);
        for (const toolCall of choice?.delta.tool_calls ?? []) {
          byIndex ??= new Map();
          const acc = byIndex.get(toolCall.index) ?? { id: '', name: '', arguments: '' };
          if (toolCall.id) acc.id = toolCall.id;
          if (toolCall.function?.name) acc.name = toolCall.function.name;
          acc.arguments += toolCall.function?.arguments ?? '';
          byIndex.set(toolCall.index, acc);
        }
      } catch {
        parseError = true;
      }
    },
    markParseError() {
      parseError = true;
    },
    finalize() {
      if (finalized !== undefined) return finalized;
      if (parseError || !byIndex || byIndex.size === 0) {
        finalized = null;
        return finalized;
      }
      try {
        const { knownToolNames, toolSchemaByName } = ensureToolMaps();
        for (const [, acc] of byIndex) {
          if (!acc.name) continue;
          if (!checkKnownTool(knownToolNames, acc.id, acc.name, errors)) continue;
          const result = parseArgsString(acc.arguments, acc.id, acc.name, errors);
          if (result.ok) {
            validateAgainstSchema(
              result.parsed,
              toolSchemaByName.get(acc.name),
              acc.id,
              acc.name,
              errors
            );
          }
        }
        finalized = toErrorResult(errors);
      } catch {
        finalized = null;
      }
      return finalized;
    },
  };
}

function createResponsesAccumulator(
  tools: OpenAI.Responses.ResponseCreateParams['tools']
): ToolCallArgumentErrorAccumulator {
  const errors: ToolCallError[] = [];
  let parseError = false;
  let finalized: ApiRequestLogError | null | undefined;
  let toolMaps: ToolSchemaMaps | null = null;

  const ensureToolMaps = (): ToolSchemaMaps => {
    if (toolMaps) return toolMaps;
    const knownToolNames = new Set<string>();
    const toolSchemaByName = new Map<string, unknown>();
    for (const tool of tools ?? []) {
      if (tool.type === 'function') {
        knownToolNames.add(tool.name);
        toolSchemaByName.set(tool.name, tool.parameters);
      }
    }
    toolMaps = { knownToolNames, toolSchemaByName };
    return toolMaps;
  };

  return {
    addEvent(event) {
      if (parseError) return;
      try {
        const streamEvent = event as OpenAI.Responses.ResponseStreamEvent;
        if (
          streamEvent.type !== 'response.output_item.done' ||
          streamEvent.item?.type !== 'function_call'
        ) {
          return;
        }
        const callId: string = streamEvent.item.call_id;
        const name: string = streamEvent.item.name;
        const argsStr: string = streamEvent.item.arguments;
        const { knownToolNames, toolSchemaByName } = ensureToolMaps();
        if (!checkKnownTool(knownToolNames, callId, name, errors)) return;
        const result = parseArgsString(argsStr, callId, name, errors);
        if (result.ok) {
          validateAgainstSchema(result.parsed, toolSchemaByName.get(name), callId, name, errors);
        }
      } catch {
        parseError = true;
      }
    },
    markParseError() {
      parseError = true;
    },
    finalize() {
      if (finalized !== undefined) return finalized;
      finalized = parseError ? null : toErrorResult(errors);
      return finalized;
    },
  };
}

function createMessagesAccumulator(
  tools: Anthropic.MessageCreateParams['tools']
): ToolCallArgumentErrorAccumulator {
  const errors: ToolCallError[] = [];
  let parseError = false;
  let finalized: ApiRequestLogError | null | undefined;
  let toolMaps: ToolSchemaMaps | null = null;
  let byIndex: Map<number, ToolAccumulator> | null = null;

  const ensureToolMaps = (): ToolSchemaMaps => {
    if (toolMaps) return toolMaps;
    const knownToolNames = new Set<string>();
    const toolSchemaByName = new Map<string, unknown>();
    for (const tool of tools ?? []) {
      // Toolsets (browser, computer) have no name of their own
      if (!('name' in tool)) continue;
      knownToolNames.add(tool.name);
      // Anthropic.Tool has input_schema; server tools (BashTool, TextEditorTool, etc.) do not
      if ('input_schema' in tool) {
        toolSchemaByName.set(tool.name, tool.input_schema);
      }
    }
    toolMaps = { knownToolNames, toolSchemaByName };
    return toolMaps;
  };

  return {
    addEvent(event) {
      if (parseError) return;
      try {
        const streamEvent = event as Anthropic.RawMessageStreamEvent;
        if (
          streamEvent.type === 'content_block_start' &&
          streamEvent.content_block?.type === 'tool_use'
        ) {
          byIndex ??= new Map();
          byIndex.set(streamEvent.index, {
            id: streamEvent.content_block.id,
            name: streamEvent.content_block.name,
            arguments: '',
          });
        } else if (
          streamEvent.type === 'content_block_delta' &&
          streamEvent.delta?.type === 'input_json_delta'
        ) {
          const acc = byIndex?.get(streamEvent.index);
          if (acc) acc.arguments += streamEvent.delta.partial_json;
        }
      } catch {
        parseError = true;
      }
    },
    markParseError() {
      parseError = true;
    },
    finalize() {
      if (finalized !== undefined) return finalized;
      if (parseError || !byIndex || byIndex.size === 0) {
        finalized = null;
        return finalized;
      }
      try {
        const { knownToolNames, toolSchemaByName } = ensureToolMaps();
        for (const [, acc] of byIndex) {
          if (!checkKnownTool(knownToolNames, acc.id, acc.name, errors)) continue;
          const result = parseArgsString(acc.arguments, acc.id, acc.name, errors);
          if (result.ok) {
            validateAgainstSchema(
              result.parsed,
              toolSchemaByName.get(acc.name),
              acc.id,
              acc.name,
              errors
            );
          }
        }
        finalized = toErrorResult(errors);
      } catch {
        finalized = null;
      }
      return finalized;
    },
  };
}

function createGenerateContentAccumulator(
  tools: GeminiTool[] | undefined
): ToolCallArgumentErrorAccumulator {
  const errors: ToolCallError[] = [];
  let parseError = false;
  let finalized: ApiRequestLogError | null | undefined;
  let toolMaps: ToolSchemaMaps | null = null;

  const ensureToolMaps = (): ToolSchemaMaps => {
    if (toolMaps) return toolMaps;
    const knownToolNames = new Set<string>();
    const toolSchemaByName = new Map<string, unknown>();
    for (const declaration of (tools ?? []).flatMap(tool => tool.functionDeclarations ?? [])) {
      if (!declaration.name) continue;
      knownToolNames.add(declaration.name);
      toolSchemaByName.set(declaration.name, declaration.parametersJsonSchema);
    }
    toolMaps = { knownToolNames, toolSchemaByName };
    return toolMaps;
  };

  return {
    addEvent(event) {
      if (parseError) return;
      try {
        const chunk = event as {
          candidates?: { content?: { parts?: GeminiPart[] } }[];
        };
        for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
          const call = part.functionCall;
          if (!call?.name) continue;
          const callId = call.id ?? '';
          const { knownToolNames, toolSchemaByName } = ensureToolMaps();
          if (!checkKnownTool(knownToolNames, callId, call.name, errors)) continue;
          validateAgainstSchema(
            call.args ?? {},
            toolSchemaByName.get(call.name),
            callId,
            call.name,
            errors
          );
        }
      } catch {
        parseError = true;
      }
    },
    markParseError() {
      parseError = true;
    },
    finalize() {
      if (finalized !== undefined) return finalized;
      finalized = parseError ? null : toErrorResult(errors);
      return finalized;
    },
  };
}

export function createToolCallArgumentErrorAccumulator(
  request: GatewayRequest
): ToolCallArgumentErrorAccumulator {
  if (request.kind === 'chat_completions') {
    return createChatCompletionsAccumulator(request.body.tools);
  }
  if (request.kind === 'responses') {
    return createResponsesAccumulator(request.body.tools);
  }
  if (request.kind === 'messages') {
    return createMessagesAccumulator(request.body.tools);
  }
  return createGenerateContentAccumulator(request.body.tools);
}

/**
 * Checks SSE-streamed response tool call arguments for JSON parse errors or schema mismatches.
 * Returns null if the response is not an SSE stream or if no errors are found.
 */
export function detectToolCallArgumentErrors(
  responseText: string,
  request: GatewayRequest
): ApiRequestLogError | null {
  const payloads = parseSseDataLines(responseText);
  if (payloads.length === 0) return null;

  const accumulator = createToolCallArgumentErrorAccumulator(request);
  for (const payload of payloads) {
    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      return null;
    }
    accumulator.addEvent(event);
  }
  return accumulator.finalize();
}
