import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { workerServiceTokensFor, type ServiceTokenRequest } from '@kilocode/service-token-client';
import {
  STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS,
  STS_CLOUD_AGENT_NEXT_SESSION_PREPARE,
  STS_CLOUD_AGENT_NEXT_SESSION_UPDATE,
} from '@kilocode/sts-contracts';
import {
  BALANCE_BYPASS_AUTHORIZATION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  createCloudAgentNextFetchClient,
  type CloudAgentNextFetchClient,
} from '@kilocode/worker-utils/cloud-agent-next-client';
import { readCodeReviewInfraSecret } from './secrets';
import type { Env } from './types';

/**
 * Which Cloud Agent Next credential a request needs. `prepare` and `update` admit the tRPC
 * procedure by its one STS scope; `balance` carries the separate skip-balance token.
 */
export type CloudAgentNextCredentialKind = 'prepare' | 'update' | 'balance';

const HEADERS: Record<CloudAgentNextCredentialKind, string> = {
  prepare: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  update: INTERNAL_SERVICE_AUTHORIZATION_HEADER,
  balance: BALANCE_BYPASS_AUTHORIZATION_HEADER,
};

const SCOPES: Record<CloudAgentNextCredentialKind, ServiceTokenRequest> = {
  prepare: STS_CLOUD_AGENT_NEXT_SESSION_PREPARE,
  update: STS_CLOUD_AGENT_NEXT_SESSION_UPDATE,
  balance: STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS,
};

export type CloudAgentNextCaller = {
  client: CloudAgentNextFetchClient;
  credential(
    this: void,
    kind: CloudAgentNextCredentialKind,
    ctx?: SecretsExecutionContext
  ): Promise<Record<string, string>>;
};

/**
 * The only origin a production `sts` deployment mints for and sends to. The STS token is scoped to
 * the `cloud-agent-next` audience and is never sent anywhere else.
 */
const CLOUD_AGENT_NEXT_PRODUCTION_ORIGIN = 'https://cloud-agent-next.kilosessions.ai';

/** True for exactly the production origin, with no userinfo and no other host. */
function isProductionCloudAgentNextUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.origin === CLOUD_AGENT_NEXT_PRODUCTION_ORIGIN
    );
  } catch {
    return false;
  }
}

/**
 * `CLOUD_AGENT_NEXT_CALLER_AUTH` selects one credential per request (D59):
 * - absent, empty or `legacy`: the URL transport plus `x-internal-api-key`;
 * - `binding`: the native service binding, whose props identify this Worker;
 * - `sts`: the URL transport plus the scoped service token for the procedure, minted over the
 *   `STS` binding. A `balance` token accompanies a skipped balance check; a `prepareSession`
 *   skip needs both tokens, since the authority preflight requires the bypass workload to match
 *   the action's. The user Bearer and the skip-balance flag stay in the caller's headers.
 *
 * The binding props travel in the caller's own deployment, so a rollout of the callee can leave
 * a window where they are not delivered; the STS token travels in the request instead, so it is
 * unaffected by either Worker's rollout. The confirmed production deployment (`ENVIRONMENT`) is
 * therefore pinned to `sts`, whatever the switch says; only a non-production deployment reads it.
 */
export function createCloudAgentNextCaller(env: Env): CloudAgentNextCaller {
  const configured = env.ENVIRONMENT === 'production' ? 'sts' : env.CLOUD_AGENT_NEXT_CALLER_AUTH;
  const mode = configured === undefined || configured === '' ? 'legacy' : configured;
  if (mode !== 'legacy' && mode !== 'binding' && mode !== 'sts') {
    throw new Error('CLOUD_AGENT_NEXT_CALLER_AUTH must be legacy, binding or sts');
  }
  if (mode !== 'sts') {
    const fetcher = mode === 'binding' ? env.CLOUD_AGENT_NEXT : undefined;
    if (mode === 'binding' && fetcher === undefined) {
      throw new Error('The CLOUD_AGENT_NEXT service binding is required in binding mode');
    }
    return {
      client: createCloudAgentNextFetchClient(env.CLOUD_AGENT_NEXT_URL, fetcher),
      async credential(_kind, ctx): Promise<Record<string, string>> {
        if (mode === 'binding') return {};
        return {
          'x-internal-api-key': await readCodeReviewInfraSecret(env, 'INTERNAL_API_SECRET', ctx),
        };
      },
    };
  }
  const sts = env.STS;
  if (sts === undefined) {
    throw new Error('The STS service binding is required in sts mode');
  }
  if (
    env.ENVIRONMENT === 'production' &&
    !isProductionCloudAgentNextUrl(env.CLOUD_AGENT_NEXT_URL)
  ) {
    throw new Error(
      'CLOUD_AGENT_NEXT_URL must be https://cloud-agent-next.kilosessions.ai in production sts mode'
    );
  }
  return {
    client: createCloudAgentNextFetchClient(env.CLOUD_AGENT_NEXT_URL),
    async credential(kind, ctx): Promise<Record<string, string>> {
      const token = await workerServiceTokensFor(sts).get(SCOPES[kind], ctx);
      return { [HEADERS[kind]]: `Bearer ${token}` };
    },
  };
}
