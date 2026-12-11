import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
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

const BINARY_DATA_REPLACEMENT =
  'Error: the file appears to be binary — it contains NUL bytes that cannot ' +
  'be represented as text. Do not retry reading it. Treat this file as binary, ' +
  'skip it, or use a tool appropriate for its format (for example, image or ' +
  'PDF tools) instead.';

function normalizeToolCallId(toolCallId: string) {
  return crypto.hash('sha256', toolCallId);
}

export function dropToolStrictProperties(requestToMutate: OpenRouterChatCompletionRequest) {
  for (const tool of requestToMutate.tools ?? []) {
    if (tool.type === 'function') {
      delete tool.function.strict;
    }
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
  for (const msg of body.messages) {
    if (msg.role === 'assistant') {
      for (const toolCall of msg.tool_calls ?? []) {
        toolCall.id = normalize(toolCall.id);
      }
    }
    if (msg.role === 'tool') {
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
    if ('call_id' in item && typeof item.call_id === 'string') {
      item.call_id = normalize(item.call_id);
    }
  }
}

function normalizeMessagesToolCallIds(
  body: GatewayMessagesRequest,
  normalize: (toolCallId: string) => string
) {
  for (const msg of body.messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === 'tool_use' || block.type === 'server_tool_use') {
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
    if (msg.role === 'assistant') {
      groups.push({
        assistantMessage: msg,
        otherMessages: [],
      });
    } else {
      const lastGroup = groups.at(-1);
      if (lastGroup) lastGroup.otherMessages.push(msg);
    }
  }

  return groups;
}

function deduplicateToolUses(assistantMessage: OpenAI.ChatCompletionAssistantMessageParam) {
  if (!assistantMessage.tool_calls) {
    return;
  }
  const toolCallIds = new Set<string>();
  assistantMessage.tool_calls = assistantMessage.tool_calls.filter(toolCall => {
    if (toolCallIds.has(toolCall.id)) {
      const toolName = toolCall.type === 'function' ? toolCall.function?.name : 'unknown';
      console.warn(
        `[repairChatCompletionsTools] removing duplicate use of tool ${toolName} with tool call id ${toolCall.id}`
      );
      return false;
    }
    toolCallIds.add(toolCall.id);
    return true;
  });
}

export function repairChatCompletionsTools(requestToMutate: OpenRouterChatCompletionRequest) {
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

  const groups = groupByAssistantMessage(requestToMutate.messages);

  for (const group of groups) {
    if (group.assistantMessage) {
      deduplicateToolUses(group.assistantMessage);
    }

    const toolCallIdsToVerify = new Set<string>();

    // Insert missing tool results
    const missingResults = new Array<OpenAI.ChatCompletionToolMessageParam>();
    for (const toolCall of group.assistantMessage?.tool_calls ?? []) {
      toolCallIdsToVerify.add(toolCall.id);
      if (
        group.otherMessages.some(msg => msg.role === 'tool' && msg.tool_call_id === toolCall.id)
      ) {
        continue;
      }
      const toolName = toolCall.type === 'function' ? toolCall.function?.name : 'unknown';
      console.warn(
        `[repairChatCompletionsTools] inserting missing result for tool ${toolName} with tool call id ${toolCall.id}`
      );
      missingResults.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: 'Tool execution was interrupted before completion.',
      });
    }
    group.otherMessages.splice(0, 0, ...missingResults);

    // Delete duplicate and orphan tool results
    group.otherMessages = group.otherMessages.filter(message => {
      if (message.role === 'tool' && !toolCallIdsToVerify.delete(message.tool_call_id)) {
        console.warn(
          `[repairChatCompletionsTools] deleting duplicate/orphan tool result for tool call id ${message.tool_call_id}`
        );
        return false;
      }
      return true;
    });
  }

  // Flatten the groups back into a single array of messages
  requestToMutate.messages = groups.flatMap(g =>
    g.assistantMessage ? [g.assistantMessage, ...g.otherMessages] : g.otherMessages
  );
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
  if (request.kind === 'chat_completions') {
    sanitizeChatCompletionsToolResults(request.body);
  } else if (request.kind === 'responses') {
    sanitizeResponsesToolResults(request.body);
  } else if (request.kind === 'messages') {
    sanitizeMessagesToolResults(request.body);
  } else {
    sanitizeGenerateContentToolResults(request.body);
  }
}

function sanitizeTextPart(part: unknown): boolean {
  if (typeof part !== 'object' || part === null) return false;
  if (!('type' in part) || (part.type !== 'text' && part.type !== 'input_text')) return false;
  if (!('text' in part) || typeof part.text !== 'string') return false;
  if (!containsNul(part.text)) return false;
  part.text = BINARY_DATA_REPLACEMENT;
  return true;
}

function reportBinaryToolResultPartsReplaced(
  kind: string,
  model: string | null | undefined,
  parts: number
) {
  if (parts > 0) {
    reportCompatHack('binary-read-tool-result-parts-replaced', { kind, model, parts });
  }
}

function sanitizeChatCompletionsToolResults(body: OpenRouterChatCompletionRequest): void {
  const toolNameById = new Map<string, string>();
  for (const msg of body.messages) {
    if (msg.role !== 'assistant') continue;
    for (const call of msg.tool_calls ?? []) {
      if (call.type === 'function' && call.function?.name) {
        toolNameById.set(call.id, call.function.name);
      }
    }
  }

  let replacedParts = 0;
  for (const msg of body.messages) {
    if (msg.role !== 'tool') continue;
    if (toolNameById.get(msg.tool_call_id) !== SANITIZED_TOOL_NAME) continue;
    if (typeof msg.content === 'string') {
      if (containsNul(msg.content)) {
        console.warn('[sanitizeBinaryToolResults] replacing chat_completions tool result');
        msg.content = BINARY_DATA_REPLACEMENT;
      }
    } else {
      for (const part of msg.content) {
        if (sanitizeTextPart(part)) replacedParts++;
      }
    }
  }
  reportBinaryToolResultPartsReplaced('chat_completions', body.model, replacedParts);
}

function sanitizeResponsesToolResults(body: GatewayResponsesRequest): void {
  if (!Array.isArray(body.input)) return;

  const toolNameById = new Map<string, string>();
  for (const item of body.input) {
    if (item.type === 'function_call' && typeof item.name === 'string') {
      toolNameById.set(item.call_id, item.name);
    }
  }

  let replacedParts = 0;
  for (const item of body.input) {
    if (item.type !== 'function_call_output') continue;
    if (toolNameById.get(item.call_id) !== SANITIZED_TOOL_NAME) continue;
    if (typeof item.output === 'string') {
      if (containsNul(item.output)) {
        console.warn('[sanitizeBinaryToolResults] replacing responses function_call_output');
        item.output = BINARY_DATA_REPLACEMENT;
      }
    } else if (Array.isArray(item.output)) {
      for (const part of item.output) {
        if (sanitizeTextPart(part)) replacedParts++;
      }
    }
  }
  reportBinaryToolResultPartsReplaced('responses', body.model, replacedParts);
}

function groupMessagesByAssistant(messages: Anthropic.MessageParam[]) {
  const groups = new Array<{
    assistantMessage?: Anthropic.AssistantMessageParam;
    otherMessages: Anthropic.MessageParam[];
  }>();

  groups.push({ otherMessages: [] });

  for (const message of messages) {
    if (message.role === 'assistant') {
      groups.push({ assistantMessage: message, otherMessages: [] });
    } else {
      groups.at(-1)?.otherMessages.push(message);
    }
  }

  return groups;
}

function deduplicateMessagesToolUses(message: Anthropic.AssistantMessageParam): void {
  if (!Array.isArray(message.content)) return;

  const toolUseIds = new Set<string>();
  message.content = message.content.filter(block => {
    if (block.type !== 'tool_use') return true;
    if (toolUseIds.has(block.id)) {
      console.warn(
        `[repairMessagesTools] removing duplicate use of tool ${block.name} with tool call id ${block.id}`
      );
      return false;
    }
    toolUseIds.add(block.id);
    return true;
  });
}

export function repairMessagesTools(body: GatewayMessagesRequest): void {
  const groups = groupMessagesByAssistant(body.messages);
  let movedResults = 0;
  let wrappedStringContents = 0;
  let droppedEmptyMessages = 0;

  for (const group of groups) {
    if (group.assistantMessage) {
      deduplicateMessagesToolUses(group.assistantMessage);
    }

    const toolUses =
      group.assistantMessage && Array.isArray(group.assistantMessage.content)
        ? group.assistantMessage.content.filter(block => block.type === 'tool_use')
        : [];
    const expectedToolUseIds = new Set(toolUses.map(block => block.id));
    const matchedToolUseIds = new Set<string>();
    const existingResults = new Array<Anthropic.ToolResultBlockParam>();

    for (const message of group.otherMessages) {
      if (!Array.isArray(message.content)) continue;
      const isFirstMessage = message === group.otherMessages[0];
      message.content = message.content.filter((block, index) => {
        if (block.type !== 'tool_result') return true;
        if (
          !expectedToolUseIds.has(block.tool_use_id) ||
          matchedToolUseIds.has(block.tool_use_id)
        ) {
          console.warn(
            `[repairMessagesTools] deleting duplicate/orphan tool result for tool call id ${block.tool_use_id}`
          );
          return false;
        }
        matchedToolUseIds.add(block.tool_use_id);
        if (!isFirstMessage || index !== existingResults.length) movedResults++;
        existingResults.push(block);
        return false;
      });
    }

    const missingResults = new Array<Anthropic.ToolResultBlockParam>();
    for (const toolUse of toolUses) {
      if (matchedToolUseIds.has(toolUse.id)) continue;
      console.warn(
        `[repairMessagesTools] inserting missing result for tool ${toolUse.name} with tool call id ${toolUse.id}`
      );
      missingResults.push({
        type: 'tool_result',
        tool_use_id: toolUse.id,
        content: 'Tool execution was interrupted before completion.',
      });
    }

    const results = [...missingResults, ...existingResults];
    if (results.length > 0) {
      const firstUserMessage = group.otherMessages[0];
      if (firstUserMessage) {
        if (!Array.isArray(firstUserMessage.content)) wrappedStringContents++;
        firstUserMessage.content = Array.isArray(firstUserMessage.content)
          ? [...results, ...firstUserMessage.content]
          : [...results, { type: 'text', text: firstUserMessage.content }];
      } else {
        group.otherMessages.push({ role: 'user', content: results });
      }
    }

    const messageCountBeforeDrop = group.otherMessages.length;
    group.otherMessages = group.otherMessages.filter(
      message => !Array.isArray(message.content) || message.content.length > 0
    );
    droppedEmptyMessages += messageCountBeforeDrop - group.otherMessages.length;
  }

  if (movedResults > 0) {
    reportCompatHack('messages-tool-results-moved-to-front', { model: body.model, movedResults });
  }
  if (wrappedStringContents > 0) {
    reportCompatHack('messages-string-content-wrapped-for-tool-results', {
      model: body.model,
      wrappedStringContents,
    });
  }
  if (droppedEmptyMessages > 0) {
    reportCompatHack('messages-empty-messages-dropped', {
      model: body.model,
      droppedEmptyMessages,
    });
  }

  body.messages = groups.flatMap(group =>
    group.assistantMessage ? [group.assistantMessage, ...group.otherMessages] : group.otherMessages
  );
}

function sanitizeMessagesToolResults(body: GatewayMessagesRequest): void {
  const toolNameById = new Map<string, string>();
  for (const msg of body.messages) {
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (typeof block === 'object' && block.type === 'tool_use') {
        toolNameById.set(block.id, block.name);
      }
    }
  }

  let replacedParts = 0;
  for (const msg of body.messages) {
    if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (typeof block !== 'object' || block.type !== 'tool_result') continue;
      if (toolNameById.get(block.tool_use_id) !== SANITIZED_TOOL_NAME) continue;
      if (typeof block.content === 'string') {
        if (containsNul(block.content)) {
          console.warn('[sanitizeBinaryToolResults] replacing Anthropic tool_result');
          block.content = BINARY_DATA_REPLACEMENT;
        }
      } else if (Array.isArray(block.content)) {
        for (const part of block.content) {
          if (sanitizeTextPart(part)) replacedParts++;
        }
      }
    }
  }
  reportBinaryToolResultPartsReplaced('messages', body.model, replacedParts);
}

function normalizeGenerateContentToolCallIds(
  body: GatewayGenerateContentRequest,
  normalize: (toolCallId: string) => string
): void {
  for (const content of body.contents ?? []) {
    for (const part of content.parts ?? []) {
      if (typeof part.functionCall?.id === 'string') {
        part.functionCall.id = normalize(part.functionCall.id);
      }
      if (typeof part.functionResponse?.id === 'string') {
        part.functionResponse.id = normalize(part.functionResponse.id);
      }
    }
  }
}

/** Replaces every string containing NUL in a tool result object, at any depth up to a bound. */
function sanitizeBinaryStrings(value: Record<string, unknown> | unknown[], depth: number): boolean {
  if (depth > 32) return false;
  let replaced = false;
  const entries: [string | number, unknown][] = Array.isArray(value)
    ? value.map((item, index) => [index, item])
    : Object.entries(value);
  for (const [key, item] of entries) {
    if (typeof item === 'string') {
      if (!containsNul(item)) continue;
      Reflect.set(value, key, BINARY_DATA_REPLACEMENT);
      replaced = true;
    } else if (typeof item === 'object' && item !== null) {
      replaced = sanitizeBinaryStrings(item as Record<string, unknown>, depth + 1) || replaced;
    }
  }
  return replaced;
}

/**
 * A Gemini function response names its function itself, and carries the result as an arbitrary
 * object, so every string in it that contains NUL is replaced. Its `parts` carry only media.
 */
function sanitizeGenerateContentToolResults(body: GatewayGenerateContentRequest): void {
  for (const content of body.contents ?? []) {
    for (const part of content.parts ?? []) {
      const functionResponse = part.functionResponse;
      if (functionResponse?.name !== SANITIZED_TOOL_NAME) continue;
      if (functionResponse.response && sanitizeBinaryStrings(functionResponse.response, 0)) {
        console.warn('[sanitizeBinaryToolResults] replacing generate_content functionResponse');
      }
    }
  }
}
