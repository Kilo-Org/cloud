import type { ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import {
  gitTokenRpcAuth as sharedGitTokenRpcAuth,
  type GitTokenRpcRoute,
} from '@kilocode/worker-utils/git-token-rpc-auth';
import { stsBrokerProof, type StsBrokerEnv } from '../secrets.js';

/**
 * The bindings a `GIT_TOKEN_SERVICE` sender reads to mint its trailing RPC `auth` token. `STS` is
 * `unknown` because the generated `Cloudflare.Env` types it as an untyped `Service`.
 */
export type GitTokenRpcAuthEnv = StsBrokerEnv & { STS?: unknown };

/**
 * `tokens.read` admits the plain token reads (`getTokenForRepo`, `getTokenForRepositoryId`,
 * `getToken`, `getRepositoryToken`, `getTokenForIntegration`); `cloud-agent` admits every other
 * Cloud Agent GitHub, GitLab and Bitbucket RPC.
 */
export type { GitTokenRpcRoute };

/**
 * The STS token for one `GIT_TOKEN_SERVICE` RPC route, or `undefined` when this deployment cannot
 * mint (no `STS` binding or no broker key, as in unit tests and local development) or the mint
 * fails. The receiver decides whether an absent token is admitted, so a sender never fails here.
 */
export function gitTokenRpcAuth(
  env: GitTokenRpcAuthEnv,
  route: GitTokenRpcRoute,
  ctx?: ServiceTokensExecutionContext
): Promise<string | undefined> {
  return sharedGitTokenRpcAuth(env, route, ctx, () => stsBrokerProof(env));
}
