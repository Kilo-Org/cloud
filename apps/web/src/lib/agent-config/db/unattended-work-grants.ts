import 'server-only';

import {
  activeCanonicalGitHubInstallation,
  reviewWorkflowGitHubConnection,
} from '@/lib/integrations/db/predicates';
import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import {
  agent_configs,
  github_app_installations,
  kilocode_users,
  platform_integrations,
  uts_web_authority_outbox,
  uts_web_authority_versions,
  work_grant_root_retirements,
} from '@kilocode/db/schema';
import {
  insertWorkGrantRetirements,
  retireWorkGrant,
  workGrantRuntimeKeys,
  workGrantRuntimeSchema,
  type WorkGrantRetirement,
} from '@kilocode/db/unattended-work-grants';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import {
  UTS_WORK_GRANT_REVOKE_PATH,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  WorkGrantRootRevokeSchema,
  utsWorkGrantScopesForPurpose,
} from '@kilocode/uts-contracts';
import { captureException } from '@sentry/nextjs';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { stsCallerToken, stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  decodeBrowserSessionCookie,
  existingBrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import pLimit from 'p-limit';
import type { z } from 'zod';

const {
  active: activeKey,
  integrations: integrationsKey,
  authorizers: authorizersKey,
} = workGrantRuntimeKeys;

const WORK_GRANT_REVOKE_CONCURRENCY = 4;

type Purpose = 'security-auto-analysis' | 'code-review';

export type WorkGrantTarget = z.infer<typeof WorkGrantRootRevokeSchema>['target'];
export type EnrolledWorkGrant = { id: string; authorizer: string };
export type PreEnrolledWorkGrants = Map<WorkGrantTarget, EnrolledWorkGrant>;
export type EnrollWorkGrant = (
  target: WorkGrantTarget,
  tx?: DrizzleTransaction
) => Promise<EnrolledWorkGrant>;
export type DesiredWorkGrant = {
  target: WorkGrantTarget;
  integrationId: string;
  authorize: boolean;
};

export class MissingPreEnrolledWorkGrantsError extends Error {
  constructor(readonly targets: readonly WorkGrantTarget[]) {
    super(`Work grants were not pre-enrolled for: ${targets.join(', ')}`);
    this.name = 'MissingPreEnrolledWorkGrantsError';
  }
}

/**
 * Signals that a caller-owned transaction found work grants that were not pre-enrolled. The
 * transaction must roll back; the caller enrolls the missing grants outside any transaction
 * (`enroll`) and retries the transaction once.
 */
export class RetryableWorkGrantEnrollmentError extends MissingPreEnrolledWorkGrantsError {
  constructor(
    targets: readonly WorkGrantTarget[],
    readonly enroll: () => Promise<void>
  ) {
    super(targets);
    this.name = 'RetryableWorkGrantEnrollmentError';
  }
}

function workGrantRetirement(
  target: WorkGrantTarget,
  grant: EnrolledWorkGrant
): WorkGrantRetirement {
  return { grant_id: grant.id, target, authorizer_id: grant.authorizer };
}

export function unusedPreEnrolledWorkGrants(
  preEnrolled: PreEnrolledWorkGrants,
  used: ReadonlySet<WorkGrantTarget>
): WorkGrantRetirement[] {
  const retirements: WorkGrantRetirement[] = [];
  for (const [target, grant] of preEnrolled) {
    if (!used.has(target)) retirements.push(workGrantRetirement(target, grant));
  }
  return retirements;
}

export async function recordWorkGrantRetirements(
  retirements: readonly WorkGrantRetirement[],
  { backoff = false }: { backoff?: boolean } = {}
): Promise<void> {
  if (!retirements.length) return;
  await db
    .insert(work_grant_root_retirements)
    .values(
      backoff
        ? retirements.map(retirement => ({
            ...retirement,
            due_at: sql`now() + interval '1 hour'`,
          }))
        : [...retirements]
    )
    .onConflictDoNothing();
}

async function publishUnusedWorkGrantRetirements(
  retirements: readonly WorkGrantRetirement[]
): Promise<void> {
  if (!retirements.length) return;
  const targets = retirements.map(retirement => retirement.target);
  let recorded = true;
  try {
    await recordWorkGrantRetirements(retirements);
  } catch (error) {
    recorded = false;
    console.warn('Could not record unused pre-enrolled work-grant retirements', error);
    captureException(error, {
      tags: { operation: 'unattended-work-grants', step: 'record-unused-retirement' },
      extra: { targets },
    });
  }
  try {
    const failed = await publishWorkGrantRetirementsDetailed(retirements, recorded);
    if (failed.length) {
      if (!recorded) {
        // The outbox insert failed and the revoke failed too: retry recording the failed
        // retirements so the drain can retry them instead of losing the live grant.
        try {
          await recordWorkGrantRetirements(failed, { backoff: true });
          recorded = true;
        } catch (error) {
          console.warn('Could not record failed unused work-grant retirements', error);
          captureException(error, {
            tags: { operation: 'unattended-work-grants', step: 'record-unused-retirement' },
            extra: { targets: failed.map(retirement => retirement.target) },
          });
        }
      }
      captureException(new Error('Could not publish unused pre-enrolled work-grant retirements'), {
        tags: { operation: 'unattended-work-grants', step: 'publish-unused-retirement' },
        extra: {
          failed: failed.length,
          recorded,
          targets: failed.map(retirement => retirement.target),
        },
      });
    }
  } catch (error) {
    console.warn('Could not publish unused pre-enrolled work-grant retirements', error);
    captureException(error, {
      tags: { operation: 'unattended-work-grants', step: 'publish-unused-retirement' },
      extra: { recorded, targets },
    });
  }
}

export async function enrollWorkGrants(
  enroll: EnrollWorkGrant,
  targets: readonly WorkGrantTarget[]
): Promise<PreEnrolledWorkGrants> {
  const unique = [...new Set(targets)];
  const settled = await Promise.allSettled(
    unique.map(async target => ({ target, grant: await enroll(target) }))
  );
  const enrolled: PreEnrolledWorkGrants = new Map();
  let firstFailure: PromiseRejectedResult | undefined;
  for (const result of settled) {
    if (result.status === 'fulfilled') {
      enrolled.set(result.value.target, result.value.grant);
    } else {
      firstFailure ??= result;
    }
  }
  if (firstFailure) {
    await publishUnusedWorkGrantRetirements(unusedPreEnrolledWorkGrants(enrolled, new Set()));
    throw firstFailure.reason;
  }
  return enrolled;
}

export async function addPreEnrolledWorkGrants(
  enroll: EnrollWorkGrant,
  preEnrolled: PreEnrolledWorkGrants,
  targets: readonly WorkGrantTarget[]
): Promise<void> {
  const missing = targets.filter(target => !preEnrolled.has(target));
  if (!missing.length) return;
  const added = await enrollWorkGrants(enroll, missing);
  for (const [target, grant] of added) preEnrolled.set(target, grant);
}

export async function retireUnusedWorkGrants(
  preEnrolled: PreEnrolledWorkGrants,
  used: ReadonlySet<WorkGrantTarget>
): Promise<void> {
  await publishUnusedWorkGrantRetirements(unusedPreEnrolledWorkGrants(preEnrolled, used));
}

export async function committedPreEnrolledTargets(
  tx: Pick<DrizzleConnection, 'select'>,
  configId: string,
  preEnrolled: PreEnrolledWorkGrants
): Promise<Set<WorkGrantTarget>> {
  const used = new Set<WorkGrantTarget>();
  if (preEnrolled.size === 0) return used;
  const [row] = await tx
    .select({ state: agent_configs.runtime_state })
    .from(agent_configs)
    .where(eq(agent_configs.id, configId));
  const active = workGrantRuntimeSchema.parse(row?.state ?? {})[activeKey];
  for (const [target, grant] of preEnrolled) {
    if (active[target] === grant.id) used.add(target);
  }
  return used;
}

function unavailable() {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Automation authorization is unavailable. Try again.',
  });
}

function unauthorized() {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Sign in again to authorize automation.' });
}

async function readWorkGrantAuthorizer(
  connection: DrizzleConnection,
  userId: string,
  lock: boolean
): Promise<void> {
  const query = connection
    .select({ blockedReason: kilocode_users.blocked_reason })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId));
  const [user] = lock ? await query.for('share') : await query;
  if (!user || isGoneOrDeletingBlockedReason(user.blockedReason)) throw unauthorized();
}

export async function lockWorkGrantAuthorizer(
  tx: DrizzleTransaction,
  userId: string
): Promise<void> {
  await readWorkGrantAuthorizer(tx, userId, true);
}

/** Unlocked preflight read used only to reject an authorizer before pre-enrolling grants. */
export async function previewWorkGrantAuthorizer(
  connection: DrizzleConnection,
  userId: string
): Promise<void> {
  await readWorkGrantAuthorizer(connection, userId, false);
}

export function workGrantEnrollment(
  ctx: TRPCContext,
  purpose: Purpose,
  orgId?: string
): EnrollWorkGrant | undefined {
  const selector =
    purpose === 'security-auto-analysis'
      ? process.env.SECURITY_ANALYSIS_WORK_GRANT_ISSUER
      : process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
  if (selector !== 'uts') return undefined;

  let cachedSetupAndCredential:
    | Promise<{
        setup: NonNullable<ReturnType<typeof existingBrowserSessionSetup>>;
        credential: NonNullable<ReturnType<typeof decodeBrowserSessionCookie>>;
      }>
    | undefined;

  const resolveSetupAndCredential = async (tx?: DrizzleTransaction) => {
    const cookie = ctx.headersList?.get('cookie');
    if (!cookie || ctx.interactiveUtsBrowser !== true || !ctx.webSessionPepper)
      throw unauthorized();
    const setup = existingBrowserSessionSetup();
    if (!setup) throw unavailable();
    const authority = await readBrowserAuthority(
      cookie,
      setup.appOrigin.startsWith('https://'),
      tx
    );
    if (authority.kind === 'unavailable') throw unavailable();
    if (
      authority.kind !== 'current' ||
      authority.authority.family !== 'uts' ||
      authority.authority.user_id !== ctx.user.id
    )
      throw unauthorized();
    const credential = decodeBrowserSessionCookie(authority.credential);
    if (!credential || !isBrowserSessionBindingCurrent(credential.binding, ctx.webSessionPepper)) {
      throw unauthorized();
    }
    return { setup, credential };
  };

  return async (target, tx) => {
    const { setup, credential } = tx
      ? await resolveSetupAndCredential(tx)
      : await (cachedSetupAndCredential ??= resolveSetupAndCredential());
    const result = await setup.client.createWorkflowGrant(credential.handle, {
      purpose,
      scopes: utsWorkGrantScopesForPurpose(purpose),
      ...(orgId === undefined ? {} : { org: orgId }),
      target,
    });
    if (result.kind === 'ok') return { id: result.value, authorizer: ctx.user.id };
    if (result.kind === 'invalid_session') throw unauthorized();
    if (result.kind === 'failed' && result.httpStatus === 403) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Automation authorization was refused.' });
    }
    throw unavailable();
  };
}

async function readWorkGrantIntegration(
  connection: DrizzleConnection,
  integrationId: string,
  owner: { type: 'user' | 'org'; id: string },
  platform: string,
  purpose: Purpose,
  lock: boolean
) {
  const query = connection
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.id, integrationId),
        eq(platform_integrations.platform, platform),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.suspended_at),
        isNull(platform_integrations.auth_invalid_at),
        isNull(platform_integrations.github_disconnected_at),
        owner.type === 'org'
          ? eq(platform_integrations.owned_by_organization_id, owner.id)
          : eq(platform_integrations.owned_by_user_id, owner.id)
      )
    );
  const [integration] = lock ? await query.for('update') : await query;
  if (!integration || platform !== 'github') return integration ?? null;

  // After a lock wait, a new statement sees the repository snapshot committed by the writer.
  const [canonical] = await connection
    .select({ repositories: github_app_installations.repositories })
    .from(platform_integrations)
    .innerJoin(
      github_app_installations,
      eq(github_app_installations.id, platform_integrations.github_installation_id)
    )
    .where(
      and(
        eq(platform_integrations.id, integration.id),
        purpose === 'code-review'
          ? reviewWorkflowGitHubConnection()
          : and(
              activeCanonicalGitHubInstallation(),
              owner.type === 'org'
                ? organizationWorkflowGitHubConnectionSql()
                : eq(platform_integrations.github_connection_role, 'workflow')
            )
      )
    );
  return canonical ? { ...integration, repositories: canonical.repositories } : null;
}

export async function lockWorkGrantIntegration(
  tx: DrizzleTransaction,
  integrationId: string,
  owner: { type: 'user' | 'org'; id: string },
  platform: string,
  purpose: Purpose
) {
  return readWorkGrantIntegration(tx, integrationId, owner, platform, purpose, true);
}

/** Unlocked preflight read used only to pre-enroll grants before a transaction. */
export async function previewWorkGrantIntegration(
  connection: DrizzleConnection,
  integrationId: string,
  owner: { type: 'user' | 'org'; id: string },
  platform: string,
  purpose: Purpose
) {
  return readWorkGrantIntegration(connection, integrationId, owner, platform, purpose, false);
}

/** Reconcile only the caller's root family while holding the row lock. */
export async function reconcileWorkGrants(
  tx: DrizzleTransaction,
  configId: string,
  family: 'security-config:' | 'review-installation:',
  desired: readonly DesiredWorkGrant[],
  enroll?: EnrollWorkGrant | PreEnrolledWorkGrants
): Promise<WorkGrantRetirement[]> {
  if (enroll && typeof enroll !== 'function') {
    const missing = desired
      .filter(root => root.authorize && !enroll.has(root.target))
      .map(root => root.target);
    if (missing.length) throw new MissingPreEnrolledWorkGrantsError(missing);
  }
  const [row] = await tx
    .select({ state: agent_configs.runtime_state })
    .from(agent_configs)
    .where(eq(agent_configs.id, configId))
    .for('update');
  if (!row) throw unavailable();
  const state = workGrantRuntimeSchema.parse(row.state ?? {});
  const active = state[activeKey];
  const retirements: WorkGrantRetirement[] = [];
  let changed = false;
  const targets = new Map<string, DesiredWorkGrant>(desired.map(root => [root.target, root]));
  for (const [target, grantId] of Object.entries(active)) {
    if (!target.startsWith(family)) continue;
    const root = targets.get(target);
    if (root && !root.authorize && state[integrationsKey][target] === root.integrationId) continue;
    const exactTarget = WorkGrantRootRevokeSchema.shape.target.parse(target);
    retirements.push(retireWorkGrant(state, exactTarget, grantId));
    changed = true;
  }
  if (enroll) {
    for (const root of desired) {
      if (!root.authorize) continue;
      const opened =
        typeof enroll === 'function' ? await enroll(root.target, tx) : enroll.get(root.target);
      if (!opened) throw new MissingPreEnrolledWorkGrantsError([root.target]);
      active[root.target] = opened.id;
      state[integrationsKey][root.target] = root.integrationId;
      state[authorizersKey][root.target] = opened.authorizer;
      changed = true;
    }
  }
  if (changed) {
    await tx
      .update(agent_configs)
      .set({
        runtime_state: sql`coalesce(${agent_configs.runtime_state}, '{}'::jsonb) || ${JSON.stringify(state)}::jsonb`,
      })
      .where(eq(agent_configs.id, configId));
    await insertWorkGrantRetirements(tx, retirements);
  }
  return retirements;
}

export async function drainPendingWorkGrantRevocations() {
  const pending = await db
    .select({
      grant_id: work_grant_root_retirements.grant_id,
      target: work_grant_root_retirements.target,
    })
    .from(work_grant_root_retirements)
    .where(lte(work_grant_root_retirements.due_at, sql`now()`))
    .orderBy(work_grant_root_retirements.due_at, work_grant_root_retirements.grant_id)
    .limit(12);
  return {
    pendingGrants: pending.length,
    failedGrants: await publishWorkGrantRetirements(pending),
  };
}

function exactRetirementPairs(pending: readonly WorkGrantRetirement[]) {
  return or(
    ...pending.map(({ grant_id, target }) =>
      and(
        eq(work_grant_root_retirements.grant_id, grant_id),
        eq(work_grant_root_retirements.target, target)
      )
    )
  );
}

function retirementPairKey(retirement: Pick<WorkGrantRetirement, 'grant_id' | 'target'>) {
  return `${retirement.grant_id}:${retirement.target}`;
}

async function executeWorkGrantRevocations(
  pending: readonly WorkGrantRetirement[],
  { outboxRecorded = true }: { outboxRecorded?: boolean } = {}
): Promise<WorkGrantRetirement[]> {
  if (pending.length === 0) return [];

  const setup = existingBrowserSessionSetup();
  if (!setup) throw unavailable();
  const request = { audience: 'uts', scope: UTS_WORK_GRANT_REVOKE_SCOPE } as const;
  let token: string;
  try {
    token =
      setup.environment === 'development'
        ? await stsCallerToken('development', request)
        : await stsServiceToken(setup.environment, request);
  } catch {
    throw unavailable();
  }

  const limit = pLimit(WORK_GRANT_REVOKE_CONCURRENCY);
  const statuses = await Promise.all(
    pending.map(grant =>
      limit(async () => {
        try {
          const response = await fetch(`${setup.issuer}${UTS_WORK_GRANT_REVOKE_PATH}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ grant_id: grant.grant_id, target: grant.target }),
            redirect: 'error',
            cache: 'no-store',
            signal: AbortSignal.timeout(8000),
          });
          void response.body?.cancel().catch(() => undefined);
          return response.status;
        } catch {
          return undefined;
        }
      })
    )
  );

  const failed = new Set<number>();
  const acknowledged: { grant: WorkGrantRetirement; index: number }[] = [];
  const notFound: { grant: WorkGrantRetirement; index: number }[] = [];
  statuses.forEach((status, index) => {
    const grant = pending[index];
    if (!grant) return;
    if (status === 204) acknowledged.push({ grant, index });
    else if (status === 404) notFound.push({ grant, index });
    else failed.add(index);
  });

  if (acknowledged.length) {
    try {
      await db
        .delete(work_grant_root_retirements)
        .where(exactRetirementPairs(acknowledged.map(entry => entry.grant)));
    } catch {
      for (const entry of acknowledged) failed.add(entry.index);
    }
  }

  if (notFound.length) {
    let cascadeFailed = false;
    let remaining: typeof notFound = [];
    try {
      // An acknowledged terminal authority version means the issuer already cascaded this author's grant.
      const cascaded = await db
        .delete(work_grant_root_retirements)
        .where(
          and(
            exactRetirementPairs(notFound.map(entry => entry.grant)),
            sql`EXISTS (
          SELECT FROM ${uts_web_authority_versions} v
          WHERE v.stream = 'user' AND v.subject = ${work_grant_root_retirements.authorizer_id}
            AND v.deleted AND NOT EXISTS (
              SELECT FROM ${uts_web_authority_outbox} q
              WHERE q.stream = v.stream AND q.subject = v.subject AND q.source_version = v.source_version
            )
        )`
          )
        )
        .returning({
          grant_id: work_grant_root_retirements.grant_id,
          target: work_grant_root_retirements.target,
        });
      const cascadedKeys = new Set(cascaded.map(retirementPairKey));
      remaining = notFound.filter(entry => !cascadedKeys.has(retirementPairKey(entry.grant)));
    } catch {
      cascadeFailed = true;
      for (const entry of notFound) failed.add(entry.index);
    }

    if (!cascadeFailed && remaining.length) {
      if (!outboxRecorded) {
        // Without an outbox row, a 404 cannot be trusted to mean the grant was already revoked.
        for (const entry of remaining) failed.add(entry.index);
      } else {
        try {
          const stillPending = await db
            .select({
              grant_id: work_grant_root_retirements.grant_id,
              target: work_grant_root_retirements.target,
            })
            .from(work_grant_root_retirements)
            .where(exactRetirementPairs(remaining.map(entry => entry.grant)));
          const stillPendingKeys = new Set(stillPending.map(retirementPairKey));
          for (const entry of remaining) {
            if (stillPendingKeys.has(retirementPairKey(entry.grant))) failed.add(entry.index);
          }
        } catch {
          for (const entry of remaining) failed.add(entry.index);
        }
      }
    }
  }

  return pending.filter((_, index) => failed.has(index));
}

async function publishWorkGrantRetirementsDetailed(
  pending: readonly WorkGrantRetirement[],
  outboxRecorded = true
): Promise<WorkGrantRetirement[]> {
  if (pending.length === 0) return [];
  let failed: WorkGrantRetirement[];
  try {
    failed = await executeWorkGrantRevocations(pending, { outboxRecorded });
  } catch {
    failed = [...pending];
  }
  if (failed.length) {
    await db
      .update(work_grant_root_retirements)
      .set({ due_at: sql`now() + interval '1 hour'` })
      .where(
        inArray(
          work_grant_root_retirements.grant_id,
          failed.map(grant => grant.grant_id)
        )
      )
      .catch(() => console.warn('Could not back off pending work-grant retirements'));
  }
  return failed;
}

export async function publishWorkGrantRetirements(
  pending: readonly WorkGrantRetirement[]
): Promise<number> {
  return (await publishWorkGrantRetirementsDetailed(pending)).length;
}

export async function revokePendingWorkGrants(
  pending: readonly WorkGrantRetirement[],
  { outboxRecorded = true }: { outboxRecorded?: boolean } = {}
): Promise<void> {
  if (pending.length === 0) return;
  let failed: WorkGrantRetirement[];
  try {
    failed = await executeWorkGrantRevocations(pending, { outboxRecorded });
  } catch {
    throw unavailable();
  }
  if (failed.length) throw unavailable();
}
