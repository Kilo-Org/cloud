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
  type WorkflowGrantRequest,
} from '@kilocode/uts-contracts';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { stsServiceToken, stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { z } from 'zod';

const {
  active: activeKey,
  integrations: integrationsKey,
  authorizers: authorizersKey,
} = workGrantRuntimeKeys;

type Purpose = 'security-auto-analysis' | 'code-review';
const workScopes = {
  'security-auto-analysis': [
    'cloud-agent-next:security-analysis.control',
    'kilo-gateway:security-analysis.inference',
  ],
  'code-review': [
    'cloud-agent-next:review-session.start',
    'cloud-agent-next:review-session.resume',
  ],
} satisfies Record<Purpose, WorkflowGrantRequest['scopes']>;

type Target = z.infer<typeof WorkGrantRootRevokeSchema>['target'];
export type EnrollWorkGrant = (
  target: Target,
  tx: DrizzleTransaction
) => Promise<{ id: string; authorizer: string }>;
export type DesiredWorkGrant = { target: Target; integrationId: string; authorize: boolean };

function unavailable() {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Automation authorization is unavailable. Try again.',
  });
}

function unauthorized() {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Sign in again to authorize automation.' });
}

export async function lockWorkGrantAuthorizer(
  tx: DrizzleTransaction,
  userId: string
): Promise<void> {
  const [user] = await tx
    .select({ blockedReason: kilocode_users.blocked_reason })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .for('share');
  if (!user || isGoneOrDeletingBlockedReason(user.blockedReason)) throw unauthorized();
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

  return async (target, tx) => {
    const cookie = ctx.headersList?.get('cookie');
    if (!cookie || ctx.interactiveUtsBrowser !== true || !ctx.webSessionPepper)
      throw unauthorized();
    const setup = browserSessionSetup(undefined, undefined, 'existing');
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
    const result = await setup.client.createWorkflowGrant(credential.handle, {
      purpose,
      scopes: workScopes[purpose],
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

export async function lockWorkGrantIntegration(
  tx: DrizzleTransaction,
  integrationId: string,
  owner: { type: 'user' | 'org'; id: string },
  platform: string,
  purpose: Purpose
) {
  const [integration] = await tx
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
    )
    .for('update');
  if (!integration || platform !== 'github') return integration ?? null;

  // After a lock wait, a new statement sees the repository snapshot committed by the writer.
  const [canonical] = await tx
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

/** Reconcile only the caller's root family while holding the row lock. */
export async function reconcileWorkGrants(
  tx: DrizzleTransaction,
  configId: string,
  family: 'security-config:' | 'review-installation:',
  desired: readonly DesiredWorkGrant[],
  enroll?: EnrollWorkGrant
): Promise<WorkGrantRetirement[]> {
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
      const opened = await enroll(root.target, tx);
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

export async function publishWorkGrantRetirements(
  pending: readonly WorkGrantRetirement[]
): Promise<number> {
  const settled = await Promise.allSettled(pending.map(grant => revokePendingWorkGrants([grant])));
  const failed = pending.filter((_, i) => settled[i].status === 'rejected');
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
  return failed.length;
}

export async function revokePendingWorkGrants(
  pending: readonly WorkGrantRetirement[]
): Promise<void> {
  if (pending.length === 0) return;

  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (!setup) throw unavailable();
  const request = { audience: 'uts', scope: UTS_WORK_GRANT_REVOKE_SCOPE } as const;
  try {
    let token: string;
    if (setup.environment === 'development') {
      const localSts = process.env.STS_URL;
      if (!localSts) throw unavailable();
      token = await stsServiceTokenFrom(localSts, request);
    } else {
      token = await stsServiceToken(setup.environment, request);
    }
    for (const { grant_id, target } of pending) {
      const response = await fetch(`${setup.issuer}${UTS_WORK_GRANT_REVOKE_PATH}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_id, target }),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      });
      void response.body?.cancel().catch(() => undefined);
      const exactRetirement = and(
        eq(work_grant_root_retirements.grant_id, grant_id),
        eq(work_grant_root_retirements.target, target)
      );
      if (response.status === 204) {
        await db.delete(work_grant_root_retirements).where(exactRetirement);
        continue;
      }
      if (response.status === 404) {
        // An acknowledged terminal authority version means the issuer already cascaded this author's grant.
        await db.delete(work_grant_root_retirements).where(
          and(
            exactRetirement,
            sql`EXISTS (
          SELECT FROM ${uts_web_authority_versions} v
          WHERE v.stream = 'user' AND v.subject = ${work_grant_root_retirements.authorizer_id}
            AND v.deleted AND NOT EXISTS (
              SELECT FROM ${uts_web_authority_outbox} q
              WHERE q.stream = v.stream AND q.subject = v.subject AND q.source_version = v.source_version
            )
        )`
          )
        );
        const [stillPending] = await db
          .select({ id: work_grant_root_retirements.grant_id })
          .from(work_grant_root_retirements)
          .where(exactRetirement)
          .limit(1);
        if (!stillPending) continue;
      }
      throw unavailable();
    }
  } catch {
    throw unavailable();
  }
}
