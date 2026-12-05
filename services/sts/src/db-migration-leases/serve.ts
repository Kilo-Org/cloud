import {
  DEFAULT_DO_RETRY_CONFIG,
  isDurableObjectRetryDeadline,
  withDORetry,
} from '@kilocode/worker-utils';
import {
  DbMigrationLeaseRequestSchema,
  DbMigrationLeaseRevokeRequestSchema,
  type DbMigrationLeaseResult,
  type DbMigrationLeaseRevokeResult,
  type DbMigrationLeaseTarget,
} from '@kilocode/sts-contracts';
import { recordDenial, type DbMigrationLeaseDenialReason } from '../audit/denials';
import type { DbMigrationLeaseAuditCaller } from '../audit/events';
import {
  DB_MIGRATION_LEASE_OBJECT_DEADLINE_MS,
  DB_MIGRATION_LEASE_RETRY_AFTER_SECONDS,
} from '../constants';
import type { DbMigrationLeaseRevokeOutcome } from '../dos/DbMigrationLeaseDO';
import { getDbMigrationLeaseStub } from '../dos/stubs';
import type { Env, StsConfig } from '../env';
import type { GithubRun } from '../identity/verify';
import type { PolicyIndex } from '../policy/load';
import { dbMigrationLeaseGrant } from '../policy/schema';
import { callWithDeadline } from '../rpc';

export type DbMigrationLeaseCaller = {
  workload: string;
  identity: string;
  run: GithubRun | null;
  claims: Record<string, string>;
};

type WaitUntil = (promise: Promise<unknown>) => void;

const UNAVAILABLE = {
  status: 'unavailable',
  retryAfterSeconds: DB_MIGRATION_LEASE_RETRY_AFTER_SECONDS,
} as const;

/** Audits a refused DB migration lease or revoke after the response. */
export function recordDbMigrationLeaseDenial(
  env: Env,
  config: StsConfig,
  caller: Pick<DbMigrationLeaseCaller, 'workload' | 'claims'>,
  waitUntil: WaitUntil,
  reason: DbMigrationLeaseDenialReason,
  detail: { target?: DbMigrationLeaseTarget; leaseId?: string } = {}
): void {
  const hop = recordDenial(env, config, {
    kind: 'db_migration_lease',
    channel: 'http',
    reason,
    actor: caller.workload,
    claims: caller.claims,
    ...(detail.target === undefined ? {} : { target: detail.target }),
    ...(detail.leaseId === undefined ? {} : { leaseId: detail.leaseId }),
  });
  if (hop !== null) waitUntil(hop);
}

function githubCaller(caller: DbMigrationLeaseCaller): DbMigrationLeaseAuditCaller | null {
  if (caller.identity !== 'github' || caller.run === null) return null;
  return { workload: caller.workload, identity: 'github', channel: 'http', run: caller.run };
}

/**
 * Issues one short-lived Postgres migration login for a verified GitHub Actions job. The policy
 * must list a `db-migration-lease` grant; if the request names `target`, it must match the grant's
 * target. Never retried by STS: creating a Postgres role has a side effect at the database.
 */
export async function serveDbMigrationLease(
  env: Env,
  config: StsConfig,
  input: {
    caller: DbMigrationLeaseCaller;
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
  if (grant === undefined) {
    const reason = policy === null ? 'unknown_workload' : 'grant_not_allowed';
    recordDbMigrationLeaseDenial(env, config, caller, waitUntil, reason, {
      target: parsed.data.target,
    });
    return { status: 'denied', reason };
  }

  if (parsed.data.target !== undefined && parsed.data.target !== grant.target) {
    recordDbMigrationLeaseDenial(env, config, caller, waitUntil, 'target_mismatch', {
      target: parsed.data.target,
    });
    return { status: 'denied', reason: 'target_mismatch' };
  }

  const auditCaller = githubCaller(caller);
  if (auditCaller === null) {
    recordDbMigrationLeaseDenial(env, config, caller, waitUntil, 'identity_rejected', {
      target: grant.target,
    });
    return { status: 'denied', reason: 'identity_rejected' };
  }

  const ttlSeconds = Math.min(parsed.data.ttlSeconds ?? grant.ttlSeconds, grant.ttlSeconds);
  const requestedAt = Date.now();
  const outcome = await callWithDeadline(
    async () =>
      await getDbMigrationLeaseStub(env, config).issue({
        environment: config.environment,
        caller: auditCaller,
        grant,
        ttlSeconds,
        requestedAt,
      }),
    DB_MIGRATION_LEASE_OBJECT_DEADLINE_MS
  );
  if (outcome.status !== 'answered') {
    console.error('sts: db migration lease object call failed; no lease is returned', {
      workload: caller.workload,
      target: grant.target,
      outcome: outcome.status,
      reason:
        outcome.status === 'failed' && outcome.error instanceof Error ? outcome.error.name : 'none',
    });
    return UNAVAILABLE;
  }

  const result = outcome.value;
  if (result.status === 'unavailable') return result;
  if (result.status === 'limited' || result.status === 'refused') {
    recordDbMigrationLeaseDenial(env, config, caller, waitUntil, result.reason, {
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
  };
}

/**
 * Revokes one of the caller's own DB migration leases (same workload and same GitHub run).
 */
export async function serveDbMigrationLeaseRevoke(
  env: Env,
  config: StsConfig,
  input: { caller: DbMigrationLeaseCaller; request: unknown; waitUntil: WaitUntil }
): Promise<DbMigrationLeaseRevokeResult> {
  const { caller, waitUntil } = input;
  const parsed = DbMigrationLeaseRevokeRequestSchema.safeParse(input.request);
  if (!parsed.success) return { status: 'invalid_request' };

  const { leaseId } = parsed.data;
  const auditCaller = githubCaller(caller);
  if (auditCaller === null) {
    recordDbMigrationLeaseDenial(env, config, caller, waitUntil, 'not_owner', { leaseId });
    return { status: 'not_found' };
  }

  let result: DbMigrationLeaseRevokeOutcome;
  try {
    result = await withDORetry(
      () => getDbMigrationLeaseStub(env, config),
      async stub => {
        const reply = await stub.revoke({
          environment: config.environment,
          caller: auditCaller,
          leaseId,
        });
        try {
          return { ...reply };
        } finally {
          reply[Symbol.dispose]?.();
        }
      },
      'sts.revokeDbMigrationLease',
      {
        ...DEFAULT_DO_RETRY_CONFIG,
        scope: { deadlineAt: Date.now() + DB_MIGRATION_LEASE_OBJECT_DEADLINE_MS },
      }
    );
  } catch (error) {
    const deadline = isDurableObjectRetryDeadline(error);
    console.error('sts: db migration lease revoke call failed', {
      workload: caller.workload,
      outcome: deadline ? 'deadline' : 'failed',
      reason: !deadline && error instanceof Error ? error.name : 'none',
    });
    return UNAVAILABLE;
  }

  if (result.status === 'unavailable') return result;
  if (result.status === 'not_found') {
    recordDbMigrationLeaseDenial(env, config, caller, waitUntil, result.reason, { leaseId });
    return { status: 'not_found' };
  }
  return { status: 'revoked', leaseId };
}
