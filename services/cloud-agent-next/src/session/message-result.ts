import type { CloudAgentMessageResultStatus } from '@kilocode/session-ingest-contracts';
import type { SessionMessageCompletionSource } from '../shared/session-message-state.js';
import type {
  SessionMessageFailureCode,
  SessionMessageFailureStage,
} from './session-message-state.js';
import type { SafeFailureProjection } from './safe-failure-projection.js';

export type SafeMessageResultFailure = SafeFailureProjection & {
  stage: SessionMessageFailureStage;
  code: SessionMessageFailureCode;
  retryable: boolean;
};

export type SafeMessageResultPreparation = {
  status: 'running' | 'completed' | 'failed';
  failedStepLabel?: string;
  reason?: string;
};

export type SafeMessageResult = {
  messageId: string;
  status: CloudAgentMessageResultStatus;
  createdAt: number;
  queuedAt?: number;
  acceptedAt?: number;
  terminalAt?: number;
  completionSource?: SessionMessageCompletionSource;
  failure?: SafeMessageResultFailure;
  gateResult?: 'pass' | 'fail';
  branch?: string;
  preparation?: SafeMessageResultPreparation;
};

export type SafeMessageResultResponse = SafeMessageResult & {
  cloudAgentSessionId: string;
  assistant?: {
    messageId: string;
    text?: string;
  };
};

export type MessageResultRPCResponse =
  | { type: 'session-not-found' }
  | { type: 'message-not-found' }
  | { type: 'state-invalid' }
  | { type: 'found'; result: SafeMessageResultResponse };

/** The hosted turn read: the exact or latest turn, or a clear empty-session result. */
export type TurnResultRPCResponse = MessageResultRPCResponse | { type: 'no-turn' };

export type TurnMessageSelection<T> =
  | { type: 'selected'; message: T }
  | { type: 'no-turn' }
  | { type: 'message-not-found' };

/**
 * The one turn selection rule for status/result reads: the exact submitted
 * message when one is named, otherwise the latest durably submitted turn. The
 * stored message list is the durable admission record and keeps submission
 * order, so a queued or accepted turn is already a turn; no transcript order,
 * workspace activity or running execution decides it.
 */
export function selectTurnMessage<T extends { messageId: string }>(
  messages: readonly T[],
  messageId?: string
): TurnMessageSelection<T> {
  if (messageId !== undefined) {
    const message = messages.find(candidate => candidate.messageId === messageId);
    return message === undefined ? { type: 'message-not-found' } : { type: 'selected', message };
  }
  const latest = messages.at(-1);
  return latest === undefined ? { type: 'no-turn' } : { type: 'selected', message: latest };
}
