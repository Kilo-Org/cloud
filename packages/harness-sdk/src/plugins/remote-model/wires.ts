import type { ApiKind } from '../../core/catalog.js';
import { completionsWire } from '../gateway/wire/completions.js';
import { remoteCompletionsBody } from '../gateway/wire/completions-body.js';
import {
  type ChatFields,
  type IndexedChatCallEvent,
  isChatFields,
  isChatRefusal,
  isIndexedChatCall,
} from '../gateway/wire/events-chat.js';
import { isIndexedMessageCall } from '../gateway/wire/events-messages.js';
import {
  type IndexedResponseCall,
  isIndexedResponseCall,
  isResponsesFailure,
  isResponsesRefusal,
} from '../gateway/wire/events-responses.js';
import { messagesWire } from '../gateway/wire/messages.js';
import { responsesWire } from '../gateway/wire/responses.js';
import { isFailure, type Wire, type WirePart } from '../gateway/wire/wire.js';
import type { RemoteModelConfig } from './index.js';

const chatToolParts = (calls: IndexedChatCallEvent): WirePart[] =>
  (calls.choices[0]?.delta.tool_calls ?? []).map(call => {
    const key = String(call.index);
    const text = call.function?.arguments ?? '';
    const name = call.function?.name ?? '';
    const id = call.id ?? undefined;
    return id === undefined
      ? { kind: 'callArguments', key, text, name }
      : { kind: 'callStart', key, id, name, text };
  });

const chatTextParts = (
  delta: ChatFields['choices'][number]['delta'] | undefined,
  refusal: string | undefined
): WirePart[] => {
  const content = delta?.content ?? undefined;
  const thought = delta?.reasoning ?? delta?.reasoning_content ?? undefined;
  return [
    ...(content !== undefined && content.length > 0
      ? [{ kind: 'delta' as const, text: content }]
      : []),
    ...(thought === undefined ? [] : [{ kind: 'reasoning' as const, text: thought }]),
    ...(refusal === undefined ? [] : [{ kind: 'delta' as const, text: refusal }]),
  ];
};

const chatParts = (event: unknown): readonly WirePart[] | undefined => {
  const calls = isIndexedChatCall(event) ? event : undefined;
  const refusal = isChatRefusal(event) ? event.choices[0]?.delta.refusal : undefined;
  const delta = isChatFields(event) ? event.choices[0]?.delta : undefined;
  const mixed =
    delta?.content !== undefined &&
    delta.content !== null &&
    (delta.reasoning ?? delta.reasoning_content ?? undefined) !== undefined;
  if (calls === undefined && refusal === undefined && !mixed) {
    return undefined;
  }
  return [...chatTextParts(delta, refusal), ...(calls === undefined ? [] : chatToolParts(calls))];
};

const responseToolPart = (event: IndexedResponseCall): WirePart => {
  const key = String(event.output_index);
  switch (event.type) {
    case 'response.output_item.added': {
      return {
        kind: 'callStart',
        key,
        id: event.item.call_id,
        name: event.item.name,
        text: event.item.arguments ?? '',
      };
    }
    case 'response.function_call_arguments.delta': {
      return { kind: 'callArguments', key, text: event.delta };
    }
    case 'response.output_item.done': {
      return { kind: 'callEnd', key };
    }
  }
};

const responseParts = (event: unknown): readonly WirePart[] | undefined => {
  if (isIndexedResponseCall(event)) {
    return [responseToolPart(event)];
  }
  if (isResponsesRefusal(event)) {
    return [{ kind: 'delta', text: event.delta }];
  }
  return undefined;
};

const messageParts = (event: unknown): readonly WirePart[] | undefined => {
  if (!isIndexedMessageCall(event)) {
    return undefined;
  }
  const key = String(event.index);
  switch (event.type) {
    case 'content_block_start': {
      const { input } = event.content_block;
      const text =
        input === undefined || Object.keys(input).length === 0 ? '' : JSON.stringify(input);
      return [
        {
          kind: 'callStart',
          key,
          id: event.content_block.id,
          name: event.content_block.name,
          text,
        },
      ];
    }
    case 'content_block_delta': {
      return [{ kind: 'callArguments', key, text: event.delta.partial_json }];
    }
    case 'content_block_stop': {
      return [{ kind: 'callEnd', key, emptyArguments: '{}' }];
    }
  }
};

const protocols: Readonly<
  Record<
    ApiKind,
    {
      readonly wire: Wire;
      readonly path: string;
      readonly parts: (event: unknown) => readonly WirePart[] | undefined;
    }
  >
> = {
  chat_completions: { wire: completionsWire, path: '/chat/completions', parts: chatParts },
  responses: { wire: responsesWire, path: '/responses', parts: responseParts },
  messages: { wire: messagesWire, path: '/messages', parts: messageParts },
};

/** Reuse Kilo's readers; direct providers additionally address concurrent tools by index. */
const remoteWireFor = (
  kind: ApiKind,
  completionTokenField?: RemoteModelConfig['completionTokenField']
): Wire => {
  const protocol = protocols[kind];
  const shared = protocol.wire;
  let refused = false;
  return {
    path: protocol.path,
    toBody:
      kind === 'chat_completions'
        ? request => remoteCompletionsBody(request, completionTokenField)
        : shared.toBody,
    toDelta: shared.toDelta,
    isFailure: event => isFailure(event) || (kind === 'responses' && isResponsesFailure(event)),
    toParts: protocol.parts,
    toUsage: shared.toUsage,
    ...(shared.toModel === undefined ? {} : { toModel: shared.toModel }),
    toStop: event => {
      if (
        (kind === 'responses' && isResponsesRefusal(event) && event.delta.length > 0) ||
        (kind === 'chat_completions' &&
          isChatRefusal(event) &&
          (event.choices[0]?.delta.refusal.length ?? 0) > 0)
      ) {
        refused = true;
      }
      return refused ? 'refusal' : shared.toStop(event);
    },
  };
};

export { remoteWireFor };
