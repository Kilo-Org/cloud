import type { ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import {
  gitTokenRpcAuth as sharedGitTokenRpcAuth,
  type GitTokenRpcMethod,
  type GitTokenRpcRoute,
} from '@kilocode/worker-utils/git-token-rpc-auth';
import { stsBrokerProof, type StsBrokerEnv } from '../secrets.js';

/**
 * The bindings a `GIT_TOKEN_SERVICE` sender reads to mint its trailing RPC `auth` token. `STS` is
 * `unknown` because the generated `Cloudflare.Env` types it as an untyped `Service`.
 */
export type GitTokenRpcAuthEnv = StsBrokerEnv & { STS?: unknown };

export type { GitTokenRpcMethod, GitTokenRpcRoute };

/**
 * The STS token for one `GIT_TOKEN_SERVICE` RPC method or route, or `undefined` when this
 * deployment cannot mint (no `STS` binding or no broker key, as in unit tests and local
 * development) or the mint fails. The receiver decides whether an absent token is admitted, so a
 * sender never fails here.
 */
export function gitTokenRpcAuth(
  env: GitTokenRpcAuthEnv,
  target: GitTokenRpcRoute | GitTokenRpcMethod,
  ctx?: ServiceTokensExecutionContext
): Promise<string | undefined> {
  return sharedGitTokenRpcAuth(env, target, ctx, () => stsBrokerProof(env));
}
