import {
  GithubAppTokenRequestSchema,
  type GithubAppTokenResult,
  type GithubAppPermissionLevel,
} from '@kilocode/sts-contracts';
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
import { policyIdentityDigest, type PolicyIndex } from '../policy/load';
import { githubAppTokenGrants, type GithubAppTokenGrant } from '../policy/schema';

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
 * Narrows a caller's request to its policy's grant. A repository the grant does not list, or a
 * permission the grant does not carry at the asked level, refuses the whole request; nothing is
 * widened. A missing field takes the grant's full list. GitHub repository names compare without
 * case, and the policy's spelling is what STS sends and audits.
 */
function narrowGrant(
  grant: GithubAppTokenGrant,
  request: { repositories?: string[]; permissions?: Record<string, GithubAppPermissionLevel> }
): { repositories: string[]; permissions: Record<string, GithubAppPermissionLevel> } | null {
  const listed = new Map(grant.repositories.map(name => [name.toLowerCase(), name]));
  const repositories: string[] = [];
  for (const name of request.repositories ?? grant.repositories) {
    const canonical = listed.get(name.toLowerCase());
    if (canonical === undefined) return null;
    repositories.push(canonical);
  }
  const allowedPermissions: Readonly<Record<string, GithubAppPermissionLevel | undefined>> =
    grant.permissions;
  const permissions: Record<string, GithubAppPermissionLevel> = {};
  for (const [name, level] of Object.entries(request.permissions ?? grant.permissions)) {
    const allowed = allowedPermissions[name];
    if (allowed === undefined) return null;
    if (level === 'write' && allowed !== 'write') return null;
    permissions[name] = level;
  }
  if (Object.keys(permissions).length === 0) return null;
  return { repositories, permissions };
}

/**
 * Matches a request against one `github-app-token` entry of the policy. Never unions repositories
 * or permissions across entries. When a policy lists more than one entry, the caller must name
 * `repositories` explicitly so the request binds to one entry alone.
 */
function selectGrant(
  grants: readonly GithubAppTokenGrant[],
  request: { repositories?: string[]; permissions?: Record<string, GithubAppPermissionLevel> }
): {
  grant: GithubAppTokenGrant;
  repositories: string[];
  permissions: Record<string, GithubAppPermissionLevel>;
} | null {
  if (grants.length === 1) {
    const only = grants[0];
    if (only === undefined) return null;
    const narrowed = narrowGrant(only, request);
    return narrowed === null ? null : { grant: only, ...narrowed };
  }
  if (request.repositories === undefined) return null;
  for (const grant of grants) {
    const narrowed = narrowGrant(grant, request);
    if (narrowed !== null) return { grant, ...narrowed };
  }
  return null;
}

/**
 * A GitHub App installation token for a verified caller: the policy must list at least one
 * `github-app-token` grant (default deny; the loader admits one only on a GitHub policy bound to
 * a protected environment on `main`, or on a production Vercel or GCP policy with strictly
 * read-only permissions). The caller may ask for a subset of one grant entry, never more and never a union
 * across entries. Then one object hop, bounded by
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
  // A GitHub job or a Vercel deployment owns a grant; any other verified caller holds none.
  const auditCaller = appTokenAuditCaller(caller);
  if (auditCaller === null) {
    recordGithubAppTokenDenial(env, config, caller, waitUntil, 'identity_rejected');
    return { status: 'denied', reason: 'identity_rejected' };
  }
  const matched = selectGrant(grants, parsed.data);
  if (matched === null) {
    recordGithubAppTokenDenial(env, config, caller, waitUntil, 'request_exceeds_grant');
    return { status: 'denied', reason: 'request_exceeds_grant' };
  }

  const requestedAt = Date.now();
  // Rollout step 2: bind the digest of the exact policy that admitted this caller.
  const identityDigest = await policyIdentityDigest(policy);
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
          requestedAt,
          policyIdentityDigest: identityDigest,
        },
        await mintDoCapability(env, 'GithubAppTokenDO', 'mint', config.environment)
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
