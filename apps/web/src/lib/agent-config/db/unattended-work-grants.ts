import 'server-only';

import {
  agent_configs,
  github_app_installations,
  platform_integrations,
  work_grant_root_retirements,
} from '@kilocode/db/schema';
import {
  insertWorkGrantRetirements,
  workGrantRuntimeKeys,
  workGrantRuntimeSchema,
  type WorkGrantRetirement,
} from '@kilocode/db/unattended-work-grants';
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
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';

const {
  active: activeKey,
  integrations: integrationsKey,
  removed: removedKey,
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
export type EnrollWorkGrant = (target: Target) => Promise<string>;

function unavailable() {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Automation authorization is unavailable. Try again.',
  });
}

function unauthorized() {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Sign in again to authorize automation.' });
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

  return async target => {
    const cookie = ctx.headersList?.get('cookie');
    if (!cookie || ctx.interactiveUtsBrowser !== true || !ctx.webSessionPepper)
      throw unauthorized();
    const setup = browserSessionSetup(undefined, undefined, 'existing');
    if (!setup) throw unavailable();
    const authority = await readBrowserAuthority(cookie, setup.appOrigin.startsWith('https://'));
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
    if (result.kind === 'ok') return result.value;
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
  platform: string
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
  if (!integration) return null;
  if (platform !== 'github') return integration;
  if (
    !integration.github_installation_id ||
    !integration.platform_installation_id ||
    integration.github_connection_role !== 'workflow'
  )
    return null;
  const [canonical] = await tx
    .select()
    .from(github_app_installations)
    .where(
      and(
        eq(github_app_installations.id, integration.github_installation_id),
        eq(github_app_installations.installation_id, integration.platform_installation_id),
        eq(github_app_installations.lifecycle_state, 'active'),
        isNull(github_app_installations.auth_invalid_at),
        isNull(github_app_installations.deleted_at)
      )
    );
  if (!canonical) return null;
  return { ...integration, repositories: canonical.repositories };
}

/** Reconcile only the caller's root family while holding the row lock. */
export async function reconcileWorkGrants(
  tx: DrizzleTransaction,
  configId: string,
  family: 'security-config:' | 'review-installation:',
  desired: { target: Target; integrationId?: string } | null,
  enroll?: EnrollWorkGrant,
  replace = false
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
  for (const [target, uuid] of Object.entries(active)) {
    if (!target.startsWith(family)) continue;
    if (
      !replace &&
      desired?.target === target &&
      (desired.integrationId === undefined ||
        state[integrationsKey][target] === desired.integrationId)
    )
      continue;
    retirements.push({
      grant_id: uuid,
      target: WorkGrantRootRevokeSchema.shape.target.parse(target),
    });
    delete active[target];
    delete state[integrationsKey][target];
    delete state[removedKey][target];
    changed = true;
  }
  if (enroll && desired && !Object.hasOwn(active, desired.target)) {
    active[desired.target] = await enroll(desired.target);
    if (desired.integrationId !== undefined) {
      state[integrationsKey][desired.target] = desired.integrationId;
    }
    changed = true;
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
    .orderBy(work_grant_root_retirements.created_at, work_grant_root_retirements.grant_id)
    .limit(12);
  const settled = await Promise.allSettled(pending.map(grant => revokePendingWorkGrants([grant])));
  return {
    pendingGrants: pending.length,
    failedGrants: settled.filter(result => result.status === 'rejected').length,
  };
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
    for (const grant of pending) {
      const response = await fetch(`${setup.issuer}${UTS_WORK_GRANT_REVOKE_PATH}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(grant),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      });
      void response.body?.cancel().catch(() => undefined);
      const exactRetirement = and(
        eq(work_grant_root_retirements.grant_id, grant.grant_id),
        eq(work_grant_root_retirements.target, grant.target)
      );
      if (response.status === 204) {
        await db.delete(work_grant_root_retirements).where(exactRetirement);
        continue;
      }
      if (response.status === 404) {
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
