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
import {
  NO_AVAILABLE_MODELS_MESSAGE,
  resolveOrganizationDefaults,
} from '@/lib/organizations/organization-defaults';
import { getOrganizationGuardrailsPolicy } from '@/lib/organizations/guardrails/guardrails-policy';

async function loadOrganization(organizationId: string) {
  const organization = await getOrganizationById(organizationId);
  if (!organization) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
  }
  return organization;
}

/**
 * `permissionPolicyRead` requires an `org` claim. The UTS verifier enforces it
 * only when the route names an organization, and a tRPC request's organization
 * comes from the input, so refuse a personal token carrying this scope before
 * the resolver reads whichever organization the input names.
 */
function assertPermissionPolicyOrganizationClaim(ctx: {
  userBearerFamily?: 'uts';
  utsVerifiedScope?: string;
  signedOrganizationId?: string;
  utsSignedOrganizationId?: string;
}): void {
  if (
    ctx.userBearerFamily !== 'uts' ||
    ctx.utsVerifiedScope !== KILO_API_UTS_SCOPES.permissionPolicyRead
  ) {
    return;
  }
  if ((ctx.signedOrganizationId ?? ctx.utsSignedOrganizationId) === undefined) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
  }
}

export const organizationEffectivePoliciesRouter = createTRPCRouter({
  getBrowserPolicy: organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.organizationsRead,
      utsAlternate: KILO_API_UTS_SCOPES.permissionPolicyRead,
      utsOrganizationBound: true,
    })
    .query(async ({ input, ctx }) => {
      assertPermissionPolicyOrganizationClaim(ctx);
      const organization = await loadOrganization(input.organizationId);
      return resolveOrganizationBrowserPolicy(organization);
    }),

  getDefaults: organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.organizationsRead,
      utsOrganizationBound: true,
    })
    .query(async ({ input, ctx }) => {
      const organization = await loadOrganization(input.organizationId);
      const defaults = await resolveOrganizationDefaults({
        organization,
        userId: ctx.user.id,
        policyOrganizationId: organization.id,
      });
      if (defaults === null) {
        throw new TRPCError({ code: 'CONFLICT', message: NO_AVAILABLE_MODELS_MESSAGE });
      }
      return defaults;
    }),

  getGuardrails: organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.organizationsRead,
      utsOrganizationBound: true,
    })
    .query(async ({ input, ctx }) => {
      const organization = await loadOrganization(input.organizationId);
      return getOrganizationGuardrailsPolicy(organization, ctx.user.id);
    }),

  getPermissionPolicy: organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.permissionPolicyRead,
      utsOrganizationBound: true,
    })
    .input(
      OrganizationIdInputSchema.extend({
        os: PermissionPolicyExecutionOsSchema.optional(),
      })
    )
    .query(async ({ input, ctx }) => {
      assertPermissionPolicyOrganizationClaim(ctx);
      try {
        return await getNamedPolicyV2MemberSnapshot({
          organizationId: input.organizationId,
          kiloUserId: ctx.user.id,
          executionOs: input.os,
        });
      } catch (error) {
        if (error instanceof TRPCError && error.code === 'UNAUTHORIZED') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Direct organization membership is required.',
            cause: error,
          });
        }
        throw error;
      }
    }),
});
