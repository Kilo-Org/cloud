import type { ProbeEndpoint } from './family';

type JsonObject = { [key: string]: unknown };

const INVALID = Symbol('invalid');

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringOrNullish(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

function isNumberOrNullish(value: unknown): boolean {
  return (
    value === undefined || value === null || (typeof value === 'number' && Number.isFinite(value))
  );
}

function isNonNegativeNumberOrNullish(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'number' && Number.isFinite(value) && value >= 0)
  );
}

function isNonNegativeIntOptional(value: unknown): boolean {
  return (
    value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0)
  );
}

function isNonNegativeIntOrNullish(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'number' && Number.isInteger(value) && value >= 0)
  );
}

function numberOf(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

function isValidCachedDetails(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (isObject(value) && isNumberOrNullish(value.cached_tokens))
  );
}

function isValidOutputDetails(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (isObject(value) &&
      isNumberOrNullish(value.reasoning_tokens) &&
      isNumberOrNullish(value.thinking_tokens))
  );
}

function isValidReasoningDetails(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (isObject(value) && isNumberOrNullish(value.reasoning_tokens))
  );
}

function isValidError(value: unknown): boolean {
  return (
    value === undefined || value === null || (isObject(value) && isStringOrNullish(value.message))
  );
}

export type ProbeToolCall = { name: string; arguments: string };

export type ProbeReply = {
  text: string;
  costUsd: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  toolCalls: readonly ProbeToolCall[];
  finishReason: string;
  eventCount: number;
  lastEventTypes: readonly string[];
  /** A protocol-level error the gateway sent inside the stream. */
  errorMessage: string | null;
  /** Whether the stream carried the event that ends a reply. */
  terminal: boolean;
};

const EVENT_TAIL = 8;

/**
 * Scans an SSE body in a single pass, streaming each block's joined `data:` payload to the
 * callback. A cut or timed-out stream routinely ends mid-event, so an incomplete `data:`
 * block is a property of the stream, not a failure of the call: the caller notes it and the
 * reply is classified by its stream state.
 */
function scanSseData(stream: string, onPayload: (payload: string) => void): void {
  let data = '';
  let hasData = false;
  const flush = () => {
    if (!hasData) return;
    const payload = data.trim();
    data = '';
    hasData = false;
    if (payload.length > 0) onPayload(payload);
  };
  const addLine = (line: string) => {
    if (!line.startsWith('data:')) return;
    const value = line.slice('data:'.length).trimStart();
    data = hasData ? `${data}\n${value}` : value;
    hasData = true;
  };
  let start = 0;
  const length = stream.length;
  while (start < length) {
    const end = stream.indexOf('\n', start);
    if (end === -1) {
      addLine(stream.slice(start));
      break;
    }
    let line = stream.slice(start, end);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.length === 0) flush();
    else addLine(line);
    start = end + 1;
  }
  flush();
}

export type ProbeUsage = {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
};

function readUsage(value: unknown): ProbeUsage | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) return INVALID;
  if (
    !isNumberOrNullish(value.input_tokens) ||
    !isNumberOrNullish(value.output_tokens) ||
    !isNumberOrNullish(value.cache_creation_input_tokens) ||
    !isNumberOrNullish(value.cache_read_input_tokens) ||
    !isNumberOrNullish(value.prompt_tokens) ||
    !isNumberOrNullish(value.completion_tokens) ||
    !isNumberOrNullish(value.total_tokens) ||
    !isNonNegativeNumberOrNullish(value.cost) ||
    !isValidCachedDetails(value.input_tokens_details) ||
    !isValidOutputDetails(value.output_tokens_details) ||
    !isValidCachedDetails(value.prompt_tokens_details) ||
    !isValidReasoningDetails(value.completion_tokens_details)
  ) {
    return INVALID;
  }
  const inputBase = numberOf(value.input_tokens) ?? numberOf(value.prompt_tokens);
  const cacheRead = numberOf(value.cache_read_input_tokens);
  const cacheWrite = numberOf(value.cache_creation_input_tokens);
  const inputDetails = isObject(value.input_tokens_details) ? value.input_tokens_details : null;
  const promptDetails = isObject(value.prompt_tokens_details) ? value.prompt_tokens_details : null;
  const outputDetails = isObject(value.output_tokens_details) ? value.output_tokens_details : null;
  const completionDetails = isObject(value.completion_tokens_details)
    ? value.completion_tokens_details
    : null;
  return {
    // Chat and Responses report one input count that already covers the cached part; the
    // Messages API reports the uncached input beside the cache read and written prefixes,
    // and the CLI's usage counts all three as input.
    inputTokens:
      inputBase === null && cacheRead === null && cacheWrite === null
        ? null
        : (inputBase ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0),
    cachedInputTokens:
      numberOf(inputDetails?.cached_tokens) ?? numberOf(promptDetails?.cached_tokens) ?? cacheRead,
    outputTokens: numberOf(value.output_tokens) ?? numberOf(value.completion_tokens),
    reasoningTokens:
      numberOf(outputDetails?.reasoning_tokens) ??
      numberOf(outputDetails?.thinking_tokens) ??
      numberOf(completionDetails?.reasoning_tokens),
    costUsd: numberOf(value.cost),
  };
}

type MutableReply = {
  text: string;
  usage: ProbeUsage;
  calls: ProbeToolCall[];
  finishReason: string | null;
  eventCount: number;
  lastEventTypes: string[];
  errorMessage: string | null;
  terminal: boolean;
};

function emptyReply(): MutableReply {
  return {
    text: '',
    usage: {
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      costUsd: null,
    },
    calls: [],
    finishReason: null,
    eventCount: 0,
    lastEventTypes: [],
    errorMessage: null,
    terminal: false,
  };
}

function note(reply: MutableReply, type: string): void {
  reply.eventCount += 1;
  reply.lastEventTypes.push(type);
  if (reply.lastEventTypes.length > EVENT_TAIL) reply.lastEventTypes.shift();
}

function settle(r: MutableReply): ProbeReply {
  return {
    text: r.text,
    ...r.usage,
    toolCalls: r.calls,
    finishReason:
      r.finishReason ?? (r.calls.length > 0 ? 'tool-calls' : r.text.length > 0 ? 'stop' : 'other'),
    eventCount: r.eventCount,
    lastEventTypes: r.lastEventTypes,
    errorMessage: r.errorMessage,
    terminal: r.terminal,
  };
}

function isValidChatChunk(value: JsonObject): boolean {
  if (value.choices !== undefined) {
    if (!Array.isArray(value.choices)) return false;
    for (const choice of value.choices) {
      if (!isObject(choice)) return false;
      if (!isStringOrNullish(choice.finish_reason)) return false;
      const delta = choice.delta;
      if (delta !== undefined && delta !== null) {
        if (!isObject(delta)) return false;
        if (!isStringOrNullish(delta.content)) return false;
        const toolCalls = delta.tool_calls;
        if (toolCalls !== undefined && toolCalls !== null) {
          if (!Array.isArray(toolCalls)) return false;
          for (const call of toolCalls) {
            if (!isObject(call)) return false;
            if (!isNonNegativeIntOptional(call.index)) return false;
            if (!isStringOrNullish(call.id)) return false;
            const fn = call.function;
            if (fn !== undefined && fn !== null) {
              if (!isObject(fn)) return false;
              if (!isStringOrNullish(fn.name) || !isStringOrNullish(fn.arguments)) return false;
            }
          }
        }
      }
    }
  }
  if (value.usage !== undefined && value.usage !== null && readUsage(value.usage) === INVALID) {
    return false;
  }
  return isValidError(value.error);
}

function parseJson(payload: string): JsonObject | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  return isObject(value) ? value : null;
}

function parseChat(stream: string, reply: MutableReply): void {
  const streamed = new Map<number, ProbeToolCall>();
  scanSseData(stream, payload => {
    if (payload === '[DONE]') {
      note(reply, 'done');
      // The sentinel ends the stream: a cut stream never carries it, and a gateway may close
      // the reply with it instead of a finish-reason chunk.
      reply.terminal = true;
      return;
    }
    const chunk = parseJson(payload);
    if (chunk === null || !isValidChatChunk(chunk)) {
      note(reply, 'unparsed_chunk');
      return;
    }
    const error = isObject(chunk.error) ? chunk.error : null;
    note(reply, error ? 'error' : 'chunk');
    if (error) {
      reply.errorMessage = typeof error.message === 'string' ? error.message : 'chat stream error';
      return;
    }
    const usage = readUsage(chunk.usage);
    if (usage !== INVALID && usage !== null) reply.usage = usage;
    if (Array.isArray(chunk.choices)) {
      for (const rawChoice of chunk.choices) {
        if (!isObject(rawChoice)) continue;
        const choice = rawChoice;
        const delta = isObject(choice.delta) ? choice.delta : null;
        if (delta) {
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            reply.text += delta.content;
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const rawCall of delta.tool_calls) {
              if (!isObject(rawCall)) continue;
              const call = rawCall;
              const index = typeof call.index === 'number' ? call.index : streamed.size;
              const fn = isObject(call.function) ? call.function : null;
              const name = fn && typeof fn.name === 'string' ? fn.name : '';
              const args = fn && typeof fn.arguments === 'string' ? fn.arguments : '';
              const current = streamed.get(index);
              streamed.set(index, {
                // Some providers send the name once and an empty name on every argument chunk.
                name: name ? name : (current?.name ?? ''),
                arguments: (current?.arguments ?? '') + args,
              });
            }
          }
        }
        if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
          reply.finishReason =
            choice.finish_reason === 'tool_calls'
              ? 'tool-calls'
              : choice.finish_reason === 'content_filter'
                ? 'content-filter'
                : choice.finish_reason;
          reply.terminal = true;
        }
      }
    }
  });
  reply.calls = [...streamed.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
}

function isValidResponsesItem(value: unknown): value is JsonObject {
  if (!isObject(value)) return false;
  if (typeof value.type !== 'string') return false;
  return (
    isStringOrNullish(value.id) &&
    isStringOrNullish(value.call_id) &&
    isStringOrNullish(value.name) &&
    isStringOrNullish(value.arguments)
  );
}

function isValidResponsesEvent(value: JsonObject): boolean {
  if (typeof value.type !== 'string') return false;
  if (
    !isStringOrNullish(value.delta) ||
    !isStringOrNullish(value.item_id) ||
    !isStringOrNullish(value.message)
  ) {
    return false;
  }
  if (value.item !== undefined && value.item !== null && !isValidResponsesItem(value.item)) {
    return false;
  }
  if (!isValidError(value.error)) return false;
  const response = value.response;
  if (response !== undefined && response !== null) {
    if (!isObject(response)) return false;
    if (!isStringOrNullish(response.status)) return false;
    const incomplete = response.incomplete_details;
    if (incomplete !== undefined && incomplete !== null) {
      if (!isObject(incomplete) || !isStringOrNullish(incomplete.reason)) return false;
    }
    if (
      response.usage !== undefined &&
      response.usage !== null &&
      readUsage(response.usage) === INVALID
    ) {
      return false;
    }
    if (!isValidError(response.error)) return false;
    const output = response.output;
    if (output !== undefined && output !== null) {
      if (!Array.isArray(output)) return false;
      for (const item of output) {
        if (!isValidResponsesItem(item)) return false;
      }
    }
  }
  return true;
}

function parseResponses(stream: string, reply: MutableReply): void {
  const items = new Map<string, ProbeToolCall>();
  const order: string[] = [];
  // One function call arrives as several events (output_item.added, argument deltas,
  // output_item.done) that name it by its item id, its call id, or both. Every identifier a
  // call was seen under resolves to the same entry, so it is counted once.
  const aliases = new Map<string, string>();
  const keyOf = (identifiers: readonly unknown[]): string => {
    let key: string | undefined;
    for (const identifier of identifiers) {
      if (typeof identifier === 'string' && identifier.length > 0) {
        const alias = aliases.get(identifier);
        if (alias !== undefined) {
          key = alias;
          break;
        }
      }
    }
    if (key === undefined) {
      for (const identifier of identifiers) {
        if (typeof identifier === 'string' && identifier.length > 0) {
          key = identifier;
          break;
        }
      }
    }
    if (key === undefined) key = `call_${items.size}`;
    for (const identifier of identifiers) {
      if (typeof identifier === 'string' && identifier.length > 0) {
        aliases.set(identifier, key);
      }
    }
    if (!items.has(key)) {
      order.push(key);
      items.set(key, { name: '', arguments: '' });
    }
    return key;
  };
  const accept = (item: JsonObject): void => {
    if (item.type !== 'function_call') return;
    const key = keyOf([item.id, item.call_id]);
    const current = items.get(key) ?? { name: '', arguments: '' };
    items.set(key, {
      name: typeof item.name === 'string' ? item.name : current.name,
      arguments: typeof item.arguments === 'string' ? item.arguments : current.arguments,
    });
  };
  scanSseData(stream, payload => {
    if (payload === '[DONE]') {
      note(reply, 'done');
      return;
    }
    const event = parseJson(payload);
    if (event === null || !isValidResponsesEvent(event)) {
      note(reply, 'unparsed_event');
      return;
    }
    const type = typeof event.type === 'string' ? event.type : '';
    note(reply, type);
    switch (type) {
      case 'response.output_text.delta':
        if (typeof event.delta === 'string') reply.text += event.delta;
        break;
      case 'response.output_item.added':
      case 'response.output_item.done':
        if (isObject(event.item)) accept(event.item);
        break;
      case 'response.function_call_arguments.delta': {
        const key = keyOf([event.item_id]);
        const current = items.get(key) ?? { name: '', arguments: '' };
        const delta = typeof event.delta === 'string' ? event.delta : '';
        items.set(key, { ...current, arguments: current.arguments + delta });
        break;
      }
      case 'response.completed':
      case 'response.incomplete': {
        const response = isObject(event.response) ? event.response : null;
        if (response) {
          const usage = readUsage(response.usage);
          if (usage !== INVALID && usage !== null) reply.usage = usage;
          if (Array.isArray(response.output)) {
            for (const rawItem of response.output) {
              if (isObject(rawItem)) accept(rawItem);
            }
          }
        }
        const incomplete =
          response && isObject(response.incomplete_details) ? response.incomplete_details : null;
        reply.finishReason =
          type === 'response.incomplete'
            ? incomplete?.reason === 'max_output_tokens'
              ? 'length'
              : 'other'
            : 'stop';
        reply.terminal = true;
        break;
      }
      case 'response.failed': {
        const response = isObject(event.response) ? event.response : null;
        if (response) {
          const usage = readUsage(response.usage);
          if (usage !== INVALID && usage !== null) reply.usage = usage;
        }
        const error = response && isObject(response.error) ? response.error : null;
        reply.errorMessage =
          error && typeof error.message === 'string' ? error.message : 'response failed';
        reply.terminal = true;
        break;
      }
      default:
        if (type === 'error') {
          const error = isObject(event.error) ? event.error : null;
          const message =
            typeof error?.message === 'string'
              ? error.message
              : typeof event.message === 'string'
                ? event.message
                : 'stream error';
          reply.errorMessage = message;
        }
        break;
    }
  });
  reply.calls = [];
  for (const key of order) {
    const call = items.get(key);
    if (call) reply.calls.push(call);
  }
  if (reply.finishReason === 'stop' && reply.calls.length > 0) reply.finishReason = 'tool-calls';
}

function isValidAnthropicEvent(value: JsonObject): boolean {
  if (typeof value.type !== 'string') return false;
  if (!isNonNegativeIntOrNullish(value.index)) return false;
  if (!isValidError(value.error)) return false;
  const message = value.message;
  if (message !== undefined && message !== null) {
    if (!isObject(message)) return false;
    if (
      message.usage !== undefined &&
      message.usage !== null &&
      readUsage(message.usage) === INVALID
    ) {
      return false;
    }
  }
  const block = value.content_block;
  if (block !== undefined && block !== null) {
    if (!isObject(block)) return false;
    if (typeof block.type !== 'string') return false;
    if (!isStringOrNullish(block.id) || !isStringOrNullish(block.name)) return false;
  }
  const delta = value.delta;
  if (delta !== undefined && delta !== null) {
    if (!isObject(delta)) return false;
    if (
      !isStringOrNullish(delta.type) ||
      !isStringOrNullish(delta.text) ||
      !isStringOrNullish(delta.partial_json) ||
      !isStringOrNullish(delta.stop_reason)
    ) {
      return false;
    }
  }
  if (value.usage !== undefined && value.usage !== null && readUsage(value.usage) === INVALID) {
    return false;
  }
  return true;
}

// The Messages API streams one event per content block: a tool call is announced by
// content_block_start (id and name) and its input arrives as input_json_delta fragments,
// so the call is complete only once its block stops or the message ends.
function parseAnthropic(stream: string, reply: MutableReply): void {
  const calls = new Map<number, ProbeToolCall>();
  scanSseData(stream, payload => {
    if (payload === '[DONE]') {
      note(reply, 'done');
      return;
    }
    const event = parseJson(payload);
    if (event === null || !isValidAnthropicEvent(event)) {
      note(reply, 'unparsed_event');
      return;
    }
    const type = typeof event.type === 'string' ? event.type : '';
    note(reply, type);
    switch (type) {
      case 'message_start': {
        const message = isObject(event.message) ? event.message : null;
        const usage = readUsage(message?.usage);
        if (usage !== INVALID && usage !== null) reply.usage = usage;
        break;
      }
      case 'content_block_start': {
        const block = isObject(event.content_block) ? event.content_block : null;
        if (block && block.type === 'tool_use') {
          const index = typeof event.index === 'number' ? event.index : calls.size;
          calls.set(index, {
            name: typeof block.name === 'string' ? block.name : '',
            arguments: '',
          });
        }
        break;
      }
      case 'content_block_delta': {
        const index = typeof event.index === 'number' ? event.index : 0;
        const delta = isObject(event.delta) ? event.delta : null;
        if (delta) {
          if (delta.text !== undefined) reply.text += delta.text as string;
          if (delta.partial_json !== undefined) {
            const current = calls.get(index) ?? { name: '', arguments: '' };
            calls.set(index, {
              name: current.name,
              arguments: current.arguments + (delta.partial_json as string),
            });
          }
        }
        break;
      }
      case 'message_delta': {
        const usage = readUsage(event.usage);
        if (usage !== INVALID && usage !== null) {
          // The closing usage is the message's cumulative one: the gateway fills in the
          // input and cache counts only here, so it wins over `message_start`.
          reply.usage = {
            inputTokens: usage.inputTokens ?? reply.usage.inputTokens,
            cachedInputTokens: usage.cachedInputTokens ?? reply.usage.cachedInputTokens,
            outputTokens: usage.outputTokens ?? reply.usage.outputTokens,
            reasoningTokens: usage.reasoningTokens ?? reply.usage.reasoningTokens,
            costUsd: usage.costUsd ?? reply.usage.costUsd,
          };
        }
        const delta = isObject(event.delta) ? event.delta : null;
        const stopReason = typeof delta?.stop_reason === 'string' ? delta.stop_reason : null;
        if (stopReason) {
          reply.finishReason =
            stopReason === 'tool_use'
              ? 'tool-calls'
              : stopReason === 'max_tokens'
                ? 'length'
                : stopReason === 'end_turn' || stopReason === 'stop_sequence'
                  ? 'stop'
                  : stopReason;
        }
        break;
      }
      case 'message_stop':
        reply.terminal = true;
        break;
      case 'error': {
        const error = isObject(event.error) ? event.error : null;
        reply.errorMessage =
          error && typeof error.message === 'string' ? error.message : 'stream error';
        break;
      }
      default:
        break;
    }
  });
  reply.calls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
  if (reply.calls.length > 0 && reply.finishReason === null) reply.finishReason = 'tool-calls';
}

/**
 * Parses a complete gateway SSE body for one probe request. `terminal` is false when the
 * stream ended without the event that closes a reply, which is how a cut stream looks.
 */
export function parseProbeStream(endpoint: ProbeEndpoint, stream: string): ProbeReply {
  const reply = emptyReply();
  if (endpoint === 'responses') parseResponses(stream, reply);
  else if (endpoint === 'anthropic') parseAnthropic(stream, reply);
  else parseChat(stream, reply);
  return settle(reply);
}
