import type {
  BrokerProofOptions,
  MintBinding,
  ServiceTokenRequest,
  ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import {
  isWebProductionOrigin,
  productionWebInternalAuth,
  webInternalCredential as sharedWebInternalCredential,
  type WebInternalCredentialFailure,
} from '@kilocode/worker-utils/web-internal-credential';
import {
  readStsToken,
  senderAuth,
  type StsTokenUnavailableReason,
} from '@kilocode/worker-utils/sts-sender';
import type { Env } from './types.js';

export type WebInternalUnavailableReason =
  | 'invalid_auth'
  | 'internal_secret_missing'
  | 'origin_mismatch'
  | StsTokenUnavailableReason;

/** The headers of one request to a private web route, or why it is not sent. */
export type WebInternalCredential =
  | { kind: 'headers'; headers: Record<string, string> }
  | { kind: 'unavailable'; reason: WebInternalUnavailableReason };

/** Local Web requests keep their shared key. */
export function webSenderAuth(env: Pick<Env, 'ENVIRONMENT'>) {
  return env.ENVIRONMENT === 'production' ? 'sts' : 'legacy';
}

/** This module's reasons, from the shared helper's closed set. */
function unavailableReason(reason: WebInternalCredentialFailure): WebInternalUnavailableReason {
  switch (reason) {
    case 'auth_misconfigured':
      return 'invalid_auth';
    case 'secret_missing':
      return 'internal_secret_missing';
    case 'sts_binding_missing':
    case 'origin_mismatch':
    case 'token_denied':
    case 'token_unavailable':
      return reason;
  }
}

/**
 * The credential of one request to `url` under the edge's switch value `auth`
 * (`@kilocode/worker-utils/web-internal-credential`): an STS token for `token` when the URL is on
 * a web production origin, or the internal API secret that `legacySecret` resolves in
 * `x-internal-api-key`. A failed or empty legacy read is `internal_secret_missing`; nothing here
 * ever throws. `production` fixes the switch to STS and drops the loopback issuer; outside it the
 * deployment's `STS_ISSUER` keeps the local development stack's loopback web app reachable.
 */
export async function webInternalCredential(input: {
  auth: string | undefined;
  sts: MintBinding | undefined;
  brokerProof?: BrokerProofOptions;
  stsIssuer?: string;
  production: boolean;
  url: string;
  token: ServiceTokenRequest;
  legacySecret: () => Promise<string | null | undefined>;
  ctx?: ServiceTokensExecutionContext;
}): Promise<WebInternalCredential> {
  const credential = await sharedWebInternalCredential(
    productionWebInternalAuth(
      {
        WEB_INTERNAL_AUTH: input.auth,
        STS: input.sts,
        STS_ISSUER: input.stsIssuer,
      },
      input.production
    ),
    input.token,
    {
      header: 'x-internal-api-key',
      secret: async () => {
        try {
          return await input.legacySecret();
        } catch {
          return undefined;
        }
      },
    },
    input.url,
    { ctx: input.ctx, brokerProof: input.brokerProof }
  );
  return credential.kind === 'ready'
    ? { kind: 'headers', headers: { [credential.header]: credential.value } }
    : { kind: 'unavailable', reason: unavailableReason(credential.reason) };
}

/**
 * For a sequence of requests to `url` that needs several scopes: under `sts`, asks for every token
 * at once, so the token client sends them in one batched mint and each later request finds its
 * token held. Under any other switch value, or for a URL off the web production origins, it does
 * nothing. A failure is left to the request that needs the token, which reports it.
 */
export async function prefetchWebInternalTokens(input: {
  auth: string | undefined;
  sts: MintBinding | undefined;
  brokerProof?: BrokerProofOptions;
  url: string;
  tokens: readonly ServiceTokenRequest[];
  ctx?: ServiceTokensExecutionContext;
}): Promise<void> {
  if (senderAuth(input.auth) !== 'sts' || input.sts === undefined) return;
  if (!isWebProductionOrigin(input.url)) return;
  const { sts, ctx, brokerProof } = input;
  await Promise.all(input.tokens.map(token => readStsToken(sts, token, ctx, { brokerProof })));
}
