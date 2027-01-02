import {
  ai_gateway_config,
  organization_default_policy_links,
  organization_group_memberships,
  organization_group_policy_links,
  organizations,
} from '@kilocode/db/schema';
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

export type NamedPolicyGateState = 'enabled' | 'disabled' | 'invalid';
export type NamedPolicyEnrollmentState = 'managed' | 'unmanaged' | 'invalid';

/**
 * Effective policy ids linked to one member through organization defaults and
 * the member's groups, for both named policy kinds. Link presence is the
 * enrollment signal, so empty documents and lock-only client configurations
 * count while unrelated groups and unlinked policies do not.
 */
export function applicableNamedPolicyLinksSql(
  organizationId: SQLWrapper | string,
  kiloUserId: SQLWrapper | string
) {
  return sql`SELECT ${organization_default_policy_links.policy_id} AS policy_id, ${organization_default_policy_links.kind} AS kind
    FROM ${organization_default_policy_links}
    WHERE ${organization_default_policy_links.organization_id} = ${organizationId}
    UNION
    SELECT ${organization_group_policy_links.policy_id} AS policy_id, ${organization_group_policy_links.kind} AS kind
    FROM ${organization_group_memberships}
    INNER JOIN ${organization_group_policy_links}
      ON ${organization_group_policy_links.organization_id} = ${organization_group_memberships.organization_id}
      AND ${organization_group_policy_links.group_id} = ${organization_group_memberships.group_id}
    WHERE ${organization_group_memberships.organization_id} = ${organizationId}
      AND ${organization_group_memberships.kilo_user_id} = ${kiloUserId}`;
}

/**
 * Feature gate state from the shared gateway configuration. It mirrors
 * GatewayOrganizationFeaturesConfigSchema parsing: a JSON null config defaults
 * to disabled, non-object configs and malformed feature lists are invalid,
 * both feature lists must be arrays of strings, and unknown keys are ignored.
 */
export function organizationPermissionPolicyFeatureGateSql(
  organizationId: SQLWrapper | string
): SQL<NamedPolicyGateState> {
  const config = ai_gateway_config.config;
  const features = sql`${config} -> 'organization_features'`;
  return sql<NamedPolicyGateState>`CASE
    WHEN ${config} IS NULL OR jsonb_typeof(${config}) = 'null' THEN 'disabled'
    WHEN jsonb_typeof(${config}) <> 'object' THEN 'invalid'
    WHEN NOT (${config} ? 'organization_features') THEN 'disabled'
    WHEN jsonb_typeof(${features}) <> 'object' THEN 'invalid'
    WHEN jsonb_typeof((${features}) -> 'byok_private_providers') <> 'array' THEN 'invalid'
    WHEN EXISTS (
      SELECT 1
      FROM jsonb_array_elements((${features}) -> 'byok_private_providers') AS entries(entry)
      WHERE jsonb_typeof(entry) <> 'string'
    ) THEN 'invalid'
    WHEN jsonb_typeof((${features}) -> 'org_permission_policy') <> 'array' THEN 'invalid'
    WHEN EXISTS (
      SELECT 1
      FROM jsonb_array_elements((${features}) -> 'org_permission_policy') AS entries(entry)
      WHERE jsonb_typeof(entry) <> 'string'
    ) THEN 'invalid'
    WHEN NOT ((${features}) ? 'org_permission_policy') THEN 'disabled'
    WHEN EXISTS (
      SELECT 1
      FROM jsonb_array_elements((${features}) -> 'org_permission_policy') AS entries(entry)
      WHERE lower(entry #>> '{}') = lower(${organizationId}::text)
    ) THEN 'enabled'
    ELSE 'disabled'
  END`;
}

export function organizationPermissionPolicyGateSql(
  organizationId: SQLWrapper | string
): SQL<NamedPolicyGateState> {
  return sql<NamedPolicyGateState>`CASE
    WHEN ${organizations.plan} = 'enterprise' THEN COALESCE((
      SELECT ${organizationPermissionPolicyFeatureGateSql(organizationId)}
      FROM ${ai_gateway_config}
      WHERE ${ai_gateway_config.id} = 1
    ), 'disabled')
    ELSE 'disabled'
  END`;
}

export function hasApplicableNamedPolicyAssignmentSql(
  organizationId: SQLWrapper | string,
  kiloUserId: SQLWrapper | string
): SQL<boolean> {
  return sql<boolean>`CASE
    WHEN ${organizations.plan} = 'enterprise' THEN EXISTS (
      ${applicableNamedPolicyLinksSql(organizationId, kiloUserId)}
    )
    ELSE false
  END`;
}

export function resolveNamedPolicyEnrollment(input: {
  enterprise: boolean;
  gate: NamedPolicyGateState;
  hasApplicableAssignment: boolean;
}): NamedPolicyEnrollmentState {
  if (!input.enterprise) return 'unmanaged';
  if (input.gate === 'invalid') return 'invalid';
  if (input.gate !== 'enabled' || !input.hasApplicableAssignment) return 'unmanaged';
  return 'managed';
}
