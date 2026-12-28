import {
  ExecutionCallbackPayloadSchema,
  CallbackTextTruncationSchema,
  type CallbackTextTruncation,
  type ExecutionCallbackPayload,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { isWorkspaceCallbackTargetUrl } from '@kilocode/worker-utils/cloud-agent-authority';
import { ChildQuestionSchema } from '@kilocode/worker-utils/cloud-agent-child-callback';
import {
  SECURITY_CALLBACK_BINDING_TARGET,
  SecurityCallbackAttemptSchema,
  type SecurityCallbackAttempt,
} from '@kilocode/worker-utils/security-callback-binding';
import { z } from 'zod';
import {
  parseQueueTraceContext,
  toQueueTraceCarrier,
  type QueueTraceCarrier,
} from '../../../../packages/ai-gateway-secure-proxy-contracts/src/trace';
import { isCanonicalMessageId } from '../shared/message-id.js';

export {
  ExecutionCallbackPayloadSchema,
  CallbackTextTruncationSchema,
  type CallbackTextTruncation,
  type ExecutionCallbackPayload,
};

export const CallbackTargetSchema = z
  .object({
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
    launchingSessionId: z.string().optional(),
    securityCallback: SecurityCallbackAttemptSchema.optional(),
  })
  .refine(
    target =>
      target.url === SECURITY_CALLBACK_BINDING_TARGET
        ? target.securityCallback !== undefined &&
          target.headers === undefined &&
          target.launchingSessionId === undefined
        : target.securityCallback === undefined,
    'Invalid security callback binding target'
  );

export type CallbackTarget = {
  url: string;
  headers?: Record<string, string>;
  launchingSessionId?: string;
  securityCallback?: SecurityCallbackAttempt;
};

export type CallbackJob = {
  target: CallbackTarget;
  payload: ExecutionCallbackPayload;
  webhookAuth?: 'sts' | 'legacy';
  /** Server-owned routing context. Persisted once so queue retries reuse the same parent turn. */
  parentSession?: { userId: string; messageId: string };
  /** Validated W3C trace carrier propagated across the callback queue hop. */
  trace_context?: QueueTraceCarrier['trace_context'];
};

export const CallbackJobSchema: z.ZodType<CallbackJob> = z
  .object({
    target: CallbackTargetSchema.passthrough(),
    payload: ExecutionCallbackPayloadSchema.passthrough(),
    webhookAuth: z.enum(['sts', 'legacy']).optional(),
    /** Server-owned routing context. Persisted once so queue retries reuse the same parent turn. */
    parentSession: z
      .object({
        userId: z.string().min(1),
        messageId: z.string().refine(isCanonicalMessageId),
      })
      .passthrough()
      .optional(),
    trace_context: z
      .unknown()
      .transform(raw => toQueueTraceCarrier(parseQueueTraceContext(raw)).trace_context)
      .optional(),
  })
  .refine(job => !isWorkspaceCallbackTargetUrl(job.target.url) || job.parentSession !== undefined, {
    message: 'Workspace callback target requires valid parentSession routing context',
    path: ['parentSession'],
  })
  .passthrough();

export const interactionCallbackJobSchema = z.object({
  type: z.literal('interaction'),
  target: z.object({ url: z.string() }),
  parentSession: z.object({ userId: z.string(), messageId: z.string() }),
  payload: z.object({ cloudAgentSessionId: z.string(), question: ChildQuestionSchema }),
});

export type InteractionCallbackJob = z.infer<typeof interactionCallbackJobSchema>;
export type CallbackQueueJob = CallbackJob | InteractionCallbackJob;

/** The queue name inside the provenance signature; the same for every deployment. */
export const CALLBACK_PROVENANCE_QUEUE = 'callback';
/** A queued job, with this Worker's signature over the rest of the body once a key is deployed. */
export type CallbackQueueMessage = CallbackQueueJob & { provenance?: string };
export type CallbackDeliveryIdentity = Pick<
  ExecutionCallbackPayload,
  'cloudAgentSessionId' | 'kiloSessionId' | 'messageId'
>;
