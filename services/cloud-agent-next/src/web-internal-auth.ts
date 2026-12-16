import type {
  BrokerProofOptions,
  MintBinding,
  ServiceTokenRequest,
  ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import {
  webInternalSender,
  webInternalCredential as sharedWebInternalCredential,
  type WebInternalCredentialFailure,
} from '@kilocode/worker-utils/web-internal-credential';
import type { StsTokenUnavailableReason } from '@kilocode/worker-utils/sts-sender';

export type WebInternalUnavailableReason =
  | 'internal_secret_missing'
  | 'origin_mismatch'
  | StsTokenUnavailableReason;

/** The headers of one request to a private web route, or why it is not sent. */
export type WebInternalCredential =
  | { kind: 'headers'; headers: Record<string, string> }
  | { kind: 'unavailable'; reason: WebInternalUnavailableReason };

/** This module's reasons, from the shared helper's closed set. */
function unavailableReason(reason: WebInternalCredentialFailure): WebInternalUnavailableReason {
  switch (reason) {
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
 * The credential of one request to `url` (`@kilocode/worker-utils/web-internal-credential`): in
 * `production`, an STS token for `token` when the URL is on a web production origin; elsewhere,
 * local Web requests keep the internal API secret that `legacySecret` resolves in
 * `x-internal-api-key`. A failed or empty legacy read is `internal_secret_missing`; nothing here
 * ever throws.
 */
export async function webInternalCredential(input: {
  sts: MintBinding | undefined;
  brokerProof?: BrokerProofOptions;
  production: boolean;
  url: string;
  token: ServiceTokenRequest;
  legacySecret: () => Promise<string | null | undefined>;
  ctx?: ServiceTokensExecutionContext;
}): Promise<WebInternalCredential> {
  const credential = await sharedWebInternalCredential(
    input.production ? webInternalSender({ STS: input.sts }, true) : { auth: 'legacy' },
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
