import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import {
  canManageOrganization,
  canManageOrganizationBilling,
} from '@kilocode/app-shared/organizations';
import { MAX_ORGANIZATION_GROUP_ASSIGNMENTS } from '@kilocode/db/schema-types';
import {
  MAX_ORGANIZATION_GROUP_POLICIES,
  ORGANIZATION_GROUP_MODEL_ACCESS_POLICY_TYPE,
  OrganizationGroupMetadataSchema,
  OrganizationGroupModelAccessPolicyWriteSchema,
  type OrganizationGroupPolicies,
  type OrganizationGroupModelAccessPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import { PermissionPolicyExecutionOsSchema } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import {
  MAX_NAMED_POLICY_DRAFTS,
  NamedPolicyDraftSchema,
  NamedPolicyKindSchema,
  NamedPolicyV2DraftDocumentSchema,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.schema';
import {
  createNamedOrganizationPolicy,
  deleteNamedOrganizationPolicy,
  getNamedOrganizationPolicy,
  getNamedPolicyDiagnostics,
  listNamedOrganizationPolicies,
  setNamedOrganizationPolicyLink,
  updateNamedOrganizationPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import { isBrowserSessionCredential } from '@kilocode/web-shared/lib/admin/privileged-access';
import {
  ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT,
  searchOrganizationGroupMembers,
} from '@/lib/organizations/organization-group-member-search';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import {
  createOrganizationGroup,
  deleteOrganizationGroup,
  getOrganizationGroupForManager,
  getOrganizationGroupPolicySettings,
  listOrganizationGroupsForManager,
  listOrganizationGroupsForMember,
  removeDefaultOrganizationGroupPolicy,
  removeOrganizationGroupPolicy,
  setDefaultOrganizationGroupPolicy,
  setOrganizationGroupMembers,
  setOrganizationGroupPolicy,
  setOrganizationMemberGroups,
  updateDefaultOrganizationGroupPolicies,
  updateOrganizationGroupMetadata,
  updateOrganizationGroupDetails,
  type OrganizationGroupWithMembers,
  type OrganizationGroupWithRevision,
} from '@kilocode/web-shared/lib/organizations/organization-groups';
import { createTRPCRouter, type TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationAccessRole,
  organizationBillingProcedure,
  organizationMemberProcedure,
  organizationAdminMutationProcedure,
  organizationAdminProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  getModelAccessPolicyEditorData,
  inspectOrganizationMemberModelAccess,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';

const GroupIdInputSchema = OrganizationIdInputSchema.extend({ groupId: z.uuid() }).strict();

const ModelPolicyTypeSchema = z.enum([ORGANIZATION_GROUP_MODEL_ACCESS_POLICY_TYPE]);
const ModelPolicySchema = z.discriminatedUnion('type', [
  OrganizationGroupModelAccessPolicyWriteSchema,
]);
const namedPolicyChangeFields = {
  namedPolicyAssignments: z.partialRecord(NamedPolicyKindSchema, z.uuid().nullable()).optional(),
  namedPolicyDrafts: z.array(NamedPolicyDraftSchema).max(MAX_NAMED_POLICY_DRAFTS).optional(),
};
const GroupMemberIdsSchema = z.array(z.string().min(1)).max(MAX_ORGANIZATION_GROUP_ASSIGNMENTS);

const CreateGroupInputSchema = OrganizationIdInputSchema.extend({
  ...OrganizationGroupMetadataSchema.shape,
  userIds: GroupMemberIdsSchema.optional(),
  ...namedPolicyChangeFields,
  policies: z
    .array(ModelPolicySchema)
    .max(MAX_ORGANIZATION_GROUP_POLICIES)
    .refine(policies => policies.length < 2, {
      message: 'Duplicate organization group policy type: model_access',
      path: [1, 'type'],
    })
    .optional()
    .default([]),
}).strict();

const UpdateMetadataInputSchema = GroupIdInputSchema.extend({
  name: OrganizationGroupMetadataSchema.shape.name.optional(),
  description: OrganizationGroupMetadataSchema.shape.description,
})
  .strict()
  .refine(input => input.name !== undefined || input.description !== undefined, {
    message: 'Provide a name or description to update.',
  });

const SetPolicyInputSchema = GroupIdInputSchema.extend({
  policy: ModelPolicySchema,
}).strict();

const UpdateGroupDetailsInputSchema = GroupIdInputSchema.extend({
  ...OrganizationGroupMetadataSchema.shape,
  userIds: GroupMemberIdsSchema,
  modelPolicy: ModelPolicySchema.nullable().optional(),
  expectedPolicyRevision: z.int().nonnegative().optional(),
  ...namedPolicyChangeFields,
}).strict();

const RemovePolicyInputSchema = GroupIdInputSchema.extend({
  policyType: ModelPolicyTypeSchema,
}).strict();

const SetMembersInputSchema = GroupIdInputSchema.extend({
  userIds: GroupMemberIdsSchema,
}).strict();

const SetMemberGroupsInputSchema = OrganizationIdInputSchema.extend({
  userId: z.string().min(1),
  groupIds: z.array(z.uuid()).max(MAX_ORGANIZATION_GROUP_ASSIGNMENTS),
}).strict();

const SetDefaultPolicyInputSchema = OrganizationIdInputSchema.extend({
  policy: ModelPolicySchema,
}).strict();

const SearchMembersInputSchema = OrganizationIdInputSchema.extend({
  query: z.string().trim().max(100).default(''),
  limit: z.number().int().min(1).max(ORG_GROUP_MEMBER_SEARCH_MAX_LIMIT).optional(),
  offset: z.number().int().min(0).nullish(),
}).strict();

const NamedPolicyTargetSchema = OrganizationIdInputSchema.extend({
  policyId: z.uuid(),
}).strict();

const NamedPolicyLinkSchema = OrganizationIdInputSchema.extend({
  scope: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('default') }),
    z.strictObject({ type: z.literal('group'), groupId: z.uuid() }),
  ]),
  kind: NamedPolicyKindSchema,
  policyId: z.uuid().nullable(),
}).strict();

const NamedPolicyCreateSchema = OrganizationIdInputSchema.extend({
  kind: NamedPolicyKindSchema,
  name: z.string().min(1).max(80),
  document: NamedPolicyV2DraftDocumentSchema,
  restrictToOrganization: z.boolean().optional(),
}).strict();

const NamedPolicyUpdateSchema = NamedPolicyTargetSchema.extend({
  name: z.string().min(1).max(80).optional(),
  document: NamedPolicyV2DraftDocumentSchema.optional(),
  restrictToOrganization: z.boolean().optional(),
}).strict();

function modelPolicies(policies: OrganizationGroupPolicies): OrganizationGroupModelAccessPolicy[] {
  return policies.filter(policy => policy.type === 'model_access');
}

function modelOnlyGroup<Group extends { policies: OrganizationGroupPolicies }>({
  policies,
  ...group
}: Group) {
  return { ...group, policies: modelPolicies(policies) };
}

function groupGetResult(group: OrganizationGroupWithRevision): {
  group: Omit<OrganizationGroupWithMembers, 'policies'> & {
    policies: OrganizationGroupModelAccessPolicy[];
  };
  policyRevision?: number;
} {
  const { policyRevision, ...rest } = group;
  return { group: modelOnlyGroup(rest), policyRevision };
}

// MCP can forward a personal bearer, so human_bearer is not a browser session.
function isPermissionPolicyAdminSession(ctx: TRPCContext) {
  return (
    isBrowserSessionCredential(ctx.credential) &&
    !ctx.authViaToken &&
    !ctx.headersList?.has('authorization') &&
    !ctx.cloudAgentAuthority &&
    !ctx.internalApiUse &&
    !ctx.tokenSource
  );
}

function assertPermissionPolicyAdminSession(ctx: TRPCContext) {
  if (!isPermissionPolicyAdminSession(ctx)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Use a browser session to administer organization permission policy.',
    });
  }
}

function actor(ctx: { user: { id: string; google_user_email: string; google_user_name: string } }) {
  return {
    id: ctx.user.id,
    email: ctx.user.google_user_email,
    name: ctx.user.google_user_name,
  };
}

function namedPolicyAccess(
  ctx: { user: { id: string } },
  organizationId: string
): { organizationId: string; actor: { id: string; isBrowserSession: boolean } } {
  return { organizationId, actor: { id: ctx.user.id, isBrowserSession: true } };
}

export const organizationGroupsRouter = createTRPCRouter({
  adminPermissionPolicy: createTRPCRouter({
    list: organizationBillingProcedure
      .input(OrganizationIdInputSchema.strict())
      .query(async ({ input, ctx }) => {
        assertPermissionPolicyAdminSession(ctx);
        return await listNamedOrganizationPolicies(namedPolicyAccess(ctx, input.organizationId));
      }),

    get: organizationBillingProcedure
      .input(NamedPolicyTargetSchema)
      .query(async ({ input, ctx }) => {
        assertPermissionPolicyAdminSession(ctx);
        return await getNamedOrganizationPolicy(
          namedPolicyAccess(ctx, input.organizationId),
          input.policyId
        );
      }),

    create: organizationAdminMutationProcedure
      .input(NamedPolicyCreateSchema)
      .mutation(async ({ input, ctx }) => {
        assertPermissionPolicyAdminSession(ctx);
        const { organizationId, ...policy } = input;
        return await createNamedOrganizationPolicy(namedPolicyAccess(ctx, organizationId), policy);
      }),

    update: organizationAdminMutationProcedure
      .input(NamedPolicyUpdateSchema)
      .mutation(async ({ input, ctx }) => {
        assertPermissionPolicyAdminSession(ctx);
        const { organizationId, policyId, ...policy } = input;
        return await updateNamedOrganizationPolicy(
          namedPolicyAccess(ctx, organizationId),
          policyId,
          policy
        );
      }),

    delete: organizationAdminMutationProcedure
      .input(NamedPolicyTargetSchema)
      .mutation(async ({ input, ctx }) => {
        assertPermissionPolicyAdminSession(ctx);
        return await deleteNamedOrganizationPolicy(
          namedPolicyAccess(ctx, input.organizationId),
          input.policyId
        );
      }),

    setLink: organizationAdminMutationProcedure
      .input(NamedPolicyLinkSchema)
      .mutation(async ({ input, ctx }) => {
        assertPermissionPolicyAdminSession(ctx);
        return await setNamedOrganizationPolicyLink(namedPolicyAccess(ctx, input.organizationId), {
          scope: input.scope,
          kind: input.kind,
          policyId: input.policyId,
        });
      }),

    diagnostics: organizationBillingProcedure
      .input(
        OrganizationIdInputSchema.extend({
          userId: z.string().min(1),
          executionOs: PermissionPolicyExecutionOsSchema.optional(),
        }).strict()
      )
      .query(async ({ input, ctx }) => {
        assertPermissionPolicyAdminSession(ctx);
        return await getNamedPolicyDiagnostics(namedPolicyAccess(ctx, input.organizationId), {
          kiloUserId: input.userId,
          executionOs: input.executionOs,
        });
      }),

    modelAccess: organizationBillingProcedure
      .input(OrganizationIdInputSchema.extend({ userId: z.string().min(1) }).strict())
      .query(async ({ input, ctx }) => {
        assertPermissionPolicyAdminSession(ctx);
        return await inspectOrganizationMemberModelAccess(input.organizationId, input.userId);
      }),
  }),

  list: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .input(OrganizationIdInputSchema)
    .query(async ({ input, ctx }) => {
      const role = organizationAccessRole(ctx, ctx.organizationAccess);
      // The manager shape follows the roles the group writes admit: an admin
      // creates, updates and deletes a group like an owner, so it must also see
      // and open the groups it may change. A billing manager reads the same
      // shape without `canEdit`, which matches `organizationAdminMutationProcedure`.
      if (canManageOrganizationBilling(role)) {
        return {
          access: 'manager' as const,
          groups: (await listOrganizationGroupsForManager(input.organizationId)).map(
            modelOnlyGroup
          ),
          canEdit: canManageOrganization(role),
        };
      }
      return {
        access: 'member' as const,
        groups: await listOrganizationGroupsForMember(input.organizationId, ctx.user.id),
        canEdit: false as const,
      };
    }),

  searchMembers: organizationAdminProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .input(SearchMembersInputSchema)
    .query(async ({ input }) =>
      searchOrganizationGroupMembers({
        organizationId: input.organizationId,
        query: input.query,
        limit: input.limit,
        offset: input.offset,
      })
    ),

  get: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .input(GroupIdInputSchema)
    .query(async ({ input }) => {
      const group = await getOrganizationGroupForManager(input.organizationId, input.groupId);
      if (!group) throw new TRPCError({ code: 'NOT_FOUND', message: 'Group not found' });
      return groupGetResult(group);
    }),

  create: organizationAdminMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(CreateGroupInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { result, policyRevision } = await createOrganizationGroup({
        organizationId: input.organizationId,
        actor: actor(ctx),
        name: input.name,
        description: input.description,
        userIds: input.userIds,
        policies: input.policies,
        namedPolicyAssignments: input.namedPolicyAssignments,
        namedPolicyDrafts: input.namedPolicyDrafts,
        permissionPolicyAdmin: isPermissionPolicyAdminSession(ctx),
      });
      return { result: modelOnlyGroup(result), policyRevision };
    }),

  updateMetadata: organizationAdminMutationProcedure
    .input(UpdateMetadataInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { result, policyRevision } = await updateOrganizationGroupMetadata({
        organizationId: input.organizationId,
        groupId: input.groupId,
        actor: actor(ctx),
        name: input.name,
        description: input.description,
      });
      return { result: modelOnlyGroup(result), policyRevision };
    }),

  updateDetails: organizationAdminMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(UpdateGroupDetailsInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { result, policyRevision } = await updateOrganizationGroupDetails({
        organizationId: input.organizationId,
        groupId: input.groupId,
        actor: actor(ctx),
        name: input.name,
        description: input.description,
        userIds: input.userIds,
        modelPolicy: input.modelPolicy,
        namedPolicyAssignments: input.namedPolicyAssignments,
        namedPolicyDrafts: input.namedPolicyDrafts,
        permissionPolicyAdmin: isPermissionPolicyAdminSession(ctx),
        expectedPolicyRevision: input.expectedPolicyRevision,
      });
      return { result: modelOnlyGroup(result), policyRevision };
    }),

  setPolicy: organizationAdminMutationProcedure
    .input(SetPolicyInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { result, policyRevision } = await setOrganizationGroupPolicy({
        organizationId: input.organizationId,
        groupId: input.groupId,
        actor: actor(ctx),
        policy: input.policy,
      });
      return { result: modelPolicies(result), policyRevision };
    }),

  removePolicy: organizationAdminMutationProcedure
    .input(RemovePolicyInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { result, policyRevision } = await removeOrganizationGroupPolicy({
        organizationId: input.organizationId,
        groupId: input.groupId,
        actor: actor(ctx),
        policyType: input.policyType,
      });
      return { result: modelPolicies(result), policyRevision };
    }),

  setMembers: organizationAdminMutationProcedure
    .input(SetMembersInputSchema)
    .mutation(async ({ input, ctx }) => {
      return await setOrganizationGroupMembers({
        organizationId: input.organizationId,
        groupId: input.groupId,
        actor: actor(ctx),
        userIds: input.userIds,
        permissionPolicyAdmin: isPermissionPolicyAdminSession(ctx),
      });
    }),

  setMemberGroups: organizationAdminMutationProcedure
    .input(SetMemberGroupsInputSchema)
    .mutation(async ({ input, ctx }) => {
      return await setOrganizationMemberGroups({
        organizationId: input.organizationId,
        userId: input.userId,
        actor: actor(ctx),
        groupIds: input.groupIds,
        permissionPolicyAdmin: isPermissionPolicyAdminSession(ctx),
      });
    }),

  delete: organizationAdminMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(GroupIdInputSchema)
    .mutation(async ({ input, ctx }) => {
      return await deleteOrganizationGroup({
        organizationId: input.organizationId,
        groupId: input.groupId,
        actor: actor(ctx),
        permissionPolicyAdmin: isPermissionPolicyAdminSession(ctx),
      });
    }),

  getPolicySettings: organizationBillingProcedure
    .input(OrganizationIdInputSchema)
    .query(async ({ input }) => {
      const settings = await getOrganizationGroupPolicySettings(input.organizationId);
      return { ...settings, defaultPolicies: modelPolicies(settings.defaultPolicies) };
    }),

  getPolicyEditorData: organizationBillingProcedure
    .input(OrganizationIdInputSchema.extend({ policyType: ModelPolicyTypeSchema }).strict())
    .query(async ({ input }) => getModelAccessPolicyEditorData(input.organizationId)),

  adminUpdateDefaultPolicies: organizationAdminMutationProcedure
    .input(
      OrganizationIdInputSchema.extend({
        modelPolicy: ModelPolicySchema.nullable().optional(),
        ...namedPolicyChangeFields,
      }).strict()
    )
    .mutation(async ({ input, ctx }) => {
      assertPermissionPolicyAdminSession(ctx);
      const { result, policyRevision } = await updateDefaultOrganizationGroupPolicies({
        ...input,
        actor: actor(ctx),
        permissionPolicyAdmin: true,
      });
      return { result: modelPolicies(result), policyRevision };
    }),

  setDefaultPolicy: organizationAdminMutationProcedure
    .input(SetDefaultPolicyInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { result, policyRevision } = await setDefaultOrganizationGroupPolicy({
        organizationId: input.organizationId,
        actor: actor(ctx),
        policy: input.policy,
      });
      return { result: modelPolicies(result), policyRevision };
    }),

  removeDefaultPolicy: organizationAdminMutationProcedure
    .input(OrganizationIdInputSchema.extend({ policyType: ModelPolicyTypeSchema }).strict())
    .mutation(async ({ input, ctx }) => {
      const { result, policyRevision } = await removeDefaultOrganizationGroupPolicy({
        organizationId: input.organizationId,
        actor: actor(ctx),
        policyType: input.policyType,
      });
      return { result: modelPolicies(result), policyRevision };
    }),
});
