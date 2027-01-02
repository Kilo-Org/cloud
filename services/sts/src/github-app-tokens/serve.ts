import { GithubAppTokenRequestSchema, type GithubAppTokenResult } from '@kilocode/sts-contracts';
import { recordDenial, type GithubAppTokenDenialReason } from '../audit/denials';
import type { WaitUntil } from '../broker';
import type { CiCaller } from '../ci-serve';
import { callCiObject, appTokenAuditCaller } from '../ci-serve';
import {
  GITHUB_APP_TOKEN_OBJECT_DEADLINE_MS,
  GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
} from '../constants';
import { mintDoCapability } from '../dos/capability-auth';
import { getGithubAppTokenStub } from '../dos/stubs';
import type { Env, StsConfig } from '../env';
import { mintPolicyIdentityDigest, type PolicyIndex } from '../policy/load';
import { githubAppTokenGrants } from '../policy/schema';
import { currentRpcTraceContext } from '../trace';
import { selectGithubAppTokenGrant } from './grants';

const UNAVAILABLE = {
  status: 'unavailable',
  retryAfterSeconds: GITHUB_APP_TOKEN_RETRY_AFTER_SECONDS,
} as const;

/** Audits a refused GitHub App token request after the response (one denial-object hop at most). */
export function recordGithubAppTokenDenial(
  env: Env,
  config: StsConfig,
  caller: Pick<CiCaller, 'workload' | 'claims'>,
  waitUntil: WaitUntil,
  reason: GithubAppTokenDenialReason
): void {
  recordDenial(env, config, waitUntil, {
    kind: 'github_app_token',
    channel: 'http',
    reason,
    actor: caller.workload,
    claims: caller.claims,
  });
}

/**
 * A GitHub App installation token for a verified caller: the policy must list at least one
 * `github-app-token` grant (default deny). The loader admits one on a GitHub policy bound to a
 * protected environment on `main`, or off `main` when the policy is pinned exactly to the grant's
 * workload, repository, ids, environment, ref, workflow file, events, secrets and permissions.
 * It also admits one on a production Vercel or GCP policy with strictly read-only permissions,
 * except for the schema's two pinned GCP workload exceptions, each capped to its own allowed write
 * permissions within its own hourly limit. The caller may ask for a subset of one grant entry,
 * never more and never a union across entries. Then one object hop, bounded by
 * `GITHUB_APP_TOKEN_OBJECT_DEADLINE_MS` and never retried (a creation may have made a token),
 * which enforces the workload's limits, signs the App JWT, mints the token and commits its audit
 * row.
 */
export async function serveGithubAppToken(
  env: Env,
  config: StsConfig,
  input: {
    caller: CiCaller;
    request: unknown;
    policies: PolicyIndex;
    waitUntil: WaitUntil;
  }
): Promise<GithubAppTokenResult> {
  const { caller, waitUntil } = input;
  const parsed = GithubAppTokenRequestSchema.safeParse(input.request);
  if (!parsed.success) return { status: 'invalid_request' };
  const policy = input.policies.get(config.environment, caller.workload);
  const grants = policy === null ? [] : githubAppTokenGrants(policy);
  if (policy === null || grants.length === 0) {
    const reason = policy === null ? 'unknown_workload' : 'grant_not_allowed';
    recordGithubAppTokenDenial(env, config, caller, waitUntil, reason);
    return { status: 'denied', reason };
  }
  // A GitHub job, a Vercel deployment or a GCP workload owns a grant; any other verified caller
  // holds none.
  const auditCaller = appTokenAuditCaller(caller);
  if (auditCaller === null) {
    recordGithubAppTokenDenial(env, config, caller, waitUntil, 'identity_rejected');
    return { status: 'denied', reason: 'identity_rejected' };
  }
  const matched = selectGithubAppTokenGrant(grants, parsed.data);
  if (matched === null) {
    recordGithubAppTokenDenial(env, config, caller, waitUntil, 'request_exceeds_grant');
    return { status: 'denied', reason: 'request_exceeds_grant' };
  }

  const requestedAt = Date.now();
  // Rollout step 2: bind the digest of the exact policy that admitted this caller.
  const identityDigest = await mintPolicyIdentityDigest(policy);
  const result = await callCiObject({
    label: 'github app token',
    workload: caller.workload,
    call: async () =>
      await getGithubAppTokenStub(env, config).mint(
        {
          environment: config.environment,
          caller: auditCaller,
          grant: matched.grant,
          repositories: matched.repositories,
          permissions: matched.permissions,
          ...(caller.attestationJti === undefined ? {} : { attestationJti: caller.attestationJti }),
          ...(caller.attestationExp === undefined ? {} : { attestationExp: caller.attestationExp }),
          requestedAt,
          policyIdentityDigest: identityDigest,
        },
        await mintDoCapability(env, 'GithubAppTokenDO', 'mint', config.environment),
        currentRpcTraceContext()
      ),
    deadlineMs: GITHUB_APP_TOKEN_OBJECT_DEADLINE_MS,
  });
  if (result === null) return UNAVAILABLE;
  if (result.status === 'minted') {
    return {
      status: 'ok',
      token: result.token,
      expiresAt: new Date(result.expiresAt).toISOString(),
    };
  }
  if (result.status === 'unavailable') return result;
  // Every other answer is a refusal (limited, denied, or STS's own App setup), audited alike.
  recordGithubAppTokenDenial(env, config, caller, waitUntil, result.reason);
  return result.status === 'refused' ? { status: 'denied', reason: result.reason } : result;
}
