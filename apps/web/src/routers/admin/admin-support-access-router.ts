import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import * as z from 'zod';
import { kilocode_users, support_access_grants } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { refreshUtsPasskeyVerifiedAt } from '@kilocode/web-shared/lib/user/server';
import { StepUpRequiredError } from '@kilocode/web-shared/lib/admin/privileged-access';
import { freshUtsSessionStepUpState } from '@kilocode/web-shared/lib/admin/step-up-guard';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  SUPPORT_READ_MAX_DURATION_SECONDS,
  SUPPORT_WRITE_MAX_DURATION_SECONDS,
  isSupportAccessEnabled,
} from '@kilocode/web-shared/lib/admin/support-access';
import { supportStepUpPort } from '@kilocode/web-shared/lib/admin/support-step-up';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { userIsSuperadmin } from '@/lib/admin/admin-permissions';
import {
  addAdminAuditMetadata,
  organizationActionTarget,
  recordAdminAction,
  setAdminAuditTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  approveSupportGrant,
  assertGrantApprovable,
  assertSupportOrganizationLive,
  cancelSupportGrant,
  denySupportGrant,
  emergencyIssueSupportGrant,
  getActiveSupportGrantsForOrganization,
  listActiveSupportGrants,
  listMySupportGrants,
  listPendingSupportGrants,
  listUnreviewedEmergencyGrants,
  requestSupportGrant,
  reviewSupportGrant,
  revokeSupportGrant,
  toSupportGrantListItems,
  toSupportGrantSummary,
} from '@/lib/admin/support-access-service';

const ReasonSchema = z.string().trim().min(10).max(2000);
const TicketReferenceSchema = z.string().trim().max(200).optional();
const ActionClassSchema = z.enum(['support_read', 'support_write']);

function assertSupportAccessEnabled(): void {
  if (!isSupportAccessEnabled()) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Support access is disabled',
      cause: { supportAccessReason: 'support_access_disabled' },
    });
  }
}

async function dbUserIsSuperadmin(userId: string): Promise<boolean> {
  const user = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, userId),
  });
  return user !== undefined && !isBlockedAccount(user) && userIsSuperadmin(user);
}

export const adminSupportAccessRouter = createTRPCRouter({
  request: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['support_access.request'] } })
    .input(
      z.object({
        organizationId: z.uuid(),
        actionClass: ActionClassSchema,
        reason: ReasonSchema,
        ticketReference: TicketReferenceSchema,
        // Both classes share this bound. clampDuration in
        // support-access-service.ts limits a support_write grant to
        // SUPPORT_WRITE_MAX_DURATION_SECONDS before it is stored.
        durationSeconds: z
          .number()
          .int()
          .positive()
          .max(SUPPORT_READ_MAX_DURATION_SECONDS)
          .optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      setAdminAuditTarget(organizationActionTarget(input.organizationId));
      assertSupportAccessEnabled();
      // Both classes are checked here: the resolver knows the organization, and
      // a read grant is cross-organization read authority in its own right.
      const checkStepUp = (utsPasskeyVerifiedAt: Date | undefined) =>
        supportStepUpPort.requireFresh({
          userId: ctx.user.id,
          action:
            input.actionClass === 'support_write'
              ? 'support_write_request'
              : 'support_read_request',
          actionClass: input.actionClass,
          organizationId: input.organizationId,
          credential: ctx.credential,
          webSessionId: ctx.webSessionId ?? null,
          utsPasskeyVerifiedAt,
          route: ctx.trpcPath ?? null,
          method: ctx.trpcType ?? null,
          surface: 'trpc',
        });
      try {
        await checkStepUp(ctx.utsPasskeyVerifiedAt);
      } catch (error) {
        if (
          error instanceof TRPCError &&
          error.cause instanceof StepUpRequiredError &&
          input.actionClass === 'support_read' &&
          ctx.browserSessionFamily === 'uts' &&
          ctx.webSessionId &&
          ctx.headersList &&
          freshUtsSessionStepUpState(ctx.utsPasskeyVerifiedAt, 'support_read') === null
        ) {
          const refreshed = await refreshUtsPasskeyVerifiedAt(
            ctx.headersList,
            ctx.user.id,
            ctx.webSessionId
          );
          if (freshUtsSessionStepUpState(refreshed, 'support_read') !== null) {
            ctx.utsPasskeyVerifiedAt = refreshed ?? undefined;
            await checkStepUp(ctx.utsPasskeyVerifiedAt);
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
      const grant = await requestSupportGrant({
        actorKiloUserId: ctx.user.id,
        organizationId: input.organizationId,
        actionClass: input.actionClass,
        reason: input.reason,
        ticketReference: input.ticketReference,
        durationSeconds: input.durationSeconds,
      });
      await recordAdminAction(ctx, {
        action: 'support_access.request',
        target: { type: 'organization', id: input.organizationId },
        message:
          input.actionClass === 'support_read'
            ? 'Requested support read access'
            : 'Requested support write access',
        metadata: { grantId: grant.id, actionClass: input.actionClass },
      });
      return toSupportGrantSummary(grant);
    }),

  approve: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['support_access.approve'] } })
    .input(
      z.object({
        grantId: z.uuid(),
        durationSeconds: z
          .number()
          .int()
          .positive()
          .max(SUPPORT_WRITE_MAX_DURATION_SECONDS)
          .optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      addAdminAuditMetadata({ grantId: input.grantId });
      assertSupportAccessEnabled();
      let durationSeconds = input.durationSeconds;
      if (isSupportAccessEnabled()) {
        // The organization is a property of the grant, and the proof must name
        // it, so read it before the proof is claimed. A missing grant refuses
        // here without spending a proof.
        const [grant] = await db
          .select({
            organization_id: support_access_grants.organization_id,
            actor_kilo_user_id: support_access_grants.actor_kilo_user_id,
            status: support_access_grants.status,
            action_class: support_access_grants.action_class,
            request_expires_at: support_access_grants.request_expires_at,
            requested_duration_seconds: support_access_grants.requested_duration_seconds,
          })
          .from(support_access_grants)
          .where(eq(support_access_grants.id, input.grantId))
          .limit(1);
        if (!grant) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Grant not found' });
        }
        // The transaction's approvability rules run here first, before the
        // single-use proof is claimed. approveSupportGrant re-checks them under
        // the grant locks.
        const requester = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, grant.actor_kilo_user_id),
        });
        assertGrantApprovable({
          approverKiloUserId: ctx.user.id,
          grant,
          requester,
        });
        // The transaction marks an elapsed pending window expired, then answers
        // the same conflict. Reading the window here keeps the proof unspent.
        if (
          grant.request_expires_at !== null &&
          Date.parse(grant.request_expires_at) <= Date.now()
        ) {
          throw new TRPCError({ code: 'CONFLICT', message: 'Grant is not pending' });
        }
        await assertSupportOrganizationLive(grant.organization_id);
        // The proof names this grant and the window this approval issues, and the approval
        // issues exactly that window, so a proof confirmed for one grant or duration approves
        // no other.
        durationSeconds = Math.min(
          input.durationSeconds ?? grant.requested_duration_seconds,
          SUPPORT_WRITE_MAX_DURATION_SECONDS
        );
        await supportStepUpPort.requireFresh({
          userId: ctx.user.id,
          action: 'support_approval',
          actionClass: 'support_write',
          organizationId: grant.organization_id,
          approval: { grantId: input.grantId, durationSeconds },
          credential: ctx.credential,
          webSessionId: ctx.webSessionId ?? null,
          utsPasskeyVerifiedAt: ctx.utsPasskeyVerifiedAt,
          route: ctx.trpcPath ?? null,
          method: ctx.trpcType ?? null,
          surface: 'trpc',
        });
      }
      const approved = await approveSupportGrant({
        approverKiloUserId: ctx.user.id,
        grantId: input.grantId,
        durationSeconds,
      });
      await recordAdminAction(ctx, {
        action: 'support_access.approve',
        target: { type: 'organization', id: approved.organization_id },
        message: 'Approved support write access',
        metadata: { grantId: approved.id },
      });
      return toSupportGrantSummary(approved);
    }),

  deny: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['support_access.deny'] } })
    .input(z.object({ grantId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      addAdminAuditMetadata({ grantId: input.grantId });
      assertSupportAccessEnabled();
      const grant = await denySupportGrant({
        approverKiloUserId: ctx.user.id,
        grantId: input.grantId,
      });
      await recordAdminAction(ctx, {
        action: 'support_access.deny',
        target: { type: 'organization', id: grant.organization_id },
        message: 'Denied support write access',
        metadata: { grantId: grant.id },
      });
      return toSupportGrantSummary(grant);
    }),

  cancel: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['support_access.cancel'] } })
    .input(z.object({ grantId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      addAdminAuditMetadata({ grantId: input.grantId });
      assertSupportAccessEnabled();
      const grant = await cancelSupportGrant({
        actorKiloUserId: ctx.user.id,
        grantId: input.grantId,
      });
      await recordAdminAction(ctx, {
        action: 'support_access.cancel',
        target: { type: 'organization', id: grant.organization_id },
        message: 'Cancelled support access request',
        metadata: { grantId: grant.id },
      });
      return toSupportGrantSummary(grant);
    }),

  revoke: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['support_access.revoke'] } })
    .input(z.object({ grantId: z.uuid(), reason: ReasonSchema }))
    .mutation(async ({ ctx, input }) => {
      addAdminAuditMetadata({ grantId: input.grantId });
      const grant = await revokeSupportGrant({
        actorKiloUserId: ctx.user.id,
        grantId: input.grantId,
        reason: input.reason,
      });
      await recordAdminAction(ctx, {
        action: 'support_access.revoke',
        target: { type: 'organization', id: grant.organization_id },
        message: 'Revoked support access',
        metadata: { grantId: grant.id },
      });
      return toSupportGrantSummary(grant);
    }),

  emergencyIssue: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['support_access.emergency_issue'] } })
    .input(
      z.object({
        organizationId: z.uuid(),
        reason: ReasonSchema,
        ticketReference: TicketReferenceSchema,
        durationSeconds: z
          .number()
          .int()
          .positive()
          .max(SUPPORT_WRITE_MAX_DURATION_SECONDS)
          .optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      setAdminAuditTarget(organizationActionTarget(input.organizationId));
      assertSupportAccessEnabled();
      if (!(await dbUserIsSuperadmin(ctx.user.id))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Superadmin access required' });
      }
      // The effective duration after the writer's default and cap: the proof
      // binds this exact value and the grant writes it.
      const effectiveDurationSeconds =
        input.durationSeconds === undefined
          ? SUPPORT_WRITE_MAX_DURATION_SECONDS
          : Math.min(input.durationSeconds, SUPPORT_WRITE_MAX_DURATION_SECONDS);
      await supportStepUpPort.requireFresh({
        userId: ctx.user.id,
        action: 'support_emergency_issue',
        actionClass: 'support_write',
        organizationId: input.organizationId,
        durationSeconds: effectiveDurationSeconds,
        credential: ctx.credential,
        webSessionId: ctx.webSessionId ?? null,
        utsPasskeyVerifiedAt: ctx.utsPasskeyVerifiedAt,
        route: ctx.trpcPath ?? null,
        method: ctx.trpcType ?? null,
        surface: 'trpc',
      });
      const grant = await emergencyIssueSupportGrant({
        superadminKiloUserId: ctx.user.id,
        organizationId: input.organizationId,
        reason: input.reason,
        ticketReference: input.ticketReference,
        durationSeconds: effectiveDurationSeconds,
      });
      await recordAdminAction(ctx, {
        action: 'support_access.emergency_issue',
        target: { type: 'organization', id: grant.organization_id },
        message: 'Issued emergency support write access',
        metadata: { grantId: grant.id },
      });
      return toSupportGrantSummary(grant);
    }),

  review: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['support_access.review'] } })
    .input(z.object({ grantId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      addAdminAuditMetadata({ grantId: input.grantId });
      assertSupportAccessEnabled();
      if (!(await dbUserIsSuperadmin(ctx.user.id))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Superadmin access required' });
      }
      const grant = await reviewSupportGrant({
        reviewerKiloUserId: ctx.user.id,
        grantId: input.grantId,
      });
      await recordAdminAction(ctx, {
        action: 'support_access.review',
        target: { type: 'organization', id: grant.organization_id },
        message: 'Reviewed emergency support access',
        metadata: { grantId: grant.id },
      });
      return toSupportGrantSummary(grant);
    }),

  listMine: adminProcedure.query(async ({ ctx }) => {
    const grants = await listMySupportGrants(ctx.user.id);
    return toSupportGrantListItems(grants);
  }),

  listPending: adminProcedure.query(async () => {
    const grants = await listPendingSupportGrants();
    return toSupportGrantListItems(grants);
  }),

  listActive: adminProcedure.query(async () => {
    const grants = await listActiveSupportGrants();
    return toSupportGrantListItems(grants);
  }),

  listUnreviewedEmergency: adminProcedure.query(async ({ ctx }) => {
    if (!(await dbUserIsSuperadmin(ctx.user.id))) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Superadmin access required' });
    }
    const grants = await listUnreviewedEmergencyGrants();
    return toSupportGrantListItems(grants);
  }),

  viewAccess: adminProcedure
    .input(z.object({ organizationId: z.uuid() }))
    .query(async ({ ctx, input }) => {
      if (!isSupportAccessEnabled()) return { grantRequired: false, expiresAt: null };
      const [memberships, grants] = await Promise.all([
        loadEffectiveMembershipRows(ctx.user.id, input.organizationId),
        getActiveSupportGrantsForOrganization(input.organizationId),
      ]);
      if (memberships.length > 0) return { grantRequired: false, expiresAt: null };
      const now = Date.now();
      const ownGrant = grants.find(
        grant =>
          grant.actor_kilo_user_id === ctx.user.id &&
          grant.expires_at !== null &&
          new Date(grant.expires_at).getTime() > now
      );
      return ownGrant
        ? { grantRequired: false, expiresAt: ownGrant.expires_at }
        : { grantRequired: true, expiresAt: null };
    }),
  getActiveForOrganization: adminProcedure
    .input(z.object({ organizationId: z.uuid() }))
    .query(async ({ input }) => {
      const grants = await getActiveSupportGrantsForOrganization(input.organizationId);
      return toSupportGrantListItems(grants);
    }),
});
