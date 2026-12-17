/* eslint-disable max-lines, max-classes-per-file */
import type {
  KiloGatewayChatCompletion,
  KiloGatewayChatMessage,
  KiloGatewayToolCallRequest,
  KiloGatewayToolDefinition,
  KiloGatewayToolName,
} from './kilo-gateway-chat-client';
import type { KiloBrowserToolName } from './browser-tool-contract';
import { KILO_BROWSER_TOOL_NAMES } from './browser-tool-contract';
import type { FetchLike } from './kilo-api-url';
import { z } from 'zod';

interface FetchKiloGatewayChatCompletionStreamOptions {
  readonly apiBaseUrl: string;
  readonly fetch: FetchLike;
  readonly messages: KiloGatewayChatMessage[];
  readonly model: string;
  readonly onContentDelta: (delta: string) => void;
  readonly onReasoningDelta?: ((delta: string) => void) | undefined;
  readonly organizationId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Abort and throw KiloGatewayStreamStalledError when the whole completion exceeds this. */
  readonly completionTimeoutMs?: number | undefined;
  /** Abort and throw KiloGatewayStreamStalledError when no bytes arrive for this long. */
  readonly stallTimeoutMs?: number | undefined;
  readonly thinkingEffort?: string | undefined;
  readonly token: string;
  readonly tools: KiloGatewayToolDefinition[];
}

/** A streaming request that stopped delivering bytes or ran far too long. Callers may retry. */
export class KiloGatewayStreamStalledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KiloGatewayStreamStalledError';
  }
}

/** A non-OK gateway HTTP response. Callers may retry 429/5xx. */
export class KiloGatewayHttpError extends Error {
  readonly status: number;
  /** The parsed response body, when the gateway sent one: it carries the reason the user needs. */
  readonly body: unknown;
  constructor(status: number, body?: unknown) {
    super(`Failed to fetch gateway chat completion stream: ${String(status)}`);
    this.name = 'KiloGatewayHttpError';
    this.status = status;
    this.body = body;
  }
}

const DEFAULT_STALL_TIMEOUT_MS = 45_000;
const DEFAULT_COMPLETION_TIMEOUT_MS = 90_000;

// A failed response still carries the reason (a rejected key, exhausted credits). The body is read through its stream so the cap stops the work at the ceiling instead of after a gateway-sized page has been buffered; a body past it yields no detail.
const MAX_ERROR_BODY_BYTES = 64 * 1024;

// oxlint-disable-next-line anti-slop/no-unknown-returns -- a failed response body is JSON of unknown shape; the caller walks it with its own schema.
const readErrorBody = async (response: Response): Promise<unknown> => {
  if (response.body === null) {
    return undefined;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let received = 0;
  let isUnusable = false;

  try {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- stream chunks arrive one at a time; the cap has to stop the read after a single chunk.
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      received += value.byteLength;

      if (received > MAX_ERROR_BODY_BYTES) {
        isUnusable = true;
        break;
      }

      text += decoder.decode(value, { stream: true });
    }
  } catch {
    isUnusable = true;
  }

  if (isUnusable) {
    try {
      await reader.cancel();
    } catch {
      // The stream already ended; either way the body is not a usable JSON payload.
    }
    return undefined;
  }

  text += decoder.decode();

  if (text.trim() === '') {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  }
};

interface StreamingToolCallBuffer {
  arguments: string;
  id: string | undefined;
  name: string | undefined;
}

interface StreamingAccumulator {
  content: string;
  finishReason: string | undefined;
  isDone: boolean;
  pendingText: string;
  reasoning: string;
  reasoningDetailsByIndex: Map<number, Record<string, unknown>>;
  toolCallsByIndex: Map<number, StreamingToolCallBuffer>;
  usage: KiloGatewayChatCompletion['usage'];
}

interface StreamingDeltaHandlers {
  readonly onContentDelta: (delta: string) => void;
  readonly onReasoningDelta: (delta: string) => void;
}

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '');
const organizationHeaderName = 'x-kilocode-organizationid';
// Map exposed catalog variants to the gateway reasoning effort. `xhigh` and `max` both run at xhigh effort; `max` additionally requests maximum verbosity (handled in toReasoningRequest).
const variantToGatewayEffort = new Map<string, string>([
  ['high', 'high'],
  ['instant', 'none'],
  ['low', 'low'],
  ['max', 'xhigh'],
  ['medium', 'medium'],
  ['minimal', 'minimal'],
  ['none', 'none'],
  ['xhigh', 'xhigh'],
]);
const toolArgumentsSchema = z.record(z.string(), z.unknown());
const streamingToolCallDeltaSchema = z.object({
  function: z
    .object({
      arguments: z.string().optional(),
      name: z.string().optional(),
    })
    .optional(),
  id: z.string().optional(),
  index: z.number(),
});
// Prompt_tokens drives the context-usage ratio; cost is optional session spend (USD).
const usageSchema = z.object({
  cost: z.number().nullish(),
  prompt_tokens: z.number(),
});
const streamDataSchema = z.object({
  choices: z.array(
    z.object({
      // Providers may send a finish-only chunk with no delta at all.
      delta: z
        .object({
          content: z.string().nullable().optional(),
          reasoning: z.string().nullable().optional(),
          reasoning_details: z.array(z.unknown()).nullable().optional(),
          tool_calls: z.array(z.unknown()).optional(),
        })
        .optional(),
      finish_reason: z.string().nullable().optional(),
    })
  ),
  usage: usageSchema.nullable().optional(),
});
// Reasoning blocks stream incrementally like content: text accumulates while structural fields (type/signature/data/index) carry their final value. Providers may require these signed/encrypted blocks replayed verbatim on the assistant tool-call message or they reject the continuation.
const appendableReasoningKeys = new Set(['data', 'summary', 'text']);
const numberValueSchema = z.number();
const stringValueSchema = z.string();
const isNumberValue = (value: unknown): value is number =>
  numberValueSchema.safeParse(value).success;
const isStringValue = (value: unknown): value is string =>
  stringValueSchema.safeParse(value).success;
const mergeReasoningDetail = (
  detailsByIndex: Map<number, Record<string, unknown>>,
  block: unknown,
  fallbackIndex: number
): void => {
  const parsed = toolArgumentsSchema.safeParse(block);

  if (!parsed.success) {
    return;
  }

  const record = parsed.data;
  const index = isNumberValue(record['index']) ? record['index'] : fallbackIndex;
  const current = detailsByIndex.get(index) ?? {};

  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined && value !== null) {
      const existing = current[key];

      current[key] =
        appendableReasoningKeys.has(key) && isStringValue(value) && isStringValue(existing)
          ? existing + value
          : value;
    }
  }

  detailsByIndex.set(index, current);
};
const toReasoningRequest = (
  variant: string | undefined
): { reasoning: { effort: string; enabled: boolean }; verbosity?: 'max' } | undefined => {
  const gatewayEffort = variant === undefined ? undefined : variantToGatewayEffort.get(variant);

  if (gatewayEffort === undefined) {
    return;
  }

  return {
    reasoning: { effort: gatewayEffort, enabled: gatewayEffort !== 'none' },
    ...(variant === 'max' ? { verbosity: 'max' } : {}),
  };
};
// oxlint-disable-next-line anti-slop/no-unknown-returns -- generic SSE JSON parse helper; every call site validates the result with its own zod schema immediately after.
const parseJson = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    throw new TypeError('Gateway stream JSON was invalid.');
  }
};
const getString = (value: string | undefined, message: string): string => {
  if (value === undefined || value.length === 0) {
    throw new TypeError(message);
  }

  return value;
};
/*
 * A kilo_browser_* call the current mode does not offer still has to parse: the
 * turn runner answers it with a refusal tool result (safe mode) instead of the
 * transparent retry tier re-billing the same request. Every other unoffered name
 * stays fatal, as before.
 */
const toAcceptedToolName = (
  candidate: string,
  allowedToolNames: ReadonlySet<KiloGatewayToolName>
): KiloGatewayToolName | undefined =>
  [...allowedToolNames].find(allowed => allowed === candidate) ??
  (KILO_BROWSER_TOOL_NAMES.some(name => name === candidate)
    ? // eslint-disable-next-line no-unsafe-type-assertion -- the contract list is the kilo_browser_* name set
      (candidate as KiloBrowserToolName)
    : undefined);

const parseToolCallBuffer = (
  value: StreamingToolCallBuffer,
  allowedToolNames: ReadonlySet<KiloGatewayToolName>
): KiloGatewayToolCallRequest => {
  const name =
    value.name === undefined ? undefined : toAcceptedToolName(value.name, allowedToolNames);

  if (name === undefined) {
    throw new TypeError('Gateway stream tool call did not include a supported tool name.');
  }

  const parsedArguments = (() => {
    try {
      // Bedrock-served Claude streams a zero-argument tool call as a single empty
      // `arguments: ""` delta; an empty accumulated buffer is a zero-argument call.
      return value.arguments === '' ? {} : parseJson(value.arguments);
    } catch {
      throw new TypeError('Gateway tool call arguments were not valid JSON.');
    }
  })();

  const argumentsRecord = toolArgumentsSchema.safeParse(parsedArguments);

  if (!argumentsRecord.success) {
    throw new TypeError('Gateway tool call arguments were not an object.');
  }

  return {
    arguments: argumentsRecord.data,
    id: getString(value.id, 'Gateway eval tool call did not include an id.'),
    name,
  };
};
// SSE allows CRLF, LF, or CR; a blank line ends a record. Match a real upstream regardless of framing.
const sseRecordSeparator = /\r\n\r\n|\r\r|\n\n/;
const sseLineSeparator = /\r\n|\r|\n/;
const parseServerSentEventBlock = (block: string): string | undefined => {
  const dataLines = block
    .split(sseLineSeparator)
    .map(line => line.trim())
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice('data:'.length).trim());

  return dataLines.length === 0 ? undefined : dataLines.join('\n');
};
const parseServerSentEvents = (text: string): string[] =>
  text
    .split(sseRecordSeparator)
    .map(block => parseServerSentEventBlock(block))
    .filter((data): data is string => data !== undefined && data.length > 0);
const mergeStreamingToolCall = (
  toolCallsByIndex: Map<number, StreamingToolCallBuffer>,
  value: unknown
): void => {
  const parsed = streamingToolCallDeltaSchema.safeParse(value);

  if (!parsed.success) {
    throw new TypeError('Gateway stream tool call delta did not include an index.');
  }

  const { index } = parsed.data;
  const current = toolCallsByIndex.get(index) ?? {
    arguments: '',
    id: undefined,
    name: undefined,
  };
  const functionValue = parsed.data.function;
  const next: StreamingToolCallBuffer = {
    arguments: current.arguments,
    id: parsed.data.id ?? current.id,
    name: current.name,
  };

  if (functionValue !== undefined) {
    if (functionValue.name !== undefined) {
      next.name =
        current.name === undefined ? functionValue.name : current.name + functionValue.name;
    }

    if (functionValue.arguments !== undefined) {
      next.arguments += functionValue.arguments;
    }
  }

  toolCallsByIndex.set(index, next);
};
const applyStreamingData = (
  accumulator: StreamingAccumulator,
  data: string,
  handlers: StreamingDeltaHandlers
): void => {
  if (data === '[DONE]') {
    accumulator.isDone = true;
    return;
  }

  const parsed = streamDataSchema.safeParse(parseJson(data));

  if (!parsed.success) {
    return;
  }

  if (parsed.data.usage !== undefined && parsed.data.usage !== null) {
    const { cost, prompt_tokens: promptTokens } = parsed.data.usage;
    accumulator.usage = {
      promptTokens,
      ...(cost !== null && cost !== undefined ? { costUsd: cost } : {}),
    };
  }

  const choice = parsed.data.choices.at(0);

  if (choice === undefined) {
    return;
  }

  if (
    choice.finish_reason !== null &&
    choice.finish_reason !== undefined &&
    choice.finish_reason !== ''
  ) {
    accumulator.finishReason = choice.finish_reason;
  }

  const { delta } = choice;
  if (delta === undefined) {
    return;
  }
  const { content, reasoning, reasoning_details: reasoningDetails, tool_calls: toolCalls } = delta;

  if (content !== null && content !== undefined && content.length > 0) {
    accumulator.content += content;
    handlers.onContentDelta(content);
  }

  if (reasoning !== null && reasoning !== undefined && reasoning.length > 0) {
    accumulator.reasoning += reasoning;
    handlers.onReasoningDelta(reasoning);
  }

  if (Array.isArray(reasoningDetails)) {
    reasoningDetails.forEach((block, position) => {
      mergeReasoningDetail(accumulator.reasoningDetailsByIndex, block, position);
    });
  }

  if (Array.isArray(toolCalls)) {
    for (const toolCall of toolCalls) {
      mergeStreamingToolCall(accumulator.toolCallsByIndex, toolCall);
    }
  }
};
const toCompletion = (
  accumulator: StreamingAccumulator,
  allowedToolNames: ReadonlySet<KiloGatewayToolName>
): KiloGatewayChatCompletion => {
  const reasoningDetails = [...accumulator.reasoningDetailsByIndex.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([, block]) => block);

  return {
    ...(accumulator.content === '' ? {} : { content: accumulator.content }),
    ...(accumulator.finishReason === undefined ? {} : { finishReason: accumulator.finishReason }),
    ...(accumulator.reasoning === '' ? {} : { reasoning: accumulator.reasoning }),
    ...(reasoningDetails.length === 0 ? {} : { reasoningDetails }),
    ...(accumulator.usage === undefined ? {} : { usage: accumulator.usage }),
    toolCalls: [...accumulator.toolCallsByIndex.values()].map(toolCall =>
      parseToolCallBuffer(toolCall, allowedToolNames)
    ),
  };
};

// eslint-disable-next-line max-params -- The test-only parser mirrors the live consume signature.
export const parseKiloGatewayChatCompletionStream = (
  text: string,
  allowedToolNames: ReadonlySet<KiloGatewayToolName>,
  onContentDelta: (delta: string) => void,
  onReasoningDelta: (delta: string) => void = () => {}
): KiloGatewayChatCompletion => {
  const accumulator: StreamingAccumulator = {
    content: '',
    finishReason: undefined,
    isDone: false,
    pendingText: '',
    reasoning: '',
    reasoningDetailsByIndex: new Map(),
    toolCallsByIndex: new Map(),
    usage: undefined,
  };
  const handlers = { onContentDelta, onReasoningDelta };

  for (const data of parseServerSentEvents(text)) {
    applyStreamingData(accumulator, data, handlers);

    if (accumulator.isDone) {
      break;
    }
  }

  return toCompletion(accumulator, allowedToolNames);
};
const consumeKiloGatewayChatCompletionStream = async (
  readNext: () => Promise<ReadableStreamReadResult<Uint8Array>>,
  handlers: StreamingDeltaHandlers,
  allowedToolNames: ReadonlySet<KiloGatewayToolName>
): Promise<KiloGatewayChatCompletion> => {
  const accumulator: StreamingAccumulator = {
    content: '',
    finishReason: undefined,
    isDone: false,
    pendingText: '',
    reasoning: '',
    reasoningDetailsByIndex: new Map(),
    toolCallsByIndex: new Map(),
    usage: undefined,
  };
  const decoder = new TextDecoder();
  const applyBlock = (block: string): void => {
    const data = parseServerSentEventBlock(block);

    if (data !== undefined && data.length > 0) {
      applyStreamingData(accumulator, data, handlers);
    }
  };

  for (;;) {
    if (accumulator.isDone) {
      break;
    }

    // eslint-disable-next-line no-await-in-loop -- stream chunks arrive one at a time.
    const { done, value } = await readNext();
    accumulator.pendingText += decoder.decode(value, { stream: !done });

    const blocks = accumulator.pendingText.split(sseRecordSeparator);
    accumulator.pendingText = blocks.pop() ?? '';

    for (const block of blocks) {
      applyBlock(block);

      if (accumulator.isDone) {
        break;
      }
    }

    if (accumulator.isDone) {
      break;
    }

    if (done) {
      applyBlock(accumulator.pendingText);
      accumulator.pendingText = '';
      accumulator.isDone = true;
      break;
    }
  }

  return toCompletion(accumulator, allowedToolNames);
};
export const fetchKiloGatewayChatCompletionStream = async ({
  apiBaseUrl,
  fetch,
  messages,
  model,
  onContentDelta,
  onReasoningDelta = () => {},
  organizationId,
  signal,
  completionTimeoutMs = DEFAULT_COMPLETION_TIMEOUT_MS,
  stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
  thinkingEffort,
  token,
  tools,
}: FetchKiloGatewayChatCompletionStreamOptions): Promise<KiloGatewayChatCompletion> => {
  const reasoningRequest = toReasoningRequest(thinkingEffort);
  const allowedToolNames = new Set(tools.map(tool => tool.function.name));
  const requestBody = {
    messages,
    model,
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0,
    tool_choice: tools.length === 0 ? 'none' : 'auto',
    tools,
  };

  // Watchdog: a stalled response — before the first byte or mid-stream — surfaces as a typed, retriable error instead of hanging the turn forever. Each read races against the stall timer, so the guarantee holds even when the underlying fetch ignores its abort signal.
  const stallController = new AbortController();
  interface StallState {
    cancelReader?: () => void;
    error?: Error;
    rejectActive?: ((error: Error) => void) | undefined;
    stalled: boolean;
    timer?: ReturnType<typeof setTimeout>;
    totalTimer?: ReturnType<typeof setTimeout>;
  }
  const stall: StallState = { stalled: false };
  const createAbortError = (): Error => {
    const abortError = new Error('The user aborted a request.');
    abortError.name = 'AbortError';
    return abortError;
  };
  const failStalled = (message: string): void => {
    if (stall.stalled) {
      return;
    }
    stall.stalled = true;
    stall.error = new KiloGatewayStreamStalledError(message);
    // Reject before aborting or cancelling: both may settle the pending wait as a clean end-of-stream, which must not win the race against the stall error.
    stall.rejectActive?.(stall.error);
    stallController.abort();
    stall.cancelReader?.();
  };
  const armWatchdog = (): void => {
    clearTimeout(stall.timer);
    stall.timer = setTimeout(() => {
      failStalled(`Gateway stream stalled: no data for ${String(stallTimeoutMs)} ms.`);
    }, stallTimeoutMs);
  };
  const awaitWatched = async <TValue>(operation: () => Promise<TValue>): Promise<TValue> => {
    if (signal?.aborted === true) {
      throw createAbortError();
    }
    if (stall.stalled) {
      throw stall.error ?? new KiloGatewayStreamStalledError('Gateway stream stalled.');
    }
    let rejectActive: ((error: Error) => void) | undefined = undefined;
    // eslint-disable-next-line promise/avoid-new -- A deferred rejection has no promise-returning primitive to defer to.
    const stallWaiter = new Promise<never>((_resolve, reject) => {
      rejectActive = reject;
    });
    stall.rejectActive = rejectActive;
    armWatchdog();
    try {
      return await Promise.race([operation(), stallWaiter]);
    } finally {
      if (rejectActive !== undefined && stall.rejectActive === rejectActive) {
        stall.rejectActive = undefined;
      }
    }
  };
  // The total cap catches a provider that keeps trickling bytes forever; a retry lets the router pick a faster route.
  stall.totalTimer = setTimeout(() => {
    failStalled(`Gateway completion exceeded ${String(completionTimeoutMs)} ms and was cut off.`);
  }, completionTimeoutMs);
  const onCallerAbort = (): void => {
    stall.rejectActive?.(createAbortError());
    stallController.abort();
    stall.cancelReader?.();
  };
  if (signal?.aborted === true) {
    stallController.abort();
  }
  signal?.addEventListener('abort', onCallerAbort, { once: true });

  try {
    if (signal?.aborted === true) {
      throw createAbortError();
    }
    const response = await awaitWatched(() =>
      Promise.resolve(
        fetch(`${trimTrailingSlash(apiBaseUrl)}/api/gateway/v1/chat/completions`, {
          body: JSON.stringify(
            reasoningRequest === undefined ? requestBody : { ...requestBody, ...reasoningRequest }
          ),
          headers: {
            Accept: 'text/event-stream',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            ...(organizationId === undefined || organizationId === ''
              ? {}
              : { [organizationHeaderName]: organizationId }),
          },
          method: 'POST',
          signal: stallController.signal,
        })
      )
    );
    if (!response.ok) {
      throw new KiloGatewayHttpError(response.status, await readErrorBody(response));
    }
    if (response.body === null) {
      throw new Error('Gateway chat completion stream did not include a body.');
    }
    const sourceReader = response.body.getReader();
    stall.cancelReader = () => {
      // eslint-disable-next-line promise/prefer-await-to-then -- Fire-and-forget socket cleanup must not block the stall path.
      void sourceReader.cancel().catch(() => {});
    };
    return await consumeKiloGatewayChatCompletionStream(
      () => awaitWatched(() => sourceReader.read()),
      { onContentDelta, onReasoningDelta },
      allowedToolNames
    );
  } catch (error) {
    if (signal?.aborted === true) {
      throw error instanceof KiloGatewayStreamStalledError ? createAbortError() : error;
    }
    if (stall.stalled) {
      throw stall.error ?? new KiloGatewayStreamStalledError('Gateway stream stalled.');
    }
    throw error;
  } finally {
    clearTimeout(stall.timer);
    clearTimeout(stall.totalTimer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
};
