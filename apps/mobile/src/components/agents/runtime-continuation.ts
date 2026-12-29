import { type Part, type StoredMessage } from '@kilocode/cloud-agent-sdk';

import { type MessageDeliveryStatement } from './message-failure-state';
import { isTextPart } from './part-types';

export type RuntimeContinuationReason = 'interrupted' | 'restarted' | 'output-limit';

export type RuntimeContinuation = {
  reason: RuntimeContinuationReason;
  text: string;
};

/**
 * Exact synthetic prompts the kilo2 runtime publishes to continue a turn
 * (pinned CLI 0.0.0-v2-104). The runtime gives them no distinguishing
 * metadata, so the text is the only signal; match it exactly and only on a
 * synthetic part so typed or pasted user text keeps the user bubble.
 */
export const RUNTIME_CONTINUATION_PROMPTS = {
  interrupted:
    'The previous response was interrupted. Continue from where you left off without repeating completed content.',
  restarted:
    'The server restarted while you were working. Continue from where you left off without repeating completed work.',
  'output-limit':
    'Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces.',
} satisfies Record<RuntimeContinuationReason, string>;

const PROMPT_REASONS = new Map<string, RuntimeContinuationReason>([
  [RUNTIME_CONTINUATION_PROMPTS.interrupted, 'interrupted'],
  [RUNTIME_CONTINUATION_PROMPTS.restarted, 'restarted'],
  [RUNTIME_CONTINUATION_PROMPTS['output-limit'], 'output-limit'],
]);

export function parseRuntimeContinuation(parts: readonly Part[]): RuntimeContinuation | null {
  const visible = parts.filter(part => !(isTextPart(part) && part.ignored === true));
  const part = visible[0];
  if (visible.length !== 1 || part === undefined || !isTextPart(part)) {
    return null;
  }
  if (part.synthetic !== true) {
    return null;
  }
  const text = part.text.trim();
  const reason = PROMPT_REASONS.get(text);
  return reason === undefined ? null : { reason, text };
}

/**
 * Reads a stored user message as a runtime continuation. Only a confirmed,
 * delivered user row can be one: unconfirmed optimistic rows, queued rows, and
 * messages with extra visible parts or attachments keep their normal bubble.
 */
export function parseRuntimeContinuationMessage(
  message: Pick<StoredMessage, 'info' | 'parts'>,
  deliveryState?: Pick<MessageDeliveryStatement, 'status'>
): RuntimeContinuation | null {
  if (message.info.role !== 'user') {
    return null;
  }
  if (message.info.synthetic === true) {
    return null;
  }
  if (deliveryState?.status === 'queued') {
    return null;
  }
  return parseRuntimeContinuation(message.parts);
}
