import 'server-only';

import { agent_configs } from '@kilocode/db/schema';
import {
  UTS_WORK_GRANT_REVOKE_PATH,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  WorkGrantRevokeSchema,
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
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

const activeKey = 'uts_work_grants';
const pendingKey = 'uts_pending_work_grant_revocations';
const runtimeSchema = z.object({
  [activeKey]: z.record(z.string(), z.uuid()).default({}),
  [pendingKey]: z.record(z.uuid(), WorkGrantRevokeSchema.shape.target).default({}),
});

const workScopes = [
  'cloud-agent-next:security-analysis.control',
  'kilo-gateway:security-analysis.inference',
] satisfies WorkflowGrantRequest['scopes'];

type Target = z.infer<typeof WorkGrantRevokeSchema>['target'];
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

export function securityWorkGrantEnrollment(
  ctx: TRPCContext,
  orgId?: string
): EnrollWorkGrant | undefined {
  if (process.env.SECURITY_ANALYSIS_WORK_GRANT_ISSUER !== 'uts') return undefined;

  return async target => {
    const cookie = ctx.headersList?.get('cookie');
    if (!cookie || ctx.interactiveUtsBrowser !== true || !ctx.webSessionPepper) throw unauthorized();
    const setup = browserSessionSetup(undefined, undefined, 'existing');
    if (!setup) throw unavailable();
    const authority = await readBrowserAuthority(cookie, setup.appOrigin.startsWith('https://'));
    if (authority.kind === 'unavailable') throw unavailable();
    if (authority.kind !== 'current' || authority.authority.family !== 'uts' ||
      authority.authority.user_id !== ctx.user.id) throw unauthorized();
    const credential = decodeBrowserSessionCookie(authority.credential);
    if (!credential || !isBrowserSessionBindingCurrent(credential.binding, ctx.webSessionPepper)) {
      throw unauthorized();
    }
    const result = await setup.client.createWorkflowGrant(credential.handle, {
      purpose: 'security-auto-analysis',
      scopes: workScopes,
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

/** Reconcile only the caller's root family while holding the row lock. */
export async function reconcileWorkGrants(
  tx: DrizzleTransaction,
  configId: string,
  family: 'security-config:' | 'review-installation:',
  desired: ReadonlySet<Target>,
  enroll?: EnrollWorkGrant,
  replace = false
): Promise<void> {
  const [row] = await tx.select({ state: agent_configs.runtime_state })
    .from(agent_configs).where(eq(agent_configs.id, configId)).for('update');
  if (!row) throw unavailable();
  const state = runtimeSchema.parse(row.state ?? {});
  const active = state[activeKey];
  const pending = state[pendingKey];
  let changed = false;
  for (const [target, uuid] of Object.entries(active)) {
    if (!target.startsWith(family) || (!replace && desired.has(target))) continue;
    pending[uuid] = WorkGrantRevokeSchema.shape.target.parse(target);
    delete active[target];
    changed = true;
  }
  if (enroll) {
    for (const target of desired) {
      if (Object.hasOwn(active, target)) continue;
      active[target] = await enroll(target);
      changed = true;
    }
  }
  if (changed) {
    await tx.update(agent_configs).set({
      runtime_state: sql`coalesce(${agent_configs.runtime_state}, '{}'::jsonb) || ${JSON.stringify(state)}::jsonb`,
    }).where(eq(agent_configs.id, configId));
  }
}

export async function revokePendingWorkGrants(configId: string): Promise<void> {
  const [row] = await db.select({ state: agent_configs.runtime_state })
    .from(agent_configs).where(eq(agent_configs.id, configId));
  if (!row) return;
  const pending = Object.entries(runtimeSchema.parse(row.state ?? {})[pendingKey]);
  if (pending.length === 0) return;

  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (!setup) throw unavailable();
  const request = { audience: 'uts', scope: UTS_WORK_GRANT_REVOKE_SCOPE } as const;
  try {
    const token = setup.environment === 'development' && process.env.STS_URL
      ? await stsServiceTokenFrom(process.env.STS_URL, request)
      : await stsServiceToken(setup.environment, request);
    for (const [grantId, target] of pending) {
      const response = await fetch(`${setup.issuer}${UTS_WORK_GRANT_REVOKE_PATH}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_id: grantId, target }),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      });
      void response.body?.cancel().catch(() => undefined);
      if (response.status !== 204) throw unavailable();
      await db.update(agent_configs).set({
        runtime_state: sql`jsonb_set(${agent_configs.runtime_state}, ARRAY[${pendingKey}], (${agent_configs.runtime_state} -> ${pendingKey}) - ${grantId})`,
      }).where(and(
        eq(agent_configs.id, configId),
        sql`${agent_configs.runtime_state} -> ${pendingKey} ->> ${grantId} = ${target}`,
      ));
    }
  } catch {
    throw unavailable();
  }
}
