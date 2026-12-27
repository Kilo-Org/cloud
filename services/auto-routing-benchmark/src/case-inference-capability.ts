import * as z from 'zod';
import {
  BENCHMARK_CASE_CAPABILITY_SCOPE,
  BENCHMARK_CASE_CLOCK_SKEW_MS,
  BENCHMARK_CASE_HEADER,
  BENCHMARK_CASE_MAX_ENCODED_LENGTH,
  BENCHMARK_CASE_RESULT_HEADER,
  BENCHMARK_CASE_RESULT_SCOPE,
  BENCHMARK_CASE_TTL_MS,
  BenchmarkCaseIdentitySchema,
  BenchmarkCaseInvocationSchema,
  benchmarkCaseCapabilityParts,
  type BenchmarkCaseInvocation,
} from '@kilocode/auto-routing-contracts';
import { base64urlToBytes, bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { deriveCallbackToken, verifyCallbackToken } from '@kilocode/worker-utils/callback-token';

export { BENCHMARK_CASE_HEADER, BENCHMARK_CASE_RESULT_HEADER, BENCHMARK_CASE_RESULT_SCOPE };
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
  const signed = decodeSignedHeader(headers, BENCHMARK_CASE_HEADER);
  if (!signed) return null;
  const invocation = BenchmarkCaseInvocationSchema.safeParse(signed.decoded);
  if (!invocation.success) return null;
  if (
    invocation.data.startedAt > now + BENCHMARK_CASE_CLOCK_SKEW_MS ||
    now - invocation.data.startedAt >= BENCHMARK_CASE_TTL_MS
  )
    return null;

  for (const secret of secrets) {
    // The same nonblank check `verifyCallbackToken` applies to a secret, on the exact bytes.
    if (secret.trim().length === 0) continue;
    if (
      await verifyCallbackToken({
        secret,
        token: signed.token,
        scope: BENCHMARK_CASE_CAPABILITY_SCOPE,
        resourceParts: benchmarkCaseCapabilityParts(invocation.data),
      })
    )
      return invocation.data;
  }
  return null;
}

const { runId, model, variant, caseId, repetition, ...extraIdentityShape } =
  BenchmarkCaseIdentitySchema.shape;

export const BenchmarkCaseResultClaimSchema = z.object({
  // The encoded header preserves the original field order for stored claims.
  runId,
  model,
  variant,
  rep: repetition,
  caseId,
  ...extraIdentityShape,
  token: z.string().min(1).max(4096),
  attemptStartedAt: z.int().nonnegative(),
});
export type BenchmarkCaseResultClaim = z.infer<typeof BenchmarkCaseResultClaimSchema>;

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
  const signed = decodeSignedHeader(headers, BENCHMARK_CASE_RESULT_HEADER);
  if (!signed) return null;
  const claim = BenchmarkCaseResultClaimSchema.safeParse(signed.decoded);
  if (!claim.success) return null;
  if (
    claim.data.attemptStartedAt > now + BENCHMARK_CASE_CLOCK_SKEW_MS ||
    now - claim.data.attemptStartedAt >= BENCHMARK_CASE_TTL_MS
  )
    return null;

  for (const secret of secrets) {
    if (secret.trim().length === 0) continue;
    if (
      await verifyCallbackToken({
        secret,
        token: signed.token,
        scope: BENCHMARK_CASE_RESULT_SCOPE,
        resourceParts: benchmarkCaseResultCapabilityParts(claim.data),
      })
    )
      return claim.data;
  }
  return null;
}
