import {
  BALANCE_BYPASS_AUTHORIZATION_HEADER,
  GIT_TOKEN_USER_ASSERTION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from './internal-auth-observation';

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-aws-ec2-metadata-token',
  'x-amz-security-token',
  'cf-access-client-secret',
  'cf-access-jwt-assertion',
  'x-kilo-egress-identity',
  'x-kilo-egress-credential',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-kilo-briefing-settlement',
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  GIT_TOKEN_USER_ASSERTION_HEADER,
  BALANCE_BYPASS_AUTHORIZATION_HEADER,
  'x-gitlab-token',
  'private-token',
  'x-hub-signature',
  'x-hub-signature-256',
  // Vercel adds the function's OIDC token to every incoming request.
  'x-vercel-oidc-token',
  'x-vercel-protection-bypass',
]);

/**
 * Returns a shallow copy of the headers record with auth-bearing header
 * values replaced by `"[REDACTED]"`. Matching is case-insensitive.
 *
 * Pass `extraHeaders` to redact additional header names beyond the
 * built-in allowlist (e.g. custom webhook auth headers).
 */
export function redactSensitiveHeaders(
  headers: Record<string, string>,
  extraHeaders?: readonly string[]
): Record<string, string> {
  const sensitive = extraHeaders
    ? new Set([...SENSITIVE_HEADERS, ...extraHeaders.map(h => h.toLowerCase())])
    : SENSITIVE_HEADERS;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    result[key] = sensitive.has(key.toLowerCase()) ? '[REDACTED]' : value;
  }
  return result;
}
