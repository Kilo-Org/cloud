import { z } from 'zod';

export const SECURITY_CALLBACK_BINDING_TARGET = 'security-callback:binding';
export const SECURITY_CALLBACK_BINDING_PATH = '/_binding/security-callback';

/** The legacy HTTP callback wire contract shared by senders, receivers and routes. */
export const SECURITY_CALLBACK_TOKEN_HEADER = 'X-Callback-Token';
export const SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM = 'attempt';
export const SECURITY_ANALYSIS_CALLBACK_SCOPE = 'security-analysis-callback';
export const SECURITY_REMEDIATION_CALLBACK_SCOPE = 'security-remediation-callback';
export const SECURITY_ANALYSIS_ATTEMPT_PROOF_HEADER = 'X-Security-Analysis-Attempt-Proof';
export const SECURITY_ANALYSIS_ATTEMPT_PROOF_SCOPE = 'security-analysis-attempt-proof';
export const SECURITY_CALLBACK_WORKER_PATH_PREFIX = {
  analysis: '/internal/security-analysis-callback',
  remediation: '/internal/security-remediation-callback',
} as const;
export const SECURITY_ANALYSIS_CALLBACK_WEB_PATH_PREFIX =
  '/api/internal/security-analysis-callback';

export const SecurityCallbackAttemptSchema = z.strictObject({
  kind: z.enum(['analysis', 'remediation']),
  resourceId: z.uuid(),
  attemptProof: z.uuidv4(),
});

export type SecurityCallbackAttempt = z.infer<typeof SecurityCallbackAttemptSchema>;
export type SecurityCallbackKind = SecurityCallbackAttempt['kind'];

export const SECURITY_CALLBACK_SCOPES = {
  analysis: SECURITY_ANALYSIS_CALLBACK_SCOPE,
  remediation: SECURITY_REMEDIATION_CALLBACK_SCOPE,
} as const satisfies Record<SecurityCallbackKind, string>;

export function securityCallbackResourceParts(
  resourceId: string,
  attemptProof: string
): readonly [string, string] {
  return [resourceId, attemptProof];
}

export function securityCallbackWorkerPath(kind: SecurityCallbackKind, resourceId: string): string {
  return `${SECURITY_CALLBACK_WORKER_PATH_PREFIX[kind]}/${resourceId}`;
}

export function securityCallbackAttemptQuery(attemptToken: string): string {
  return `${SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM}=${encodeURIComponent(attemptToken)}`;
}

export type SecurityCallbackTarget = {
  url: typeof SECURITY_CALLBACK_BINDING_TARGET;
  securityCallback: SecurityCallbackAttempt;
};

export type SecurityCallbackDelivery = {
  target: SecurityCallbackAttempt;
  payload: unknown;
};
