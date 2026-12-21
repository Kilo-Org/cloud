import { z } from 'zod';
import { CloudAgentCallbackFailureSchema } from './cloud-agent-failure';

export const SECURITY_CALLBACK_BINDING_TARGET = 'security-callback:binding';
export const SECURITY_CALLBACK_BINDING_PATH = '/_binding/security-callback';

export const SecurityCallbackAttemptSchema = z.strictObject({
  kind: z.enum(['analysis', 'remediation']),
  resourceId: z.uuid(),
  attemptProof: z.uuidv4(),
});

export type SecurityCallbackAttempt = z.infer<typeof SecurityCallbackAttemptSchema>;

export type SecurityCallbackTarget = {
  url: typeof SECURITY_CALLBACK_BINDING_TARGET;
  securityCallback: SecurityCallbackAttempt;
};

export type SecurityCallbackDelivery = {
  target: SecurityCallbackAttempt;
  payload: unknown;
};

export const SecurityAnalysisCallbackPayloadSchema = z.object({
  sessionId: z.string().min(1),
  cloudAgentSessionId: z.string().min(1),
  executionId: z.string().min(1),
  status: z.enum(['completed', 'failed', 'interrupted']),
  errorMessage: z.string().optional(),
  failure: CloudAgentCallbackFailureSchema,
  kiloSessionId: z.string().optional(),
  lastSeenBranch: z.string().optional(),
  lastAssistantMessageText: z.string().optional(),
});

export type SecurityAnalysisCallbackPayload = z.infer<typeof SecurityAnalysisCallbackPayloadSchema>;
