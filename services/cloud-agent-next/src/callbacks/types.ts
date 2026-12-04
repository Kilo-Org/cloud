import type { CloudAgentFailureStage } from '@kilocode/worker-utils/cloud-agent-failure';
import type { ClientError } from '@kilocode/worker-utils/client-error';
import type { SafeFailureProjection } from '../session/safe-failure-projection.js';
import type { ModelNotFoundRuntimeDiagnostics } from '@kilocode/worker-utils/runtime-model-diagnostics';
import { ChildQuestionSchema } from '@kilocode/worker-utils/cloud-agent-child-callback';
import { z } from 'zod';
import type { SecurityCallbackAttempt } from '@kilocode/worker-utils/security-callback-binding';

export type CallbackTarget = {
  url: string;
  headers?: Record<string, string>;
  launchingSessionId?: string;
  securityCallback?: SecurityCallbackAttempt;
};

export type CallbackTextTruncation = {
  originalUtf8ByteLength: number;
  retainedUtf8ByteLength: number;
};

export type ExecutionCallbackPayload = {
  sessionId: string;
  cloudAgentSessionId: string;
  /** Deprecated compatibility alias for messageId. */
  executionId?: string;
  /** Message ID correlated with this execution. */
  messageId?: string;
  status: 'completed' | 'failed' | 'interrupted';
  errorMessage?: string;
  failure?: SafeFailureProjection;
  modelNotFoundRuntimeDiagnostics?: ModelNotFoundRuntimeDiagnostics;
  failureStage?: CloudAgentFailureStage;
  clientError?: ClientError;
  /** Present when errorMessage was shortened to fit the callback queue. */
  errorMessageTruncation?: CallbackTextTruncation;
  lastSeenBranch?: string;
  kiloSessionId?: string;
  /** Gate result reported by the agent when gate_threshold is active */
  gateResult?: 'pass' | 'fail';
  /**
   * Concatenated text of the latest assistant message at the time of callback.
   * Undefined when no assistant message has been recorded yet.
   */
  lastAssistantMessageText?: string;
  /** Partial chronological activity, at most 12,000 JS chars: assistant text and tool names/statuses only. */
  recentActivity?: string;
  /** Present when lastAssistantMessageText was omitted to fit the callback queue. */
  lastAssistantMessageTextTruncation?: CallbackTextTruncation;
  /**
   * Deterministic idempotency key based on messageId.
   * Receivers can use this to safely deduplicate retried callbacks after a
   * DO crash between queue.send() and callbackEnqueuedAt persistence.
   */
  idempotencyKey?: string;
};

export type CallbackJob = {
  target: CallbackTarget;
  payload: ExecutionCallbackPayload;
  webhookAuth?: 'sts' | 'legacy';
  /** Server-owned routing context. Persisted once so queue retries reuse the same parent turn. */
  parentSession?: { userId: string; messageId: string };
};

export const interactionCallbackJobSchema = z.object({
  type: z.literal('interaction'),
  target: z.object({ url: z.string() }),
  parentSession: z.object({ userId: z.string(), messageId: z.string() }),
  payload: z.object({ cloudAgentSessionId: z.string(), question: ChildQuestionSchema }),
});

export type InteractionCallbackJob = z.infer<typeof interactionCallbackJobSchema>;
export type CallbackQueueJob = CallbackJob | InteractionCallbackJob;
export type CallbackDeliveryIdentity = Pick<
  ExecutionCallbackPayload,
  'cloudAgentSessionId' | 'kiloSessionId' | 'messageId'
>;
