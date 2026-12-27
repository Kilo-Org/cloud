import type { BenchmarkCaseInvocation } from '@kilocode/auto-routing-contracts';
import { bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { describe, expect, it } from 'vitest';
import {
  BENCHMARK_CASE_CAPABILITY_TTL_MS,
  BENCHMARK_CASE_HEADER,
  BenchmarkCaseResultClaimSchema,
  benchmarkCaseResultCapabilityParts,
  issueCaseInferenceCapability,
  verifyCaseInferenceCapability,
} from './case-inference-capability';

const invocation: BenchmarkCaseInvocation = {
  engineIdentity: 'efficient:v1:fixture',
  runId: 'decider-fixture',
  model: 'fixture/model',
  variant: 'low',
  caseId: 'case-1',
  repetition: 0,
  generation: 1,
  startedAt: 1_800_000_000_000,
};

/** The shared internal secret: the legacy gateway arm signs its assignment with it. */
const secret = 'synthetic-case-inference-secret';

/** The workload-local secret that signs case capabilities. */
const splitSecret = 'split-case-capability-fixture';

async function signedHeaders(signingSecret = splitSecret) {
  const issued = await issueCaseInferenceCapability(signingSecret, invocation);
  return new Headers({
    authorization: issued.authorization,
    [BENCHMARK_CASE_HEADER]: issued.invocationHeader,
  });
}

describe('benchmark result claim schema', () => {
  it('preserves the encoded claim key order and capability parts', () => {
    const claim = {
      runId: 'run-1',
      model: 'vendor/model',
      variant: 'high',
      rep: 0,
      caseId: 'case-1',
      token: 'claim-token',
      attemptStartedAt: 1_800_000_000_000,
    };
    const parsed = BenchmarkCaseResultClaimSchema.parse(claim);
    expect(Object.keys(parsed)).toEqual([
      'runId',
      'model',
      'variant',
      'rep',
      'caseId',
      'token',
      'attemptStartedAt',
    ]);
    expect(benchmarkCaseResultCapabilityParts(parsed)).toEqual([
      'run-1',
      'vendor/model',
      'high',
      '0',
      'case-1',
      'claim-token',
      '1800000000000',
    ]);
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(claim));
  });
});

describe('benchmark inference capability', () => {
  it('authenticates the exact launched generation until its deadline', async () => {
    const headers = await signedHeaders();
    const deadline = invocation.startedAt + BENCHMARK_CASE_CAPABILITY_TTL_MS;
    expect(await verifyCaseInferenceCapability([splitSecret], headers, deadline - 1)).toEqual(
      invocation
    );
    expect(await verifyCaseInferenceCapability([splitSecret], headers, deadline)).toBeNull();
  });

  it.each<Partial<BenchmarkCaseInvocation>>([
    { engineIdentity: 'frontier:v1:fixture' },
    { runId: 'another-run' },
    { model: 'fixture/another-model' },
    { variant: '' },
    { caseId: 'another-case' },
    { repetition: 1 },
    { generation: 2 },
    { startedAt: invocation.startedAt + 1 },
  ])('rejects a validly encoded claim altered to %o', async change => {
    const headers = await signedHeaders();
    headers.set(
      BENCHMARK_CASE_HEADER,
      bytesToBase64url(new TextEncoder().encode(JSON.stringify({ ...invocation, ...change })))
    );
    expect(
      await verifyCaseInferenceCapability([splitSecret], headers, invocation.startedAt + 1)
    ).toBeNull();
  });

  it('rejects an invalid transport and does not accept a different signing key', async () => {
    const headers = await signedHeaders();
    expect(
      await verifyCaseInferenceCapability(['different-key'], headers, invocation.startedAt)
    ).toBeNull();
    headers.set(BENCHMARK_CASE_HEADER, '#invalid');
    expect(
      await verifyCaseInferenceCapability([splitSecret], headers, invocation.startedAt)
    ).toBeNull();
  });

  it('accepts a token the split capability secret signs', async () => {
    const headers = await signedHeaders();
    expect(
      await verifyCaseInferenceCapability([splitSecret], headers, invocation.startedAt)
    ).toEqual(invocation);
  });

  it('rejects a token signed with the shared internal secret', async () => {
    const headers = await signedHeaders(secret);
    expect(
      await verifyCaseInferenceCapability([splitSecret], headers, invocation.startedAt)
    ).toBeNull();
  });

  it('rejects a forged, expired or wrong-secret capability', async () => {
    const expired = await signedHeaders();
    expect(
      await verifyCaseInferenceCapability(
        [splitSecret],
        expired,
        invocation.startedAt + BENCHMARK_CASE_CAPABILITY_TTL_MS
      )
    ).toBeNull();

    const forged = await signedHeaders();
    forged.set('authorization', 'Bearer forged');
    expect(
      await verifyCaseInferenceCapability([splitSecret], forged, invocation.startedAt)
    ).toBeNull();

    const wrongKey = await signedHeaders();
    expect(
      await verifyCaseInferenceCapability(['third-key'], wrongKey, invocation.startedAt)
    ).toBeNull();
  });

  it('fails closed when no signing secret is configured or it is blank', async () => {
    const headers = await signedHeaders();
    expect(await verifyCaseInferenceCapability([], headers, invocation.startedAt)).toBeNull();
    expect(await verifyCaseInferenceCapability(['   '], headers, invocation.startedAt)).toBeNull();
    expect(
      await verifyCaseInferenceCapability(['   ', ''], headers, invocation.startedAt)
    ).toBeNull();
  });
});
