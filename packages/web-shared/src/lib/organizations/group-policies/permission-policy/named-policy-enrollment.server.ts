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

export function organizationPermissionPolicyGateSql(
  organizationId: SQLWrapper | string
): SQL<NamedPolicyGateState> {
  return sql<NamedPolicyGateState>`CASE
    WHEN ${organizations.plan} = 'enterprise' THEN COALESCE((
      SELECT CASE
        WHEN jsonb_typeof(${ai_gateway_config.config}) <> 'object' THEN 'invalid'
        WHEN NOT (${ai_gateway_config.config} ? 'organization_features') THEN 'disabled'
        WHEN jsonb_typeof(${ai_gateway_config.config} -> 'organization_features') <> 'object' THEN 'invalid'
        WHEN NOT (${ai_gateway_config.config} -> 'organization_features' ? 'org_permission_policy') THEN 'disabled'
        WHEN jsonb_typeof(${ai_gateway_config.config} -> 'organization_features' -> 'org_permission_policy') <> 'array'
          THEN 'invalid'
        WHEN EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            ${ai_gateway_config.config} -> 'organization_features' -> 'org_permission_policy'
          ) AS entries(entry)
          WHERE jsonb_typeof(entry) <> 'string'
        ) THEN 'invalid'
        WHEN EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            ${ai_gateway_config.config} -> 'organization_features' -> 'org_permission_policy'
          ) AS entries(entry)
          WHERE lower(entry #>> '{}') = lower(${organizationId}::text)
        ) THEN 'enabled'
        ELSE 'disabled'
      END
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
