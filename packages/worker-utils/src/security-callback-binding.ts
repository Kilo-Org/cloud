import { z } from 'zod';

export const SECURITY_CALLBACK_BINDING_TARGET = 'security-callback:binding';
export const SECURITY_CALLBACK_BINDING_PATH = '/_binding/security-callback';

export const SECURITY_ANALYSIS_CALLBACK_SCOPE = 'security-analysis-callback';
export const SECURITY_REMEDIATION_CALLBACK_SCOPE = 'security-remediation-callback';
export const SECURITY_ANALYSIS_ATTEMPT_PROOF_SCOPE = 'security-analysis-attempt-proof';

export const SECURITY_CALLBACK_TOKEN_HEADER = 'X-Callback-Token';
export const SECURITY_ANALYSIS_ATTEMPT_PROOF_HEADER = 'X-Security-Analysis-Attempt-Proof';
export const SECURITY_CALLBACK_TOKEN_HEADER_LOWER = SECURITY_CALLBACK_TOKEN_HEADER.toLowerCase();
export const SECURITY_ANALYSIS_ATTEMPT_PROOF_HEADER_LOWER =
  SECURITY_ANALYSIS_ATTEMPT_PROOF_HEADER.toLowerCase();

export const SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM = 'attempt';

export const SECURITY_ANALYSIS_CALLBACK_PATH = '/internal/security-analysis-callback';
export const SECURITY_REMEDIATION_CALLBACK_PATH = '/internal/security-remediation-callback';
export const SECURITY_ANALYSIS_WEB_CALLBACK_PATH = '/api/internal/security-analysis-callback';

export const SECURITY_ANALYSIS_CALLBACK_PATH_PATTERN = new RegExp(
  `^${SECURITY_ANALYSIS_CALLBACK_PATH}/([0-9a-fA-F-]+)$`
);
export const SECURITY_REMEDIATION_CALLBACK_PATH_PATTERN = new RegExp(
  `^${SECURITY_REMEDIATION_CALLBACK_PATH}/([0-9a-fA-F-]+)$`
);
export const SECURITY_ANALYSIS_WEB_CALLBACK_PATH_PATTERN = new RegExp(
  `^${SECURITY_ANALYSIS_WEB_CALLBACK_PATH}/[^/]+$`
);

export function securityAnalysisCallbackPath(resourceId: string): string {
  return `${SECURITY_ANALYSIS_CALLBACK_PATH}/${resourceId}`;
}

export function securityRemediationCallbackPath(resourceId: string): string {
  return `${SECURITY_REMEDIATION_CALLBACK_PATH}/${resourceId}`;
}

export function securityAnalysisWebCallbackPath(resourceId: string): string {
  return `${SECURITY_ANALYSIS_WEB_CALLBACK_PATH}/${resourceId}`;
}

function securityCallbackUrl(baseUrl: string, path: string, attemptProof: string): string {
  const query = `${SECURITY_CALLBACK_ATTEMPT_QUERY_PARAM}=${encodeURIComponent(attemptProof)}`;
  return `${baseUrl.replace(/\/$/, '')}${path}?${query}`;
}

export function buildSecurityAnalysisCallbackUrl(
  baseUrl: string,
  resourceId: string,
  attemptProof: string
): string {
  return securityCallbackUrl(baseUrl, securityAnalysisCallbackPath(resourceId), attemptProof);
}

export function buildSecurityRemediationCallbackUrl(
  baseUrl: string,
  resourceId: string,
  attemptProof: string
): string {
  return securityCallbackUrl(baseUrl, securityRemediationCallbackPath(resourceId), attemptProof);
}

export function securityCallbackResourceParts(
  resourceId: string,
  attemptProof: string
): readonly [string, string] {
  return [resourceId, attemptProof];
}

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
