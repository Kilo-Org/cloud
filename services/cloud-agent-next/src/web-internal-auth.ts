import type {
  MintBinding,
  ServiceTokenRequest,
  ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import {
  STS_WEB_BYOC_CREDENTIALS_READ,
  STS_WEB_BYOC_CREDENTIALS_WRITE,
  STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH,
} from '@kilocode/sts-contracts';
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

/**
 * The scopes this Worker presents to the web app's private routes. Audience `web`; STS grants
 * each only to the `cloud-agent-next` workload. Until a scope is in `STS_SCOPE_REGISTRY` and the
 * grant is in `services/sts/policy/cloud-agent-next.yaml`, STS refuses it and nothing is sent.
 *
 * - `GET /api/internal/byoc/connections` and the `GET` routes under
 *   `/api/internal/byoc/vercel-credentials/` read a BYOC connection or enrollment;
 * - `PATCH /api/internal/byoc/vercel-credentials/{credentialId}` projects a Vercel build status;
 * - `POST /api/internal/cloud-agent-next/hosted-workspace-pull-request/refresh` refreshes the
 *   pull request summary of a hosted workspace.
 */
export const WEB_BYOC_CREDENTIALS_READ = STS_WEB_BYOC_CREDENTIALS_READ;
export const WEB_BYOC_CREDENTIALS_WRITE = STS_WEB_BYOC_CREDENTIALS_WRITE;
export const WEB_HOSTED_WORKSPACE_PR_REFRESH = STS_WEB_HOSTED_WORKSPACE_PULL_REQUESTS_REFRESH;

export type WebInternalUnavailableReason =
  | 'invalid_auth'
  | 'internal_secret_missing'
  | 'origin_mismatch'
  | StsTokenUnavailableReason;

/** The headers of one request to a private web route, or why it is not sent. */
export type WebInternalCredential =
  | { kind: 'headers'; headers: Record<string, string> }
  | { kind: 'unavailable'; reason: WebInternalUnavailableReason };

/** The two senders whose switch production fixes; each is a Worker var in `Env`. */
type WebSenderSwitch = 'BYOC_LOOKUP_SENDER_AUTH' | 'PR_REFRESH_SENDER_AUTH';

/**
 * The switch `webInternalCredential` takes for `name`. `ENVIRONMENT=production` always selects
 * `sts`, the `secretsSource` rule with `STS_ENVIRONMENT=production` set beside it in the
 * deployment, so no dashboard value can move a production BYOC lookup or pull request refresh
 * back to the shared secret. Everywhere else the deployment's value decides, which keeps the
 * local development and e2e legacy arms.
 */
export function webSenderAuth(
  env: Pick<Env, 'ENVIRONMENT'> & Partial<Record<WebSenderSwitch, string>>,
  name: WebSenderSwitch
): string | undefined {
  return productionWebInternalAuth(
    { WEB_INTERNAL_AUTH: env[name] },
    env.ENVIRONMENT === 'production'
  ).WEB_INTERNAL_AUTH;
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
    { ctx: input.ctx }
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
  url: string;
  tokens: readonly ServiceTokenRequest[];
  ctx?: ServiceTokensExecutionContext;
}): Promise<void> {
  if (senderAuth(input.auth) !== 'sts' || input.sts === undefined) return;
  if (!isWebProductionOrigin(input.url)) return;
  const { sts, ctx } = input;
  await Promise.all(input.tokens.map(token => readStsToken(sts, token, ctx)));
}
