import {
  CloudflareDeployTokenRequestSchema,
  CloudflareDeployTokenRevokeRequestSchema,
  type CloudflareDeployTokenResult,
  type CloudflareDeployTokenRevokeResult,
} from '@kilocode/sts-contracts';
import type { CiCredentialOperation, DeployTokenDenialReason } from '../audit/denials';
import type { WaitUntil } from '../broker';
import type { CiCaller } from '../ci-serve';
import { callCiObject, githubAuditCaller, recordCiDenial, revokeThroughObject } from '../ci-serve';
import { DEPLOY_TOKEN_OBJECT_DEADLINE_MS, DEPLOY_TOKEN_RETRY_AFTER_SECONDS } from '../constants';
import type { DeployTokenRevokeOutcome } from '../dos/DeployTokenDO';
import { getDeployTokenStub } from '../dos/stubs';
import type { Env, StsConfig } from '../env';
import type { PolicyIndex } from '../policy/load';
import { cloudflareDeployGrant, type CloudflareDeployGrant } from '../policy/schema';

const UNAVAILABLE = {
  status: 'unavailable',
  retryAfterSeconds: DEPLOY_TOKEN_RETRY_AFTER_SECONDS,
} as const;

/**
 * The grant a mint RPC carries. A scoped mint needs `scriptTags` so the object can resolve the
 * Worker. An unscoped mint leaves them out: a new HTTP Worker must not hand a previous active
 * deploy-token object (whose strict schema predates `scriptTags`) a field it rejects, or a
 * rolling deploy would answer 503 until every object runs the new code.
 */
export function deployTokenGrantForRpc(
  grant: CloudflareDeployGrant,
  script: string | undefined
): CloudflareDeployGrant {
  const rpcGrant = { ...grant };
  if (script === undefined) delete rpcGrant.scriptTags;
  return rpcGrant;
}

/** Audits a refused deploy token or revoke after the response (one denial-object hop at most). */
export function recordDeployTokenDenial(
  env: Env,
  config: StsConfig,
  caller: Pick<CiCaller, 'workload' | 'claims'>,
  waitUntil: WaitUntil,
  reason: DeployTokenDenialReason,
  operation: CiCredentialOperation,
  tokenId?: string
): void {
  recordCiDenial(env, config, waitUntil, {
    kind: 'deploy_token',
    channel: 'http',
    reason,
    actor: caller.workload,
    claims: caller.claims,
    operation,
    ...(tokenId === undefined ? {} : { tokenId }),
  });
}

/**
 * A Cloudflare deploy token for a verified GitHub job (design 4.4, 4.5, 6.1 job 3): the policy must
 * list a `cloudflare-deploy` grant (default deny; the loader admits one only on a GitHub policy
 * bound to a protected environment, and a production one only on `refs/heads/main`). Then one
 * deploy-token object hop, bounded by `DEPLOY_TOKEN_OBJECT_DEADLINE_MS` and never retried (a
 * creation has a side effect at Cloudflare), which enforces the workload's limits, mints the
 * token and commits its audit row.
 */
export async function serveDeployToken(
  env: Env,
  config: StsConfig,
  input: {
    caller: CiCaller;
    request: unknown;
    policies: PolicyIndex;
    waitUntil: WaitUntil;
  }
): Promise<CloudflareDeployTokenResult> {
  const { caller, waitUntil } = input;
  const parsed = CloudflareDeployTokenRequestSchema.safeParse(input.request);
  if (!parsed.success) {
    return { status: 'invalid_request' };
  }
  const policy = input.policies.get(config.environment, caller.workload);
  const grant = policy === null ? undefined : cloudflareDeployGrant(policy);
  if (grant === undefined) {
    const reason = policy === null ? 'unknown_workload' : 'grant_not_allowed';
    recordDeployTokenDenial(env, config, caller, waitUntil, reason, 'create');
    return { status: 'denied', reason };
  }
  // The loader admits the grant on GitHub policies only; a token without a run cannot own one.
  const auditCaller = githubAuditCaller(caller);
  if (auditCaller === null) {
    recordDeployTokenDenial(env, config, caller, waitUntil, 'identity_rejected', 'create');
    return { status: 'denied', reason: 'identity_rejected' };
  }

  const requestedAt = Date.now();
  const result = await callCiObject({
    label: 'deploy-token',
    workload: caller.workload,
    call: async () =>
      await getDeployTokenStub(env, config).mint({
        environment: config.environment,
        caller: auditCaller,
        grant: deployTokenGrantForRpc(grant, parsed.data.script),
        ...(parsed.data.script === undefined ? {} : { script: parsed.data.script }),
        requestedAt,
      }),
    deadlineMs: DEPLOY_TOKEN_OBJECT_DEADLINE_MS,
  });
  if (result === null) return UNAVAILABLE;
  if (result.status === 'unavailable') return result;
  if (result.status === 'limited' || result.status === 'refused') {
    recordDeployTokenDenial(env, config, caller, waitUntil, result.reason, 'create');
    return result.status === 'limited' ? result : { status: 'denied', reason: result.reason };
  }
  return {
    status: 'ok',
    token: result.token,
    tokenId: result.tokenId,
    expiresAt: new Date(result.expiresAt).toISOString(),
    ttlSeconds: result.ttlSeconds,
    permissionSet: grant.permissionSet,
  };
}

/**
 * Deletes one of the caller's own deploy tokens through the deploy-token object, which knows each
 * token's workload and run. Another workload's token, another run's token and an unknown id all
 * answer `not_found`, and each is audited as a deploy-token denial with the reason the object
 * found. A caller that is not a GitHub job holds no deploy token, so its every revoke is
 * `not_found` too.
 */
export async function serveDeployTokenRevoke(
  env: Env,
  config: StsConfig,
  input: { caller: CiCaller; request: unknown; waitUntil: WaitUntil }
): Promise<CloudflareDeployTokenRevokeResult> {
  const { caller, waitUntil } = input;
  const parsed = CloudflareDeployTokenRevokeRequestSchema.safeParse(input.request);
  if (!parsed.success) return { status: 'invalid_request' };
  const { tokenId } = parsed.data;
  const auditCaller = githubAuditCaller(caller);
  if (auditCaller === null) {
    recordDeployTokenDenial(env, config, caller, waitUntil, 'not_owner', 'revoke', tokenId);
    return { status: 'not_found' };
  }
  const result = await revokeThroughObject({
    getStub: options => getDeployTokenStub(env, config, options),
    revoke: async (stub): Promise<DeployTokenRevokeOutcome> =>
      stub.revoke({ environment: config.environment, caller: auditCaller, tokenId }),
    label: 'deploy-token',
    workload: caller.workload,
    deadlineMs: DEPLOY_TOKEN_OBJECT_DEADLINE_MS,
  });
  if (result === null) return UNAVAILABLE;
  if (result.status === 'unavailable') return result;
  if (result.status === 'not_found') {
    recordDeployTokenDenial(env, config, caller, waitUntil, result.reason, 'revoke', tokenId);
    return { status: 'not_found' };
  }
  return { status: 'revoked', tokenId };
}
