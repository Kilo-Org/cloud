import {
  BENCHMARK_CASE_CAPABILITY_SCOPE,
  BENCHMARK_CASE_CLOCK_SKEW_MS,
  BENCHMARK_CASE_HEADER,
  BENCHMARK_CASE_MAX_ENCODED_LENGTH,
  BENCHMARK_CASE_RESULT_HEADER,
  BENCHMARK_CASE_RESULT_SCOPE,
  BENCHMARK_CASE_TTL_MS,
  BenchmarkCaseInvocationSchema,
  BenchmarkCaseResultClaimSchema,
  benchmarkCaseCapabilityParts,
  type BenchmarkCaseInvocation,
  type BenchmarkCaseResultClaim,
} from '@kilocode/auto-routing-contracts';
import { base64urlToBytes, bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { deriveCallbackToken, verifyCallbackToken } from '@kilocode/worker-utils/callback-token';

export {
  BENCHMARK_CASE_HEADER,
  BENCHMARK_CASE_RESULT_HEADER,
  BENCHMARK_CASE_RESULT_SCOPE,
  BenchmarkCaseResultClaimSchema,
  type BenchmarkCaseResultClaim,
};
export const BENCHMARK_CASE_CAPABILITY_TTL_MS = BENCHMARK_CASE_TTL_MS;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const AUTHORIZATION_SCHEME = 'Bearer';
const AUTHORIZATION_PREFIX_LENGTH = AUTHORIZATION_SCHEME.length + 1;

function decodeSignedHeader(headers: Headers, header: string) {
  const encoded = headers.get(header);
  const authorization = headers.get('authorization');
  if (
    !encoded ||
    encoded.length > BENCHMARK_CASE_MAX_ENCODED_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(encoded) ||
    !authorization ||
    !authorization.startsWith(AUTHORIZATION_SCHEME) ||
    authorization[AUTHORIZATION_SCHEME.length] !== ' '
  )
    return null;
  try {
    return {
      decoded: JSON.parse(utf8.decode(base64urlToBytes(encoded))) as unknown,
      token: authorization.slice(AUTHORIZATION_PREFIX_LENGTH),
    };
  } catch {
    return null;
  }
}

export async function issueCaseInferenceCapability(
  secret: string,
  invocation: BenchmarkCaseInvocation
): Promise<{ authorization: string; invocationHeader: string }> {
  const token = await deriveCallbackToken({
    secret,
    scope: BENCHMARK_CASE_CAPABILITY_SCOPE,
    resourceParts: benchmarkCaseCapabilityParts(invocation),
  });
  return {
    authorization: `Bearer ${token}`,
    invocationHeader: bytesToBase64url(new TextEncoder().encode(JSON.stringify(invocation))),
  };
}

type SignedCapability<T> = {
  header: string;
  schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } };
  scope: string;
  timestamp: (value: T) => number;
  resourceParts: (value: T) => string[];
};

async function verifySignedCapability<T>(
  secrets: readonly string[],
  headers: Headers,
  now: number,
  capability: SignedCapability<T>
): Promise<T | null> {
  const signed = decodeSignedHeader(headers, capability.header);
  if (!signed) return null;
  const parsed = capability.schema.safeParse(signed.decoded);
  if (!parsed.success) return null;
  if (
    capability.timestamp(parsed.data) > now + BENCHMARK_CASE_CLOCK_SKEW_MS ||
    now - capability.timestamp(parsed.data) >= BENCHMARK_CASE_TTL_MS
  )
    return null;

  for (const secret of secrets) {
    // The same nonblank check `verifyCallbackToken` applies to a secret, on the exact bytes.
    if (secret.trim().length === 0) continue;
    if (
      await verifyCallbackToken({
        secret,
        token: signed.token,
        scope: capability.scope,
        resourceParts: capability.resourceParts(parsed.data),
      })
    )
      return parsed.data;
  }
  return null;
}

/**
 * Verifies a capability against the configured signing secrets, skipping a blank value with the
 * same check `verifyCallbackToken` applies. The route configures only the dedicated
 * `BENCHMARK_CASE_CAPABILITY_SECRET`; the shared `INTERNAL_API_SECRET` is the non-production
 * legacy gateway arm's assignment signing key and never a capability verifier.
 */
export async function verifyCaseInferenceCapability(
  secrets: readonly string[],
  headers: Headers,
  now = Date.now()
): Promise<BenchmarkCaseInvocation | null> {
  return verifySignedCapability(secrets, headers, now, {
    header: BENCHMARK_CASE_HEADER,
    schema: BenchmarkCaseInvocationSchema,
    scope: BENCHMARK_CASE_CAPABILITY_SCOPE,
    timestamp: invocation => invocation.startedAt,
    resourceParts: benchmarkCaseCapabilityParts,
  });
}

export function benchmarkCaseResultCapabilityParts(claim: BenchmarkCaseResultClaim): string[] {
  return [
    claim.runId,
    claim.model,
    claim.variant,
    String(claim.rep),
    claim.caseId,
    claim.token,
    String(claim.attemptStartedAt),
  ];
}

export async function issueCaseResultCapability(
  secret: string,
  claim: BenchmarkCaseResultClaim
): Promise<{ authorization: string; claimHeader: string }> {
  const claimHeader = bytesToBase64url(new TextEncoder().encode(JSON.stringify(claim)));
  if (claimHeader.length > BENCHMARK_CASE_MAX_ENCODED_LENGTH) {
    throw new Error('Case result claim exceeds the maximum encoded header length');
  }
  const token = await deriveCallbackToken({
    secret,
    scope: BENCHMARK_CASE_RESULT_SCOPE,
    resourceParts: benchmarkCaseResultCapabilityParts(claim),
  });
  return {
    authorization: `Bearer ${token}`,
    claimHeader,
  };
}

export async function verifyCaseResultCapability(
  secrets: readonly string[],
  headers: Headers,
  now = Date.now()
): Promise<BenchmarkCaseResultClaim | null> {
  return verifySignedCapability(secrets, headers, now, {
    header: BENCHMARK_CASE_RESULT_HEADER,
    schema: BenchmarkCaseResultClaimSchema,
    scope: BENCHMARK_CASE_RESULT_SCOPE,
    timestamp: claim => claim.attemptStartedAt,
    resourceParts: benchmarkCaseResultCapabilityParts,
  });
}
