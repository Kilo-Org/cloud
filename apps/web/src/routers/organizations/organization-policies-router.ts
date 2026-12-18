import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { PermissionPolicyExecutionOsSchema } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import { getNamedPolicyV2MemberSnapshot } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationMemberProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import { resolveOrganizationBrowserPolicy } from '@/lib/organizations/browser-policy';
import { resolveEffectiveOrganizationDefaults } from '@/lib/organizations/effective-defaults';
import { getOrganizationGuardrailsPolicy } from '@/lib/organizations/guardrails/guardrails-policy';

async function requireLivePolicyOrganization(organizationId: string) {
  const organization = await getOrganizationById(organizationId);
  if (!organization) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
  }
  return organization;
}

const GetPermissionPolicyInputSchema = OrganizationIdInputSchema.extend({
  executionOs: PermissionPolicyExecutionOsSchema.optional(),
});

export const organizationPoliciesRouter = createTRPCRouter({
  getBrowserPolicy: organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.organizationsRead,
      utsAlternate: KILO_API_UTS_SCOPES.permissionPolicyRead,
      utsOrganizationBound: true,
    })
    .query(async ({ input }) => {
      const organization = await requireLivePolicyOrganization(input.organizationId);
      return resolveOrganizationBrowserPolicy(organization);
    }),

  getDefaults: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead, utsOrganizationBound: true })
    .query(async ({ ctx, input }) => {
      const organization = await requireLivePolicyOrganization(input.organizationId);
      const result = await resolveEffectiveOrganizationDefaults({
        organization,
        kiloUserId: ctx.user.id,
        policyOrganizationId: organization.id,
      });
      if (!result.success) {
        throw new TRPCError({ code: 'CONFLICT', message: result.error });
      }
      return result.defaults;
    }),

  getGuardrails: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead, utsOrganizationBound: true })
    .query(async ({ ctx, input }) => {
      const organization = await requireLivePolicyOrganization(input.organizationId);
      return getOrganizationGuardrailsPolicy(organization, ctx.user.id);
    }),

  getPermissionPolicy: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.permissionPolicyRead, utsOrganizationBound: true })
    .input(GetPermissionPolicyInputSchema)
    .query(async ({ ctx, input }) => {
      await requireLivePolicyOrganization(input.organizationId);
      return getNamedPolicyV2MemberSnapshot({
        organizationId: input.organizationId,
        kiloUserId: ctx.user.id,
        executionOs: input.executionOs,
      });
    }),
});
