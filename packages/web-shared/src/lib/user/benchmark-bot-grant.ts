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

export const BENCHMARK_BOT_GRANT = {
  workload: 'auto-routing-benchmark',
  organizationId: DEFAULT_BENCHMARK_ORG_ID,
  subjects: [DEFAULT_BENCHMARK_USER_ID],
  maxLifetimeSeconds: UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
} as const;

export function isBenchmarkBotGrant(claims: AccessTokenClaims): boolean {
  return matchesInternalBotGrant(claims, BENCHMARK_BOT_GRANT);
}
