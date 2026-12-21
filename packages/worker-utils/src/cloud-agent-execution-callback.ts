import { z } from 'zod';
import {
  CloudAgentCallbackFailureSchema,
  CloudAgentFailureStageSchema,
} from './cloud-agent-failure.js';
import { ClientErrorSchema } from './client-error.js';

export const CallbackTextTruncationSchema = z.looseObject({
  originalUtf8ByteLength: z.number().int().nonnegative(),
  retainedUtf8ByteLength: z.number().int().nonnegative(),
});

export type CallbackTextTruncation = z.infer<typeof CallbackTextTruncationSchema>;

export const ExecutionCallbackStatusSchema = z.enum(['completed', 'failed', 'interrupted']);

export type ExecutionCallbackStatus = z.infer<typeof ExecutionCallbackStatusSchema>;

const ModelNotFoundRuntimeDiagnosticsSchema = z.looseObject({
  requestedModel: z.string(),
  availableModelCount: z.number().int().nonnegative(),
  availableModels: z.array(z.string()),
  suggestedModels: z.array(z.string()),
  suggestionSource: z.enum(['fuzzy', 'first-five', 'none']),
});

/**
 * Canonical wire contract for cloud-agent-next execution callbacks.
 *
 * Loose object on purpose: receivers re-serialize this payload across rolling
 * deployments, so unknown fields from a newer producer must survive forwarding.
 */
export const ExecutionCallbackPayloadSchema = z.looseObject({
  sessionId: z.string(),
  cloudAgentSessionId: z.string(),
  /** Deprecated compatibility alias for messageId. */
  executionId: z.string().optional(),
  /** Message ID correlated with this execution. */
  messageId: z.string().optional(),
  status: ExecutionCallbackStatusSchema,
  errorMessage: z.string().optional(),
  failure: CloudAgentCallbackFailureSchema,
  modelNotFoundRuntimeDiagnostics: ModelNotFoundRuntimeDiagnosticsSchema.optional(),
  failureStage: CloudAgentFailureStageSchema.optional(),
  clientError: ClientErrorSchema.optional(),
  /** Present when errorMessage was shortened to fit the callback queue. */
  errorMessageTruncation: CallbackTextTruncationSchema.optional(),
  lastSeenBranch: z.string().optional(),
  kiloSessionId: z.string().optional(),
  /** Gate result reported by the agent when gate_threshold is active */
  gateResult: z.enum(['pass', 'fail']).optional(),
  /**
   * Concatenated text of the latest assistant message at the time of callback.
   * Undefined when no assistant message has been recorded yet.
   */
  lastAssistantMessageText: z.string().optional(),
  /** Partial chronological activity, at most 12,000 JS chars: assistant text and tool names/statuses only. */
  recentActivity: z.string().optional(),
  /** Present when lastAssistantMessageText was omitted to fit the callback queue. */
  lastAssistantMessageTextTruncation: CallbackTextTruncationSchema.optional(),
  /**
   * Deterministic idempotency key based on messageId.
   * Receivers can use this to safely deduplicate retried callbacks after a
   * DO crash between queue.send() and callbackEnqueuedAt persistence.
   */
  idempotencyKey: z.string().optional(),
});

export type ExecutionCallbackPayload = z.infer<typeof ExecutionCallbackPayloadSchema>;
