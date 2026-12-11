import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import { ReasoningDetailType } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-details';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type {
  GatewayRequest,
  GatewayResponsesRequest,
  MessageWithReasoning,
  OpenCodeSpecificProperties,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

export function getMaxTokens(request: GatewayRequest) {
  switch (request.kind) {
    case 'responses':
      return request.body.max_output_tokens ?? null;
    case 'messages':
      return request.body.max_tokens ?? null;
    case 'generate_content': {
      const maxOutputTokens: unknown = request.body.generationConfig?.maxOutputTokens;
      return typeof maxOutputTokens === 'number' ? maxOutputTokens : null;
    }
    case 'chat_completions':
      return request.body.max_completion_tokens ?? request.body.max_tokens ?? null;
  }
}

export function getReasoningEffort(request: GatewayRequest) {
  switch (request.kind) {
    case 'messages':
      return request.body.output_config?.effort ?? null;
    case 'responses':
      return request.body.reasoning?.effort ?? null;
    case 'generate_content': {
      const level: unknown = request.body.generationConfig?.thinkingConfig?.thinkingLevel;
      return typeof level === 'string' ? level.toLowerCase() : null;
    }
    case 'chat_completions':
      return request.body.reasoning?.effort ?? request.body.reasoning_effort ?? null;
  }
}

export function getReasoningEffortTimeoutSuggestion(effort: string | null): string {
  return effort === 'xhigh' || effort === 'max'
    ? ` Try lowering the reasoning effort from "${effort}" to "high" or lower to reduce the chance of timeouts.`
    : '';
}

function findEnvironmentDetailsCacheTargetIndex(
  content: ReadonlyArray<{ type: string; text?: string }>
) {
  const environmentDetailsIndex = content.findIndex(
    (item, index) =>
      index > 0 &&
      (item.type === 'text' || item.type === 'input_text') &&
      item.text?.startsWith('<environment_details>')
  );
  return environmentDetailsIndex > 0 ? environmentDetailsIndex - 1 : undefined;
}

/**
 * The content index a cache breakpoint should land on for a message in `role`:
 * the block just before the user's `<environment_details>` text. Undefined when
 * the role has no such target.
 */
function environmentDetailsCacheTargetIndex(
  content: ReadonlyArray<{ type: string; text?: string }>,
  role: string
): number | undefined {
  return role === 'user' ? findEnvironmentDetailsCacheTargetIndex(content) : undefined;
}

function findCacheTargetBlock<T extends { type: string; text?: string }>(
  content: ReadonlyArray<T>,
  role: string
) {
  const cacheTargetIndex = environmentDetailsCacheTargetIndex(content, role);
  if (cacheTargetIndex !== undefined) {
    return content[cacheTargetIndex];
  }
  const lastBlock = content.at(-1);
  return lastBlock;
}

function setCacheControlOnChatCompletionsMessage(message: OpenAI.ChatCompletionMessageParam) {
  if (typeof message.content === 'string') {
    message.content = [
      {
        type: 'text',
        text: message.content,
        // @ts-expect-error non-standard extension
        cache_control: { type: 'ephemeral' },
      },
    ];
  } else if (Array.isArray(message.content)) {
    const content: Array<
      OpenAI.ChatCompletionContentPart | OpenAI.ChatCompletionContentPartRefusal
    > = message.content;
    const cacheTarget = findCacheTargetBlock(content, message.role);
    if (cacheTarget) {
      // @ts-expect-error non-standard extension
      cacheTarget.cache_control = { type: 'ephemeral' };
    }
  }
}

const RESPONSES_PROMPT_CACHE_BREAKPOINT: OpenAI.Responses.ResponseInputText.PromptCacheBreakpoint =
  {
    mode: 'explicit',
  };

function isResponsesInputMessage(
  message: OpenAI.Responses.ResponseInputItem
): message is OpenAI.Responses.EasyInputMessage | OpenAI.Responses.ResponseInputItem.Message {
  return (
    message.type === 'message' &&
    (message.role === 'user' || message.role === 'system' || message.role === 'developer')
  );
}

function setPromptCacheBreakpointOnResponsesMessage(message: OpenAI.Responses.ResponseInputItem) {
  if (isResponsesInputMessage(message)) {
    if (typeof message.content === 'string') {
      message.content = [
        {
          type: 'input_text',
          text: message.content,
          prompt_cache_breakpoint: RESPONSES_PROMPT_CACHE_BREAKPOINT,
        },
      ];
    } else if (Array.isArray(message.content)) {
      const cacheTarget = findCacheTargetBlock(message.content, message.role);
      if (cacheTarget) {
        cacheTarget.prompt_cache_breakpoint = RESPONSES_PROMPT_CACHE_BREAKPOINT;
      }
    }
  } else if (message.type === 'function_call_output') {
    if (typeof message.output === 'string') {
      message.output = [
        {
          type: 'input_text',
          text: message.output,
          prompt_cache_breakpoint: RESPONSES_PROMPT_CACHE_BREAKPOINT,
        },
      ];
    } else if (Array.isArray(message.output)) {
      const lastItem = message.output.at(-1);
      if (lastItem) {
        lastItem.prompt_cache_breakpoint = RESPONSES_PROMPT_CACHE_BREAKPOINT;
      }
    }
  }
}

function setCacheControlOnMessagesMessage(
  message: Anthropic.MessageParam,
  cacheControl: Anthropic.CacheControlEphemeral
) {
  if (typeof message.content === 'string') {
    message.content = [
      {
        type: 'text',
        text: message.content,
        cache_control: cacheControl,
      },
    ];
  } else {
    const content: Anthropic.ContentBlockParam[] = message.content;
    const environmentDetailsTargetIndex = environmentDetailsCacheTargetIndex(content, message.role);
    const environmentDetailsCacheTarget =
      environmentDetailsTargetIndex === undefined
        ? undefined
        : content[environmentDetailsTargetIndex];
    // The environment-details block is preferred, but a `thinking` or `redacted_thinking`
    // block cannot hold it: a Messages breakpoint must not land on reasoning output.
    const lastCacheableBlock = content.findLast(isCacheableMessagesContentBlock);
    const cacheTarget =
      environmentDetailsCacheTarget &&
      isCacheableMessagesContentBlock(environmentDetailsCacheTarget)
        ? environmentDetailsCacheTarget
        : lastCacheableBlock;
    if (cacheTarget) {
      cacheTarget.cache_control = cacheControl;
    }
  }
}

function setCacheControlOnMessagesSystem(
  system: NonNullable<Anthropic.MessageCreateParams['system']>,
  cacheControl: Anthropic.CacheControlEphemeral
): NonNullable<Anthropic.MessageCreateParams['system']> {
  if (typeof system === 'string') {
    return [{ type: 'text', text: system, cache_control: cacheControl }];
  }
  const cacheTarget = system.at(-1);
  if (cacheTarget) {
    cacheTarget.cache_control = cacheControl;
  }
  return system;
}

/**
 * The two Messages content block types that carry reasoning output: `thinking` and
 * `redacted_thinking`. One predicate owns that set, so every reader agrees on which blocks
 * are reasoning.
 */
export function isThinkingContentBlock(
  item: Anthropic.ContentBlockParam
): item is Anthropic.ThinkingBlockParam | Anthropic.RedactedThinkingBlockParam {
  return item.type === 'thinking' || item.type === 'redacted_thinking';
}

/**
 * A Messages content block may carry a cache breakpoint, except a `thinking`
 * or `redacted_thinking` block: those are reasoning output, and a breakpoint
 * belongs on content the model was asked to read.
 */
export function isCacheableMessagesContentBlock(
  item: Anthropic.ContentBlockParam
): item is Exclude<
  Anthropic.ContentBlockParam,
  Anthropic.ThinkingBlockParam | Anthropic.RedactedThinkingBlockParam
> {
  return !isThinkingContentBlock(item);
}

function hasCacheableMessagesContent(message: Anthropic.MessageParam) {
  return typeof message.content === 'string'
    ? message.content.length > 0
    : message.content.some(isCacheableMessagesContentBlock);
}

/** Bounds the cache-control traversal of a client-supplied request payload. */
export const CACHE_CONTROL_NODE_BUDGET = 100_000;

function containsCacheControl(value: unknown): boolean {
  const pending: unknown[] = [value];
  let visited = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    visited += 1;
    let children: readonly unknown[];
    if (Array.isArray(current)) {
      children = current;
    } else if (isRecord(current)) {
      if (
        Object.hasOwn(current, 'cache_control') ||
        Object.hasOwn(current, 'prompt_cache_breakpoint')
      ) {
        return true;
      }
      children = Object.values(current);
    } else {
      continue;
    }
    // Bounds the queued frontier and, through it, the total visited work. An over-budget payload
    // returns `true` so the caller skips the transformation.
    if (visited + pending.length + children.length > CACHE_CONTROL_NODE_BUDGET) {
      return true;
    }
    for (const child of children) {
      pending.push(child);
    }
  }
  return false;
}

export function addCacheBreakpoints(request: GatewayRequest) {
  const breakpoints: string[] = [];

  if (
    request.kind === 'chat_completions' &&
    Array.isArray(request.body.messages) &&
    !containsCacheControl(request.body.messages)
  ) {
    const systemMessage = request.body.messages.find(msg => msg.role === 'system');
    if (systemMessage) {
      breakpoints.push('chat_completions.system');
      setCacheControlOnChatCompletionsMessage(systemMessage);
    }
    const lastMessage = request.body.messages.findLast(
      msg => msg.role === 'user' || msg.role === 'tool'
    );
    if (lastMessage) {
      breakpoints.push(`chat_completions.last.${lastMessage.role}`);
      setCacheControlOnChatCompletionsMessage(lastMessage);
    }
  } else if (
    request.kind === 'responses' &&
    Array.isArray(request.body.input) &&
    !containsCacheControl(request.body.input)
  ) {
    const instructionsMessage = request.body.input.findLast(
      msg => msg.type === 'message' && (msg.role === 'system' || msg.role === 'developer')
    );
    if (instructionsMessage) {
      breakpoints.push('responses.instructions');
      setPromptCacheBreakpointOnResponsesMessage(instructionsMessage);
    }
    const lastMessage = request.body.input.findLast(
      msg => (msg.type === 'message' && msg.role === 'user') || msg.type === 'function_call_output'
    );
    if (lastMessage) {
      breakpoints.push(`responses.last.${lastMessage.type}`);
      setPromptCacheBreakpointOnResponsesMessage(lastMessage);
    }
  } else if (
    request.kind === 'messages' &&
    !containsCacheControl(request.body.system) &&
    !containsCacheControl(request.body.messages)
  ) {
    // Vercel AI Gateway does not honor top-level cache_control on Messages API requests.
    const cacheControl = request.body.cache_control ?? { type: 'ephemeral' };
    delete request.body.cache_control;
    if (request.body.system) {
      breakpoints.push('messages.system');
      request.body.system = setCacheControlOnMessagesSystem(request.body.system, cacheControl);
    }
    const lastMessage = request.body.messages.findLast(hasCacheableMessagesContent);
    if (lastMessage) {
      breakpoints.push('messages.last');
      setCacheControlOnMessagesMessage(lastMessage, cacheControl);
    }
  }

  // One record per request: the per-breakpoint records put two lines on every transformed
  // request. The record names the breakpoints that were set, never message content.
  if (breakpoints.length > 0) {
    console.debug(
      `[addCacheBreakpoints] set ${breakpoints.length} cache breakpoints for ${request.kind}: ${breakpoints.join(', ')}`
    );
  }
}

export function fixResponsesRequest(request: GatewayResponsesRequest) {
  if (!Array.isArray(request.input)) {
    return;
  }
  let typesFilled = 0;
  let statusesFilled = 0;
  for (const msg of request.input) {
    const outputMsg = msg as Partial<OpenAI.Responses.ResponseOutputMessage>;
    if (outputMsg.role !== 'assistant') {
      continue;
    }
    if (!outputMsg.type) {
      outputMsg.type = 'message';
      typesFilled++;
    }
    if (!outputMsg.status) {
      outputMsg.status = 'completed';
      statusesFilled++;
    }
  }
  if (typesFilled > 0 || statusesFilled > 0) {
    reportCompatHack('responses-assistant-input-type-status-filled', {
      model: request.model,
      typesFilled,
      statusesFilled,
    });
  }
}

function mapReasoningDetailsToReasoningString(
  request: OpenRouterChatCompletionRequest,
  field: 'reasoning_content' | 'reasoning'
) {
  let encryptedDropped = 0;
  let summariesDropped = 0;
  for (const message of request.messages) {
    const messageWithReasoning = message as typeof message & MessageWithReasoning;
    const legacyReasoning = messageWithReasoning.reasoning;
    delete messageWithReasoning.reasoning;

    const reasoningDetails = messageWithReasoning.reasoning_details;
    if (!Array.isArray(reasoningDetails)) {
      if (legacyReasoning && !messageWithReasoning[field]) {
        messageWithReasoning[field] = legacyReasoning;
      }
      continue;
    }
    delete messageWithReasoning.reasoning_details;

    const reasoningText = reasoningDetails
      .map(detail => {
        switch (detail.type) {
          case ReasoningDetailType.Text:
            return detail.text ?? '';
          case ReasoningDetailType.Summary:
            // Summaries are separate output metadata, not raw reasoning text.
            summariesDropped++;
            return '';
          case ReasoningDetailType.Encrypted:
            // Opaque provider-specific blob; not representable as a reasoning string.
            encryptedDropped++;
            return '';
        }
      })
      .join('');

    if (reasoningText) {
      messageWithReasoning[field] = reasoningText;
    } else if (legacyReasoning && !messageWithReasoning[field]) {
      messageWithReasoning[field] = legacyReasoning;
    }
  }
  if (encryptedDropped > 0 || summariesDropped > 0) {
    reportCompatHack('reasoning-details-encrypted-or-summary-dropped', {
      model: request.model,
      field,
      encryptedDropped,
      summariesDropped,
    });
  }
}

/**
 * Inverse of the reasoning-content response transform: folds
 * OpenRouter-style `reasoning_details` back into the DeepSeek-style
 * `reasoning_content` string that upstreams like Friendli and Perplexity
 * expect on chat completions messages. The legacy OpenRouter `reasoning`
 * string is dropped because strict upstreams reject it as an unknown field.
 */
export function mapReasoningDetailsToReasoningContent(request: OpenRouterChatCompletionRequest) {
  mapReasoningDetailsToReasoningString(request, 'reasoning_content');
}

/**
 * Inverse of the reasoning response transform: folds OpenRouter-style
 * `reasoning_details` back into the plain `reasoning` string that upstreams
 * like Amazon Bedrock's mantle Chat Completions endpoint speak.
 */
export function mapReasoningDetailsToReasoning(request: OpenRouterChatCompletionRequest) {
  mapReasoningDetailsToReasoningString(request, 'reasoning');
}

const OPENCODE_SPECIFIC_PROPERTIES = ['description', 'usage', 'reasoningEffort'] as const;

export function scrubOpenCodeSpecificProperties(request: OpenRouterChatCompletionRequest) {
  const body = request as OpenCodeSpecificProperties;
  const removed = OPENCODE_SPECIFIC_PROPERTIES.filter(key => Object.hasOwn(body, key));
  delete body.description;
  delete body.usage;
  delete body.reasoningEffort;
  if (removed.length > 0) {
    reportCompatHack('opencode-specific-properties-removed', { model: request.model, removed });
  }
}

export function enableReasoningSummaries(request: GatewayRequest) {
  if (
    request.kind === 'messages' &&
    request.body.thinking &&
    (request.body.thinking.type === 'enabled' || request.body.thinking.type === 'adaptive') &&
    !request.body.thinking.display
  ) {
    request.body.thinking.display = 'summarized';
    reportCompatHack('messages-thinking-display-summarized', { model: request.body.model });
  }
  if (request.kind === 'responses' && !request.body.reasoning?.summary) {
    // Requested even without a reasoning object: Vercel omits summaries otherwise,
    // although models with mandatory reasoning (e.g. Muse Spark) still reason.
    request.body.reasoning = { ...request.body.reasoning, summary: 'auto' };
    reportCompatHack('responses-reasoning-summary-auto', { model: request.body.model });
  }
}
