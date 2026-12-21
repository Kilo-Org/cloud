import 'server-only';

import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';
import {
  DEFAULT_ORGANIZATION_MODEL_ACCESS_POLICY,
  OrganizationGroupPoliciesSchema,
  type OrganizationGroupPolicies,
} from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import { organization_group_policy_settings } from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import type { db, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

export type OrganizationGroupPolicySettingsRow =
  typeof organization_group_policy_settings.$inferSelect;

export type CanonicalOrganizationGroupPolicySettings = {
  defaultPolicies: OrganizationGroupPolicies;
  policyRevision: number;
};

/** Read the organization's stored group-policy settings row, if it has one. */
export async function readOrganizationGroupPolicySettingsRow(
  client: typeof db | DrizzleTransaction,
  organizationId: string
): Promise<OrganizationGroupPolicySettingsRow | undefined> {
  const [settings] = await client
    .select()
    .from(organization_group_policy_settings)
    .where(eq(organization_group_policy_settings.organization_id, organizationId))
    .limit(1);
  return settings;
}

/**
 * The canonical view of an organization's group-policy settings: the stored
 * row, or the defaults at revision 0 when the organization has none yet. The
 * read path and the mutation wrapper share it so they cannot disagree about
 * the defaults or the parse options.
 */
export function canonicalSettingsFrom(
  settings: OrganizationGroupPolicySettingsRow | undefined,
  organizationId: string
): CanonicalOrganizationGroupPolicySettings {
  if (!settings) {
    return {
      defaultPolicies: DEFAULT_ORGANIZATION_GROUP_POLICIES,
      policyRevision: 0,
    };
  }
  return {
    defaultPolicies: parseOrganizationGroupPolicies(settings.default_policies, {
      organizationId,
      source: 'default',
    }),
    policyRevision: settings.policy_revision,
  };
}

/**
 * Policies an organization without a settings row is evaluated against, and the
 * defaults written when its first group policy mutation creates that row.
 */
export const DEFAULT_ORGANIZATION_GROUP_POLICIES = [
  DEFAULT_ORGANIZATION_MODEL_ACCESS_POLICY,
] satisfies OrganizationGroupPolicies;

export async function lockOrganizationGroupPolicy(tx: DrizzleTransaction, organizationId: string) {
  await tx.execute(sql`
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(${`organization-group-policy:${organizationId.toLowerCase()}`}, 0)
    )
  `);
}

export async function lockOrganizationGroupPolicies(
  tx: DrizzleTransaction,
  organizationIds: readonly string[]
): Promise<void> {
  if (organizationIds.length === 0) return;
  const orderedIds = [...new Set(organizationIds.map(id => id.toLowerCase()))].sort();
  await tx.execute(sql`
    WITH ordered_locks AS MATERIALIZED (
      SELECT org_id
      FROM unnest(${sql.param(orderedIds)}::text[]) WITH ORDINALITY AS u(org_id, ord)
      ORDER BY ord
    )
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('organization-group-policy:' || lower(org_id), 0)
    )
    FROM ordered_locks
  `);
}

export async function createOrganizationGroupPolicySettingsRow(
  tx: DrizzleTransaction,
  organizationId: string,
  actorUserId: string | null
) {
  await tx.insert(organization_group_policy_settings).values({
    organization_id: organizationId,
    default_policies: DEFAULT_ORGANIZATION_GROUP_POLICIES,
    policy_revision: 1,
    updated_by_kilo_user_id: actorUserId,
  });
}

export async function writeOrganizationGroupPolicyRevision(
  tx: DrizzleTransaction,
  organizationId: string,
  actorUserId: string | null,
  policyRevision: number
) {
  await tx
    .update(organization_group_policy_settings)
    .set({
      policy_revision: policyRevision,
      updated_by_kilo_user_id: actorUserId,
      updated_at: sql`now()`,
    })
    .where(eq(organization_group_policy_settings.organization_id, organizationId));
}

export async function bumpOrganizationGroupPolicyRevision(
  tx: DrizzleTransaction,
  organizationId: string,
  actorUserId: string | null
) {
  await lockOrganizationGroupPolicy(tx, organizationId);
  const existing = await readOrganizationGroupPolicySettingsRow(tx, organizationId);
  if (!existing) {
    await createOrganizationGroupPolicySettingsRow(tx, organizationId, actorUserId);
    return 1;
  }
  const policyRevision = existing.policy_revision + 1;
  await writeOrganizationGroupPolicyRevision(tx, organizationId, actorUserId, policyRevision);
  return policyRevision;
}

/**
 * Whether a stored policy entry is the retired `client_access` policy. Its type is
 * no longer a member of the strict policy union, so one such entry would fail the
 * parse of the whole array; dropping it keeps every other stored policy readable.
 */
function isLegacyClientAccessPolicy(policy: unknown): boolean {
  return (
    typeof policy === 'object' &&
    policy !== null &&
    'type' in policy &&
    policy.type === 'client_access'
  );
}

export function parseOrganizationGroupPolicies(
  value: unknown,
  context: { organizationId: string; groupId?: string; source: 'group' | 'default' }
): OrganizationGroupPolicies {
  const parsed = OrganizationGroupPoliciesSchema.safeParse(
    Array.isArray(value) ? value.filter(policy => !isLegacyClientAccessPolicy(policy)) : value
  );
  if (!parsed.success) {
    captureException(parsed.error, {
      tags: { domain: 'organization-groups', source: context.source },
      extra: {
        organizationId: context.organizationId,
        groupId: context.groupId,
      },
    });
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Organization group policy data is invalid',
    });
  }
  return parsed.data;
}

/** Parse the stored policies of one group. */
export function parseGroupPolicies(
  group: { id: string; policies: unknown },
  organizationId: string
): OrganizationGroupPolicies {
  return parseOrganizationGroupPolicies(group.policies, {
    organizationId,
    groupId: group.id,
    source: 'group',
  });
}
