import { z } from 'zod';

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
