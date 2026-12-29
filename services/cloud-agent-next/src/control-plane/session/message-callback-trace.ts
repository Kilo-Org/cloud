import {
  parseQueueTraceContext,
  toQueueTraceCarrier,
} from '../../../../../packages/ai-gateway-secure-proxy-contracts/src/trace';
import type { CallbackQueueTraceContext } from '../../callbacks/types.js';

const MESSAGE_CALLBACK_TRACE_PREFIX = 'callback_message_trace:';

type CallbackTraceStorage = Pick<DurableObjectStorage, 'kv'>;

function messageCallbackTraceKey(messageId: string): string {
  return `${MESSAGE_CALLBACK_TRACE_PREFIX}${messageId}`;
}

/**
 * Validate and canonicalize a callback trace carrier. A malformed traceparent drops the whole
 * carrier; a malformed tracestate drops only itself while preserving a valid traceparent.
 */
export function parseCallbackTraceContext(raw: unknown): CallbackQueueTraceContext | undefined {
  const parsed = parseQueueTraceContext(raw);
  if (parsed === undefined) return undefined;
  const carrier = toQueueTraceCarrier(parsed).trace_context;
  return carrier;
}

/** Persist the callback trace carrier associated with one admitted message. */
export function storeMessageCallbackTrace(
  storage: CallbackTraceStorage,
  messageId: string,
  raw: unknown
): void {
  const carrier = parseCallbackTraceContext(raw);
  if (carrier !== undefined) {
    storage.kv.put(messageCallbackTraceKey(messageId), carrier);
  }
}

/** Remove and return the callback trace carrier associated with one message. */
export function takeMessageCallbackTrace(
  storage: CallbackTraceStorage,
  messageId: string
): CallbackQueueTraceContext | undefined {
  const key = messageCallbackTraceKey(messageId);
  const raw = storage.kv.get(key);
  if (raw === undefined) return undefined;
  storage.kv.delete(key);
  return parseCallbackTraceContext(raw);
}

/** Drop the callback trace carrier associated with one message. */
export function clearMessageCallbackTrace(storage: CallbackTraceStorage, messageId: string): void {
  storage.kv.delete(messageCallbackTraceKey(messageId));
}
