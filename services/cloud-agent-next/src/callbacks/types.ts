import type {
  CallbackTextTruncation,
  ExecutionCallbackPayload,
} from '@kilocode/worker-utils/cloud-agent-next-client';
import { ChildQuestionSchema } from '@kilocode/worker-utils/cloud-agent-child-callback';
import { z } from 'zod';
import type { SecurityCallbackAttempt } from '@kilocode/worker-utils/security-callback-binding';

export type { CallbackTextTruncation, ExecutionCallbackPayload };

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
