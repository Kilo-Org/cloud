import {
  isOrganizationGroupsEnabled,
  ORGANIZATION_GROUP_DESCRIPTION_MAX_LENGTH,
  ORGANIZATION_GROUP_NAME_MAX_LENGTH,
  ORGANIZATION_GROUPS_ENTERPRISE_ONLY_MESSAGE,
  OrganizationGroupMetadataSchema,
  OrganizationGroupNameSchema,
} from '@kilocode/app-shared/organizations';
import type {
  OrganizationGroupPolicies,
  OrganizationGroupPolicy,
  OrganizationGroupPolicyType,
} from '@kilocode/db/schema-types';
import * as z from 'zod';
import {
  ORGANIZATION_GROUP_MODEL_ACCESS_POLICY_TYPE,
  OrganizationGroupModelAccessPolicySchema,
} from './model-access/model-access.schema';
import {
  OrganizationGroupAgentPermissionsPolicySchema,
  OrganizationPermissionPolicyTypeSchema,
} from './permission-policy/permission-policy.schema';

export * from './model-access/model-access.schema';

// Re-export the persisted policy types from the database package so app code
// has a single import site for both the runtime schemas and the shapes.
export type {
  OrganizationGroupModelAccessPolicy,
  OrganizationGroupPolicies,
  OrganizationGroupPolicy,
  OrganizationGroupPolicyType,
} from '@kilocode/db/schema-types';

export const MAX_ORGANIZATION_GROUP_POLICIES = 20;

export {
  isOrganizationGroupsEnabled,
  ORGANIZATION_GROUP_DESCRIPTION_MAX_LENGTH,
  ORGANIZATION_GROUP_NAME_MAX_LENGTH,
  ORGANIZATION_GROUPS_ENTERPRISE_ONLY_MESSAGE,
  OrganizationGroupMetadataSchema,
  OrganizationGroupNameSchema,
};

export const OrganizationGroupPolicyTypeSchema = z.enum([
  ORGANIZATION_GROUP_MODEL_ACCESS_POLICY_TYPE,
  ...OrganizationPermissionPolicyTypeSchema.options,
]);

export const OrganizationGroupPolicySchema = z.discriminatedUnion('type', [
  OrganizationGroupModelAccessPolicySchema,
  OrganizationGroupAgentPermissionsPolicySchema,
]);

export const OrganizationGroupPoliciesSchema = z
  .array(OrganizationGroupPolicySchema)
  .max(MAX_ORGANIZATION_GROUP_POLICIES)
  .superRefine((policies, ctx) => {
    const seen = new Set<string>();
    policies.forEach((policy, index) => {
      if (seen.has(policy.type)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate organization group policy type: ${policy.type}`,
          path: [index, 'type'],
        });
      }
      seen.add(policy.type);
    });
  });

export const OrganizationGroupInputSchema = OrganizationGroupMetadataSchema.extend({
  policies: OrganizationGroupPoliciesSchema,
}).strict();

export type OrganizationGroupInput = z.infer<typeof OrganizationGroupInputSchema>;

export type OrganizationGroupPolicyOf<T extends OrganizationGroupPolicyType> = Extract<
  OrganizationGroupPolicy,
  { type: T }
>;

export function findOrganizationGroupPolicy<T extends OrganizationGroupPolicyType>(
  policies: OrganizationGroupPolicies,
  type: T
): OrganizationGroupPolicyOf<T> | undefined {
  return policies.find((policy): policy is OrganizationGroupPolicyOf<T> => policy.type === type);
}
