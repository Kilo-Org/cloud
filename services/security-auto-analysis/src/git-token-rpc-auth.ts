import type { MintBinding, ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import { gitTokenReadAuth as sharedGitTokenReadAuth } from '@kilocode/worker-utils/git-token-rpc-auth';
import { stsBrokerProof, type StsBrokerEnv } from './secrets';

/** The bindings a `GIT_TOKEN_SERVICE` sender reads to mint its trailing RPC `auth` token. */
export type GitTokenRpcAuthEnv = StsBrokerEnv & { STS?: Partial<MintBinding> };

/**
 * The `git-token-service:rpc.tokens.read` STS token every `GIT_TOKEN_SERVICE` read takes as its
 * trailing `auth` argument, or `undefined` when this deployment cannot mint (no `STS` mint binding
 * or no broker key, as in unit tests and local development) or the mint fails. The receiver
 * decides whether an absent token is admitted, so a sender never fails here.
 */
export function gitTokenReadAuth(
  env: GitTokenRpcAuthEnv,
  ctx?: ServiceTokensExecutionContext
): Promise<string | undefined> {
  return sharedGitTokenReadAuth(env, ctx, () => stsBrokerProof(env));
}
