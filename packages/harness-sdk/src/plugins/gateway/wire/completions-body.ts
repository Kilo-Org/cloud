import type OpenAI from 'openai';
import type { Effort, ModelRequest } from '../../../core/model.js';
import type { PromptMessage, PromptPart } from '../../../core/prompt.js';
import type { ToolDefinition } from '../../../core/tool.js';
import { dataUri, resultText } from './parts.js';

/**
 * The OpenAI chat shape, with one extension for the effort.
 *
 * It marks no cache breakpoint. It used to send Anthropic's `cache_control` on
 * the last block, on the theory that the gateway would forward it to a provider
 * that reads it. Measured on 2026-09-04 against a prefix nobody had sent
 * before, twice for `openai/gpt-5.6-luna` and twice for
 * `anthropic/claude-haiku-4.5`: the second call read 12229 and 13630 cached
 * tokens, the same to the token with the breakpoint and without it. This shape
 * caches on whatever the gateway does, which is what `api-kind.ts` ranks it on.
 */
type CompletionsBody = Omit<OpenAI.Chat.ChatCompletionCreateParams, 'messages'> & {
  /** The OpenRouter reasoning field. It is not part of the OpenAI type. */
  readonly reasoning?: { readonly effort: Effort };
  readonly messages: readonly WireMessage[];
};

/**
 * A message, as this shape takes one.
 *
 * A tool result is a message of its own here, with a role of its own, where
 * both other shapes carry it as content inside a message. A call is a field on
 * the assistant's message rather than a block in it, for the same reason: this
 * shape was built before a message could hold anything but words.
 */
type WireMessage =
  | {
      readonly role: 'system' | 'user' | 'assistant';
      readonly content: string | readonly ContentBlock[];
      readonly tool_calls?: readonly CallBlock[];
      readonly reasoning_content?: string;
    }
  | { readonly role: 'tool'; readonly tool_call_id: string; readonly content: string };

type ContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string } };

/** A call, as this shape takes one. The arguments stay the text the model wrote. */
interface CallBlock {
  readonly id: string;
  readonly type: 'function';
  readonly function: { readonly name: string; readonly arguments: string };
}

interface CollectedParts {
  readonly content: ContentBlock[];
  readonly calls: CallBlock[];
  readonly results: WireMessage[];
}

/** Collects one part into the message's arrays, returning its reasoning text when kept. */
const collectPart = (
  part: PromptPart,
  collected: CollectedParts,
  keepReasoning: boolean
): string | undefined => {
  switch (part.kind) {
    case 'text':
    case 'image': {
      collected.content.push(
        'text' in part
          ? { type: 'text', text: part.text }
          : { type: 'image_url', image_url: { url: dataUri(part) } }
      );
      return undefined;
    }
    case 'toolCall': {
      collected.calls.push({
        id: part.callId,
        type: 'function',
        function: { name: part.name, arguments: part.arguments },
      });
      return undefined;
    }
    case 'toolResult': {
      collected.results.push({
        role: 'tool',
        tool_call_id: part.callId,
        content: resultText(part.body, part.failed),
      });
      return undefined;
    }
    case 'reasoning': {
      return keepReasoning ? part.text : undefined;
    }
    case 'redacted': {
      return undefined;
    }
  }
};

/**
 * One turn, as the messages this shape takes: what was said, then every result
 * it carried. A turn of nothing but results produces no message of its own,
 * because a message with no content is refused.
 *
 * A result is its own message here, one per result, and it must follow the
 * message that made the call. The turns arrive in order, so it does.
 *
 * There is no flag for a failed result, so the text says so instead.
 *
 * Reasoning is not content; direct assistant turns replay it as reasoning_content.
 */
const renderMessage = (message: PromptMessage, plainText = false): readonly WireMessage[] => {
  const collected: CollectedParts = { content: [], calls: [], results: [] };
  let reasoning: string | undefined = undefined;
  for (const part of message.parts) {
    const text = collectPart(part, collected, plainText && message.role === 'assistant');
    reasoning = text === undefined ? reasoning : (reasoning ?? '') + text;
  }
  const said: readonly WireMessage[] =
    collected.content.length === 0 && collected.calls.length === 0 && reasoning === undefined
      ? []
      : [
          {
            role: message.role,
            content:
              plainText && collected.content.every(part => part.type === 'text')
                ? collected.content.map(part => part.text).join('')
                : collected.content,
            ...(collected.calls.length === 0 ? {} : { tool_calls: collected.calls }),
            ...(reasoning === undefined ? {} : { reasoning_content: reasoning }),
          },
        ];
  return [...said, ...collected.results];
};

/** A tool, as this shape takes one: a function, wrapped in an envelope. */
const toolBlock = (tool: ToolDefinition): OpenAI.Chat.ChatCompletionTool => ({
  type: 'function',
  function: {
    name: tool.name,
    description: tool.description,
    parameters: { ...tool.parameters },
  },
});

const effortFields = (
  effort: Effort | undefined,
  remote: boolean
): Pick<CompletionsBody, 'reasoning' | 'reasoning_effort'> => {
  if (effort === undefined) {
    return {};
  }
  if (!remote) {
    return { reasoning: { effort } };
  }
  if (effort === 'max') {
    throw new Error('Unsupported reasoning effort');
  }
  return { reasoning_effort: effort };
};

const completionTokenFields = ['max_completion_tokens', 'max_tokens'] as const;

type CompletionTokenField = (typeof completionTokenFields)[number];

const defaultCompletionTokenField = 'max_completion_tokens' satisfies CompletionTokenField;

const toBody = (
  { prompt, model, maxTokens, effort, tools }: ModelRequest,
  remote = false,
  completionTokenField: CompletionTokenField = defaultCompletionTokenField
): unknown =>
  ({
    model,
    [remote ? completionTokenField : 'max_tokens']: maxTokens,
    stream: true,
    stream_options: { include_usage: true },
    ...effortFields(effort, remote),
    ...(tools === undefined || tools.length === 0 ? {} : { tools: tools.map(toolBlock) }),
    messages: [
      ...prompt.system.map(part => ({
        role: 'system' as const,
        content: remote ? part.text : [{ type: 'text' as const, text: part.text }],
      })),
      ...prompt.messages.flatMap(message => renderMessage(message, remote)),
    ],
  }) satisfies CompletionsBody;

const remoteCompletionsBody = (
  request: ModelRequest,
  completionTokenField: CompletionTokenField = defaultCompletionTokenField
): unknown => toBody(request, true, completionTokenField);

export {
  completionTokenFields,
  defaultCompletionTokenField,
  toBody,
  remoteCompletionsBody,
  type CompletionTokenField,
};
