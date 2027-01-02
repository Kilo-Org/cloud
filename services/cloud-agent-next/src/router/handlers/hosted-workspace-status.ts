import { TRPCError } from '@trpc/server';
import { cloud_billing_sku, container_usage_interval } from '@kilocode/db/schema';
import { desc, eq } from 'drizzle-orm';
import { getPgDb } from '../../db/pg.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { getSandboxControlStub } from '../../sandbox-control/stub.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import type { ControlPlaneSandboxPeer } from '../../control-plane/session/session-do.js';
import type { SandboxStatusSnapshot } from '../../shared/sandbox-status.js';
import {
  getHostedWorkspaceStatusInput,
  getHostedWorkspaceStatusOutput,
  type GetHostedWorkspaceStatusOutput,
} from '../../shared/hosted-workspace-status.js';
import type { WorkspaceRuntimeStatus } from '../../shared/workspace-runtime-status.js';
import { sessionIngest } from '../../session-ingest-auth.js';
import type { TRPCContext } from '../../types.js';
import { protectedProcedure } from '../auth.js';
import { getAuthorizedHostedWorkspace } from './hosted-workspace-access.js';

export {
  getHostedWorkspaceStatusInput,
  hostedWorkspaceComputeSchema,
  getHostedWorkspaceStatusOutput,
} from '../../shared/hosted-workspace-status.js';
export type {
  GetHostedWorkspaceStatusInput,
  GetHostedWorkspaceStatusOutput,
} from '../../shared/hosted-workspace-status.js';

const ROOT_STATUS_ATTEMPTS = 3;

/** A receiver that predates an RPC method appears callable through a Workers RPC stub. */
function isRpcMethodUnavailable(error: unknown, method: string): boolean {
  return (
    error instanceof Error &&
    error.message.includes('does not implement the method') &&
    error.message.includes(method)
  );
}

/**
 * Passive, workspace-keyed status and billing projection.
 *
 * Every read here is snapshot-only: owner-scoped catalog/journal rows, the
 * stored sandbox allocation snapshot, stored per-provider billing state and the
 * immutable billing-SKU rate. None of them allocates compute, prepares a
 * runtime, admits work or opens a billing interval. Automatic idle shutdown and
 * wake-on-next-input remain Cloud's only workspace lifecycle.
 *
 * Removing a workspace from one IDE's Agent Manager is a client-local action:
 * it performs no Cloud mutation and is not represented by any operation here or
 * in the delete-workspace mutation. Only `deleteWorktree` destroys Cloud state.
 */
export const getHostedWorkspaceStatus = protectedProcedure
  .input(getHostedWorkspaceStatusInput)
  .output(getHostedWorkspaceStatusOutput)
  .query(async ({ input, ctx }) => {
    const workspace = await getAuthorizedHostedWorkspace(ctx, input, {
      sessionLimit: ROOT_STATUS_ATTEMPTS,
    });
    const status = await sessionIngest(ctx.env, ctx.executionCtx).getCloudAgentWorkspaceStatus({
      kiloUserId: ctx.userId,
      workspaceId: input.workspaceId,
      authorizedWorkspace: {
        userId: workspace.userId,
        organizationId: workspace.organizationId,
        deletionState: workspace.deletionState,
      },
    });
    if (!status) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace not found' });
    }

    const runtime =
      status.deletionState === 'deleted'
        ? null
        : await readWorkspaceRuntime(ctx, workspace, status.sandboxId);
    const billingBlocked = runtime?.billing?.blocked ?? null;
    const billingStatusUnavailable =
      runtime?.billing?.enforcementRequested === true && billingBlocked === null;
    const deleted = status.deletionState === 'deleted';
    const deleting = status.deletionState === 'deleting';
    return getHostedWorkspaceStatusOutput.parse({
      workspaceId: status.workspaceId,
      userId: ctx.userId,
      organizationId: workspace.organizationId,
      deletionState: status.deletionState,
      observedAt: Date.now(),
      compute: projectCompute(runtime?.sandbox ?? null),
      activity: {
        activeSessionCount: status.activeSessionCount,
        hasActiveTurn: status.activeSessionCount > 0,
      },
      wakeOnInput: {
        available: !deleted && !deleting && billingBlocked !== true && !billingStatusUnavailable,
        blockedReason: deleted
          ? 'deleted'
          : deleting
            ? 'deleting'
            : billingBlocked === true
              ? 'billing_blocked'
              : billingStatusUnavailable
                ? 'billing_status_unavailable'
                : null,
      },
      billing: await projectBilling(ctx, runtime),
      deletion: status.deletion,
    });
  });

async function readSandboxRuntimeDirect(
  stub: ControlPlaneSandboxPeer
): Promise<WorkspaceRuntimeStatus> {
  if (typeof stub.getWorkspaceSandboxRuntime === 'function') {
    try {
      return (await stub.getWorkspaceSandboxRuntime()).runtime;
    } catch (error) {
      // Older Sandbox DOs do not implement the runtime-only RPC; fall back to
      // the status RPC that predates it instead of treating the DO as down.
      if (!isRpcMethodUnavailable(error, 'getWorkspaceSandboxRuntime')) throw error;
    }
  }
  return (await stub.getWorkspaceSandboxStatus()).runtime;
}

async function readWorkspaceRuntime(
  ctx: TRPCContext,
  workspace: { sessions: ReadonlyArray<{ cloudAgentSessionId: string }> },
  sandboxId: string | null
): Promise<WorkspaceRuntimeStatus | null> {
  // A workspace placed before its first chat has no Session DO. The sandbox DO
  // owns its compute, so a placed workspace is read directly from it.
  if (sandboxId !== null) {
    try {
      const stub = getSandboxControlStub(ctx.env, sandboxId) as unknown as ControlPlaneSandboxPeer;
      return await readSandboxRuntimeDirect(stub);
    } catch {
      // Fall through to the session projection; a transient DO error must not
      // turn a legible workspace into an error page.
      logControlDiagnostic(
        'hosted_workspace_status_fallback',
        { sandboxId, reason: 'sandbox_do_unavailable' },
        'warn'
      );
    }
  }
  let fallback: WorkspaceRuntimeStatus | null = null;
  for (const session of workspace.sessions.slice(0, ROOT_STATUS_ATTEMPTS)) {
    let candidate: WorkspaceRuntimeStatus;
    try {
      candidate = await getSandboxSessionStub(
        ctx.env,
        ctx.userId,
        session.cloudAgentSessionId
      ).getWorkspaceRuntimeStatus();
    } catch {
      continue;
    }
    if (candidate.sandbox.detailCode !== 'status_unavailable' || candidate.billing !== null) {
      return candidate;
    }
    fallback ??= candidate;
  }
  return fallback;
}

function projectCompute(
  snapshot: SandboxStatusSnapshot | null
): GetHostedWorkspaceStatusOutput['compute'] {
  if (snapshot === null) {
    return {
      status: 'unknown',
      detailCode: 'status_unavailable',
      provider: 'Unknown',
      observedAt: Date.now(),
      estimatedSleepAt: null,
    };
  }
  return {
    status: snapshot.status,
    detailCode: snapshot.detailCode,
    provider: snapshot.provider,
    observedAt: snapshot.observedAt,
    estimatedSleepAt: snapshot.estimatedSleepAt,
  };
}

async function projectBilling(
  ctx: TRPCContext,
  runtime: WorkspaceRuntimeStatus | null
): Promise<GetHostedWorkspaceStatusOutput['billing']> {
  const billing = runtime?.billing ?? null;
  const resolved = await resolveWorkspaceRate(
    ctx,
    billing?.sku ?? null,
    billing?.meterInstanceId ?? null
  );
  return {
    payer: billing?.payer ? { type: billing.payer.type, id: billing.payer.id } : null,
    actor: billing?.actor ? { type: billing.actor.type, id: billing.actor.id } : null,
    onBehalfOf: billing?.onBehalfOf
      ? { type: billing.onBehalfOf.type, id: billing.onBehalfOf.id }
      : null,
    sku: resolved?.sku ?? null,
    blocked: billing?.blocked ?? null,
    enforcementRequested: billing?.enforcementRequested === true,
    intervalStartedAt: billing?.intervalStartedAt ?? null,
    rate: resolved?.rate ?? null,
  };
}

type ResolvedWorkspaceRate = {
  sku: string;
  rate: NonNullable<GetHostedWorkspaceStatusOutput['billing']['rate']>;
};

/**
 * Resolves the workspace's one compute rate. The live allocation carries the
 * SKU; a sleeping workspace recovers the last metered SKU from the immutable
 * usage interval for its sandbox. Neither read opens an interval.
 */
async function resolveWorkspaceRate(
  ctx: TRPCContext,
  liveSku: string | null,
  meterInstanceId: string | null
): Promise<ResolvedWorkspaceRate | null> {
  try {
    let sku = liveSku;
    let rateCentsPerSecond: string | null = null;
    if (sku === null && meterInstanceId !== null) {
      const [interval] = await getPgDb(ctx.env)
        .select({
          sku: container_usage_interval.cloud_billing_sku_id,
          rateCentsPerSecond: container_usage_interval.rate_cents_per_unit,
        })
        .from(container_usage_interval)
        .where(eq(container_usage_interval.instance_id, meterInstanceId))
        .orderBy(desc(container_usage_interval.started_at))
        .limit(1);
      if (!interval) return null;
      sku = interval.sku;
      rateCentsPerSecond = interval.rateCentsPerSecond;
    }
    if (sku === null) return null;
    if (rateCentsPerSecond === null) {
      const [row] = await getPgDb(ctx.env)
        .select({ rateCentsPerSecond: cloud_billing_sku.rate_cents_per_unit })
        .from(cloud_billing_sku)
        .where(eq(cloud_billing_sku.id, sku))
        .limit(1);
      rateCentsPerSecond = row?.rateCentsPerSecond ?? null;
    }
    if (rateCentsPerSecond === null) return null;
    const estimatedHourlyMicrodollars = hourlyMicrodollars(rateCentsPerSecond);
    if (estimatedHourlyMicrodollars === undefined) return null;
    return {
      sku,
      rate: { rateCentsPerSecond, estimatedHourlyMicrodollars },
    };
  } catch {
    return null;
  }
}

const BILLING_RATE_PATTERN = /^(0|[1-9]\d{0,11})(?:\.(\d{1,12}))?$/;

/**
 * Converts the immutable per-second SKU rate (cents, up to 12 decimals) into
 * whole microdollars per hour using integer arithmetic.
 */
export function hourlyMicrodollars(rate: string): number | undefined {
  const match = BILLING_RATE_PATTERN.exec(rate);
  if (!match) return undefined;
  const fraction = (match[2] ?? '').padEnd(12, '0');
  const scaled = BigInt(`${match[1]}${fraction}`);
  if (scaled <= 0n) return undefined;
  // rate * 3600 seconds * 10_000 microdollars per cent, floored.
  const value = (scaled * 36n) / 1_000_000n;
  const microdollars = Number(value);
  return Number.isSafeInteger(microdollars) ? microdollars : undefined;
}
