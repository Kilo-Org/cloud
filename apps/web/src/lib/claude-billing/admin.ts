import 'server-only';
import { TRPCError } from '@trpc/server';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import {
  claude_billing_connection_grants,
  claude_billing_connections,
  kilocode_users,
  organizations,
} from '@kilocode/db/schema';
import type { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import { addAdminAuditMetadata } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  isClaudeOperatorConfigured,
  unlinkClaudeUserProfile,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/operator';
import {
  getClaudeBillingPayerSnapshotForAdmin,
  retireClaudeBillingPayerForAdmin,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import { retireUnreferencedClaudeBillingPayer } from '@/lib/claude-billing/delete';

export type AdminClaudeBillingScope =
  | {
      kind: 'personal';
      kiloUserId: string;
      email: string | null;
    }
  | {
      kind: 'organization';
      organizationId: string;
      organizationName: string | null;
    }
  | {
      kind: 'legacy_member';
      kiloUserId: string;
      email: string | null;
      organizationId: string;
      organizationName: string | null;
    };

export type AdminClaudeBillingGrant = {
  id: string;
  scope: AdminClaudeBillingScope;
  createdByUserId: string;
  createdByEmail: string | null;
  createdAt: string;
};

export type AdminClaudeBillingConnection = {
  id: string;
  userProfileId: string;
  connectionId: string | null;
  status: ClaudeBillingConnectionStatus;
  connectedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastRefusalCode: string | null;
  lastRefusalAt: string | null;
  createdByUserId: string;
  createdByEmail: string | null;
  owner: AdminClaudeBillingScope;
  activeGrants: AdminClaudeBillingGrant[];
};

export type AdminClaudeBillingLookupResult =
  | { kind: 'found'; connection: AdminClaudeBillingConnection }
  | { kind: 'not_in_db'; userProfileId: string }
  | { kind: 'not_found'; connectionId: string };

export type AdminClaudeBillingUnlinkResult = {
  userProfileId: string;
  unlinkResult: 'unlinked' | 'missing';
  revokedConnectionIds: string[];
  localConnectionRemoved: boolean;
  retiredGrantCount: number;
  remoteProfileDeleted: boolean | null;
};

function toIso(value: string): string {
  return new Date(value).toISOString();
}

function buildScope(
  kiloUserId: string | null,
  organizationId: string | null,
  userEmails: ReadonlyMap<string, string | null>,
  orgNames: ReadonlyMap<string, string>
): AdminClaudeBillingScope {
  if (kiloUserId && organizationId) {
    return {
      kind: 'legacy_member',
      kiloUserId,
      email: userEmails.get(kiloUserId) ?? null,
      organizationId,
      organizationName: orgNames.get(organizationId) ?? null,
    };
  }
  if (organizationId) {
    return {
      kind: 'organization',
      organizationId,
      organizationName: orgNames.get(organizationId) ?? null,
    };
  }
  if (kiloUserId) {
    return {
      kind: 'personal',
      kiloUserId,
      email: userEmails.get(kiloUserId) ?? null,
    };
  }
  throw new Error('Claude billing row violates owner check constraint');
}

export async function lookupClaudeBillingConnectionForAdmin(
  identifier: string
): Promise<AdminClaudeBillingLookupResult> {
  const isProfileId = identifier.startsWith('uprof_');
  const [row] = await db
    .select()
    .from(claude_billing_connections)
    .where(
      isProfileId
        ? eq(claude_billing_connections.user_profile_id, identifier)
        : eq(claude_billing_connections.connection_id, identifier)
    )
    .limit(1);

  if (!row) {
    return isProfileId
      ? { kind: 'not_in_db', userProfileId: identifier }
      : { kind: 'not_found', connectionId: identifier };
  }

  const grants = await db
    .select()
    .from(claude_billing_connection_grants)
    .where(
      and(
        eq(claude_billing_connection_grants.payer_connection_id, row.id),
        isNull(claude_billing_connection_grants.removed_at)
      )
    )
    .orderBy(
      asc(claude_billing_connection_grants.created_at),
      asc(claude_billing_connection_grants.id)
    );

  const userIds = new Set<string>([row.created_by]);
  if (row.kilo_user_id) userIds.add(row.kilo_user_id);
  const orgIds = new Set<string>();
  if (row.organization_id) orgIds.add(row.organization_id);

  for (const grant of grants) {
    userIds.add(grant.created_by);
    if (grant.kilo_user_id) userIds.add(grant.kilo_user_id);
    if (grant.organization_id) orgIds.add(grant.organization_id);
  }

  const [userRows, orgRows] = await Promise.all([
    userIds.size > 0
      ? db
          .select({ id: kilocode_users.id, email: kilocode_users.google_user_email })
          .from(kilocode_users)
          .where(inArray(kilocode_users.id, [...userIds]))
      : Promise.resolve([]),
    orgIds.size > 0
      ? db
          .select({ id: organizations.id, name: organizations.name })
          .from(organizations)
          .where(inArray(organizations.id, [...orgIds]))
      : Promise.resolve([]),
  ]);

  const userEmails = new Map(userRows.map(user => [user.id, user.email]));
  const orgNames = new Map(orgRows.map(org => [org.id, org.name]));

  return {
    kind: 'found',
    connection: {
      id: row.id,
      userProfileId: row.user_profile_id,
      connectionId: row.connection_id,
      status: row.status,
      connectedAt: row.connected_at ? toIso(row.connected_at) : null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
      lastRefusalCode: row.last_refusal_code,
      lastRefusalAt: row.last_refusal_at ? toIso(row.last_refusal_at) : null,
      createdByUserId: row.created_by,
      createdByEmail: userEmails.get(row.created_by) ?? null,
      owner: buildScope(row.kilo_user_id, row.organization_id, userEmails, orgNames),
      activeGrants: grants.map(grant => ({
        id: grant.id,
        scope: buildScope(grant.kilo_user_id, grant.organization_id, userEmails, orgNames),
        createdByUserId: grant.created_by,
        createdByEmail: userEmails.get(grant.created_by) ?? null,
        createdAt: toIso(grant.created_at),
      })),
    },
  };
}

/**
 * Unlinks a Claude Linked Billing user profile at Anthropic and retires the
 * local payer row and all of its active grants. When `userProfileId` has no
 * local `claude_billing_connections` row, only `/unlink` is called (never
 * remote profile DELETE) so an admin cannot delete an unrelated passthrough
 * Anthropic user profile.
 */
const MAX_ADMIN_UNLINK_ATTEMPTS = 3;

export async function adminUnlinkClaudeBillingProfile(
  userProfileId: string,
  timeoutMs = 15_000
): Promise<AdminClaudeBillingUnlinkResult> {
  if (!isClaudeOperatorConfigured()) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Claude operator credentials are not configured.',
    });
  }

  let expected = await getClaudeBillingPayerSnapshotForAdmin(userProfileId);
  const revokedConnectionIds: string[] = [];

  for (let attempt = 1; attempt <= MAX_ADMIN_UNLINK_ATTEMPTS; attempt += 1) {
    const unlink = await unlinkClaudeUserProfile(userProfileId, timeoutMs);
    if (unlink.kind === 'retry') {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Anthropic did not confirm the unlink. Try again.',
      });
    }
    if (unlink.kind === 'needs_console') {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'Anthropic refused the unlink request. Ask Anthropic or the customer to unlink in Claude Console.',
      });
    }
    if (unlink.kind === 'unlinked') {
      for (const id of unlink.revokedConnectionIds) {
        if (!revokedConnectionIds.includes(id)) revokedConnectionIds.push(id);
      }
    }
    addAdminAuditMetadata({
      unlinkResult: unlink.kind,
      revokedConnectionIds: [...revokedConnectionIds],
    });

    const retired = await retireClaudeBillingPayerForAdmin(userProfileId, expected);
    if (retired.kind === 'changed') {
      expected = retired.snapshot;
      continue;
    }

    let remoteProfileDeleted: boolean | null = null;
    if (retired.kind === 'retired') {
      try {
        await retireUnreferencedClaudeBillingPayer(retired.payer, { unlink: false, timeoutMs });
        remoteProfileDeleted = true;
      } catch (error) {
        remoteProfileDeleted = false;
        console.error('[claude-billing] admin remote profile retirement deferred', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }

    const localConnectionRemoved = retired.kind === 'retired';
    const retiredGrantCount = retired.kind === 'retired' ? retired.retiredGrantCount : 0;
    addAdminAuditMetadata({
      unlinkResult: unlink.kind,
      revokedConnectionIds: [...revokedConnectionIds],
      localConnectionRemoved,
      retiredGrantCount,
      affectedUserIds: retired.kind === 'retired' ? retired.affectedUserIds : [],
      affectedOrganizationIds: retired.kind === 'retired' ? retired.affectedOrganizationIds : [],
      remoteProfileDeleted,
    });

    return {
      userProfileId,
      unlinkResult: unlink.kind,
      revokedConnectionIds,
      localConnectionRemoved,
      retiredGrantCount,
      remoteProfileDeleted,
    };
  }

  throw new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'The connection changed while unlinking. Try again.',
  });
}
