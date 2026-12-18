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
// Reasoning blocks stream incrementally like content: text accumulates while structural fields (type/signature/data/index) carry their final value. Providers may require these signed/encrypted blocks replayed verbatim on the assistant tool-call message or they reject the continuation.
const appendableReasoningKeys = new Set(['data', 'summary', 'text']);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Structural validation of streamed JSON avoids per-token Zod parsing.
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNumberValue = (value: unknown): value is number =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Structural validation of streamed JSON avoids per-token Zod parsing.
  typeof value === 'number' && !Number.isNaN(value);
const isStringValue = (value: unknown): value is string =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Structural validation of streamed JSON avoids per-token Zod parsing.
  typeof value === 'string';
const isOptionalString = (value: unknown): value is string | undefined =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Structural validation of streamed JSON avoids per-token Zod parsing.
  value === undefined || typeof value === 'string';
const isNullableOptionalString = (value: unknown): value is string | null | undefined =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Structural validation of streamed JSON avoids per-token Zod parsing.
  value === undefined || value === null || typeof value === 'string';
const mergeReasoningDetail = (
  detailsByIndex: Map<number, Record<string, unknown>>,
  block: unknown,
  fallbackIndex: number
): void => {
  if (!isRecord(block)) {
    return;
  }

  const record = block;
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
const sseRecordSeparatorGlobal = /\r\n\r\n|\r\r|\n\n/g;
const parseServerSentEventBlock = (block: string): string | undefined => {
  if (!block.includes('\n') && !block.includes('\r')) {
    const line = block.trim();

    return line.startsWith('data:') ? line.slice('data:'.length).trim() : undefined;
  }

  let data: string | undefined = undefined;
  let lineStart = 0;
  const blockLength = block.length;
  for (let position = 0; position <= blockLength; position += 1) {
    const codePoint = position === blockLength ? undefined : block.codePointAt(position);
    const isLineEnd = position === blockLength || codePoint === 10 || codePoint === 13;

    if (isLineEnd) {
      const line = block.slice(lineStart, position).trim();

      if (line.startsWith('data:')) {
        const value = line.slice('data:'.length).trim();
        data = data === undefined ? value : `${data}\n${value}`;
      }

      if (position === blockLength) {
        break;
      }

      if (codePoint === 13 && block.codePointAt(position + 1) === 10) {
        position += 1;
      }
      lineStart = position + 1;
    }
  }

  return data;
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
  const invalid = (): never => {
    throw new TypeError('Gateway stream tool call delta did not include an index.');
  };

  if (!isRecord(value)) {
    invalid();
    return;
  }
  const { index } = value;
  if (!isNumberValue(index)) {
    invalid();
    return;
  }
  const { id } = value;
  if (!isOptionalString(id)) {
    invalid();
    return;
  }
  const functionValue = value['function'];
  let functionArguments: string | undefined = undefined;
  let functionName: string | undefined = undefined;
  if (functionValue !== undefined) {
    if (!isRecord(functionValue)) {
      invalid();
      return;
    }
    const argumentsValue = functionValue['arguments'];
    const nameValue = functionValue['name'];
    if (!isOptionalString(argumentsValue) || !isOptionalString(nameValue)) {
      invalid();
      return;
    }
    functionArguments = argumentsValue;
    functionName = nameValue;
  }

  const current = toolCallsByIndex.get(index) ?? {
    arguments: '',
    id: undefined,
    name: undefined,
  };
  const next: StreamingToolCallBuffer = {
    arguments: current.arguments,
    id: id ?? current.id,
    name: current.name,
  };

  if (functionName !== undefined) {
    next.name = current.name === undefined ? functionName : current.name + functionName;
  }

  if (functionArguments !== undefined) {
    next.arguments += functionArguments;
  }

  toolCallsByIndex.set(index, next);
};
interface StreamChoiceDelta {
  readonly content: string | null | undefined;
  readonly reasoning: string | null | undefined;
  readonly reasoningDetails: unknown[] | null | undefined;
  readonly toolCalls: unknown[] | undefined;
}
interface StreamChoice {
  readonly delta: StreamChoiceDelta | undefined;
  readonly finishReason: string | null | undefined;
}
const parseStreamChoice = (value: unknown): StreamChoice | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const finishReason = value['finish_reason'];
  if (!isNullableOptionalString(finishReason)) {
    return undefined;
  }
  const deltaValue = value['delta'];
  if (deltaValue === undefined) {
    return { delta: undefined, finishReason };
  }
  if (!isRecord(deltaValue)) {
    return undefined;
  }
  const { content, reasoning } = deltaValue;
  if (!isNullableOptionalString(content) || !isNullableOptionalString(reasoning)) {
    return undefined;
  }
  const reasoningDetailsValue = deltaValue['reasoning_details'];
  let reasoningDetails: unknown[] | null | undefined = undefined;
  if (Array.isArray(reasoningDetailsValue)) {
    reasoningDetails = reasoningDetailsValue;
  } else if (reasoningDetailsValue === null) {
    reasoningDetails = null;
  } else if (reasoningDetailsValue === undefined) {
    reasoningDetails = undefined;
  } else {
    return undefined;
  }
  const toolCallsValue = deltaValue['tool_calls'];
  let toolCalls: unknown[] | undefined = undefined;
  if (Array.isArray(toolCallsValue)) {
    toolCalls = toolCallsValue;
  } else if (toolCallsValue !== undefined) {
    return undefined;
  }
  return {
    delta: { content, reasoning, reasoningDetails, toolCalls },
    finishReason,
  };
};
const parseStreamUsage = (value: unknown): StreamingAccumulator['usage'] | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const promptTokens = value['prompt_tokens'];
  if (!isNumberValue(promptTokens)) {
    return undefined;
  }
  const { cost } = value;
  if (cost !== undefined && cost !== null && !isNumberValue(cost)) {
    return undefined;
  }
  const costUsd = isNumberValue(cost) ? cost : undefined;
  return {
    promptTokens,
    ...(costUsd === undefined ? {} : { costUsd }),
  };
};
const applyStreamingData = (
  accumulator: StreamingAccumulator,
  data: string,
  handlers: StreamingDeltaHandlers
): boolean => {
  if (data === '[DONE]') {
    return true;
  }

  const parsedValue = parseJson(data);

  if (!isRecord(parsedValue)) {
    return false;
  }
  const choicesValue = parsedValue['choices'];
  if (!Array.isArray(choicesValue)) {
    return false;
  }
  const parsedChoices: StreamChoice[] = [];
  for (const choiceValue of choicesValue) {
    const parsedChoice = parseStreamChoice(choiceValue);
    if (parsedChoice === undefined) {
      return false;
    }
    parsedChoices.push(parsedChoice);
  }
  const usageValue = parsedValue['usage'];
  let usage: StreamingAccumulator['usage'] | undefined = undefined;
  if (usageValue !== undefined && usageValue !== null) {
    usage = parseStreamUsage(usageValue);
    if (usage === undefined) {
      return false;
    }
  }
  if (usage !== undefined) {
    accumulator.usage = usage;
  }

  const [choice] = parsedChoices;

  if (choice === undefined) {
    return false;
  }

  if (
    choice.finishReason !== null &&
    choice.finishReason !== undefined &&
    choice.finishReason !== ''
  ) {
    accumulator.finishReason = choice.finishReason;
  }

  const { delta } = choice;
  if (delta === undefined) {
    return false;
  }
  const { content, reasoning, reasoningDetails, toolCalls } = delta;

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

  for (const data of parseServerSentEvents(text)) {
    if (applyStreamingData(accumulator, data, handlers)) {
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
    reasoning: '',
    reasoningDetailsByIndex: new Map(),
    toolCallsByIndex: new Map(),
    usage: undefined,
  };
  const decoder = new TextDecoder();
  let pendingText = '';
  const applyBlock = (block: string): boolean => {
    const data = parseServerSentEventBlock(block);

    return data !== undefined && data.length > 0
      ? applyStreamingData(accumulator, data, handlers)
      : false;
  };

  let scanOffset = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- stream chunks arrive one at a time.
    const { done, value } = await readNext();
    const prevLen = pendingText.length;
    pendingText += decoder.decode(value, { stream: !done });

    // A record separator can straddle the chunk boundary by up to three bytes (CRLFCRLF), so rescan from three bytes before the prior tail.
    scanOffset = Math.max(0, prevLen - 3);
    let streamDone = false;
    let recordStart = 0;
    sseRecordSeparatorGlobal.lastIndex = scanOffset;
    let match = sseRecordSeparatorGlobal.exec(pendingText);
    while (match !== null) {
      const block = pendingText.slice(recordStart, match.index);
      if (applyBlock(block)) {
        streamDone = true;
        break;
      }
      recordStart = match.index + match[0].length;
      match = sseRecordSeparatorGlobal.exec(pendingText);
    }

    if (streamDone) {
      break;
    }
    if (done) {
      const leftover = pendingText.slice(recordStart);
      if (leftover !== '') {
        applyBlock(leftover);
      }
      break;
    }
    pendingText = pendingText.slice(recordStart);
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
