import 'server-only';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { type ClaudeBillingConnectionRow } from '@kilocode/db/schema';
import {
  CLAUDE_BILLING_PROVIDER_ID,
  CLAUDE_BILLING_PROVIDER_NAME,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/provider-id';
import {
  ClaudeBillingShareError,
  claudeBillingEffectiveConnection,
  claudeBillingOwnerKey,
  describeClaudeBillingSharing,
  getGrantedClaudeBillingConnection,
  loadClaudeBillingSharingScopes,
  shareClaudeBillingConnection,
  type ClaudeBillingOwner,
  type ClaudeBillingScopeSharing,
  type ClaudeBillingSharingScopes,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { isBrowserSessionCredential } from '@kilocode/web-shared/lib/admin/privileged-access';
import { isClaudeBillingLinkingConfigured } from '@kilocode/web-shared/lib/auth/claude/config';
import { isClaudeOperatorConfigured } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/operator';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import {
  claudeBillingConnectionState,
  type ClaudeBillingConnectionState,
} from '@/lib/claude-billing/profile';
import { runAfterResponse } from '@/lib/after-response';
import {
  retireUnreferencedClaudeBillingPayer,
  unlinkAndRemoveClaudeBillingGrant,
} from '@/lib/claude-billing/delete';
/**
 * The caller's Claude billing connections: their personal one, and the
 * connection of an organization they belong to. A person manages their own
 * connection. An organization's connection serves every request in it, so only
 * an organization owner or admin manages it, while any member may read it.
 */

export const ClaudeBillingOwnerInputSchema = z.object({
  organizationId: z.uuid().optional(),
});

export const ClaudeBillingShareableLinkSchema = z.object({
  payerId: z.uuid(),
  source: ClaudeBillingOwnerInputSchema,
  label: z.string().min(1),
  connectedAt: z.string().nullable(),
});

export const ClaudeBillingShareInputSchema = z.object({
  source: ClaudeBillingOwnerInputSchema,
  target: ClaudeBillingOwnerInputSchema,
});

export const ClaudeBillingStatusSchema = z.object({
  state: z.enum([
    'not_connected',
    'connected',
    'billing_unavailable',
    'pending',
    'reconnect_required',
  ]),
  connectedAt: z.string().nullable(),
  /** Anthropic's refusal code for the last refused request, when one applied. */
  lastRefusalCode: z.string().nullable(),
  providerId: z.literal(CLAUDE_BILLING_PROVIDER_ID),
  providerName: z.literal(CLAUDE_BILLING_PROVIDER_NAME),
  /** Whether the signed-in person may start or remove the connection. */
  canManage: z.boolean(),
  /** Whether Kilo can complete a new link here: the OAuth app and operator are configured. */
  linkingAvailable: z.boolean(),
  /** Whether this scope can use the person's connected personal payer. */
  canSharePersonal: z.boolean(),
  /** Connected Claude links controlled by the caller that can be shared to this scope. */
  shareableLinks: z.array(ClaudeBillingShareableLinkSchema),
  /** Other scopes visible to the caller that share this scope's active payer. */
  sharedWith: z.array(z.string()),
});

export type ClaudeBillingStatus = z.infer<typeof ClaudeBillingStatusSchema>;
function authenticateOwner(
  ctx: TRPCContext,
  organizationId: string | undefined
): {
  userId: string;
  owner: ClaudeBillingOwner;
} {
  if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'User not authenticated' });
  assertSignedOrganizationScope(ctx, organizationId);
  const userId = ctx.user.id;
  return {
    userId,
    owner: organizationId
      ? { kind: 'organization', organizationId }
      : { kind: 'personal', kiloUserId: userId },
  };
}

async function resolveOwnerAccess(
  ctx: TRPCContext,
  organizationId: string | undefined
): Promise<boolean> {
  if (!organizationId) return true;
  const role = await ensureOrganizationAccess(ctx, organizationId);
  return canManageOrganization(role);
}

async function resolveOwner(
  ctx: TRPCContext,
  organizationId: string | undefined
): Promise<{
  userId: string;
  owner: ClaudeBillingOwner;
  canManage: boolean;
}> {
  const identity = authenticateOwner(ctx, organizationId);
  return { ...identity, canManage: await resolveOwnerAccess(ctx, organizationId) };
}

function startClaudeBillingLinkingCheck(): Promise<boolean> {
  const linkingAvailable = isClaudeOperatorConfigured()
    ? isClaudeBillingLinkingConfigured()
    : Promise.resolve(false);
  // The check runs beside reads that may fail first; keep a later rejection from
  // becoming unhandled while still surfacing it when the status is assembled.
  void linkingAvailable.catch(() => undefined);
  return linkingAvailable;
}

function statusOf(
  row: ClaudeBillingConnectionRow | null,
  canManage: boolean,
  state: ClaudeBillingConnectionState,
  sharing: ClaudeBillingScopeSharing,
  linkingAvailable: boolean
): ClaudeBillingStatus {
  const canSharePersonal = sharing.shareableLinks.some(
    link => link.source.organizationId === undefined
  );
  return {
    providerId: CLAUDE_BILLING_PROVIDER_ID,
    providerName: CLAUDE_BILLING_PROVIDER_NAME,
    canManage,
    linkingAvailable,
    canSharePersonal,
    shareableLinks: sharing.shareableLinks,
    sharedWith: sharing.sharedWith,
    connectedAt: row?.connected_at ? new Date(row.connected_at).toISOString() : null,
    lastRefusalCode: row?.last_refusal_code ?? null,
    state,
  };
}

function isTenantScopedCredential(ctx: TRPCContext): boolean {
  return (
    ctx.signedOrganizationId !== undefined ||
    ctx.utsSignedOrganizationId !== undefined ||
    ctx.utsPersonalScopeOnly === true
  );
}

const EMPTY_SHARING: ClaudeBillingScopeSharing = { shareableLinks: [], sharedWith: [] };

async function readScopeStatus(
  ctx: TRPCContext,
  userId: string,
  owner: ClaudeBillingOwner,
  canManage: boolean,
  granted: Awaited<ReturnType<typeof getGrantedClaudeBillingConnection>>,
  scopes: ClaudeBillingSharingScopes | null,
  linkingAvailable: Promise<boolean>
): Promise<ClaudeBillingStatus> {
  const current = granted ? claudeBillingEffectiveConnection(granted) : null;
  const [sharing, state] = await Promise.all([
    isTenantScopedCredential(ctx) || !scopes
      ? Promise.resolve(EMPTY_SHARING)
      : describeClaudeBillingSharing(userId, owner, canManage, current, undefined, scopes),
    claudeBillingConnectionState(owner, granted?.connection ?? null, granted?.connector),
  ]);
  return statusOf(current, canManage, state, sharing, await linkingAvailable);
}

async function buildScopeStatus(
  ctx: TRPCContext,
  userId: string,
  owner: ClaudeBillingOwner,
  canManage: boolean,
  linkingAvailable: Promise<boolean> = startClaudeBillingLinkingCheck()
): Promise<ClaudeBillingStatus> {
  const tenantScoped = isTenantScopedCredential(ctx);
  const [grantedResult, scopesResult] = await Promise.allSettled([
    getGrantedClaudeBillingConnection(owner),
    tenantScoped ? Promise.resolve(null) : loadClaudeBillingSharingScopes(userId),
  ]);
  if (grantedResult.status === 'rejected') throw grantedResult.reason;
  if (scopesResult.status === 'rejected') throw scopesResult.reason;
  return readScopeStatus(
    ctx,
    userId,
    owner,
    canManage,
    grantedResult.value,
    scopesResult.value,
    linkingAvailable
  );
}

function forbiddenManageMessage(owner: ClaudeBillingOwner): string {
  return owner.kind === 'organization'
    ? 'Only an organization owner or admin can link it.'
    : 'Linked billing with Claude Platform is not available for this account.';
}

async function executeShare(
  ctx: TRPCContext,
  sourceInput: z.infer<typeof ClaudeBillingOwnerInputSchema>,
  targetInput: z.infer<typeof ClaudeBillingOwnerInputSchema>
): Promise<ClaudeBillingStatus> {
  assertSignedOrganizationScope(ctx, sourceInput.organizationId);
  assertSignedOrganizationScope(ctx, targetInput.organizationId);
  const browserSession = !ctx.authViaToken && isBrowserSessionCredential(ctx.credential);
  if (!browserSession) {
    await resolveOwner(ctx, targetInput.organizationId);
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Share a Claude link from the Kilo web app.',
    });
  }
  const [targetResult, sourceResult] = await Promise.allSettled([
    resolveOwner(ctx, targetInput.organizationId),
    resolveOwner(ctx, sourceInput.organizationId),
  ]);
  if (targetResult.status === 'rejected') throw targetResult.reason;
  if (sourceResult.status === 'rejected') throw sourceResult.reason;
  const targetResolved = targetResult.value;
  const sourceResolved = sourceResult.value;
  if (claudeBillingOwnerKey(sourceResolved.owner) === claudeBillingOwnerKey(targetResolved.owner)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Select another scope to share its Claude link.',
    });
  }
  if (!sourceResolved.canManage || !targetResolved.canManage) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: forbiddenManageMessage(
        !targetResolved.canManage ? targetResolved.owner : sourceResolved.owner
      ),
    });
  }
  try {
    await shareClaudeBillingConnection(
      sourceResolved.owner,
      targetResolved.owner,
      targetResolved.userId
    );
    return await buildScopeStatus(
      ctx,
      targetResolved.userId,
      targetResolved.owner,
      targetResolved.canManage
    );
  } catch (error) {
    if (error instanceof ClaudeBillingShareError) {
      if (error.reason === 'source_forbidden') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only the person who linked that Claude organization can share it.',
        });
      }
      throw new TRPCError({
        code: error.reason === 'target_connected' ? 'CONFLICT' : 'PRECONDITION_FAILED',
        message:
          error.reason === 'target_connected'
            ? 'This scope already has a Claude link. Remove it from Kilo first.'
            : 'Link a Claude organization first, then share it here.',
      });
    }
    throw error;
  }
}

export const claudeBillingRouter = createTRPCRouter({
  status: baseProcedure
    .input(ClaudeBillingOwnerInputSchema)
    .output(ClaudeBillingStatusSchema)
    .query(async ({ ctx, input }): Promise<ClaudeBillingStatus> => {
      const { userId, owner } = authenticateOwner(ctx, input.organizationId);
      const linkingAvailable = startClaudeBillingLinkingCheck();
      const tenantScoped = isTenantScopedCredential(ctx);
      const [accessResult, grantedResult, scopesResult] = await Promise.allSettled([
        resolveOwnerAccess(ctx, input.organizationId),
        getGrantedClaudeBillingConnection(owner),
        tenantScoped ? Promise.resolve(null) : loadClaudeBillingSharingScopes(userId),
      ]);
      if (accessResult.status === 'rejected') throw accessResult.reason;
      if (grantedResult.status === 'rejected') throw grantedResult.reason;
      if (scopesResult.status === 'rejected') throw scopesResult.reason;
      return await readScopeStatus(
        ctx,
        userId,
        owner,
        accessResult.value,
        grantedResult.value,
        scopesResult.value,
        linkingAvailable
      );
    }),

  share: baseProcedure
    .input(ClaudeBillingShareInputSchema)
    .output(ClaudeBillingStatusSchema)
    .mutation(async ({ ctx, input }): Promise<ClaudeBillingStatus> => {
      return await executeShare(ctx, input.source, input.target);
    }),

  sharePersonal: baseProcedure
    .input(ClaudeBillingOwnerInputSchema)
    .output(ClaudeBillingStatusSchema)
    .mutation(async ({ ctx, input }): Promise<ClaudeBillingStatus> => {
      assertSignedOrganizationScope(ctx, undefined);
      if (!input.organizationId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Select an organization scope to share your personal Claude link.',
        });
      }
      return await executeShare(ctx, {}, input);
    }),

  remove: baseProcedure
    .input(ClaudeBillingOwnerInputSchema)
    .output(ClaudeBillingStatusSchema)
    .mutation(async ({ ctx, input }): Promise<ClaudeBillingStatus> => {
      const { userId, owner, canManage } = await resolveOwner(ctx, input.organizationId);
      if (!canManage) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only an organization owner or admin can remove the organization link.',
        });
      }
      const removal = await unlinkAndRemoveClaudeBillingGrant(owner);
      if (removal.unlink.kind === 'retry') {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Anthropic did not confirm the unlink. Try again.',
        });
      }
      if (removal.unlink.kind === 'needs_console') {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Unlink Kilo under Linked platforms in Claude Console, then remove it here.',
        });
      }
      // `missing` continues here: Anthropic has no such profile, so there is no
      // link left to end and the row has nothing to bill through.
      const unreferencedPayer = removal.unreferencedPayer;
      if (unreferencedPayer) {
        await runAfterResponse(
          async () => {
            await retireUnreferencedClaudeBillingPayer(unreferencedPayer, { unlink: false });
          },
          error => {
            console.error('[claude-billing] remote profile retirement deferred', {
              error: error instanceof Error ? error.name : 'unknown',
            });
          }
        );
      }
      return await buildScopeStatus(ctx, userId, owner, canManage);
    }),
});
