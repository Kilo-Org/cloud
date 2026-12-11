import 'server-only';

import { ServiceTokenError } from '@kilocode/service-token-client';
import { STS_ISSUERS, STS_USAGE_PUBLISH } from '@kilocode/sts-contracts';
import { stsServiceTokenWithin } from '@kilocode/web-shared/lib/sts-service-tokens';
import type { PublishEnvironment } from './usage-publish-credential';

/**
 * The STS side of `USAGE_PUBLISHER_AUTH=sts`. `usage-publisher.ts` imports this module only for an
 * STS publication, so a `legacy` deployment never loads it.
 */

/**
 * `retryAfterMs` is the token client's own backoff: no new mint starts before it, so an earlier
 * attempt would fail the same way without asking STS.
 */
export type PublishToken =
  | { kind: 'token'; token: string }
  | { kind: 'denied' }
  | { kind: 'unavailable'; retryAfterMs: number };

/**
 * The `STS_USAGE_PUBLISH` token for one send from `environment`'s STS issuer, read through the
 * process's shared token client, which returns a held token only while it has at least
 * `HELD_TOKEN_MARGIN_SECONDS` left. A read still waiting after `budgetMs` answers `unavailable`
 * while its mint runs on under `waitUntil`. No token or error detail is returned.
 */
export async function usagePublishToken(
  environment: PublishEnvironment,
  budgetMs: number
): Promise<PublishToken> {
  try {
    const token = await stsServiceTokenWithin(STS_ISSUERS[environment], STS_USAGE_PUBLISH, {
      timeoutMs: budgetMs,
    });
    return { kind: 'token', token };
  } catch (error) {
    if (error instanceof ServiceTokenError && error.reason === 'denied') return { kind: 'denied' };
    return {
      kind: 'unavailable',
      retryAfterMs: error instanceof ServiceTokenError ? (error.retryAfterSeconds ?? 0) * 1000 : 0,
    };
  }
}
