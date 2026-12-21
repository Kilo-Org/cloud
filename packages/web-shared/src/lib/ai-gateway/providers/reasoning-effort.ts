import {
  ReasoningEffortSchema,
  type ReasoningEffort,
  type ReasoningEffortMap,
} from '@kilocode/db/schema-types';
import type {
  GatewayRequest,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { toGeminiThinkingLevel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';

type EffortPath = readonly string[];

type ReasoningEffortField = {
  /** Path from the request body to the field. */
  path: EffortPath;
  /** Reads the field as a lowercase effort string, or null when it is not one. */
  readEffort: (value: unknown) => string | null;
  /** Parses a field value into a canonical effort for `reasoning_effort_map`. */
  parseEffort: (value: unknown) => ReasoningEffort | null;
  /** Writes a mapped effort back to the request body. */
  writeMapped: (body: Record<string, unknown>, effort: ReasoningEffort) => void;
};

type ReasoningEffortKindDescriptor = {
  /** Fields this API kind carries, in canonical precedence order. */
  fields: readonly ReasoningEffortField[];
  /** Body paths copied before `withReasoningEffortMap` applies the map. */
  clonePaths: readonly EffortPath[];
};

function valueAtPath(body: Record<string, unknown>, path: EffortPath): unknown {
  let value: unknown = body;
  for (const key of path) {
    if (!isRecord(value)) return undefined;
    value = value[key];
  }
  return value;
}

function setValueAtPath(body: Record<string, unknown>, path: EffortPath, value: unknown) {
  let container = body;
  for (const key of path.slice(0, -1)) {
    const next = container[key];
    if (!isRecord(next)) return;
    container = next;
  }
  const last = path.at(-1);
  if (last !== undefined) container[last] = value;
}

function readStandardEffort(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseReasoningEffort(value: unknown): ReasoningEffort | null {
  const parsed = ReasoningEffortSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function standardField(path: EffortPath): ReasoningEffortField {
  return {
    path,
    readEffort: readStandardEffort,
    parseEffort: parseReasoningEffort,
    writeMapped: (body, effort) => setValueAtPath(body, path, effort),
  };
}

const GEMINI_THINKING_CONFIG_PATH = ['generationConfig', 'thinkingConfig'] as const;

const GEMINI_THINKING_LEVEL_FIELD: ReasoningEffortField = {
  path: [...GEMINI_THINKING_CONFIG_PATH, 'thinkingLevel'],
  readEffort: value => (typeof value === 'string' ? value.toLowerCase() : null),
  parseEffort: value => {
    if (typeof value !== 'string') return null;
    return parseReasoningEffort(value.toLowerCase());
  },
  writeMapped: (body, effort) => {
    const thinkingConfig = valueAtPath(body, GEMINI_THINKING_CONFIG_PATH);
    if (!isRecord(thinkingConfig)) return;
    if (effort === 'none') {
      delete thinkingConfig.thinkingLevel;
      thinkingConfig.thinkingBudget = 0;
    } else {
      thinkingConfig.thinkingLevel = toGeminiThinkingLevel(effort);
    }
  },
};

const MESSAGES_EFFORT_FIELD = standardField(['output_config', 'effort']);
const CHAT_REASONING_EFFORT_FIELD = standardField(['reasoning_effort']);
const REASONING_OBJECT_EFFORT_FIELD = standardField(['reasoning', 'effort']);

/**
 * The field locations, alias precedence, and map behaviour for every API kind. Chat Completions
 * follows its standard `reasoning_effort` before OpenRouter's `reasoning.effort` alias everywhere.
 */
const REASONING_EFFORT_DESCRIPTORS: Record<GatewayRequest['kind'], ReasoningEffortKindDescriptor> =
  {
    chat_completions: {
      fields: [CHAT_REASONING_EFFORT_FIELD, REASONING_OBJECT_EFFORT_FIELD],
      clonePaths: [['reasoning']],
    },
    responses: {
      fields: [REASONING_OBJECT_EFFORT_FIELD],
      clonePaths: [['reasoning']],
    },
    messages: {
      fields: [MESSAGES_EFFORT_FIELD],
      clonePaths: [['output_config']],
    },
    generate_content: {
      fields: [GEMINI_THINKING_LEVEL_FIELD],
      clonePaths: [['generationConfig', 'thinkingConfig']],
    },
  };

/**
 * The API-kind fields in the precedence order readers without a kind use: Messages
 * `output_config.effort`, Chat Completions in descriptor order, Responses, then Gemini.
 */
const REASONING_EFFORT_READ_ORDER: readonly ReasoningEffortField[] = [
  ...new Set([
    ...REASONING_EFFORT_DESCRIPTORS.messages.fields,
    ...REASONING_EFFORT_DESCRIPTORS.chat_completions.fields,
    ...REASONING_EFFORT_DESCRIPTORS.responses.fields,
    ...REASONING_EFFORT_DESCRIPTORS.generate_content.fields,
  ]),
];

function readEffort(
  body: Record<string, unknown>,
  fields: readonly ReasoningEffortField[]
): string | null {
  for (const field of fields) {
    const value = valueAtPath(body, field.path);
    if (value == null) continue;
    return field.readEffort(value);
  }
  return null;
}

function describeReasoningEffort(
  kind: GatewayRequest['kind']
): ReasoningEffortKindDescriptor | undefined {
  return (
    REASONING_EFFORT_DESCRIPTORS as Partial<
      Record<GatewayRequest['kind'], ReasoningEffortKindDescriptor>
    >
  )[kind];
}

/** The reasoning effort a request carries for its API kind, or null when it carries none. */
export function getReasoningEffort(request: GatewayRequest): string | null {
  const descriptor = describeReasoningEffort(request.kind);
  if (!descriptor) return null;
  return readEffort(request.body as unknown as Record<string, unknown>, descriptor.fields);
}

type ChatReasoningEffort = NonNullable<OpenRouterChatCompletionRequest['reasoning_effort']>;

/** Reads the Chat Completions effort in canonical alias order without building a request. */
export function getChatReasoningEffort(
  body: OpenRouterChatCompletionRequest
): ChatReasoningEffort | null {
  return readEffort(
    body as unknown as Record<string, unknown>,
    REASONING_EFFORT_DESCRIPTORS.chat_completions.fields
  ) as ChatReasoningEffort | null;
}

/** Reads the effort from a body whose API kind is not known, in canonical alias order. */
export function getReasoningEffortFromBody(body: unknown): string | null {
  if (!isRecord(body)) return null;
  return readEffort(body, REASONING_EFFORT_READ_ORDER);
}

function applyReasoningEffortField(
  body: Record<string, unknown>,
  field: ReasoningEffortField,
  map: ReasoningEffortMap
) {
  const effort = field.parseEffort(valueAtPath(body, field.path));
  if (effort === null) return;
  const mapped = map[effort];
  if (mapped === undefined) return;
  field.writeMapped(body, mapped);
}

/** Rewrites the reasoning efforts the request carries for its API kind; see `ReasoningEffortMapSchema`. */
export function applyReasoningEffortMap(
  request: GatewayRequest,
  map: ReasoningEffortMap | undefined
) {
  if (!map) return;
  const descriptor = describeReasoningEffort(request.kind);
  if (!descriptor) return;
  const body = request.body as unknown as Record<string, unknown>;
  for (const field of descriptor.fields) {
    applyReasoningEffortField(body, field, map);
  }
}

function cloneValueAtPath(body: Record<string, unknown>, path: EffortPath) {
  let container = body;
  for (const key of path) {
    const value = container[key];
    if (!isRecord(value)) return;
    const copy = { ...value };
    container[key] = copy;
    container = copy;
  }
}

/**
 * The request as the upstream receives it after `applyReasoningEffortMap`, leaving the request
 * itself untouched. Only the objects the map can rewrite are copied.
 */
export function withReasoningEffortMap(
  request: GatewayRequest,
  map: ReasoningEffortMap | undefined
): GatewayRequest {
  if (!map) return request;
  const descriptor = describeReasoningEffort(request.kind);
  if (!descriptor) return request;
  const body: Record<string, unknown> = { ...request.body };
  for (const path of descriptor.clonePaths) {
    cloneValueAtPath(body, path);
  }
  const copy = { kind: request.kind, body } as GatewayRequest;
  applyReasoningEffortMap(copy, map);
  return copy;
}
