import { getWorkOsClient } from '@/lib/workos';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  ensureOrganizationAccess,
  organizationAccessRole,
  organizationMemberProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  ORGANIZATION_MANAGE_ROLES,
  canManageOrganization,
} from '@kilocode/app-shared/organizations';
import { TRPCError } from '@trpc/server';
import { GenerateLinkIntent, OrganizationDomainState } from '@workos-inc/node';
import * as z from 'zod';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { organizations } from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import { OrganizationSSODomainSchema } from '@kilocode/web-shared/lib/organizations/company-domain';
import {
  type OrganizationSsoConfigView,
  type OrganizationSsoStatusView,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
  organizationActionTarget,
  recordAdminAction,
  setAdminAuditTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  enqueueSsoAuthority,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { lockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import {
  requiresWebOrganizationAuthorityHold,
  WebOrganizationAuthorityHoldUnavailable,
} from '@kilocode/web-shared/lib/uts-bff/web-organization-authority-hold';
import { runHeldSsoMutation } from '@/lib/organizations/held-sso-mutation';
import { lookupSso } from '@/lib/organizations/workos-authority';
import {
  WorkOsOrganizationLinkError,
  linkWorkOsOrganization,
} from '@/lib/organizations/workos-organization-link';

const OrgIdSchema = OrganizationIdInputSchema;

const AdminPortalSchema = OrgIdSchema.extend({
  linkType: z.enum(['sso', 'dsync', 'domain-verification']),
});

const UpdateSSODomainSchema = OrgIdSchema.extend({
  ssoDomain: OrganizationSSODomainSchema,
});

async function getWorkOsOrganizationByExternalId(externalId: string) {
  const workos = await getWorkOsClient();
  try {
    return await workos.organizations.getOrganizationByExternalId(externalId);
  } catch (e: unknown) {
    if (e && typeof e === 'object' && 'status' in e && e.status === 404) {
      return null;
    }
    throw e;
  }
}

async function hasWorkOsConnections(organizationId: string) {
  const workos = await getWorkOsClient();
  const connections = await workos.sso.listConnections({
    organizationId,
  });
  return connections.data.length > 0;
}

/**
 * Releases the SSO domain an organization records, under the same locks a claim takes: the
 * organization row first, then the advisory lock for the recorded domain. `updateSsoDomain`
 * and the directory capture take them in that order, so a release cannot interleave with a
 * claim of the same domain and make it fail on a stale authority read.
 *
 * Returns the released domain, or null when the organization records none. A null release
 * writes nothing, so the audit log records one entry per changed field.
 */
async function releaseSsoDomain(
  tx: DrizzleTransaction,
  organizationId: string,
  actor: { id: string; google_user_email: string; google_user_name: string }
): Promise<string | null> {
  const [locked] = await tx
    .select({ ssoDomain: organizations.sso_domain })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .for('update');
  if (!locked?.ssoDomain) {
    return null;
  }

  await lockSsoDomainAuthorities(tx, [locked.ssoDomain]);
  await tx
    .update(organizations)
    .set({ sso_domain: null })
    .where(eq(organizations.id, organizationId));

  await createAuditLog({
    action: 'organization.sso.remove_domain',
    actor_email: actor.google_user_email,
    actor_id: actor.id,
    actor_name: actor.google_user_name,
    details: { id: 'sso.domainRemoved', domain: locked.ssoDomain },
    message: `Cleared SSO domain ${locked.ssoDomain}`,
    organization_id: organizationId,
    tx,
  });

  return locked.ssoDomain;
}

export const organizationSsoRouter = createTRPCRouter({
  createConfig: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['organization.sso.config.create'] } })
    .input(OrgIdSchema)
    .mutation(async opts => {
      const { organizationId } = opts.input;
      setAdminAuditTarget(organizationActionTarget(organizationId));
      await ensureOrganizationAccess(opts.ctx, organizationId, ORGANIZATION_MANAGE_ROLES);
      const workOSOrg = await getWorkOsOrganizationByExternalId(organizationId);
      if (workOSOrg) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'SSO is already configured for this organization',
        });
      }
      const org = await getOrganizationById(organizationId);
      if (!org) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
      if (org.parent_organization_id) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Child organizations inherit SSO from their parent',
        });
      }
      if (org.external_org_id) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: `Organization is already linked to WorkOS organization ${org.external_org_id}`,
        });
      }
      const createProvider = async () => {
        const workos = await getWorkOsClient();
        const created = await workos.organizations.createOrganization({
          name: org.name,
          metadata: {
            createdById: opts.ctx.user.id,
            createdByEmail: opts.ctx.user.google_user_email,
          },
          externalId: org.id,
        });
        try {
          await linkWorkOsOrganization(organizationId, created.id);
        } catch (error) {
          // The local link is what lets directory sync adopt this organization,
          // and an unlinked WorkOS organization would make every retry report
          // that SSO is already configured. Remove it before failing.
          await workos.organizations.deleteOrganization(created.id).catch(() => undefined);
          if (error instanceof WorkOsOrganizationLinkError) {
            throw new TRPCError({ code: 'CONFLICT', message: error.message });
          }
          throw error;
        }
        await recordAdminAction(opts.ctx, {
          action: 'organization.sso.config.create',
          target: organizationActionTarget(organizationId),
          message: 'Created WorkOS SSO organization',
          metadata: { workosOrganizationId: created.id },
        });
        return created;
      };
      if (await requiresWebOrganizationAuthorityHold(organizationId)) {
        let providerId: string | undefined;
        const result = await runHeldSsoMutation({
          organizationId,
          actor: `user:${opts.ctx.user.id}`,
          targetDomain: null,
          mode: 'bootstrap',
          async changeProvider() {
            await ensureOrganizationAccess(opts.ctx, organizationId, ORGANIZATION_MANAGE_ROLES);
            if (await getWorkOsOrganizationByExternalId(organizationId))
              throw new WebOrganizationAuthorityHoldUnavailable();
            const created = await createProvider();
            const observed = await lookupSso(organizationId);
            if (observed?.id !== created.id) throw new WebOrganizationAuthorityHoldUnavailable();
            providerId = created.id;
            return observed;
          },
          async apply() {
            if (!providerId) throw new WebOrganizationAuthorityHoldUnavailable();
            return { id: providerId };
          },
        });
        if (result === null)
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: new WebOrganizationAuthorityHoldUnavailable().message,
          });
        return result;
      }
      const createdOrg = await createProvider();
      if (webAuthorityEnabled()) {
        await withWebAuthorityWriter(async tx => {
          const [current] = await tx
            .select({ domain: organizations.sso_domain, deletedAt: organizations.deleted_at })
            .from(organizations)
            .where(eq(organizations.id, organizationId))
            .for('update');
          await enqueueSsoAuthority(tx, organizationId, {
            actor: `user:${opts.ctx.user.id}`,
            domain: current?.domain ?? null,
            released: !current || current.deletedAt !== null,
            workosOrganizationId: createdOrg.id,
          });
        });
      }
      // Only the identifier, never the WorkOS object. Its timestamps are `Date`
      // instances, which plain tRPC JSON carries as ISO strings, so returning it
      // would hand the client a type the wire does not match. The caller
      // invalidates its config query and reads nothing else.
      return { id: createdOrg.id };
    }),
  getConfig: organizationMemberProcedure.input(OrgIdSchema).query(async opts => {
    const { organizationId } = opts.input;
    const result = await getWorkOsOrganizationByExternalId(organizationId);
    if (!result) {
      return false;
    }

    // Check domain verification status
    const isDomainVerified =
      result.domains?.some(domain => domain.state === OrganizationDomainState.Verified) || false;

    // Check if organization has SSO connections
    const hasConnection = await hasWorkOsConnections(result.id);

    // The summary names the domain its verification state describes: the verified
    // one when the organization holds one, otherwise the first configured domain.
    const primaryDomain =
      result.domains?.find(domain => domain.state === OrganizationDomainState.Verified) ??
      result.domains?.[0];

    const status: OrganizationSsoStatusView = {
      isDomainVerified,
      hasConnection,
      domain: primaryDomain?.domain ?? null,
    };

    // Every member reads the status above. The provider organization, its
    // domains with their verification state, and the rest of the WorkOS object
    // are configuration material, and only the roles that may change that
    // configuration read them.
    const role = organizationAccessRole(opts.ctx, opts.ctx.organizationAccess);
    if (!canManageOrganization(role)) {
      return { kind: 'status', ...status } satisfies OrganizationSsoConfigView;
    }

    return {
      kind: 'configuration',
      ...status,
      workosOrganization: {
        id: result.id,
        name: result.name,
        domains: (result.domains ?? []).map(domain => ({
          domain: domain.domain,
          state: domain.state,
        })),
      },
    } satisfies OrganizationSsoConfigView;
  }),
  deleteConfig: adminProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['organization.sso.config.delete'] } })
    .input(OrgIdSchema)
    .mutation(async opts => {
      const { organizationId } = opts.input;
      const target = organizationActionTarget(organizationId);
      setAdminAuditTarget(target);
      await ensureOrganizationAccess(opts.ctx, organizationId, ORGANIZATION_MANAGE_ROLES);
      const workOSOrg = await getWorkOsOrganizationByExternalId(organizationId);
      const organization = await getOrganizationById(organizationId);
      if (!organization) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
      // A configuration is the WorkOS organization, the recorded domain, or both; the procedure
      // removes whatever the organization holds.
      const releasedDomain = organization.sso_domain;
      if (!workOSOrg && !releasedDomain) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'SSO configuration not found' });
      }

      // Remove the WorkOS organization before the recorded domain. The released domain is
      // recorded by the organization.sso.remove_domain entry below, which reads the value under
      // the row lock.
      const deleteProvider = async () => {
        if (!workOSOrg) return;
        const workos = await getWorkOsClient();
        await workos.organizations.deleteOrganization(workOSOrg.id);
        // The external deletion cannot be undone, so it is recorded before anything else can
        // fail; a later failure row says the WorkOS organization is already gone.
        await recordAdminAction(opts.ctx, {
          action: 'organization.sso.config.delete',
          target,
          message: 'Deleted WorkOS SSO organization',
          metadata: { workosOrganizationId: workOSOrg.id },
        });
        addAdminAuditMetadata({ workosOrganizationId: workOSOrg.id, externalDeleted: true });
      };
      const recordLocalDeletion = () =>
        recordAdminAction(opts.ctx, {
          action: 'organization.sso.config.delete',
          target,
          message: 'Deleted SSO configuration',
        });
      if (await requiresWebOrganizationAuthorityHold(organizationId)) {
        await runHeldSsoMutation({
          organizationId,
          actor: `user:${opts.ctx.user.id}`,
          targetDomain: null,
          mode: 'delete',
          externalId: workOSOrg?.id,
          ...(workOSOrg
            ? {
                async changeProvider() {
                  await ensureOrganizationAccess(
                    opts.ctx,
                    organizationId,
                    ORGANIZATION_MANAGE_ROLES
                  );
                  await deleteProvider();
                  if (await getWorkOsOrganizationByExternalId(organizationId))
                    throw new WebOrganizationAuthorityHoldUnavailable();
                },
              }
            : {}),
          apply: tx => releaseSsoDomain(tx, organizationId, opts.ctx.user),
        });
        if (!workOSOrg) await recordLocalDeletion();
        return successResult({ message: 'SSO configuration deleted successfully' });
      }
      await deleteProvider();

      // Release whatever domain the organization records, and audit it.
      await withWebAuthorityWriter(async tx => {
        const domain = await releaseSsoDomain(tx, organizationId, opts.ctx.user);
        if (workOSOrg) {
          await tx
            .update(organizations)
            .set({ external_org_id: null })
            .where(
              and(
                eq(organizations.id, organizationId),
                eq(organizations.external_org_id, workOSOrg.id)
              )
            );
        }
        await enqueueSsoAuthority(tx, organizationId, {
          actor: `user:${opts.ctx.user.id}`,
          domain,
          released: true,
          workosOrganizationId: workOSOrg?.id,
        });
      });

      if (!workOSOrg) await recordLocalDeletion();

      return successResult({ message: 'SSO configuration deleted successfully' });
    }),
  generateAdminPortalLink: adminProcedure
    .meta({
      adminAudit: {
        kind: 'handler',
        actions: ['organization.sso.admin_portal_link.generate'],
      },
    })
    .input(AdminPortalSchema)
    .mutation(async opts => {
      const { organizationId, linkType } = opts.input;
      setAdminAuditTarget(organizationActionTarget(organizationId));
      await ensureOrganizationAccess(opts.ctx, organizationId, ORGANIZATION_MANAGE_ROLES);
      if (await requiresWebOrganizationAuthorityHold(organizationId)) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: new WebOrganizationAuthorityHoldUnavailable().message,
        });
      }
      const workOSOrg = await getWorkOsOrganizationByExternalId(organizationId);
      if (!workOSOrg) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'SSO configuration not found' });
      }

      const intent =
        linkType === 'sso'
          ? GenerateLinkIntent.SSO
          : linkType === 'dsync'
            ? GenerateLinkIntent.DSync
            : GenerateLinkIntent.DomainVerification;

      const workos = await getWorkOsClient();
      const link = await workos.adminPortal.generateLink({
        organization: workOSOrg.id,
        intent,
      });
      // The link grants WorkOS admin-portal access; record that one was issued,
      // never the link itself.
      await recordAdminAction(opts.ctx, {
        action: 'organization.sso.admin_portal_link.generate',
        target: organizationActionTarget(organizationId),
        message: `Generated WorkOS admin portal link (${linkType})`,
        metadata: { workosOrganizationId: workOSOrg.id, linkType },
      });
      return { link: link.link };
    }),
  updateSsoDomain: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.sso.domain.set',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(UpdateSSODomainSchema)
    .mutation(async opts => {
      const { organizationId, ssoDomain } = opts.input;
      await ensureOrganizationAccess(opts.ctx, organizationId, ORGANIZATION_MANAGE_ROLES);

      const apply = async (tx: DrizzleTransaction, capture = true) => {
        const [organization] = await tx
          .select()
          .from(organizations)
          .where(eq(organizations.id, organizationId))
          .for('update');
        if (!organization || organization.deleted_at) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
        }
        if (organization.parent_organization_id) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Child organizations inherit SSO from their parent',
          });
        }

        // A reassignment stops claiming the organization's recorded domain and
        // starts claiming the requested one, so it fences both. Locking only the
        // destination would let a reader of the released domain's authority run
        // between the decision and the write.
        await lockSsoDomainAuthorities(tx, [organization.sso_domain, ssoDomain]);
        const existingAuthority = await resolveSsoAuthorityForDomain(ssoDomain, tx);
        if (
          existingAuthority.status === 'misconfigured' ||
          (existingAuthority.status === 'required' &&
            existingAuthority.sourceOrganizationId !== organizationId)
        ) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'This SSO domain is already assigned to another organization',
          });
        }

        await tx
          .update(organizations)
          .set({ sso_domain: ssoDomain })
          .where(eq(organizations.id, organizationId));

        await createAuditLog({
          action: 'organization.sso.set_domain',
          actor_email: opts.ctx.user.google_user_email,
          actor_id: opts.ctx.user.id,
          actor_name: opts.ctx.user.google_user_name,
          details: { id: 'sso.domainSet', domain: ssoDomain },
          message: `Set SSO domain to ${ssoDomain}`,
          organization_id: organizationId,
          tx,
        });
        if (capture)
          await enqueueSsoAuthority(tx, organizationId, {
            actor: `user:${opts.ctx.user.id}`,
            domain: ssoDomain,
            released: false,
          });
      };
      if (await requiresWebOrganizationAuthorityHold(organizationId)) {
        await runHeldSsoMutation({
          organizationId,
          actor: `user:${opts.ctx.user.id}`,
          targetDomain: ssoDomain,
          mode: 'policy',
          apply: tx => apply(tx, false),
        });
      } else {
        await withWebAuthorityWriter(apply);
      }

      return successResult({ message: 'SSO domain updated successfully' });
    }),
  clearSsoDomain: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.sso.domain.clear',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(OrgIdSchema)
    .mutation(async opts => {
      const { organizationId } = opts.input;
      await ensureOrganizationAccess(opts.ctx, organizationId, ORGANIZATION_MANAGE_ROLES);
      if (await requiresWebOrganizationAuthorityHold(organizationId)) {
        await runHeldSsoMutation({
          organizationId,
          actor: `user:${opts.ctx.user.id}`,
          targetDomain: null,
          mode: 'policy',
          apply: tx => releaseSsoDomain(tx, organizationId, opts.ctx.user),
        });
        return successResult({ message: 'SSO domain cleared successfully' });
      }

      await withWebAuthorityWriter(async tx => {
        const released = await releaseSsoDomain(tx, organizationId, opts.ctx.user);
        if (released)
          await enqueueSsoAuthority(tx, organizationId, {
            actor: `user:${opts.ctx.user.id}`,
            domain: null,
            released: false,
          });
      });

      return successResult({ message: 'SSO domain cleared successfully' });
    }),
});
