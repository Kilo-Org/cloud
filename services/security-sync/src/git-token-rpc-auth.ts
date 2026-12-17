import type { MintBinding, ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import { STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ } from '@kilocode/sts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { stsBrokerProof, type StsBrokerEnv } from './secrets';

/** The bindings a `GIT_TOKEN_SERVICE` sender reads to mint its trailing RPC `auth` token. */
export type GitTokenRpcAuthEnv = StsBrokerEnv & { STS?: Partial<MintBinding> };

function canMint(binding: Partial<MintBinding> | undefined): binding is MintBinding {
  return typeof binding?.mintTokens === 'function';
}

/**
 * The `git-token-service:rpc.tokens.read` STS token every `GIT_TOKEN_SERVICE` read takes as its
 * trailing `auth` argument, or `undefined` when this deployment cannot mint (no `STS` mint binding
 * or no broker key, as in unit tests and local development) or the mint fails. The receiver
 * decides whether an absent token is admitted, so a sender never fails here.
 */
export async function gitTokenReadAuth(
  env: GitTokenRpcAuthEnv,
  ctx?: ServiceTokensExecutionContext
): Promise<string | undefined> {
  if (!canMint(env.STS) || !env.STS_BROKER_CALLER_HMAC_KEY) return undefined;
  try {
    const read = await readStsToken(env.STS, STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ, ctx, {
      brokerProof: stsBrokerProof(env),
    });
    return read.kind === 'token' ? read.token : undefined;
  } catch {
    // A malformed broker key throws from the proof settings; the call goes out without a token.
    return undefined;
  }
}

/**
 * `env.GIT_TOKEN_SERVICE` with each read's STS token in its trailing `auth` slot. An unminted call
 * keeps its exact argument list; a minted `getToken` fills the optional slots before `auth` with
 * the receiver's defaults (`'standard'`, no integration pin, no recovery).
 */
export function gitTokenServiceWithAuth(
  env: GitTokenRpcAuthEnv & { GIT_TOKEN_SERVICE: DismissTokenService },
  ctx?: ServiceTokensExecutionContext
): DismissTokenService {
  const service = env.GIT_TOKEN_SERVICE;
  return {
    async getToken(installationId, appType, expectedIntegrationId, allowAuthenticationRecovery) {
      const auth = await gitTokenReadAuth(env, ctx);
      if (auth === undefined) {
        return allowAuthenticationRecovery === undefined
          ? service.getToken(installationId, appType, expectedIntegrationId)
          : service.getToken(
              installationId,
              appType,
              expectedIntegrationId,
              allowAuthenticationRecovery
            );
      }
      return service.getToken(
        installationId,
        appType ?? 'standard',
        expectedIntegrationId,
        allowAuthenticationRecovery ?? false,
        auth
      );
    },
    async getRepositoryToken(installationId, appType, expectedIntegrationId, repositoryId) {
      const auth = await gitTokenReadAuth(env, ctx);
      return auth === undefined
        ? service.getRepositoryToken(installationId, appType, expectedIntegrationId, repositoryId)
        : service.getRepositoryToken(
            installationId,
            appType,
            expectedIntegrationId,
            repositoryId,
            auth
          );
    },
  };
}
