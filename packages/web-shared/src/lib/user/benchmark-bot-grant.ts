import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
} from '@kilocode/auto-routing-contracts';
import {
  matchesInternalBotGrant,
  UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
} from '@kilocode/uts-contracts';
import type { VerifySuccess } from '@kilocode/verify';

type AccessTokenClaims = Extract<VerifySuccess, { credential: 'access_token' }>['claims'];

export const BENCHMARK_BOT = {
  workload: 'auto-routing-benchmark',
  userId: DEFAULT_BENCHMARK_USER_ID,
  organizationId: DEFAULT_BENCHMARK_ORG_ID,
} as const;

export const BENCHMARK_BOT_GRANT = {
  workload: BENCHMARK_BOT.workload,
  organizationId: BENCHMARK_BOT.organizationId,
  subjects: [BENCHMARK_BOT.userId],
  maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
} as const;

export function isBenchmarkBotGrant(claims: AccessTokenClaims): boolean {
  return matchesInternalBotGrant(claims, BENCHMARK_BOT_GRANT);
}
