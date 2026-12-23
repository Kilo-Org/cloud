import 'server-only';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import { STS_O11Y_ALERTING_READ, STS_O11Y_ALERTING_WRITE } from '@kilocode/sts-contracts';
import {
  stsServiceTokenWithin,
  stsTokenFailure,
  type StsTokenFailure,
} from '@kilocode/web-shared/lib/sts-service-tokens';

/**
 * The STS side of the o11y alerting client. `o11y-client.ts` imports this module only for an STS
 * request, so a refusing deployment never loads the token client or the Vercel OIDC exchange.
 */

export type O11yAlertingMethod = 'GET' | 'PUT' | 'DELETE';

/**
 * The scope each method needs, as `services/o11y/src/alerting/config-routes.ts` guards the
 * alerting routes: every `GET` is `alertingRead`, every `PUT` and `DELETE` is `alertingWrite`.
 */
const SCOPE_OF_METHOD = {
  GET: STS_O11Y_ALERTING_READ,
  PUT: STS_O11Y_ALERTING_WRITE,
  DELETE: STS_O11Y_ALERTING_WRITE,
} as const satisfies Record<O11yAlertingMethod, ServiceTokenRequest>;

export type O11yAlertingToken =
  | { kind: 'token'; token: string }
  | { kind: 'deadline' }
  | { kind: 'failed'; failure: StsTokenFailure };

/**
 * The token for one alerting request from `issuer`: held, or one mint within the token client's
 * attempt timeout. A caller deadline only cancels this wait, not the shared mint.
 */
export async function o11yAlertingToken(
  issuer: string,
  method: O11yAlertingMethod,
  signal?: AbortSignal
): Promise<O11yAlertingToken> {
  try {
    return {
      kind: 'token',
      token: await stsServiceTokenWithin(issuer, SCOPE_OF_METHOD[method], { signal }),
    };
  } catch (error) {
    if (signal?.aborted) return { kind: 'deadline' };
    return { kind: 'failed', failure: stsTokenFailure(error) };
  }
}
