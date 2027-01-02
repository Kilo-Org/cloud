import { type StoredMessage } from '@kilocode/cloud-agent-sdk';

import {
  childSessionCallbackCopyText,
  parseChildSessionCallbackMessage,
} from './child-session-callback';
import { collectCopyableText, messageTextParts } from './collect-copyable-text';
import { type MessageDeliveryStatement } from './message-failure-state';
import { parseRuntimeContinuationMessage } from './runtime-continuation';

/**
 * Resolves the message's own copy text from one shared rule set:
 * - A confirmed runtime continuation is synthetic transport wording, so it has
 *   no copy text.
 * - A child-session callback row copies its result or failure copy rather than
 *   the generated wrapper and JSON.
 * - Any other message copies only its own prose; reasoning and tool parts stay
 *   in the selectable text view.
 */
export function resolveMessageCopyText(
  message: Pick<StoredMessage, 'info' | 'parts'>,
  deliveryState?: Pick<MessageDeliveryStatement, 'status'>
): string | null {
  if (parseRuntimeContinuationMessage(message, deliveryState) !== null) {
    return null;
  }
  const callback = parseChildSessionCallbackMessage(message);
  const text = callback
    ? (childSessionCallbackCopyText(callback) ?? '')
    : collectCopyableText({ parts: messageTextParts(message.parts) });
  return text.length > 0 ? text : null;
}
