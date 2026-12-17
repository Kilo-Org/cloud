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
import { stsBrokerProof, readCodeReviewInfraSecret } from './secrets';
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

/** Production uses scoped STS tokens over HTTP; local development keeps its shared-key flow. */
export function createCloudAgentNextCaller(env: Env): CloudAgentNextCaller {
  if (env.ENVIRONMENT !== 'production') {
    return {
      client: createCloudAgentNextFetchClient(env.CLOUD_AGENT_NEXT_URL),
      async credential(_kind, ctx): Promise<Record<string, string>> {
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
  if (!isProductionCloudAgentNextUrl(env.CLOUD_AGENT_NEXT_URL)) {
    throw new Error(
      'CLOUD_AGENT_NEXT_URL must be https://cloud-agent-next.kilosessions.ai in production sts mode'
    );
  }
  return {
    client: createCloudAgentNextFetchClient(env.CLOUD_AGENT_NEXT_URL),
    async credential(kind, ctx): Promise<Record<string, string>> {
      const tokens = workerServiceTokensFor(sts, { brokerProof: stsBrokerProof(env) });
      const token = await tokens.get(SCOPES[kind], ctx);
      return { [HEADERS[kind]]: `Bearer ${token}` };
    },
  };
}
