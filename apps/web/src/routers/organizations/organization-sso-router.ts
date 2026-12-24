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
import { GenerateLinkIntent } from '@workos-inc/node';
import * as z from 'zod';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { organization_sso_domains, organizations } from '@kilocode/db/schema';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { OrganizationSSODomainSchema } from '@kilocode/web-shared/lib/organizations/company-domain';
import {
  matchesNormalizedSsoDomain,
  NON_CANONICAL_STORED_SSO_DOMAIN,
  ssoDomainsMatch,
} from '@kilocode/app-shared/organizations/sso-domain';
import type { OrganizationSsoConfigView } from '@kilocode/web-shared/lib/organizations/organization-types';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
  organizationActionTarget,
  recordAdminAction,
  setAdminAuditTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import {
  findIneligibleHumanMembersForSsoDomains,
  formatIneligibleHumanMembersMessage,
  resolveSsoAuthorityForDomain,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  advanceOrganizationAuthorityVersion,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { lockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import { lockOrganizationWorkosLink, WORKOS_LINK_BUDGET } from '@/lib/organizations/link-workos';
import { isWorkosNotFound, lookupSso } from '@/lib/organizations/workos-authority';
import {
  getWorkOsOrganizationByExternalId,
  readOrganizationSsoStatus,
} from '@/lib/organizations/sso-status';
import {
  WorkOsOrganizationLinkError,
  linkWorkOsOrganization,
} from '@/lib/organizations/workos-organization-link';
import {
  invalidateAllSsoDiscoveryWorkosFallback,
  invalidateSsoDiscoveryWorkosFallbackDomain,
} from '@/lib/auth/sso-discovery-workos-fallback';

const OrgIdSchema = OrganizationIdInputSchema;

const AdminPortalSchema = OrgIdSchema.extend({
  linkType: z.enum(['sso', 'dsync', 'domain-verification']),
});

const DomainSchema = OrgIdSchema.extend({
  domain: OrganizationSSODomainSchema,
});

// Removal matches the stored value, which the table's CHECK only requires to
// be lowercase, trimmed and non-empty. A backfilled legacy value that fails
// domain validation must still be removable.
const RemovableDomainSchema = OrgIdSchema.extend({
  domain: z.string().trim().toLowerCase().min(1),
});

/** The verified-domain set one organization's SSO policy holds. */
const MAX_SSO_DOMAINS_PER_ORGANIZATION = 100;

/**
 * Whether WorkOS still maps this recorded organization back to the app organization. `undefined`
 * would mean WorkOS cannot answer, which throws: a binding is only cleared on a proof.
 */
async function workosNamesOrganization(
  organizationId: string,
  workosOrganizationId: string
): Promise<boolean> {
  const workos = await getWorkOsClient(WORKOS_LINK_BUDGET);
  const organization = await workos.organizations
    .getOrganization(workosOrganizationId)
    .catch((error: unknown) => {
      if (isWorkosNotFound(error)) return null;
      throw error;
    });
  return organization?.externalId?.toLowerCase() === organizationId;
}

async function readSsoDomains(tx: DrizzleTransaction, organizationId: string): Promise<string[]> {
  const rows = await tx
    .select({ domain: organization_sso_domains.domain })
    .from(organization_sso_domains)
    .where(eq(organization_sso_domains.organization_id, organizationId))
    .orderBy(organization_sso_domains.domain);
  return rows.map(row => row.domain);
}

/** The WorkOS organization the app organization binds its SSO authority to, if any. */
async function readWorkosOrganizationId(organizationId: string): Promise<string | null> {
  const [organization] = await db
    .select({ workosOrganizationId: organizations.external_org_id })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return organization?.workosOrganizationId ?? null;
}

/**
 * Releases every SSO domain an organization claims, under the same locks a
 * claim takes: the organization row first, then the advisory locks for the
 * recorded domains. The domain writers take them in that order, so a release
 * cannot interleave with a claim of the same domain and make it fail on a stale
 * authority read.
 *
 * Returns the released domains, in ascending order; an empty release writes
 * nothing, so the audit log records one entry per changed field.
 */
async function releaseSsoDomains(
  tx: DrizzleTransaction,
  organizationId: string,
  actor: { id: string; google_user_email: string; google_user_name: string }
): Promise<string[]> {
  const [locked] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .for('update');
  if (!locked) {
    return [];
  }

  const domains = await readSsoDomains(tx, organizationId);
  if (domains.length === 0) {
    return [];
  }

  await lockSsoDomainAuthorities(tx, domains);
  await tx
    .delete(organization_sso_domains)
    .where(eq(organization_sso_domains.organization_id, organizationId));
  await advanceOrganizationAuthorityVersion(tx, organizationId);

  for (const domain of domains) {
    await createAuditLog({
      action: 'organization.sso.remove_domain',
      actor_email: actor.google_user_email,
      actor_id: actor.id,
      actor_name: actor.google_user_name,
      details: { id: 'sso.domainRemoved', domain },
      message: `Removed SSO domain ${domain}`,
      organization_id: organizationId,
      tx,
    });
  }

  return domains;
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
      const createdOrg = await createProvider();
      // Only the identifier, never the WorkOS object. Its timestamps are `Date`
      // instances, which plain tRPC JSON carries as ISO strings, so returning it
      // would hand the client a type the wire does not match. The caller
      // invalidates its config query and reads nothing else.
      return { id: createdOrg.id };
    }),
  getConfig: organizationMemberProcedure.input(OrgIdSchema).query(async opts => {
    const { organizationId } = opts.input;
    const read = await readOrganizationSsoStatus(organizationId);
    if (!read) {
      return false;
    }

    const { workosOrganization: result, status } = read;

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
      // A configuration is the WorkOS organization, the recorded domains, or the local binding it
      // left behind; the procedure removes whatever the organization holds. A local binding whose
      // WorkOS organization disappeared is the only thing keeping the organization from creating
      // SSO again, and a directory-bound organization keeps its binding.
      const recordedDomains = await db
        .select({ domain: organization_sso_domains.domain })
        .from(organization_sso_domains)
        .where(eq(organization_sso_domains.organization_id, organizationId));
      const staleBinding =
        workOSOrg === null && organization.directory_id === null
          ? organization.external_org_id
          : null;
      if (!workOSOrg && recordedDomains.length === 0 && staleBinding === null) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'SSO configuration not found' });
      }

      // Remove the WorkOS organization before the recorded domains. The released domains are
      // recorded by the organization.sso.remove_domain entries below, which read the values under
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
      await deleteProvider();

      // Release whatever domains the organization records, and audit them.
      await withWebAuthorityWriter(async tx => {
        // Take the move's advisory lock before the organization row lock, as `linkWorkos` does, so a
        // concurrent move and this delete can never acquire the two in opposite order.
        if (staleBinding !== null) {
          await lockOrganizationWorkosLink(tx, staleBinding);
          if (await workosNamesOrganization(organizationId, staleBinding)) {
            throw new TRPCError({
              code: 'SERVICE_UNAVAILABLE',
              message: 'The SSO configuration changed. Try again shortly.',
            });
          }
        }
        await releaseSsoDomains(tx, organizationId, opts.ctx.user);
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
          await advanceOrganizationAuthorityVersion(tx, organizationId);
        } else if (staleBinding !== null) {
          // No provider record is left to clear the binding it set, and the locked read above
          // proved WorkOS no longer names this organization, so the local delete clears it.
          await tx
            .update(organizations)
            .set({ external_org_id: null })
            .where(
              and(
                eq(organizations.id, organizationId),
                eq(organizations.external_org_id, staleBinding),
                isNull(organizations.directory_id)
              )
            );
          await advanceOrganizationAuthorityVersion(tx, organizationId);
        }
      });

      if (!workOSOrg) await recordLocalDeletion();
      invalidateAllSsoDiscoveryWorkosFallback();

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
  addSsoDomain: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.sso.domain.add',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(DomainSchema)
    .mutation(async opts => {
      const { organizationId, domain } = opts.input;
      await ensureOrganizationAccess(opts.ctx, organizationId, ORGANIZATION_MANAGE_ROLES);

      // An organization bound to a WorkOS SSO organization only claims domains WorkOS verified for
      // it, so a local add never grants sign-in authority the provider never confirmed. The binding
      // is read here and rechecked under the writer lock before the row commits.
      const boundWorkosOrganizationId = await readWorkosOrganizationId(organizationId);
      const provider = boundWorkosOrganizationId === null ? null : await lookupSso(organizationId);
      if (boundWorkosOrganizationId !== null && provider === null) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Could not confirm the SSO configuration. Try again shortly.',
        });
      }
      if (provider !== null && provider.id !== boundWorkosOrganizationId) {
        // The provider answered for a WorkOS organization the binding does not name, so its
        // verified domains are not this organization's to claim.
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'This organization is bound to a different WorkOS SSO organization.',
        });
      }

      const apply = async (tx: DrizzleTransaction) => {
        const [organization] = await tx
          .select({
            id: organizations.id,
            parent_organization_id: organizations.parent_organization_id,
            deleted_at: organizations.deleted_at,
            external_org_id: organizations.external_org_id,
          })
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
        if (organization.external_org_id !== boundWorkosOrganizationId) {
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: 'The SSO configuration changed. Try again shortly.',
          });
        }

        await lockSsoDomainAuthorities(tx, [domain]);
        // A legacy stored row can name the same canonical domain under a different spelling,
        // which the unique constraint on the raw text does not catch.
        const existingClaims = await tx
          .select({
            organizationId: organization_sso_domains.organization_id,
            domain: organization_sso_domains.domain,
          })
          .from(organization_sso_domains)
          .where(
            or(
              eq(organization_sso_domains.domain, domain),
              sql`${organization_sso_domains.domain} ~ ${NON_CANONICAL_STORED_SSO_DOMAIN}`
            )
          );
        const matchingClaims = existingClaims.filter(claim =>
          matchesNormalizedSsoDomain(claim.domain, domain)
        );
        if (matchingClaims.some(claim => claim.organizationId !== organizationId)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'This SSO domain is already assigned to another organization',
          });
        }
        const alreadyClaimed = matchingClaims.length > 0;
        if (alreadyClaimed) {
          // Every matching claim belongs to this organization. Collapse duplicate legacy
          // spellings onto the canonical domain so authority stays unambiguous.
          const canonicalClaim = matchingClaims.find(claim => claim.domain === domain);
          if (canonicalClaim !== undefined) {
            const duplicates = matchingClaims
              .filter(claim => claim.domain !== domain)
              .map(claim => claim.domain);
            if (duplicates.length > 0) {
              await tx
                .delete(organization_sso_domains)
                .where(
                  and(
                    eq(organization_sso_domains.organization_id, organizationId),
                    inArray(organization_sso_domains.domain, duplicates)
                  )
                );
              await advanceOrganizationAuthorityVersion(tx, organizationId);
            }
          } else {
            const [claimToCanonicalize, ...duplicates] = matchingClaims;
            if (claimToCanonicalize === undefined) return;
            await tx
              .update(organization_sso_domains)
              .set({ domain })
              .where(
                and(
                  eq(organization_sso_domains.organization_id, organizationId),
                  eq(organization_sso_domains.domain, claimToCanonicalize.domain)
                )
              );
            if (duplicates.length > 0) {
              await tx.delete(organization_sso_domains).where(
                and(
                  eq(organization_sso_domains.organization_id, organizationId),
                  inArray(
                    organization_sso_domains.domain,
                    duplicates.map(claim => claim.domain)
                  )
                )
              );
            }
            await advanceOrganizationAuthorityVersion(tx, organizationId);
          }
        }

        const existingAuthority = await resolveSsoAuthorityForDomain(domain, tx);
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

        const claimedDomains = await readSsoDomains(tx, organizationId);
        if (claimedDomains.length >= MAX_SSO_DOMAINS_PER_ORGANIZATION && !alreadyClaimed) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `An organization can claim at most ${MAX_SSO_DOMAINS_PER_ORGANIZATION} SSO domains`,
          });
        }

        // The whole set the organization would record, because every domain on an enforced
        // organization's sign-in is one WorkOS must have verified.
        if (
          provider &&
          ![...new Set([...claimedDomains, domain])].every(claimed =>
            provider.verifiedDomains.some(verified => ssoDomainsMatch(verified, claimed))
          )
        ) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Verify the SSO domain before changing sign-in.',
          });
        }

        if (alreadyClaimed) return;

        // Enabling SSO for the first time requires all existing non-bot human
        // members (of the org and its direct children) to match the new domain.
        // Adding a domain to an already-enforced org only widens the allowed set.
        if (claimedDomains.length === 0) {
          const ineligible = await findIneligibleHumanMembersForSsoDomains(tx, {
            organizationId,
            allowedDomains: [domain],
            includeDirectChildren: true,
          });
          if (ineligible.count > 0) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: formatIneligibleHumanMembersMessage(ineligible, [domain]),
            });
          }
        }

        // The authority read answered `unmatched` when the only row belongs to a
        // soft-deleted organization, so the insert's unique conflict is the
        // remaining evidence of another owner. Re-read it rather than trusting a
        // no-op insert.
        const inserted = await tx
          .insert(organization_sso_domains)
          .values({
            organization_id: organizationId,
            domain,
            created_by_kilo_user_id: opts.ctx.user.id,
          })
          .onConflictDoNothing({ target: organization_sso_domains.domain })
          .returning({ id: organization_sso_domains.id });
        if (inserted.length === 0) {
          const [owner] = await tx
            .select({ organizationId: organization_sso_domains.organization_id })
            .from(organization_sso_domains)
            .where(eq(organization_sso_domains.domain, domain))
            .limit(1);
          if (owner?.organizationId !== organizationId) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'This SSO domain is already assigned to another organization',
            });
          }
          return;
        }

        await advanceOrganizationAuthorityVersion(tx, organizationId);
        await createAuditLog({
          action: 'organization.sso.set_domain',
          actor_email: opts.ctx.user.google_user_email,
          actor_id: opts.ctx.user.id,
          actor_name: opts.ctx.user.google_user_name,
          details: { id: 'sso.domainSet', domain },
          message: `Added SSO domain ${domain}`,
          organization_id: organizationId,
          tx,
        });
      };

      await withWebAuthorityWriter(apply);
      invalidateSsoDiscoveryWorkosFallbackDomain(domain);

      return successResult({ message: 'SSO domain added successfully' });
    }),
  removeSsoDomain: adminProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'organization.sso.domain.remove',
        target: inputFieldTarget('organization', 'organizationId'),
      },
    })
    .input(RemovableDomainSchema)
    .mutation(async opts => {
      const { organizationId, domain } = opts.input;
      await ensureOrganizationAccess(opts.ctx, organizationId, ORGANIZATION_MANAGE_ROLES);

      const apply = async (tx: DrizzleTransaction) => {
        const [organization] = await tx
          .select({ id: organizations.id, deleted_at: organizations.deleted_at })
          .from(organizations)
          .where(eq(organizations.id, organizationId))
          .for('update');
        if (!organization) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
        }
        if (organization.deleted_at) return [];

        await lockSsoDomainAuthorities(tx, [domain]);
        const claimedDomains = await readSsoDomains(tx, organizationId);
        const domainForms = new Set([
          domain,
          ...claimedDomains.filter(claimed => ssoDomainsMatch(claimed, domain)),
        ]);
        const remainingDomains = claimedDomains.filter(claimed => !domainForms.has(claimed));
        if (remainingDomains.length !== claimedDomains.length && remainingDomains.length > 0) {
          const ineligible = await findIneligibleHumanMembersForSsoDomains(tx, {
            organizationId,
            allowedDomains: remainingDomains,
            includeDirectChildren: true,
          });
          if (ineligible.count > 0) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: formatIneligibleHumanMembersMessage(ineligible, remainingDomains),
            });
          }
        }
        const removed = await tx
          .delete(organization_sso_domains)
          .where(
            and(
              eq(organization_sso_domains.organization_id, organizationId),
              inArray(organization_sso_domains.domain, [...domainForms])
            )
          )
          .returning({ domain: organization_sso_domains.domain });
        const removedDomains = removed.map(row => row.domain).sort();
        if (removedDomains.length === 0) return [];

        await advanceOrganizationAuthorityVersion(tx, organizationId);
        for (const removedDomain of removedDomains) {
          await createAuditLog({
            action: 'organization.sso.remove_domain',
            actor_email: opts.ctx.user.google_user_email,
            actor_id: opts.ctx.user.id,
            actor_name: opts.ctx.user.google_user_name,
            details: { id: 'sso.domainRemoved', domain: removedDomain },
            message: `Removed SSO domain ${removedDomain}`,
            organization_id: organizationId,
            tx,
          });
        }
        return removedDomains;
      };

      const removedDomains = await withWebAuthorityWriter(apply);
      for (const removedDomain of new Set([domain, ...removedDomains])) {
        invalidateSsoDiscoveryWorkosFallbackDomain(removedDomain);
      }

      return successResult({ message: 'SSO domain removed successfully' });
    }),
});
