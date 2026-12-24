import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { PermissionPolicyExecutionOsSchema } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import { getNamedPolicyV2MemberSnapshot } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import {
  OrganizationIdInputSchema,
  organizationMemberProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { resolveOrganizationBrowserPolicy } from '@/lib/organizations/browser-policy';
import { getOrganizationGuardrailsPolicy } from '@/lib/organizations/guardrails/guardrails-policy';
import {
  OrganizationDefaultsBlockedError,
  resolveOrganizationDefaults,
} from '@/lib/organizations/organization-defaults';

async function getAuthorizedOrganization(organizationId: string): Promise<Organization> {
  const organization = await getOrganizationById(organizationId);
  if (!organization) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
  }
  return organization;
}

export const organizationEffectivePoliciesRouter = createTRPCRouter({
  getBrowserPolicy: organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.organizationsRead,
      utsAlternate: KILO_API_UTS_SCOPES.permissionPolicyRead,
      utsOrganizationBound: true,
    })
    .input(OrganizationIdInputSchema)
    .query(async ({ input }) => {
      const organization = await getAuthorizedOrganization(input.organizationId);
      return resolveOrganizationBrowserPolicy(organization);
    }),

  getDefaults: organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.organizationsRead,
      utsOrganizationBound: true,
    })
    .input(OrganizationIdInputSchema)
    .query(async ({ ctx, input }) => {
      const organization = await getAuthorizedOrganization(input.organizationId);
      try {
        return await resolveOrganizationDefaults({
          organization,
          kiloUserId: ctx.user.id,
          policyOrganizationId: organization.id,
        });
      } catch (error) {
        if (error instanceof OrganizationDefaultsBlockedError) {
          throw new TRPCError({ code: 'CONFLICT', message: error.message });
        }
        throw error;
      }
    }),

  getGuardrails: organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.organizationsRead,
      utsOrganizationBound: true,
    })
    .input(OrganizationIdInputSchema)
    .query(async ({ ctx, input }) => {
      const organization = await getAuthorizedOrganization(input.organizationId);
      return getOrganizationGuardrailsPolicy(organization, ctx.user.id);
    }),

  getPermissionPolicy: organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.organizationsRead,
      utsAlternate: KILO_API_UTS_SCOPES.permissionPolicyRead,
      utsOrganizationBound: true,
    })
    .input(
      OrganizationIdInputSchema.extend({
        executionOs: PermissionPolicyExecutionOsSchema.optional(),
      }).strict()
    )
    .query(async ({ ctx, input }) => {
      return getNamedPolicyV2MemberSnapshot({
        organizationId: input.organizationId,
        kiloUserId: ctx.user.id,
        executionOs: input.executionOs,
      });
    }),
});
