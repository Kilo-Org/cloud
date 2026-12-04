import 'server-only';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import {
  stsServiceToken,
  stsServiceTokenFrom,
  stsTokenFailure,
  type StsTokenFailure,
} from '@kilocode/web-shared/lib/sts-service-tokens';

export type ServiceSenderStsEnvironment = 'production' | 'development';

/**
 * The STS side of a `service-sender-auth.ts` switch set to `sts`. Senders import this module only
 * for an STS request, so a `legacy` deployment never loads the token client or the Vercel OIDC
 * exchange.
 */

export type ServiceSenderToken =
  | { kind: 'token'; token: string }
  | { kind: 'failed'; failure: StsTokenFailure };

/**
 * The token for one request: held, or one mint within the token client's attempt timeout. The
 * request waits for it rather than going out without a credential.
 */
export async function serviceSenderToken(
  environment: ServiceSenderStsEnvironment,
  request: ServiceTokenRequest
): Promise<ServiceSenderToken> {
  try {
    if (environment === 'production') {
      return { kind: 'token', token: await stsServiceToken('production', request) };
    }
    if (
      process.env.NODE_ENV !== 'development' ||
      process.env.VERCEL === '1' ||
      process.env.STS_URL !== LOCAL_STS_ISSUER
    ) {
      throw new Error('Local service tokens require the loopback STS issuer');
    }
    return { kind: 'token', token: await stsServiceTokenFrom(LOCAL_STS_ISSUER, request) };
  } catch (error) {
    return { kind: 'failed', failure: stsTokenFailure(error) };
  }
}
