import type {
  GatewayGenerateContentRequest,
  GatewayMessagesRequest,
  GatewayRequest,
  GatewayResponsesRequest,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import crypto from 'crypto';
import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';

const BINARY_DATA_REPLACEMENT =
  'Error: the file appears to be binary — it contains NUL bytes that cannot ' +
  'be represented as text. Do not retry reading it. Treat this file as binary, ' +
  'skip it, or use a tool appropriate for its format (for example, image or ' +
  'PDF tools) instead.';

function normalizeToolCallId(toolCallId: string) {
  return crypto.hash('sha256', toolCallId);
}

export function dropToolStrictProperties(requestToMutate: OpenRouterChatCompletionRequest) {
  let changedToolCount = 0;
  if (Array.isArray(requestToMutate.tools)) {
    for (const tool of requestToMutate.tools) {
      if (!isRecord(tool) || tool.type !== 'function') continue;
      const fn = tool.function;
      if (!isRecord(fn) || !Object.hasOwn(fn, 'strict')) continue;
      delete fn.strict;
      changedToolCount++;
    }
  }
  if (changedToolCount > 0) {
    console.warn('[dropToolStrictProperties] removed function tool strict properties', {
      changedToolCount,
    });
  }
}

export function normalizeToolCallIds(
  requestToMutate: GatewayRequest,
  filter: (toolCallId: string) => boolean
) {
  const normalizedIds = new Set<string>();
  const normalize = (toolCallId: string) => {
    if (!filter(toolCallId)) return toolCallId;
    normalizedIds.add(toolCallId);
    return normalizeToolCallId(toolCallId);
  };

  if (requestToMutate.kind === 'chat_completions') {
    normalizeChatCompletionsToolCallIds(requestToMutate.body, normalize);
  } else if (requestToMutate.kind === 'responses') {
    normalizeResponsesToolCallIds(requestToMutate.body, normalize);
  } else if (requestToMutate.kind === 'messages') {
    normalizeMessagesToolCallIds(requestToMutate.body, normalize);
  } else {
    normalizeGenerateContentToolCallIds(requestToMutate.body, normalize);
  }

  // One line per request, not per id: histories are resent every turn.
  const [exampleId] = normalizedIds;
  if (exampleId !== undefined) {
    console.warn('[normalizeToolCallIds] normalized tool call ids', {
      kind: requestToMutate.kind,
      model: requestToMutate.body.model,
      normalizedIdCount: normalizedIds.size,
      exampleId: exampleId.slice(0, 64),
    });
  }
}

function normalizeChatCompletionsToolCallIds(
  body: OpenRouterChatCompletionRequest,
  normalize: (toolCallId: string) => string
) {
  if (!Array.isArray(body.messages)) return;
  for (const msg of body.messages) {
    if (!isRecord(msg)) continue;
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const toolCall of msg.tool_calls) {
        if (isRecord(toolCall) && typeof toolCall.id === 'string') {
          toolCall.id = normalize(toolCall.id);
        }
      }
    }
    if (msg.role === 'tool' && typeof msg.tool_call_id === 'string') {
      msg.tool_call_id = normalize(msg.tool_call_id);
    }
  }
}

function normalizeResponsesToolCallIds(
  body: GatewayResponsesRequest,
  normalize: (toolCallId: string) => string
) {
  if (!Array.isArray(body.input)) return;
  for (const item of body.input) {
    if (!isRecord(item)) continue;
    if ('call_id' in item && typeof item.call_id === 'string') {
      item.call_id = normalize(item.call_id);
    }
  }
}

function normalizeMessagesToolCallIds(
  body: GatewayMessagesRequest,
  normalize: (toolCallId: string) => string
) {
  if (!Array.isArray(body.messages)) return;
  for (const msg of body.messages) {
    if (!isRecord(msg) || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!isRecord(block)) continue;
      if (
        (block.type === 'tool_use' || block.type === 'server_tool_use') &&
        typeof block.id === 'string'
      ) {
        block.id = normalize(block.id);
      }
      if ('tool_use_id' in block && typeof block.tool_use_id === 'string') {
        block.tool_use_id = normalize(block.tool_use_id);
      }
    }
  }
}

function groupByAssistantMessage(messages: OpenAI.ChatCompletionMessageParam[]) {
  const groups = new Array<{
    assistantMessage?: OpenAI.ChatCompletionAssistantMessageParam;
    otherMessages: OpenAI.ChatCompletionMessageParam[];
  }>();

  groups.push({
    assistantMessage: undefined,
    otherMessages: [],
  });

  for (const msg of messages) {
    if (!isRecord(msg)) continue;
    if (msg.role === 'assistant') {
      groups.push({
        assistantMessage: msg as unknown as OpenAI.ChatCompletionAssistantMessageParam,
        otherMessages: [],
      });
    } else {
      const lastGroup = groups.at(-1);
      if (lastGroup) lastGroup.otherMessages.push(msg);
    }
  }

  return groups;
}

function deduplicateToolUses(assistantMessage: OpenAI.ChatCompletionAssistantMessageParam): number {
  const toolCalls = assistantMessage.tool_calls;
  if (!Array.isArray(toolCalls)) return 0;

  const toolCallIds = new Set<string>();
  assistantMessage.tool_calls = toolCalls.filter(toolCall => {
    if (!isRecord(toolCall) || typeof toolCall.id !== 'string') return true;
    if (toolCallIds.has(toolCall.id)) return false;
    toolCallIds.add(toolCall.id);
    return true;
  });
  return toolCalls.length - assistantMessage.tool_calls.length;
}

export function repairChatCompletionsTools(requestToMutate: OpenRouterChatCompletionRequest) {
  if (!Array.isArray(requestToMutate.messages)) return;
  let legacyFunctionCallMessageCount = 0;
  let legacyFunctionResultMessageCount = 0;
  for (const message of requestToMutate.messages) {
    if (message?.role === 'assistant' && message.function_call != null) {
      legacyFunctionCallMessageCount++;
    }
    if (message?.role === 'function') {
      legacyFunctionResultMessageCount++;
    }
  }
  const legacyFunctionDefinitionCount = Array.isArray(requestToMutate.functions)
    ? requestToMutate.functions.length
    : 0;
  const hasLegacyFunctionChoice = requestToMutate.function_call != null;
  if (
    legacyFunctionCallMessageCount > 0 ||
    legacyFunctionResultMessageCount > 0 ||
    legacyFunctionDefinitionCount > 0 ||
    hasLegacyFunctionChoice
  ) {
    console.debug('[repairChatCompletionsTools] legacy function calling detected', {
      model: requestToMutate.model,
      messageCount: requestToMutate.messages.length,
      legacyFunctionCallMessageCount,
      legacyFunctionResultMessageCount,
      legacyFunctionDefinitionCount,
      hasLegacyFunctionChoice,
    });
  }

  let removedDuplicateToolUseCount = 0;
  let insertedToolResultCount = 0;
  let removedToolResultCount = 0;
  const groups = groupByAssistantMessage(requestToMutate.messages);

  for (const group of groups) {
    if (group.assistantMessage) {
      removedDuplicateToolUseCount += deduplicateToolUses(group.assistantMessage);
    }

    const toolCallIdsToVerify = new Set<string>();

    // Insert missing tool results
    const missingResults = new Array<OpenAI.ChatCompletionToolMessageParam>();
    const assistantToolCalls = group.assistantMessage?.tool_calls;
    if (Array.isArray(assistantToolCalls)) {
      for (const toolCall of assistantToolCalls) {
        if (!isRecord(toolCall) || typeof toolCall.id !== 'string') continue;
        toolCallIdsToVerify.add(toolCall.id);
        if (
          group.otherMessages.some(msg => msg.role === 'tool' && msg.tool_call_id === toolCall.id)
        ) {
          continue;
        }
        missingResults.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: 'Tool execution was interrupted before completion.',
        });
      }
    }
    group.otherMessages.splice(0, 0, ...missingResults);
    insertedToolResultCount += missingResults.length;

    // Delete duplicate and orphan tool results
    group.otherMessages = group.otherMessages.filter(message => {
      if (message.role === 'tool' && !toolCallIdsToVerify.delete(message.tool_call_id)) {
        removedToolResultCount++;
        return false;
      }
      return true;
    });
  }

  // Flatten the groups back into a single array of messages
  requestToMutate.messages = groups.flatMap(g =>
    g.assistantMessage ? [g.assistantMessage, ...g.otherMessages] : g.otherMessages
  );

  if (removedDuplicateToolUseCount || insertedToolResultCount || removedToolResultCount) {
    console.warn('[repairChatCompletionsTools] repaired tool history', {
      removedDuplicateToolUseCount,
      insertedToolResultCount,
      removedToolResultCount,
    });
  }
}

function containsNul(value: string): boolean {
  return value.includes('\0');
}

// Only sanitize results for the "read" tool — the name used by KiloClaw and OpenCode.
const SANITIZED_TOOL_NAME = 'read';

/**
 * Replace tool result content that contains NUL ('\0') characters with a
 * message explaining the tool probably accidentally read binary data.
 * Limited to the "read" tool to avoid false positives on tools that
 * legitimately return binary-ish content.
 */
export function sanitizeBinaryToolResults(request: GatewayRequest): void {
  let replacedTextCount: number;
  if (request.kind === 'chat_completions') {
    replacedTextCount = sanitizeChatCompletionsToolResults(request.body);
  } else if (request.kind === 'responses') {
    replacedTextCount = sanitizeResponsesToolResults(request.body);
  } else if (request.kind === 'messages') {
    replacedTextCount = sanitizeMessagesToolResults(request.body);
  } else {
    replacedTextCount = sanitizeGenerateContentToolResults(request.body);
  }

  if (replacedTextCount > 0) {
    console.warn('[sanitizeBinaryToolResults] replaced binary tool result text', {
      requestKind: request.kind,
      replacedTextCount,
    });
  }
}

function sanitizeTextParts(parts: readonly unknown[]): number {
  let replacedTextCount = 0;
  for (const part of parts) {
    if (typeof part !== 'object' || part === null) continue;
    if (!('type' in part) || (part.type !== 'text' && part.type !== 'input_text')) continue;
    if (!('text' in part) || typeof part.text !== 'string') continue;
    if (!containsNul(part.text)) continue;
    part.text = BINARY_DATA_REPLACEMENT;
    replacedTextCount++;
  }
  return replacedTextCount;
}

function sanitizeChatCompletionsToolResults(body: OpenRouterChatCompletionRequest): number {
  if (!Array.isArray(body.messages)) return 0;
  const toolNameById = new Map<string, string>();
  for (const msg of body.messages) {
    if (!isRecord(msg) || msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) continue;
    for (const call of msg.tool_calls) {
      if (
        isRecord(call) &&
        call.type === 'function' &&
        isRecord(call.function) &&
        typeof call.function.name === 'string' &&
        typeof call.id === 'string'
      ) {
        toolNameById.set(call.id, call.function.name);
      }
    }
  }

  let replacedTextCount = 0;
  for (const msg of body.messages) {
    if (!isRecord(msg) || msg.role !== 'tool') continue;
    if (toolNameById.get(msg.tool_call_id as string) !== SANITIZED_TOOL_NAME) continue;
    if (typeof msg.content === 'string') {
      if (containsNul(msg.content)) {
        msg.content = BINARY_DATA_REPLACEMENT;
        replacedTextCount++;
      }
    } else if (Array.isArray(msg.content)) {
      replacedTextCount += sanitizeTextParts(msg.content);
    }
  }
  return replacedTextCount;
}

function sanitizeResponsesToolResults(body: GatewayResponsesRequest): number {
  if (!Array.isArray(body.input)) return 0;

  const toolNameById = new Map<string, string>();
  for (const item of body.input) {
    if (
      isRecord(item) &&
      item.type === 'function_call' &&
      typeof item.name === 'string' &&
      typeof item.call_id === 'string'
    ) {
      toolNameById.set(item.call_id, item.name);
    }
  }

  let replacedTextCount = 0;
  for (const item of body.input) {
    if (!isRecord(item) || item.type !== 'function_call_output') continue;
    if (toolNameById.get(item.call_id as string) !== SANITIZED_TOOL_NAME) continue;
    if (typeof item.output === 'string') {
      if (containsNul(item.output)) {
        item.output = BINARY_DATA_REPLACEMENT;
        replacedTextCount++;
      }
    } else if (Array.isArray(item.output)) {
      replacedTextCount += sanitizeTextParts(item.output);
    }
  }
  return replacedTextCount;
}

function groupMessagesByAssistant(messages: Anthropic.MessageParam[]) {
  const groups = new Array<{
    assistantMessage?: Anthropic.AssistantMessageParam;
    otherMessages: Anthropic.MessageParam[];
  }>();

  groups.push({ otherMessages: [] });

  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (message.role === 'assistant') {
      groups.push({
        assistantMessage: message as unknown as Anthropic.AssistantMessageParam,
        otherMessages: [],
      });
    } else {
      groups.at(-1)?.otherMessages.push(message);
    }
  }

  return groups;
}

function deduplicateMessagesToolUses(message: Anthropic.AssistantMessageParam): number {
  const content = message.content;
  if (!Array.isArray(content)) return 0;

  const toolUseIds = new Set<string>();
  message.content = content.filter(block => {
    if (!isRecord(block) || block.type !== 'tool_use') return true;
    if (typeof block.id !== 'string' || toolUseIds.has(block.id)) return false;
    toolUseIds.add(block.id);
    return true;
  });
  return content.length - message.content.length;
}

export function repairMessagesTools(body: GatewayMessagesRequest): void {
  if (!Array.isArray(body.messages)) return;
  let removedDuplicateToolUseCount = 0;
  let insertedToolResultCount = 0;
  let removedToolResultCount = 0;
  let relocatedToolResultCount = 0;
  let removedEmptyUserMessageCount = 0;
  const groups = groupMessagesByAssistant(body.messages);

  for (const group of groups) {
    if (group.assistantMessage) {
      removedDuplicateToolUseCount += deduplicateMessagesToolUses(group.assistantMessage);
    }

    const toolUses =
      group.assistantMessage && Array.isArray(group.assistantMessage.content)
        ? group.assistantMessage.content.filter(
            (block): block is Anthropic.ToolUseBlockParam & Record<string, unknown> =>
              isRecord(block) && block.type === 'tool_use'
          )
        : [];
    const expectedToolUseIds = new Set(
      toolUses.map(block => block.id).filter((id): id is string => typeof id === 'string')
    );
    const matchedToolUseIds = new Set<string>();
    const existingResults = new Array<Anthropic.ToolResultBlockParam>();
    const firstUserMessage = group.otherMessages[0];

    for (const message of group.otherMessages) {
      if (!Array.isArray(message.content)) continue;
      let sawNonResultBlock = false;
      message.content = message.content.filter(block => {
        if (!isRecord(block) || block.type !== 'tool_result') {
          sawNonResultBlock = true;
          return true;
        }
        if (
          typeof block.tool_use_id !== 'string' ||
          !expectedToolUseIds.has(block.tool_use_id) ||
          matchedToolUseIds.has(block.tool_use_id)
        ) {
          removedToolResultCount++;
          return false;
        }
        // Matched results already at the start of the first user message stay in place.
        if (message !== firstUserMessage || sawNonResultBlock) {
          relocatedToolResultCount++;
        }
        matchedToolUseIds.add(block.tool_use_id);
        existingResults.push(block as unknown as Anthropic.ToolResultBlockParam);
        return false;
      });
    }

    const missingResults = new Array<Anthropic.ToolResultBlockParam>();
    for (const toolUse of toolUses) {
      if (typeof toolUse.id !== 'string' || matchedToolUseIds.has(toolUse.id)) continue;
      missingResults.push({
        type: 'tool_result',
        tool_use_id: toolUse.id,
        content: 'Tool execution was interrupted before completion.',
      });
    }
    insertedToolResultCount += missingResults.length;

    const results = [...missingResults, ...existingResults];
    if (results.length > 0) {
      if (firstUserMessage) {
        firstUserMessage.content = Array.isArray(firstUserMessage.content)
          ? [...results, ...firstUserMessage.content]
          : [...results, { type: 'text', text: firstUserMessage.content }];
      } else {
        group.otherMessages.push({ role: 'user', content: results });
      }
    }

    const userMessageCount = group.otherMessages.length;
    group.otherMessages = group.otherMessages.filter(
      message => !Array.isArray(message.content) || message.content.length > 0
    );
    removedEmptyUserMessageCount += userMessageCount - group.otherMessages.length;
  }

  body.messages = groups.flatMap(group =>
    group.assistantMessage ? [group.assistantMessage, ...group.otherMessages] : group.otherMessages
  );

  const correctedCallsOrResults =
    removedDuplicateToolUseCount || insertedToolResultCount || removedToolResultCount;
  if (correctedCallsOrResults || relocatedToolResultCount || removedEmptyUserMessageCount) {
    const log = correctedCallsOrResults ? console.warn : console.debug;
    log('[repairMessagesTools] repaired tool history', {
      removedDuplicateToolUseCount,
      insertedToolResultCount,
      removedToolResultCount,
      relocatedToolResultCount,
      removedEmptyUserMessageCount,
    });
  }
}

function sanitizeMessagesToolResults(body: GatewayMessagesRequest): number {
  if (!Array.isArray(body.messages)) return 0;
  const toolNameById = new Map<string, string>();
  for (const msg of body.messages) {
    if (!isRecord(msg) || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (
        isRecord(block) &&
        block.type === 'tool_use' &&
        typeof block.id === 'string' &&
        typeof block.name === 'string'
      ) {
        toolNameById.set(block.id, block.name);
      }
    }
  }

  let replacedTextCount = 0;
  for (const msg of body.messages) {
    if (!isRecord(msg) || msg.role !== 'user' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!isRecord(block) || block.type !== 'tool_result') continue;
      if (
        typeof block.tool_use_id !== 'string' ||
        toolNameById.get(block.tool_use_id) !== SANITIZED_TOOL_NAME
      ) {
        continue;
      }
      if (typeof block.content === 'string') {
        if (containsNul(block.content)) {
          block.content = BINARY_DATA_REPLACEMENT;
          replacedTextCount++;
        }
      } else if (Array.isArray(block.content)) {
        replacedTextCount += sanitizeTextParts(block.content);
      }
    }
  }
  return replacedTextCount;
}

function normalizeGenerateContentToolCallIds(
  body: GatewayGenerateContentRequest,
  normalize: (toolCallId: string) => string
): void {
  if (!Array.isArray(body.contents)) return;
  for (const content of body.contents) {
    if (!isRecord(content) || !Array.isArray(content.parts)) continue;
    for (const part of content.parts) {
      if (!isRecord(part)) continue;
      const { functionCall, functionResponse } = part;
      if (isRecord(functionCall) && typeof functionCall.id === 'string') {
        functionCall.id = normalize(functionCall.id);
      }
      if (isRecord(functionResponse) && typeof functionResponse.id === 'string') {
        functionResponse.id = normalize(functionResponse.id);
      }
    }
  }
}

/** Replaces every string containing NUL in a tool result object, at any depth up to a bound. */
function sanitizeBinaryStrings(value: Record<string, unknown> | unknown[], depth: number): number {
  if (depth > 32) return 0;
  let replacedTextCount = 0;
  const entries: [string | number, unknown][] = Array.isArray(value)
    ? value.map((item, index) => [index, item])
    : Object.entries(value);
  for (const [key, item] of entries) {
    if (typeof item === 'string') {
      if (!containsNul(item)) continue;
      if (Reflect.set(value, key, BINARY_DATA_REPLACEMENT)) replacedTextCount++;
    } else if (typeof item === 'object' && item !== null) {
      replacedTextCount += sanitizeBinaryStrings(item as Record<string, unknown>, depth + 1);
    }
  }
  return replacedTextCount;
}

/**
 * A Gemini function response names its function itself, and carries the result as an arbitrary
 * object, so every string in it that contains NUL is replaced. Its `parts` carry only media.
 */
function sanitizeGenerateContentToolResults(body: GatewayGenerateContentRequest): number {
  if (!Array.isArray(body.contents)) return 0;
  let replacedTextCount = 0;
  for (const content of body.contents) {
    if (!isRecord(content) || !Array.isArray(content.parts)) continue;
    for (const part of content.parts) {
      if (!isRecord(part) || !isRecord(part.functionResponse)) continue;
      const functionResponse = part.functionResponse;
      if (functionResponse.name !== SANITIZED_TOOL_NAME || !functionResponse.response) continue;
      if (!isRecord(functionResponse.response) && !Array.isArray(functionResponse.response)) {
        continue;
      }
      replacedTextCount += sanitizeBinaryStrings(
        functionResponse.response as Record<string, unknown> | unknown[],
        0
      );
    }
  }
  return replacedTextCount;
}
