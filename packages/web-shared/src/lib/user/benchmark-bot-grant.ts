import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
} from '@kilocode/auto-routing-contracts';
import { UTS_ACCESS_TOKEN_LIFETIME_SECONDS } from '@kilocode/uts-contracts';
import type { VerifySuccess } from '@kilocode/verify';

type AccessTokenClaims = Extract<VerifySuccess, { credential: 'access_token' }>['claims'];

export function isBenchmarkBotGrant(
  claims: AccessTokenClaims
): claims is AccessTokenClaims & { org: typeof DEFAULT_BENCHMARK_ORG_ID } {
  return (
    claims.bot_user === true &&
    claims.sub === DEFAULT_BENCHMARK_USER_ID &&
    claims.org === DEFAULT_BENCHMARK_ORG_ID &&
    claims.client_id === 'auto-routing-benchmark' &&
    claims.req === claims.client_id &&
    claims.act === undefined &&
    claims.sid === undefined &&
    claims.auth_time === undefined &&
    claims.amr === undefined &&
    claims.exp - claims.iat <= UTS_ACCESS_TOKEN_LIFETIME_SECONDS
  );
}
