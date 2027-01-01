import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  loadEnvironmentBuildInput,
  readEnvironmentReference,
  type EnvironmentBuildInput,
  type EnvironmentReference,
} from '@kilocode/cloud-agent-profile';
import type { WorkerDb } from '@kilocode/db/client';
import { validateBalanceOnly } from '../../balance-validation.js';
import { getPgDb } from '../../db/pg.js';
import { assertHostedTenant, effectiveHostedTenant } from '../../hosted-tenant.js';
import {
  environmentActorAccess,
  type EnvironmentActorAccess,
} from '../../environment-build/access.js';
import { resolveEnvironmentBuildTarget } from '../../environment-build/target.js';
import { environmentBuildTargetPolicy, managedComputeSkipsBalance } from '../../v1/admission.js';
import {
  environmentBuildCancelResultSchema,
  environmentBuildLogsSchema,
  environmentBuildRequestResultSchema,
  environmentBuildStatusSchema,
  environmentNetworkSecretPinsSchema,
} from '../../shared/environment-build-status.js';
import type { TRPCContext } from '../../types.js';
import { collectEnvironmentSecretPins } from '../../v1/environment-secret-pins.js';
import { personalEnvironmentBuildReadProcedure, protectedProcedure } from '../auth.js';
import { canonicalOrganizationUuidSchema } from '../../shared/organization-id.js';
import { requireInteractiveSessionSso } from '../../interactive-session-sso.js';

/**
 * Environment build operations (plan "Build admission and execution"). Every
 * handler authorizes before it reaches the coordinator: the environment must
 * exist under the caller's owner, Build, Refresh, Cancel and logs need the
 * environment management role, and status needs read access. The web router
 * checks the same roles; this is the authoritative boundary.
 */

const environmentScopeSchema = z
  .object({
    environmentId: z.string().uuid(),
    kilocodeOrganizationId: canonicalOrganizationUuidSchema.optional(),
  })
  .strict();

type Scope = z.infer<typeof environmentScopeSchema>;
type Access = 'manage' | 'read';

type EnvironmentRead<T> = {
  reference: EnvironmentReference;
  result: T;
};

function assertEnvironmentOwner(
  reference: EnvironmentReference,
  owner: EnvironmentReference['owner']
) {
  if (reference.owner.type !== owner.type || reference.owner.id !== owner.id) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
  }
}

function assertEnvironmentAccess(access: EnvironmentActorAccess, required: Access) {
  if (access === 'none') {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
  }
  if (required === 'manage' && access !== 'manage') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Managing environment builds requires an organization owner or admin',
    });
  }
}

/**
 * The actor a request acts for: a scoped personal read's identity, or the customer token's.
 * A single environment read authorizes the request; organization scopes read the environment
 * and the actor's membership concurrently, each on its own max-1 pool client.
 */
async function authorizeWith<T>(
  ctx: TRPCContext,
  scope: Scope,
  required: Access,
  read: (db: WorkerDb, environmentId: string) => Promise<EnvironmentRead<T> | null>
): Promise<EnvironmentRead<T> & { db: WorkerDb }> {
  assertHostedTenant(effectiveHostedTenant(ctx), scope.kilocodeOrganizationId);
  const actor = ctx.utsEnvironmentBuildReadUserId ?? ctx.userId;
  // A scoped personal read names no tenant, and an organization scope is never its environment.
  if (
    ctx.utsEnvironmentBuildReadUserId !== undefined &&
    scope.kilocodeOrganizationId !== undefined
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Personal environment access required' });
  }
  const owner: EnvironmentReference['owner'] = scope.kilocodeOrganizationId
    ? { type: 'organization', id: scope.kilocodeOrganizationId }
    : { type: 'user', id: actor };
  if (scope.kilocodeOrganizationId !== undefined) {
    // Each client owns a max-1 pool, so sharing one would serialize the independent reads.
    const db = getPgDb(ctx.env);
    const [environment, access] = await Promise.all([
      read(db, scope.environmentId),
      environmentActorAccess(getPgDb(ctx.env), owner, actor),
    ]);
    if (environment === null) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
    }
    assertEnvironmentOwner(environment.reference, owner);
    assertEnvironmentAccess(access, required);
    await requireInteractiveSessionSso(ctx.env, scope.kilocodeOrganizationId);
    return { ...environment, db };
  }
  const db = getPgDb(ctx.env);
  const environment = await read(db, scope.environmentId);
  if (environment === null) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
  }
  assertEnvironmentOwner(environment.reference, owner);
  const access = await environmentActorAccess(db, owner, actor);
  assertEnvironmentAccess(access, required);
  await requireInteractiveSessionSso(ctx.env, scope.kilocodeOrganizationId);
  return { ...environment, db };
}

async function authorize(
  ctx: TRPCContext,
  scope: Scope,
  required: Access
): Promise<{ reference: EnvironmentReference; db: WorkerDb }> {
  return await authorizeWith<void>(ctx, scope, required, async (db, environmentId) => {
    const reference = await readEnvironmentReference(db, environmentId);
    return reference === null ? null : { reference, result: undefined };
  });
}

async function authorizeBuildEnvironment(
  ctx: TRPCContext,
  scope: Scope,
  required: Access
): Promise<EnvironmentBuildInput & { db: WorkerDb }> {
  return await authorizeWith<EnvironmentBuildInput>(
    ctx,
    scope,
    required,
    async (db, environmentId) => {
      const buildInput = await loadEnvironmentBuildInput(db, environmentId);
      return buildInput === null ? null : { reference: buildInput.reference, result: buildInput };
    }
  ).then(({ result, db }) => ({ ...result, db }));
}

function coordinator(ctx: TRPCContext, environmentId: string) {
  return () => ctx.env.ENVIRONMENT_BUILD.getByName(environmentId);
}

export const buildEnvironment = protectedProcedure
  .input(
    environmentScopeSchema.extend({
      expectedRevision: z.number().int().positive(),
      /** Client-generated; a retried request after a lost response reuses it. */
      requestId: z.string().uuid(),
    })
  )
  .output(environmentBuildRequestResultSchema)
  .mutation(async ({ input, ctx }) => {
    const {
      db: database,
      reference,
      ...buildInput
    } = await authorizeBuildEnvironment(ctx, input, 'manage');
    const target = await resolveEnvironmentBuildTarget({
      env: ctx.env,
      ctx: ctx.executionCtx,
      db: database,
      reference,
      repoFullName: buildInput.repoFullName,
      commands: buildInput.commands,
      sandboxAllocation: buildInput.sandboxAllocation,
      egressMode: buildInput.egressMode,
    });
    if (!target.ok) {
      return { status: 'rejected' as const, reason: 'unsupported_provider' as const };
    }
    const policy = await environmentBuildTargetPolicy(
      ctx.env,
      {
        userId: ctx.userId,
        orgId: input.kilocodeOrganizationId ?? null,
      },
      target.target
    );
    if (policy === null || !managedComputeSkipsBalance(policy)) {
      // A manual build fails fast with a specific, recoverable billing reason.
      const balance = await validateBalanceOnly(
        ctx.authToken,
        input.kilocodeOrganizationId,
        ctx.env,
        ctx.executionCtx
      );
      if (!balance.success) {
        if (balance.status === 402) {
          return { status: 'rejected' as const, reason: 'billing_blocked' as const };
        }
        // A manual build has no later balance check, so an unknown balance must not start one.
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'The account balance is unavailable. Try again.',
        });
      }
    }
    return coordinator(ctx, input.environmentId)().requestBuild({
      environmentId: input.environmentId,
      owner: reference.owner,
      expectedRevision: input.expectedRevision,
      requestId: input.requestId,
      trigger: 'manual',
      actorUserId: ctx.userId,
      expectedTarget: target.target,
    });
  });

export const getEnvironmentBuildStatus = personalEnvironmentBuildReadProcedure
  .input(environmentScopeSchema)
  .output(environmentBuildStatusSchema)
  .query(async ({ input, ctx }) => {
    const { reference } = await authorize(ctx, input, 'read');
    return coordinator(ctx, input.environmentId)().status({
      environmentId: input.environmentId,
      owner: reference.owner,
      configurationRevision: reference.configurationRevision,
    });
  });

export const getEnvironmentBuildLogs = personalEnvironmentBuildReadProcedure
  .input(
    environmentScopeSchema.extend({
      buildId: z.string().uuid(),
      cursor: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(1000).default(500),
    })
  )
  .output(environmentBuildLogsSchema)
  .query(async ({ input, ctx }) => {
    await authorize(ctx, input, 'manage');
    const logs = await coordinator(ctx, input.environmentId)().logs({
      environmentId: input.environmentId,
      buildId: input.buildId,
      cursor: input.cursor,
      limit: input.limit,
    });
    if (logs === null) throw new TRPCError({ code: 'NOT_FOUND', message: 'Build not found' });
    return logs;
  });

export const cancelEnvironmentBuild = protectedProcedure
  .input(environmentScopeSchema.extend({ buildId: z.string().uuid() }))
  .output(environmentBuildCancelResultSchema)
  .mutation(async ({ input, ctx }) => {
    await authorize(ctx, input, 'manage');
    return coordinator(ctx, input.environmentId)().cancel({
      environmentId: input.environmentId,
      buildId: input.buildId,
    });
  });

/**
 * The AWS SSM parameters a live workspace still pins for the caller's tenant. The environment
 * router calls this from `settle`, after the environment row and its variables are gone, so
 * the read authorizes the tenant instead of a row and never returns a value. When the row still
 * exists it must belong to the caller, so the one-bit recent-read answer is not an oracle for
 * another tenant's environment. A lookup the Worker cannot complete answers `safe: false`, and
 * the caller keeps every candidate.
 */
export const getEnvironmentNetworkSecretPins = protectedProcedure
  .input(environmentScopeSchema)
  .output(environmentNetworkSecretPinsSchema)
  .query(async ({ input, ctx }) => {
    if (ctx.utsEnvironmentBuildReadUserId !== undefined) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Environment write access required' });
    }
    assertHostedTenant(effectiveHostedTenant(ctx), input.kilocodeOrganizationId);
    const owner: EnvironmentReference['owner'] = input.kilocodeOrganizationId
      ? { type: 'organization', id: input.kilocodeOrganizationId }
      : { type: 'user', id: ctx.userId };
    if (owner.type === 'organization') {
      const access = await environmentActorAccess(getPgDb(ctx.env), owner, ctx.userId);
      if (access !== 'manage') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Managing environment builds requires an organization owner or admin',
        });
      }
      await requireInteractiveSessionSso(ctx.env, input.kilocodeOrganizationId);
    }
    const reference = await readEnvironmentReference(getPgDb(ctx.env), input.environmentId);
    if (
      reference !== null &&
      (reference.owner.type !== owner.type || reference.owner.id !== owner.id)
    ) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Environment not found' });
    }
    return await collectEnvironmentSecretPins(
      ctx.env,
      getPgDb(ctx.env),
      owner,
      input.environmentId
    );
  });

/**
 * Prompt cleanup after an environment was deleted. The coordinator acts only
 * when PostgreSQL no longer has the row (a draft still counts), so the call grants nothing;
 * correctness never depends on it arriving.
 */
export const notifyEnvironmentDeleted = protectedProcedure
  .input(z.object({ environmentId: z.string().uuid() }).strict())
  .output(z.object({ ok: z.literal(true) }))
  .mutation(async ({ input, ctx }) => {
    await coordinator(ctx, input.environmentId)().environmentDeleted({
      environmentId: input.environmentId,
    });
    return { ok: true as const };
  });
