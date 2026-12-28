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

const COMPILED_TOOL_SCHEMA_CACHE_TTL_MS = 5 * 60_000;

// A WeakMap keeps the cache bounded without pinning per-request tool schemas: keys are garbage
// collected once the request that supplied them is no longer referenced.
let compiledToolSchemaCache = new WeakMap<object, CompiledToolSchemaCacheEntry>();

/** Clears the compiled JSON-schema cache. */
export function invalidateCompiledToolSchemaCache(): void {
  compiledToolSchemaCache = new WeakMap();
}

const MAX_SCHEMA_DEPTH = 100;
const MAX_SCHEMA_NODES = 10_000;
const ABORT_SANITIZE = Symbol('abort-sanitize');

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

type RawSchemaInspection = {
  risky: boolean;
  hasRegexKeyword: boolean;
  hasPatternProperties: boolean;
  exceedsBounds: boolean;
  usesRootRef: boolean;
};

type SanitizedSchemaNode = {
  schema: unknown;
  widened: boolean;
};

type SanitizeState = {
  nodes: number;
  usesNonMonotonic: boolean;
  widenedInDefs: boolean;
  dropUnevaluatedProperties: boolean;
  memo: WeakMap<object, SanitizedSchemaNode>;
  inProgress: WeakSet<object>;
};

const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependentRequired',
  'dependencies',
  'patternProperties',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAllowedLocalRef(
  ref: unknown,
  rootDefsContainers: Record<string, Record<string, unknown>>
): boolean {
  if (typeof ref !== 'string') return false;
  if (ref === '#') return true;
  const match = /^#\/(\$defs|definitions)\/([^/~%]+)$/.exec(ref);
  if (match === null) return false;
  const container = rootDefsContainers[match[1]];
  return container !== undefined && Object.prototype.hasOwnProperty.call(container, match[2]);
}

function inspectRawSchema(root: unknown): RawSchemaInspection {
  let risky = false;
  let hasRegexKeyword = false;
  let hasPatternProperties = false;
  let exceedsBounds = false;
  let usesRootRef = false;
  let nodes = 0;
  const rootDefsContainers: Record<string, Record<string, unknown>> = {};
  if (isPlainObject(root)) {
    for (const containerKey of ['$defs', 'definitions'] as const) {
      if (!Object.prototype.hasOwnProperty.call(root, containerKey)) continue;
      const container = root[containerKey];
      if (isPlainObject(container)) {
        rootDefsContainers[containerKey] = container;
      } else {
        risky = true;
      }
    }
  }
  const seen = new WeakSet<object>();
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];

  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) break;
    const { value, depth } = entry;
    if (typeof value !== 'object' || value === null) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    nodes += 1;
    if (depth > MAX_SCHEMA_DEPTH || nodes > MAX_SCHEMA_NODES) {
      exceedsBounds = true;
      break;
    }

    if (Array.isArray(value)) {
      for (const item of value) stack.push({ value: item, depth: depth + 1 });
      continue;
    }

    const object = value as Record<string, unknown>;
    for (const key of Object.keys(object)) {
      const child = object[key];
      if (key === 'pattern' || key === 'patternProperties') hasRegexKeyword = true;
      if (key === 'patternProperties') hasPatternProperties = true;
      if (SCHEMA_MAP_KEYWORDS.has(key)) {
        if (isPlainObject(child)) {
          for (const mapKey of Object.keys(child)) {
            stack.push({ value: child[mapKey], depth: depth + 1 });
          }
        } else {
          stack.push({ value: child, depth: depth + 1 });
        }
        continue;
      }
      if (key === '__proto__') risky = true;
      if (
        key === '$dynamicRef' ||
        key === '$recursiveRef' ||
        key === '$anchor' ||
        key === '$dynamicAnchor' ||
        key === '$recursiveAnchor'
      ) {
        risky = true;
      }
      if (key === '$ref') {
        if (child === '#') usesRootRef = true;
        if (!isAllowedLocalRef(child, rootDefsContainers)) risky = true;
      }
      stack.push({ value: child, depth: depth + 1 });
    }
  }

  return { risky, hasRegexKeyword, hasPatternProperties, exceedsBounds, usesRootRef };
}

function sanitizeSchemaNode(
  value: unknown,
  depth: number,
  nonMonotonic: boolean,
  inDefs: boolean,
  state: SanitizeState
): SanitizedSchemaNode | typeof ABORT_SANITIZE {
  if (typeof value !== 'object' || value === null) {
    return { schema: value, widened: false };
  }
  if (depth > MAX_SCHEMA_DEPTH) return ABORT_SANITIZE;

  const cached = state.memo.get(value);
  if (cached !== undefined) {
    if (cached.widened && nonMonotonic) return ABORT_SANITIZE;
    if (cached.widened && inDefs) state.widenedInDefs = true;
    return cached;
  }
  if (state.inProgress.has(value)) return ABORT_SANITIZE;
  state.nodes += 1;
  if (state.nodes > MAX_SCHEMA_NODES) return ABORT_SANITIZE;

  state.inProgress.add(value);

  const sanitizeArray = (items: unknown[], childNonMonotonic: boolean, childInDefs: boolean) => {
    const output: unknown[] = [];
    let widened = false;
    for (const item of items) {
      const child = sanitizeSchemaNode(item, depth + 1, childNonMonotonic, childInDefs, state);
      if (child === ABORT_SANITIZE) return ABORT_SANITIZE;
      output.push(child.schema);
      if (child.widened) widened = true;
    }
    return { schema: output, widened };
  };

  const sanitizeMap = (map: Record<string, unknown>, childInDefs: boolean) => {
    const output: Record<string, unknown> = {};
    let widened = false;
    for (const key of Object.keys(map)) {
      const child = sanitizeSchemaNode(map[key], depth + 1, nonMonotonic, childInDefs, state);
      if (child === ABORT_SANITIZE) return ABORT_SANITIZE;
      setOwnProperty(output, key, child.schema);
      if (child.widened) widened = true;
    }
    return { schema: output, widened };
  };

  if (Array.isArray(value)) {
    const result = sanitizeArray(value, nonMonotonic, inDefs);
    state.inProgress.delete(value);
    if (result === ABORT_SANITIZE) return ABORT_SANITIZE;
    state.memo.set(value, result);
    return result;
  }

  const object = value as Record<string, unknown>;
  const hasOwn = (key: string) => Object.prototype.hasOwnProperty.call(object, key);
  if (hasOwn('not') || hasOwn('oneOf') || hasOwn('if') || hasOwn('maxContains')) {
    state.usesNonMonotonic = true;
  }

  const strippedRegexHere = hasOwn('pattern') || hasOwn('patternProperties');
  const dropsUnevaluatedHere = hasOwn('unevaluatedProperties') && state.dropUnevaluatedProperties;
  if (strippedRegexHere || dropsUnevaluatedHere) {
    if (nonMonotonic) {
      state.inProgress.delete(value);
      return ABORT_SANITIZE;
    }
    if (inDefs) state.widenedInDefs = true;
  }
  const dropPatternProperties = hasOwn('patternProperties');

  const output: Record<string, unknown> = {};
  let widened = strippedRegexHere || dropsUnevaluatedHere;
  let aborted = false;

  for (const key of Object.keys(object)) {
    if (key === 'pattern' || key === 'patternProperties') continue;
    if (key === 'additionalProperties' && dropPatternProperties) continue;
    if (
      key === 'unevaluatedProperties' &&
      (dropPatternProperties || state.dropUnevaluatedProperties)
    ) {
      continue;
    }

    const childValue = object[key];
    let child: SanitizedSchemaNode | typeof ABORT_SANITIZE;

    if (key === 'properties' || key === 'dependentSchemas') {
      if (!isPlainObject(childValue)) {
        aborted = true;
        break;
      }
      child = sanitizeMap(childValue, inDefs);
    } else if (key === '$defs' || key === 'definitions') {
      if (!isPlainObject(childValue)) {
        aborted = true;
        break;
      }
      child = sanitizeMap(childValue, true);
    } else if (key === 'dependencies') {
      if (!isPlainObject(childValue)) {
        aborted = true;
        break;
      }
      child = sanitizeMap(childValue, inDefs);
    } else if (key === 'items' || key === 'prefixItems') {
      if (Array.isArray(childValue)) {
        child = sanitizeArray(childValue, nonMonotonic, inDefs);
      } else {
        child = sanitizeSchemaNode(childValue, depth + 1, nonMonotonic, inDefs, state);
      }
    } else if (key === 'anyOf' || key === 'allOf' || key === 'oneOf') {
      if (!Array.isArray(childValue)) {
        aborted = true;
        break;
      }
      child = sanitizeArray(childValue, key === 'oneOf' ? true : nonMonotonic, inDefs);
    } else if (key === 'not' || key === 'if' || key === 'then' || key === 'else') {
      child = sanitizeSchemaNode(childValue, depth + 1, true, inDefs, state);
    } else if (key === 'contains') {
      child = sanitizeSchemaNode(
        childValue,
        depth + 1,
        nonMonotonic || hasOwn('maxContains'),
        inDefs,
        state
      );
    } else if (
      key === 'additionalProperties' ||
      key === 'unevaluatedProperties' ||
      key === 'propertyNames' ||
      key === 'additionalItems' ||
      key === 'unevaluatedItems'
    ) {
      child = sanitizeSchemaNode(childValue, depth + 1, nonMonotonic, inDefs, state);
    } else {
      child = { schema: childValue, widened: false };
    }

    if (child === ABORT_SANITIZE) {
      aborted = true;
      break;
    }
    setOwnProperty(output, key, child.schema);
    if (child.widened) widened = true;
  }

  state.inProgress.delete(value);
  if (aborted) return ABORT_SANITIZE;

  const result: SanitizedSchemaNode = { schema: output, widened };
  state.memo.set(value, result);
  return result;
}

function sanitizeToolSchemaParameters(
  parameters: unknown
): { ok: true; schema: unknown } | { ok: false } {
  const inspection = inspectRawSchema(parameters);
  if (inspection.exceedsBounds) return { ok: false };
  if (inspection.risky && inspection.hasRegexKeyword) return { ok: false };

  const state: SanitizeState = {
    nodes: 0,
    usesNonMonotonic: false,
    widenedInDefs: false,
    dropUnevaluatedProperties: inspection.hasPatternProperties,
    memo: new WeakMap(),
    inProgress: new WeakSet(),
  };
  const result = sanitizeSchemaNode(parameters, 0, false, false, state);
  if (result === ABORT_SANITIZE) return { ok: false };
  if (state.widenedInDefs && state.usesNonMonotonic) return { ok: false };
  if (inspection.usesRootRef && result.widened && state.usesNonMonotonic) return { ok: false };
  return { ok: true, schema: result.schema };
}

function compileToolSchema(parameters: unknown): CompiledToolSchema {
  try {
    const sanitized = sanitizeToolSchemaParameters(parameters);
    if (!sanitized.ok) return null;
    return z.fromJSONSchema(sanitized.schema as Parameters<typeof z.fromJSONSchema>[0]);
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
    if (cached.expiresAt > now) return cached.schema;
    compiledToolSchemaCache.delete(parameters);
  }
  const schema = compileToolSchema(parameters);
  compiledToolSchemaCache.set(parameters, {
    schema,
    expiresAt: now + COMPILED_TOOL_SCHEMA_CACHE_TTL_MS,
  });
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

type ToolCallValidationContext = {
  validateStringCall: (toolCallId: string, toolName: string, argsStr: string) => void;
  validateParsedCall: (toolCallId: string, toolName: string, parsedArgs: unknown) => void;
};

type StreamingAccumulatorOptions = {
  /** Lazily maps the request's tool declarations into the common schema maps. */
  mapTools: () => ToolSchemaMaps;
  /** Decodes one event; throwing marks the stream unparseable. */
  handleEvent: (event: unknown, context: ToolCallValidationContext) => void;
  /** Validates tool calls buffered during event decoding, at finalize time. */
  flush?: (context: ToolCallValidationContext) => void;
};

function createStreamingAccumulator({
  mapTools,
  handleEvent,
  flush,
}: StreamingAccumulatorOptions): ToolCallArgumentErrorAccumulator {
  const errors: ToolCallError[] = [];
  let parseError = false;
  let finalized: ApiRequestLogError | null | undefined;
  let toolMaps: ToolSchemaMaps | null = null;

  const ensureToolMaps = (): ToolSchemaMaps => {
    if (toolMaps) return toolMaps;
    toolMaps = mapTools();
    return toolMaps;
  };

  const validateParsedCall = (toolCallId: string, toolName: string, parsedArgs: unknown): void => {
    const { knownToolNames, toolSchemaByName } = ensureToolMaps();
    if (!checkKnownTool(knownToolNames, toolCallId, toolName, errors)) return;
    validateAgainstSchema(parsedArgs, toolSchemaByName.get(toolName), toolCallId, toolName, errors);
  };

  const validateStringCall = (toolCallId: string, toolName: string, argsStr: string): void => {
    const { knownToolNames, toolSchemaByName } = ensureToolMaps();
    if (!checkKnownTool(knownToolNames, toolCallId, toolName, errors)) return;
    const result = parseArgsString(argsStr, toolCallId, toolName, errors);
    if (result.ok) {
      validateAgainstSchema(
        result.parsed,
        toolSchemaByName.get(toolName),
        toolCallId,
        toolName,
        errors
      );
    }
  };

  const context: ToolCallValidationContext = { validateStringCall, validateParsedCall };

  return {
    addEvent(event) {
      if (parseError) return;
      try {
        handleEvent(event, context);
      } catch {
        parseError = true;
      }
    },
    markParseError() {
      parseError = true;
    },
    finalize() {
      if (finalized !== undefined) return finalized;
      try {
        if (parseError) {
          finalized = null;
          return finalized;
        }
        flush?.(context);
        finalized = toErrorResult(errors);
      } catch {
        finalized = null;
      }
      return finalized;
    },
  };
}

function mapToolsByName<T>(
  tools: readonly T[] | null | undefined,
  getName: (tool: T) => { name: string; parameters: unknown } | null
): ToolSchemaMaps {
  const knownToolNames = new Set<string>();
  const toolSchemaByName = new Map<string, unknown>();
  for (const tool of tools ?? []) {
    const mapped = getName(tool);
    if (!mapped) continue;
    knownToolNames.add(mapped.name);
    if (mapped.parameters !== undefined) {
      toolSchemaByName.set(mapped.name, mapped.parameters);
    }
  }
  return { knownToolNames, toolSchemaByName };
}

function createChatCompletionsAccumulator(
  tools: OpenAI.Chat.ChatCompletionTool[] | null | undefined
): ToolCallArgumentErrorAccumulator {
  let byIndex: Map<number, ToolAccumulator> | null = null;

  return createStreamingAccumulator({
    mapTools: () =>
      mapToolsByName(tools, tool =>
        tool.type === 'function'
          ? { name: tool.function.name, parameters: tool.function.parameters }
          : null
      ),
    handleEvent(event) {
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
    },
    flush({ validateStringCall }) {
      if (!byIndex || byIndex.size === 0) return;
      for (const [, acc] of byIndex) {
        if (!acc.name) continue;
        validateStringCall(acc.id, acc.name, acc.arguments);
      }
    },
  });
}

function createResponsesAccumulator(
  tools: OpenAI.Responses.ResponseCreateParams['tools']
): ToolCallArgumentErrorAccumulator {
  return createStreamingAccumulator({
    mapTools: () =>
      mapToolsByName(tools, tool =>
        tool.type === 'function' ? { name: tool.name, parameters: tool.parameters } : null
      ),
    handleEvent(event, { validateStringCall }) {
      const streamEvent = event as OpenAI.Responses.ResponseStreamEvent;
      if (
        streamEvent.type !== 'response.output_item.done' ||
        streamEvent.item?.type !== 'function_call'
      ) {
        return;
      }
      validateStringCall(
        streamEvent.item.call_id,
        streamEvent.item.name,
        streamEvent.item.arguments
      );
    },
  });
}

function createMessagesAccumulator(
  tools: Anthropic.MessageCreateParams['tools']
): ToolCallArgumentErrorAccumulator {
  let byIndex: Map<number, ToolAccumulator> | null = null;

  return createStreamingAccumulator({
    mapTools: () =>
      mapToolsByName(tools, tool => {
        // Toolsets (browser, computer) have no name of their own
        if (!('name' in tool)) return null;
        // Anthropic.Tool has input_schema; server tools (BashTool, TextEditorTool, etc.) do not
        const parameters = 'input_schema' in tool ? tool.input_schema : undefined;
        return { name: tool.name, parameters };
      }),
    handleEvent(event) {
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
    },
    flush({ validateStringCall }) {
      if (!byIndex || byIndex.size === 0) return;
      for (const [, acc] of byIndex) {
        validateStringCall(acc.id, acc.name, acc.arguments);
      }
    },
  });
}

function createGenerateContentAccumulator(
  tools: GeminiTool[] | undefined
): ToolCallArgumentErrorAccumulator {
  return createStreamingAccumulator({
    mapTools: () =>
      mapToolsByName(
        (tools ?? []).flatMap(tool => tool.functionDeclarations ?? []),
        declaration =>
          declaration.name
            ? { name: declaration.name, parameters: declaration.parametersJsonSchema }
            : null
      ),
    handleEvent(event, { validateParsedCall }) {
      const chunk = event as {
        candidates?: { content?: { parts?: GeminiPart[] } }[];
      };
      for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
        const call = part.functionCall;
        if (!call?.name) continue;
        validateParsedCall(call.id ?? '', call.name, call.args ?? {});
      }
    },
  });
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
