import {
  parseRuntimeContinuation,
  type RuntimeContinuation,
  type StoredMessage,
} from '@kilocode/cloud-agent-sdk';

import { type MessageDeliveryStatement } from './message-failure-state';

export { parseRuntimeContinuation, RUNTIME_CONTINUATION_PROMPTS } from '@kilocode/cloud-agent-sdk';
export type { RuntimeContinuation, RuntimeContinuationReason } from '@kilocode/cloud-agent-sdk';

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
