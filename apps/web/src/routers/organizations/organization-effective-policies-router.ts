import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { PermissionPolicyExecutionOsSchema } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import { getNamedPolicyV2MemberSnapshot } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationMemberProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import { resolveOrganizationBrowserPolicy } from '@/lib/organizations/browser-policy';
import { resolveOrganizationDefaults } from '@/lib/organizations/organization-defaults';
import { getOrganizationGuardrailsPolicy } from '@/lib/organizations/guardrails/guardrails-policy';

const PermissionPolicyInputSchema = OrganizationIdInputSchema.extend({
  executionOs: PermissionPolicyExecutionOsSchema.optional(),
}).strict();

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
    .query(async ({ input }) => {
      const organization = await requireOrganization(input.organizationId);
      return resolveOrganizationBrowserPolicy(organization);
    }),

  getDefaults: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead, utsOrganizationBound: true })
    .query(async ({ ctx, input }) => {
      const organization = await requireOrganization(input.organizationId);
      return resolveOrganizationDefaults({
        organization,
        organizationId: organization.id,
        kiloUserId: ctx.user.id,
      });
    }),

  getGuardrails: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead, utsOrganizationBound: true })
    .query(async ({ ctx, input }) => {
      const organization = await requireOrganization(input.organizationId);
      return getOrganizationGuardrailsPolicy(organization, ctx.user.id);
    }),

  getPermissionPolicy: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.permissionPolicyRead, utsOrganizationBound: true })
    .input(PermissionPolicyInputSchema)
    .query(async ({ ctx, input }) => {
      if (ctx.userBearerFamily === 'uts' && ctx.signedOrganizationId === undefined) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Organization credential does not match the requested organization',
        });
      }
      return getNamedPolicyV2MemberSnapshot({
        organizationId: input.organizationId,
        kiloUserId: ctx.user.id,
        executionOs: input.executionOs,
      });
    }),
});
