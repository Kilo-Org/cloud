import { BENCHMARK_BOT_GRANT, matchesInternalBotGrant } from '@kilocode/uts-contracts';
import type { VerifySuccess } from '@kilocode/verify';

type AccessTokenClaims = Extract<VerifySuccess, { credential: 'access_token' }>['claims'];

export { BENCHMARK_BOT_GRANT };

export function isBenchmarkBotGrant(claims: AccessTokenClaims): boolean {
  return matchesInternalBotGrant(claims, BENCHMARK_BOT_GRANT);
}
