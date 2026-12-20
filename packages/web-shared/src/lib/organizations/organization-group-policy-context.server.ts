import 'server-only';

import {
  organization_group_memberships,
  organization_group_policy_settings,
  organization_groups,
  organization_memberships,
  organizations,
  type Organization,
} from '@kilocode/db/schema';
import { type OrganizationGroupPolicies } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import {
  parseGroupPolicies,
  canonicalSettingsFrom,
} from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies.server';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

export type OrganizationPolicySubject =
  | {
      type: 'member';
      kiloUserId: string;
      /**
       * Kilo admins and parent-organization owners are authorized for an
       * organization without holding a membership row, so they belong to no
       * group. Set this when the caller has already been authorized by another
       * path: they are then evaluated against organization-level policy instead
       * of being rejected. Enforcement paths must leave it unset so a caller
       * without direct access still fails closed.
       */
      allowNonMember?: boolean;
    }
  | { type: 'defaultAccess' };

export type OrganizationGroupPolicyEntry = {
  id: string;
  policies: OrganizationGroupPolicies;
};

export type OrganizationGroupPolicyContext = {
  organization: Organization;
  defaultPolicies: OrganizationGroupPolicies;
  groups: OrganizationGroupPolicyEntry[];
  policyRevision: number;
};

export async function getOrganizationGroupPolicyContext(params: {
  organizationId: string;
  subject: OrganizationPolicySubject;
  /** Organization row the caller already loaded; avoids re-reading it. */
  organization?: Organization;
  tx?: DrizzleTransaction;
  /** Ignored when `tx` is given. AI gateway callers pass `readDb`. */
  fromDb?: typeof db;
}): Promise<OrganizationGroupPolicyContext> {
  if (params.organization) {
    if (params.organization.id !== params.organizationId) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Organization group policy context received a mismatched organization',
      });
    }
    if (params.organization.deleted_at) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
    }
  }
  // Open the same repeatable-read, read-only transaction the multi-query
  // version used. The single statement below is the snapshot, but keeping the
  // transaction preserves the isolation/flush semantics callers (and the
  // replica-lag tests that swap `readDb.select`) relied on: a fresh snapshot
  // on `fromDb`, rather than whatever client `select` happens to resolve to.
  if (!params.tx) {
    return await (params.fromDb ?? db).transaction(
      async tx => await getOrganizationGroupPolicyContext({ ...params, tx }),
      { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );
  }

  const memberSubject = params.subject.type === 'member' ? params.subject : null;
  const organizationCondition = params.organization
    ? sql`false`
    : and(eq(organizations.id, params.organizationId), isNull(organizations.deleted_at));
  const membershipCondition = memberSubject
    ? and(
        eq(organization_memberships.organization_id, params.organizationId),
        eq(organization_memberships.kilo_user_id, memberSubject.kiloUserId)
      )
    : sql`false`;
  const groupMembershipCondition = memberSubject
    ? and(
        eq(organization_group_memberships.organization_id, params.organizationId),
        eq(organization_group_memberships.kilo_user_id, memberSubject.kiloUserId)
      )
    : sql`false`;

  const client = params.tx ?? params.fromDb ?? db;
  const rows = await client
    .select({
      organization: organizations,
      settings: organization_group_policy_settings,
      membershipUserId: organization_memberships.kilo_user_id,
      groupId: organization_groups.id,
      groupPolicies: organization_groups.policies,
    })
    .from(sql`(select 1) as policy_context_base`)
    .leftJoin(organizations, organizationCondition)
    .leftJoin(
      organization_group_policy_settings,
      eq(organization_group_policy_settings.organization_id, params.organizationId)
    )
    .leftJoin(organization_memberships, membershipCondition)
    .leftJoin(organization_group_memberships, groupMembershipCondition)
    .leftJoin(
      organization_groups,
      and(
        eq(organization_groups.organization_id, organization_group_memberships.organization_id),
        eq(organization_groups.id, organization_group_memberships.group_id)
      )
    );

  const row = rows[0];
  if (!row) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
  }
  const organization = params.organization ?? (row.organization?.id ? row.organization : undefined);
  if (!organization) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
  }

  const isDirectMember = Boolean(row.membershipUserId);
  if (memberSubject && !isDirectMember && !memberSubject.allowNonMember) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'You do not have direct access to this organization',
    });
  }

  const { defaultPolicies, policyRevision } = canonicalSettingsFrom(
    row.settings?.organization_id ? row.settings : undefined,
    params.organizationId
  );

  const groups: OrganizationGroupPolicyEntry[] = [];
  if (memberSubject && isDirectMember) {
    for (const snapshotRow of rows) {
      if (!snapshotRow.groupId) continue;
      groups.push({
        id: snapshotRow.groupId,
        policies: parseGroupPolicies(
          { id: snapshotRow.groupId, policies: snapshotRow.groupPolicies },
          params.organizationId
        ),
      });
    }
  }

  return {
    organization,
    defaultPolicies,
    groups,
    policyRevision,
  };
}
