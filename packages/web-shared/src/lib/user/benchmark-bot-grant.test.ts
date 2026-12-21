import { describe, expect, test } from '@jest/globals';
import { BENCHMARK_BOT, BENCHMARK_BOT_GRANT, isBenchmarkBotGrant } from './benchmark-bot-grant';

type Claims = Parameters<typeof isBenchmarkBotGrant>[0];

const NOW = 1_700_000_000;

function benchmarkClaims(overrides: Record<string, unknown> = {}): Claims {
  return {
    bot_user: true,
    sub: BENCHMARK_BOT.userId,
    client_id: BENCHMARK_BOT.workload,
    req: BENCHMARK_BOT.workload,
    org: BENCHMARK_BOT.organizationId,
    iat: NOW,
    exp: NOW + BENCHMARK_BOT_GRANT.maxLifetimeSeconds,
    ...overrides,
  } as unknown as Claims;
}

describe('benchmark bot identity', () => {
  test('derives the grant from the canonical bot identity', () => {
    expect(BENCHMARK_BOT_GRANT.workload).toBe(BENCHMARK_BOT.workload);
    expect(BENCHMARK_BOT_GRANT.organizationId).toBe(BENCHMARK_BOT.organizationId);
    expect(BENCHMARK_BOT_GRANT.subjects).toEqual([BENCHMARK_BOT.userId]);
  });

  test('rejects claims that drift from the canonical identity', () => {
    expect(isBenchmarkBotGrant(benchmarkClaims())).toBe(true);
    expect(isBenchmarkBotGrant(benchmarkClaims({ sub: 'bot-internal-other' }))).toBe(false);
    expect(isBenchmarkBotGrant(benchmarkClaims({ client_id: 'other-workload' }))).toBe(false);
    expect(isBenchmarkBotGrant(benchmarkClaims({ req: 'other-workload' }))).toBe(false);
    expect(isBenchmarkBotGrant(benchmarkClaims({ org: 'other-org' }))).toBe(false);
    expect(
      isBenchmarkBotGrant(
        benchmarkClaims({ exp: NOW + BENCHMARK_BOT_GRANT.maxLifetimeSeconds + 1 })
      )
    ).toBe(false);
  });
});
