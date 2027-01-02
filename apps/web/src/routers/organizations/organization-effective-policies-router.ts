import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationMemberProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { PermissionPolicyExecutionOsSchema } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import { getNamedPolicyV2MemberSnapshot } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import { TRPCError } from '@trpc/server';
import { resolveOrganizationBrowserPolicy } from '@/lib/organizations/browser-policy';
import { getOrganizationGuardrailsPolicy } from '@/lib/organizations/guardrails/guardrails-policy';
import {
  OrganizationDefaultsUnavailableError,
  resolveOrganizationDefaults,
} from '@/lib/organizations/organization-defaults';

const PermissionPolicyInputSchema = OrganizationIdInputSchema.extend({
  executionOs: PermissionPolicyExecutionOsSchema.optional(),
});

async function requireOrganization(organizationId: string) {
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
      const organization = await requireOrganization(input.organizationId);
      return resolveOrganizationBrowserPolicy(organization);
    }),

  getDefaults: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead, utsOrganizationBound: true })
    .input(OrganizationIdInputSchema)
    .query(async ({ input, ctx }) => {
      const organization = await requireOrganization(input.organizationId);
      try {
        return await resolveOrganizationDefaults({
          organization,
          userId: ctx.user.id,
          policyOrganizationId: input.organizationId,
        });
      } catch (error) {
        if (error instanceof OrganizationDefaultsUnavailableError) {
          throw new TRPCError({ code: 'CONFLICT', message: error.message });
        }
        throw error;
      }
    }),

  getGuardrails: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead, utsOrganizationBound: true })
    .input(OrganizationIdInputSchema)
    .query(async ({ input, ctx }) => {
      const organization = await requireOrganization(input.organizationId);
      return getOrganizationGuardrailsPolicy(organization, ctx.user.id);
    }),

  getPermissionPolicy: organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.permissionPolicyRead,
      utsOrganizationBound: true,
    })
    .input(PermissionPolicyInputSchema)
    .query(async ({ input, ctx }) => {
      return getNamedPolicyV2MemberSnapshot({
        organizationId: input.organizationId,
        kiloUserId: ctx.user.id,
        executionOs: input.executionOs,
        membershipAccess: 'effective',
      });
    }),
});
