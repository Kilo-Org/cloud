import {
  DbMigrationLeaseRequestSchema,
  DbMigrationLeaseRevokeRequestSchema,
  resolveDbOperatorStatementTimeoutMs,
  type DbMigrationLeaseResult,
  type DbMigrationLeaseRevokeResult,
  type DbMigrationLeaseTarget,
} from '@kilocode/sts-contracts';
import {
  recordDenial,
  type CiCredentialOperation,
  type DbMigrationLeaseDenialReason,
} from '../audit/denials';
import type { WaitUntil } from '../broker';
import type { CiCaller } from '../ci-serve';
import { callCiObject, githubAuditCaller, revokeThroughObject } from '../ci-serve';
import {
  DB_MIGRATION_LEASE_OBJECT_DEADLINE_MS,
  DB_MIGRATION_LEASE_RETRY_AFTER_SECONDS,
} from '../constants';
import type { DbMigrationLeaseRevokeOutcome } from '../dos/DbMigrationLeaseDO';
import { mintDoCapability } from '../dos/capability-auth';
import { getDbMigrationLeaseStub } from '../dos/stubs';
import type { Env, StsConfig } from '../env';
import { mintPolicyIdentityDigest, type PolicyIndex } from '../policy/load';
import { dbMigrationLeaseGrant } from '../policy/schema';
import { currentRpcTraceContext } from '../trace';

const UNAVAILABLE = {
  status: 'unavailable',
  retryAfterSeconds: DB_MIGRATION_LEASE_RETRY_AFTER_SECONDS,
} as const;

/** Audits a refused DB migration lease or revoke after the response. */
export function recordDbMigrationLeaseDenial(
  env: Env,
  config: StsConfig,
  caller: Pick<CiCaller, 'workload' | 'claims'>,
  waitUntil: WaitUntil,
  reason: DbMigrationLeaseDenialReason,
  operation: CiCredentialOperation,
  detail: { target?: DbMigrationLeaseTarget; leaseId?: string } = {}
): void {
  recordDenial(env, config, waitUntil, {
    kind: 'db_migration_lease',
    channel: 'http',
    reason,
    actor: caller.workload,
    claims: caller.claims,
    operation,
    ...(detail.target === undefined ? {} : { target: detail.target }),
    ...(detail.leaseId === undefined ? {} : { leaseId: detail.leaseId }),
  });
}

/**
 * Issues one short-lived Postgres migration login for a verified GitHub Actions job. The policy
 * must list a `db-migration-lease` grant; if the request names `target`, it must match the grant's
 * target. STS sends the request once; `DbMigrationLeaseDO` retries transient SQLSTATE 08006
 * connection failures a bounded number of times and schedules defensive cleanup for a create whose
 * answer may have been lost.
 */
export async function serveDbMigrationLease(
  env: Env,
  config: StsConfig,
  input: {
    caller: CiCaller;
    request: unknown;
    policies: PolicyIndex;
    waitUntil: WaitUntil;
  }
): Promise<DbMigrationLeaseResult> {
  const { caller, waitUntil } = input;
  const parsed = DbMigrationLeaseRequestSchema.safeParse(input.request);
  if (!parsed.success) return { status: 'invalid_request' };

  const policy = input.policies.get(config.environment, caller.workload);
  const grant = policy === null ? undefined : dbMigrationLeaseGrant(policy);
  if (policy === null || grant === undefined) {
    const reason = policy === null ? 'unknown_workload' : 'grant_not_allowed';
    recordDbMigrationLeaseDenial(env, config, caller, waitUntil, reason, 'create', {
      target: parsed.data.target,
    });
    return { status: 'denied', reason };
  }

  if (parsed.data.target !== undefined && parsed.data.target !== grant.target) {
    recordDbMigrationLeaseDenial(env, config, caller, waitUntil, 'target_mismatch', 'create', {
      target: parsed.data.target,
    });
    return { status: 'denied', reason: 'target_mismatch' };
  }

  const resolvedTimeout = resolveDbOperatorStatementTimeoutMs(
    grant.target,
    parsed.data.statementTimeoutMs,
    grant
  );
  if (!resolvedTimeout.ok) return { status: 'invalid_request' };
  const statementTimeoutMs = resolvedTimeout.statementTimeoutMs;

  const auditCaller = githubAuditCaller(caller);
  if (auditCaller === null) {
    recordDbMigrationLeaseDenial(env, config, caller, waitUntil, 'identity_rejected', 'create', {
      target: grant.target,
    });
    return { status: 'denied', reason: 'identity_rejected' };
  }

  const ttlSeconds = Math.min(parsed.data.ttlSeconds ?? grant.ttlSeconds, grant.ttlSeconds);
  const requestedAt = Date.now();
  // Rollout step 2: bind the digest of the exact policy that admitted this caller.
  const identityDigest = await mintPolicyIdentityDigest(policy);
  const result = await callCiObject({
    label: 'db migration lease',
    workload: caller.workload,
    fields: { target: grant.target },
    call: async () =>
      await getDbMigrationLeaseStub(env, config).issue(
        {
          environment: config.environment,
          caller: auditCaller,
          grant,
          ttlSeconds,
          ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
          ...(caller.attestationJti === undefined ? {} : { attestationJti: caller.attestationJti }),
          ...(caller.attestationExp === undefined ? {} : { attestationExp: caller.attestationExp }),
          requestedAt,
          policyIdentityDigest: identityDigest,
        },
        await mintDoCapability(env, 'DbMigrationLeaseDO', 'issue', config.environment),
        currentRpcTraceContext()
      ),
    deadlineMs: DB_MIGRATION_LEASE_OBJECT_DEADLINE_MS,
  });
  if (result === null) return UNAVAILABLE;

  if (result.status === 'unavailable') return result;
  if (result.status === 'limited' || result.status === 'refused') {
    recordDbMigrationLeaseDenial(env, config, caller, waitUntil, result.reason, 'create', {
      target: grant.target,
    });
    return result.status === 'limited' ? result : { status: 'denied', reason: result.reason };
  }

  return {
    status: 'ok',
    leaseId: result.leaseId,
    target: result.target,
    roleName: result.roleName,
    connectionUrl: result.connectionUrl,
    expiresAt: new Date(result.expiresAt).toISOString(),
    ttlSeconds: result.ttlSeconds,
    ...(result.statementTimeoutMs === undefined
      ? {}
      : { statementTimeoutMs: result.statementTimeoutMs }),
  };
}

/**
 * Revokes one of the caller's own DB migration leases (same workload and same GitHub run).
 */
export async function serveDbMigrationLeaseRevoke(
  env: Env,
  config: StsConfig,
  input: { caller: CiCaller; request: unknown; waitUntil: WaitUntil }
): Promise<DbMigrationLeaseRevokeResult> {
  const { caller, waitUntil } = input;
  const parsed = DbMigrationLeaseRevokeRequestSchema.safeParse(input.request);
  if (!parsed.success) return { status: 'invalid_request' };

  const { leaseId } = parsed.data;
  const auditCaller = githubAuditCaller(caller);
  if (auditCaller === null) {
    recordDbMigrationLeaseDenial(env, config, caller, waitUntil, 'not_owner', 'revoke', {
      leaseId,
    });
    return { status: 'not_found' };
  }

  const result = await revokeThroughObject({
    getStub: options => getDbMigrationLeaseStub(env, config, options),
    revoke: async (stub): Promise<DbMigrationLeaseRevokeOutcome> =>
      stub.revoke(
        { environment: config.environment, caller: auditCaller, leaseId },
        await mintDoCapability(env, 'DbMigrationLeaseDO', 'revoke', config.environment),
        currentRpcTraceContext()
      ),
    label: 'db migration lease',
    workload: caller.workload,
    deadlineMs: DB_MIGRATION_LEASE_OBJECT_DEADLINE_MS,
  });
  if (result === null) return UNAVAILABLE;

  if (result.status === 'unavailable') return result;
  if (result.status === 'not_found') {
    recordDbMigrationLeaseDenial(env, config, caller, waitUntil, result.reason, 'revoke', {
      leaseId,
    });
    return { status: 'not_found' };
  }
  return { status: 'revoked', leaseId };
}
