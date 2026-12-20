import type { ModelUsage, StopReason } from '../../../core/model.js';
import { type ReasoningSeal, toBody } from './responses-body.js';
import { stopFrom, type Wire, type WirePart } from './wire.js';
import { costOf, readCached } from './usage.js';
import {
  type ResponsesCounts,
  isResponsesCallArguments,
  isResponsesCallEnd,
  isResponsesCallStart,
  isResponsesCompleted,
  isResponsesDelta,
  isResponsesEnd,
  isResponsesModel,
  isResponsesReasoning,
  isResponsesReasoningDone,
} from './events-responses.js';

/**
 * Why this shape says the model stopped. A finished response says so in its
 * status; an unfinished one names the wall it hit.
 */
const incompleteReasons: Readonly<Record<string, StopReason>> = {
  max_output_tokens: 'maxTokens',
  content_filter: 'refusal',
};

const asIncomplete = stopFrom(incompleteReasons);

const asStop = (status: string | null | undefined, reason: string | null | undefined): StopReason =>
  status === 'completed' ? 'end' : (asIncomplete(reason) ?? 'unknown');

const readUsage = (usage: ResponsesCounts): Partial<ModelUsage> => ({
  ...readCached(
    usage.input_tokens,
    usage.output_tokens,
    usage.input_tokens_details?.cached_tokens ?? 0
  ),
  ...costOf(usage),
});

const toDelta = (event: unknown): WirePart | undefined => {
  if (isResponsesDelta(event)) {
    return { kind: 'delta', text: event.delta };
  }
  if (isResponsesReasoning(event)) {
    return { kind: 'reasoning', text: event.delta };
  }
  if (!isResponsesReasoningDone(event)) {
    return toCall(event);
  }
  const seal: ReasoningSeal = {
    id: event.item.id,
    encrypted_content: event.item.encrypted_content,
  };
  return { kind: 'reasoning', text: '', signature: JSON.stringify(seal) };
};

/** The three frames of a tool call, kept apart from the per-token path above. */
const toCall = (event: unknown): WirePart | undefined => {
  if (isResponsesCallStart(event)) {
    return { kind: 'callStart', id: event.item.call_id, name: event.item.name };
  }
  if (isResponsesCallArguments(event)) {
    return { kind: 'callArguments', text: event.delta };
  }
  return isResponsesCallEnd(event) ? { kind: 'callEnd' } : undefined;
};

const toUsage = (event: unknown): Partial<ModelUsage> | undefined =>
  isResponsesCompleted(event) ? readUsage(event.response.usage) : undefined;

const toModel = (event: unknown): string | undefined =>
  isResponsesModel(event) && event.response.model.length > 0 ? event.response.model : undefined;

const toStop = (event: unknown): StopReason | undefined =>
  isResponsesEnd(event)
    ? asStop(
        event.response.status ?? (event.type === 'response.completed' ? 'completed' : undefined),
        event.response.incomplete_details?.reason
      )
    : undefined;

const responsesWire: Wire = {
  path: '/api/gateway/v1/responses',
  toBody,
  toDelta,
  toUsage,
  toModel,
  toStop,
};

export { responsesWire };
