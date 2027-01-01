/* eslint-disable max-lines, max-classes-per-file */
import { isReasoningEffort } from '@kilocode/app-shared/model-variants';
import type { ReasoningEffort } from '@kilocode/app-shared/model-variants';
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
// Map exposed catalog aliases to the gateway reasoning effort. `thinking` is the catalog toggle equivalent to `high`, `instant` is the legacy disabled alias, and `max` runs at xhigh effort with maximum verbosity (handled in toReasoningRequest). Every other key must be a shared ReasoningEffort.
const variantGatewayEffortAliases = new Map<string, ReasoningEffort>([
  ['instant', 'none'],
  ['max', 'xhigh'],
  ['thinking', 'high'],
]);
const toGatewayEffort = (variant: string): ReasoningEffort | undefined =>
  variantGatewayEffortAliases.get(variant) ?? (isReasoningEffort(variant) ? variant : undefined);
// JSON-only payloads: these structural predicates mirror the Zod schemas the hot streaming path used to run per token without allocating parser state.
// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Streaming JSON payloads have no schema parser at this hot path; the predicate narrows the dynamic value.
const isJsonRecord = (value: unknown): value is Record<string, unknown> =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Streaming JSON payloads have no schema parser at this hot path; the predicate narrows the dynamic value.
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isFiniteNumber = (value: unknown): value is number =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Streaming JSON payloads have no schema parser at this hot path; the predicate narrows the dynamic value.
  typeof value === 'number' && Number.isFinite(value);
// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Streaming JSON payloads have no schema parser at this hot path; the predicate narrows the dynamic value.
const isStringValue = (value: unknown): value is string => typeof value === 'string';
// Reasoning blocks stream incrementally like content: text accumulates while structural fields (type/signature/data/index) carry their final value. Providers may require these signed/encrypted blocks replayed verbatim on the assistant tool-call message or they reject the continuation.
const appendableReasoningKeys = new Set(['data', 'summary', 'text']);
const mergeReasoningDetail = (
  detailsByIndex: Map<number, Record<string, unknown>>,
  block: unknown,
  fallbackIndex: number
): void => {
  if (!isJsonRecord(block)) {
    return;
  }

  const indexValue = block['index'];
  const index = isFiniteNumber(indexValue) ? indexValue : fallbackIndex;
  const current = detailsByIndex.get(index) ?? {};

  for (const [key, value] of Object.entries(block)) {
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
): { reasoning: { effort: ReasoningEffort; enabled: boolean }; verbosity?: 'max' } | undefined => {
  const gatewayEffort = variant === undefined ? undefined : toGatewayEffort(variant);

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

  if (!isJsonRecord(parsedArguments)) {
    throw new TypeError('Gateway tool call arguments were not an object.');
  }

  return {
    arguments: parsedArguments,
    id: getString(value.id, 'Gateway eval tool call did not include an id.'),
    name,
  };
};
// SSE allows CRLF, LF, or CR; a blank line ends a record. Match a real upstream regardless of framing.
interface RecordSeparator {
  readonly index: number;
  readonly length: number;
}
const findRecordSeparator = (text: string, from: number): RecordSeparator | undefined => {
  const lastIndex = text.length - 1;

  for (let index = from; index < lastIndex; index += 1) {
    const code = text.codePointAt(index);

    if (code === 10) {
      if (text.codePointAt(index + 1) === 10) {
        return { index, length: 2 };
      }
    } else if (code === 13) {
      const next = text.codePointAt(index + 1);

      if (next === 13) {
        return { index, length: 2 };
      }
      if (next === 10 && text.codePointAt(index + 2) === 13 && text.codePointAt(index + 3) === 10) {
        return { index, length: 4 };
      }
    }
  }

  return undefined;
};
const parseServerSentEventBlock = (block: string): string | undefined => {
  let data: string | undefined = undefined;
  const { length } = block;
  let lineStart = 0;
  let index = 0;
  const addLine = (lineEnd: number): void => {
    const line = block.slice(lineStart, lineEnd).trim();

    if (line.startsWith('data:')) {
      const value = line.slice('data:'.length).trim();
      data = data === undefined ? value : `${data}\n${value}`;
    }
  };

  while (index < length) {
    const code = block.codePointAt(index);

    if (code === 10) {
      addLine(index);
      index += 1;
      lineStart = index;
    } else if (code === 13) {
      addLine(index);
      index += block.codePointAt(index + 1) === 10 ? 2 : 1;
      lineStart = index;
    } else {
      index += 1;
    }
  }

  if (lineStart < length) {
    addLine(length);
  }

  return data;
};
const scanServerSentEvents = (text: string, onData: (data: string) => boolean): boolean => {
  let recordStart = 0;

  for (;;) {
    const separator = findRecordSeparator(text, recordStart);

    if (separator === undefined) {
      break;
    }

    const data = parseServerSentEventBlock(text.slice(recordStart, separator.index));
    if (data !== undefined && data.length > 0 && onData(data)) {
      return true;
    }
    recordStart = separator.index + separator.length;
  }

  if (recordStart < text.length) {
    const data = parseServerSentEventBlock(text.slice(recordStart));
    if (data !== undefined && data.length > 0 && onData(data)) {
      return true;
    }
  }

  return false;
};
const mergeStreamingToolCall = (
  toolCallsByIndex: Map<number, StreamingToolCallBuffer>,
  value: unknown
): void => {
  if (!isJsonRecord(value)) {
    throw new TypeError('Gateway stream tool call delta did not include an index.');
  }

  const indexValue = value['index'];
  if (!isFiniteNumber(indexValue)) {
    throw new TypeError('Gateway stream tool call delta did not include an index.');
  }

  const idValue = value['id'];
  if (idValue !== undefined && !isStringValue(idValue)) {
    throw new TypeError('Gateway stream tool call delta did not include an index.');
  }

  const functionValue = value['function'];
  const functionRecord = isJsonRecord(functionValue) ? functionValue : undefined;
  if (functionValue !== undefined && functionRecord === undefined) {
    throw new TypeError('Gateway stream tool call delta did not include an index.');
  }

  const nameValue = functionRecord?.['name'];
  if (nameValue !== undefined && !isStringValue(nameValue)) {
    throw new TypeError('Gateway stream tool call delta did not include an index.');
  }

  const argumentsValue = functionRecord?.['arguments'];
  if (argumentsValue !== undefined && !isStringValue(argumentsValue)) {
    throw new TypeError('Gateway stream tool call delta did not include an index.');
  }

  const current = toolCallsByIndex.get(indexValue) ?? {
    arguments: '',
    id: undefined,
    name: undefined,
  };
  const next: StreamingToolCallBuffer = {
    arguments: current.arguments,
    id: isStringValue(idValue) ? idValue : current.id,
    name: current.name,
  };

  if (isStringValue(nameValue)) {
    next.name = current.name === undefined ? nameValue : current.name + nameValue;
  }

  if (isStringValue(argumentsValue)) {
    next.arguments += argumentsValue;
  }

  toolCallsByIndex.set(indexValue, next);
};
const applyStreamingData = (
  accumulator: StreamingAccumulator,
  data: string,
  handlers: StreamingDeltaHandlers
): boolean => {
  if (data === '[DONE]') {
    return true;
  }

  const parsed = parseJson(data);

  if (!isJsonRecord(parsed)) {
    return false;
  }

  const { choices } = parsed;
  if (!Array.isArray(choices)) {
    return false;
  }

  const usageValue = parsed['usage'];
  let usage: { readonly costUsd?: number; readonly promptTokens: number } | undefined = undefined;
  if (usageValue !== undefined && usageValue !== null) {
    if (!isJsonRecord(usageValue)) {
      return false;
    }
    const { cost, prompt_tokens: promptTokens } = usageValue;
    if (!isFiniteNumber(promptTokens)) {
      return false;
    }
    if (cost !== undefined && cost !== null && !isFiniteNumber(cost)) {
      return false;
    }
    usage = {
      promptTokens,
      ...(isFiniteNumber(cost) ? { costUsd: cost } : {}),
    };
  }

  for (const choiceValue of choices) {
    if (!isJsonRecord(choiceValue)) {
      return false;
    }
    const finishReasonValue = choiceValue['finish_reason'];
    if (
      finishReasonValue !== undefined &&
      finishReasonValue !== null &&
      !isStringValue(finishReasonValue)
    ) {
      return false;
    }
    const deltaValue = choiceValue['delta'];
    if (deltaValue !== undefined) {
      if (!isJsonRecord(deltaValue)) {
        return false;
      }
      const contentValue = deltaValue['content'];
      if (contentValue !== undefined && contentValue !== null && !isStringValue(contentValue)) {
        return false;
      }
      const reasoningValue = deltaValue['reasoning'];
      if (
        reasoningValue !== undefined &&
        reasoningValue !== null &&
        !isStringValue(reasoningValue)
      ) {
        return false;
      }
      const reasoningDetailsValue = deltaValue['reasoning_details'];
      if (
        reasoningDetailsValue !== undefined &&
        reasoningDetailsValue !== null &&
        !Array.isArray(reasoningDetailsValue)
      ) {
        return false;
      }
      const toolCallsValue = deltaValue['tool_calls'];
      if (toolCallsValue !== undefined && !Array.isArray(toolCallsValue)) {
        return false;
      }
    }
  }

  if (usage !== undefined) {
    accumulator.usage = usage;
  }

  const [choice] = choices as unknown[];

  if (choice === undefined || !isJsonRecord(choice)) {
    return false;
  }

  const { finish_reason: finishReason } = choice;
  if (isStringValue(finishReason) && finishReason !== '') {
    accumulator.finishReason = finishReason;
  }

  const { delta } = choice;
  if (delta === undefined || !isJsonRecord(delta)) {
    return false;
  }
  const { content, reasoning, reasoning_details: reasoningDetails, tool_calls: toolCalls } = delta;

  if (isStringValue(content) && content.length > 0) {
    accumulator.content += content;
    handlers.onContentDelta(content);
  }

  if (isStringValue(reasoning) && reasoning.length > 0) {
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

  return false;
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
    reasoning: '',
    reasoningDetailsByIndex: new Map(),
    toolCallsByIndex: new Map(),
    usage: undefined,
  };
  const handlers = { onContentDelta, onReasoningDelta };

  scanServerSentEvents(text, data => applyStreamingData(accumulator, data, handlers));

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
    reasoning: '',
    reasoningDetailsByIndex: new Map(),
    toolCallsByIndex: new Map(),
    usage: undefined,
  };
  const decoder = new TextDecoder();
  // Completed pieces of the in-flight record plus the last three characters, kept
  // Separately so a CRLF/LF/CR separator split across chunks is found without
  // Rescanning or repeatedly concatenating a multi-chunk record.
  let recordParts: string[] = [];
  let carry = '';
  const applyBlock = (block: string): boolean => {
    const data = parseServerSentEventBlock(block);

    return data !== undefined && data.length > 0
      ? applyStreamingData(accumulator, data, handlers)
      : false;
  };
  const consumeChunk = (chunk: string, flush: boolean): boolean => {
    let remaining = carry + chunk;
    carry = '';

    for (;;) {
      const separator = findRecordSeparator(remaining, 0);

      if (separator === undefined) {
        break;
      }

      const head = remaining.slice(0, separator.index);
      const block = recordParts.length === 0 ? head : recordParts.join('') + head;
      recordParts = [];
      remaining = remaining.slice(separator.index + separator.length);
      if (block.length > 0 && applyBlock(block)) {
        return true;
      }
    }

    if (flush) {
      if (remaining.length > 0) {
        recordParts.push(remaining);
      }
      const block = recordParts.join('');
      recordParts = [];
      return block.length > 0 && applyBlock(block);
    }

    if (remaining.length > 3) {
      recordParts.push(remaining.slice(0, -3));
      carry = remaining.slice(-3);
    } else {
      carry = remaining;
    }

    return false;
  };

  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- stream chunks arrive one at a time.
    const { done, value } = await readNext();
    const chunk = decoder.decode(value, { stream: !done });

    if (consumeChunk(chunk, done) || done) {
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
