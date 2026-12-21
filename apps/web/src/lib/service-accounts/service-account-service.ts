import 'server-only';

import { randomBytes, randomUUID } from 'node:crypto';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organization_user_limits,
  organization_user_usage,
  organizations,
  type OrganizationServiceAccount,
  type OrganizationServiceAccountStatus,
} from '@kilocode/db/schema';
import {
  generateOpenRouterDownstreamSafetyIdentifier,
  generateOpenRouterUpstreamSafetyIdentifier,
  generateVercelDownstreamSafetyIdentifier,
} from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import {
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  SERVICE_ACCOUNT_USER_ID_PREFIX,
  isServiceAccountUserId,
  serviceAccountEmail,
  serviceAccountUserId,
} from '@kilocode/uts-contracts';
import { updateOrganizationUserLimit } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  enqueueUserAuthority,
  revokeInternalReadProxyForSubjects,
  userAuthorityActor,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { revokeUserSessions } from '@/lib/user/session-revocation';
import { and, count, desc, eq, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

export {
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  SERVICE_ACCOUNT_USER_ID_PREFIX,
  isServiceAccountUserId,
  serviceAccountEmail,
  serviceAccountUserId,
};
export const DEFAULT_MAX_SERVICE_ACCOUNTS_PER_ORG = 100;
export const SERVICE_ACCOUNT_SUSPENDED_REASON = 'service-account-suspended';
export const SERVICE_ACCOUNT_DELETED_REASON = 'service-account-deleted';

export type ServiceAccountSummary = {
  id: string;
  organizationId: string;
  kiloUserId: string;
  name: string;
  description: string | null;
  status: OrganizationServiceAccountStatus;
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
  dailyLimitUsd: number | null;
  dailyUsageUsd: number;
  monthlyLimitUsd: number | null;
  monthlyUsageUsd: number;
};

export class ServiceAccountLimitReachedError extends Error {
  constructor(limit: number) {
    super(`Organization has reached the maximum of ${limit} active service accounts`);
    this.name = 'ServiceAccountLimitReachedError';
  }
}

export class ServiceAccountNotFoundError extends Error {
  constructor() {
    super('Service account not found');
    this.name = 'ServiceAccountNotFoundError';
  }
}

const monthlyLimits = alias(organization_user_limits, 'sa_monthly_limits');
const monthlyUsage = alias(organization_user_usage, 'sa_monthly_usage');

/**
 * Reads and locks a live service account for update. The account row is locked before the
 * service-account row so organization status changes serialize with platform block and unblock
 * writes, which lock the same account row first.
 */
async function lockServiceAccountForUpdate(
  tx: DrizzleTransaction,
  organizationId: string,
  serviceAccountId: string
): Promise<OrganizationServiceAccount | undefined> {
  const [target] = await tx
    .select({ kilo_user_id: organization_service_accounts.kilo_user_id })
    .from(organization_service_accounts)
    .where(
      and(
        eq(organization_service_accounts.id, serviceAccountId),
        eq(organization_service_accounts.organization_id, organizationId),
        isNull(organization_service_accounts.deleted_at)
      )
    )
    .limit(1);
  if (!target) return undefined;
  await tx
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, target.kilo_user_id))
    .for('update')
    .limit(1);
  const [existing] = await tx
    .select()
    .from(organization_service_accounts)
    .where(
      and(
        eq(organization_service_accounts.id, serviceAccountId),
        eq(organization_service_accounts.organization_id, organizationId),
        eq(organization_service_accounts.kilo_user_id, target.kilo_user_id),
        isNull(organization_service_accounts.deleted_at)
      )
    )
    .for('update')
    .limit(1);
  return existing;
}

export async function listOrganizationServiceAccounts(
  organizationId: string
): Promise<ServiceAccountSummary[]> {
  const rows = await db
    .select({
      id: organization_service_accounts.id,
      organizationId: organization_service_accounts.organization_id,
      kiloUserId: organization_service_accounts.kilo_user_id,
      name: organization_service_accounts.name,
      description: organization_service_accounts.description,
      status: organization_service_accounts.status,
      createdByUserId: organization_service_accounts.created_by_user_id,
      createdAt: organization_service_accounts.created_at,
      updatedAt: organization_service_accounts.updated_at,
      dailyLimitMicrodollars: organization_user_limits.microdollar_limit,
      dailyUsageMicrodollars: organization_user_usage.microdollar_usage,
      monthlyLimitMicrodollars: monthlyLimits.microdollar_limit,
      monthlyUsageMicrodollars: monthlyUsage.microdollar_usage,
    })
    .from(organization_service_accounts)
    .leftJoin(
      organization_user_limits,
      and(
        eq(organization_user_limits.organization_id, organization_service_accounts.organization_id),
        eq(organization_user_limits.kilo_user_id, organization_service_accounts.kilo_user_id),
        eq(organization_user_limits.limit_type, 'daily')
      )
    )
    .leftJoin(
      organization_user_usage,
      and(
        eq(organization_user_usage.organization_id, organization_service_accounts.organization_id),
        eq(organization_user_usage.kilo_user_id, organization_service_accounts.kilo_user_id),
        eq(organization_user_usage.limit_type, 'daily'),
        eq(organization_user_usage.usage_date, sql`(now() AT TIME ZONE 'UTC')::date`)
      )
    )
    .leftJoin(
      monthlyLimits,
      and(
        eq(monthlyLimits.organization_id, organization_service_accounts.organization_id),
        eq(monthlyLimits.kilo_user_id, organization_service_accounts.kilo_user_id),
        eq(monthlyLimits.limit_type, 'monthly')
      )
    )
    .leftJoin(
      monthlyUsage,
      and(
        eq(monthlyUsage.organization_id, organization_service_accounts.organization_id),
        eq(monthlyUsage.kilo_user_id, organization_service_accounts.kilo_user_id),
        eq(monthlyUsage.limit_type, 'monthly'),
        eq(monthlyUsage.usage_date, sql`date_trunc('month', now() AT TIME ZONE 'UTC')::date`)
      )
    )
    .where(
      and(
        eq(organization_service_accounts.organization_id, organizationId),
        isNull(organization_service_accounts.deleted_at)
      )
    )
    .orderBy(desc(organization_service_accounts.created_at));

  return rows.map(row => ({
    id: row.id,
    organizationId: row.organizationId,
    kiloUserId: row.kiloUserId,
    name: row.name,
    description: row.description,
    status: row.status,
    createdByUserId: row.createdByUserId,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    dailyLimitUsd:
      row.dailyLimitMicrodollars != null ? fromMicrodollars(row.dailyLimitMicrodollars) : null,
    dailyUsageUsd: fromMicrodollars(row.dailyUsageMicrodollars ?? 0),
    monthlyLimitUsd:
      row.monthlyLimitMicrodollars != null ? fromMicrodollars(row.monthlyLimitMicrodollars) : null,
    monthlyUsageUsd: fromMicrodollars(row.monthlyUsageMicrodollars ?? 0),
  }));
}

export async function createOrganizationServiceAccount(input: {
  organizationId: string;
  name: string;
  description?: string | null;
  createdByUserId: string | null;
  dailyLimitUsd?: number | null;
  monthlyLimitUsd?: number | null;
  maxAccountsPerOrg?: number;
}): Promise<OrganizationServiceAccount> {
  const maxAccounts = input.maxAccountsPerOrg ?? DEFAULT_MAX_SERVICE_ACCOUNTS_PER_ORG;
  const trimmedName = input.name.trim();
  const trimmedDescription = input.description?.trim() || null;

  const canonicalOrgId = input.organizationId.toLowerCase();

  return db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended('org_service_accounts:' || ${canonicalOrgId}, 0))`
    );

    const [liveOrg] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deleted_at)))
      .for('share')
      .limit(1);
    if (!liveOrg) {
      throw new ServiceAccountNotFoundError();
    }

    const [active] = await tx
      .select({ total: count() })
      .from(organization_service_accounts)
      .where(
        and(
          eq(organization_service_accounts.organization_id, input.organizationId),
          isNull(organization_service_accounts.deleted_at)
        )
      );
    if ((active?.total ?? 0) >= maxAccounts) {
      throw new ServiceAccountLimitReachedError(maxAccounts);
    }

    const id = randomUUID();
    const kiloUserId = serviceAccountUserId(id);
    const email = serviceAccountEmail(id);

    await tx.insert(kilocode_users).values({
      id: kiloUserId,
      google_user_email: email,
      normalized_email: email,
      email_domain: SERVICE_ACCOUNT_EMAIL_DOMAIN,
      google_user_name: trimmedName,
      google_user_image_url: '',
      is_bot: true,
      api_token_pepper: randomBytes(32).toString('hex'),
      stripe_customer_id: `bot_stripe_${kiloUserId}`,
      openrouter_upstream_safety_identifier: generateOpenRouterUpstreamSafetyIdentifier(kiloUserId),
      openrouter_downstream_safety_identifier:
        generateOpenRouterDownstreamSafetyIdentifier(kiloUserId),
      vercel_downstream_safety_identifier: generateVercelDownstreamSafetyIdentifier(kiloUserId),
    });

    await tx.insert(organization_memberships).values({
      organization_id: input.organizationId,
      kilo_user_id: kiloUserId,
      role: 'member',
    });

    const [created] = await tx
      .insert(organization_service_accounts)
      .values({
        id,
        organization_id: input.organizationId,
        kilo_user_id: kiloUserId,
        name: trimmedName,
        description: trimmedDescription,
        status: 'active',
        created_by_user_id: input.createdByUserId,
      })
      .returning();

    if (!created) {
      throw new Error('Failed to insert organization service account');
    }

    if (input.dailyLimitUsd !== undefined && input.dailyLimitUsd !== null) {
      await updateOrganizationUserLimit(
        input.organizationId,
        kiloUserId,
        input.dailyLimitUsd,
        'daily',
        tx
      );
    }
    if (input.monthlyLimitUsd !== undefined && input.monthlyLimitUsd !== null) {
      await updateOrganizationUserLimit(
        input.organizationId,
        kiloUserId,
        input.monthlyLimitUsd,
        'monthly',
        tx
      );
    }

    return created;
  });
}

export async function updateOrganizationServiceAccount(input: {
  organizationId: string;
  serviceAccountId: string;
  name?: string;
  description?: string | null;
  dailyLimitUsd?: number | null;
  monthlyLimitUsd?: number | null;
}): Promise<OrganizationServiceAccount> {
  return db.transaction(async tx => {
    const existing = await lockServiceAccountForUpdate(
      tx,
      input.organizationId,
      input.serviceAccountId
    );

    if (!existing) throw new ServiceAccountNotFoundError();

    const patch: Partial<Pick<OrganizationServiceAccount, 'name' | 'description'>> = {};
    if (input.name !== undefined) patch.name = input.name.trim();
    if (input.description !== undefined) patch.description = input.description?.trim() || null;

    let updated = existing;
    if (Object.keys(patch).length > 0) {
      const [row] = await tx
        .update(organization_service_accounts)
        .set(patch)
        .where(
          and(
            eq(organization_service_accounts.id, existing.id),
            isNull(organization_service_accounts.deleted_at)
          )
        )
        .returning();
      if (row) updated = row;
    }

    if (patch.name !== undefined) {
      await tx
        .update(kilocode_users)
        .set({ google_user_name: patch.name })
        .where(eq(kilocode_users.id, existing.kilo_user_id));
    }

    if (input.dailyLimitUsd !== undefined) {
      await updateOrganizationUserLimit(
        input.organizationId,
        existing.kilo_user_id,
        input.dailyLimitUsd,
        'daily',
        tx
      );
    }
    if (input.monthlyLimitUsd !== undefined) {
      await updateOrganizationUserLimit(
        input.organizationId,
        existing.kilo_user_id,
        input.monthlyLimitUsd,
        'monthly',
        tx
      );
    }

    return updated ?? existing;
  });
}

export async function setOrganizationServiceAccountStatus(input: {
  organizationId: string;
  serviceAccountId: string;
  status: OrganizationServiceAccountStatus;
  actorUserId?: string | null;
}): Promise<OrganizationServiceAccount> {
  let revokedDeviceSessionIds: string[] = [];
  let suspended = false;
  const result = await withWebAuthorityWriter(async tx => {
    const existing = await lockServiceAccountForUpdate(
      tx,
      input.organizationId,
      input.serviceAccountId
    );

    if (!existing) throw new ServiceAccountNotFoundError();

    const [updated] = await tx
      .update(organization_service_accounts)
      .set({ status: input.status })
      .where(
        and(
          eq(organization_service_accounts.id, existing.id),
          isNull(organization_service_accounts.deleted_at)
        )
      )
      .returning();

    if (input.status === 'suspended' && existing.status !== 'suspended') {
      suspended = true;
      revokedDeviceSessionIds = await revokeUserSessions(tx, existing.kilo_user_id, {
        stepUp: 'blocked',
        deviceSession: 'user_blocked',
      });
      if (webAuthorityEnabled()) {
        await enqueueUserAuthority(tx, existing.kilo_user_id, {
          kind: 'revoke',
          body: {
            actor: userAuthorityActor(input.actorUserId, 'access-block'),
            reason: 'access_block',
          },
        });
      } else {
        await revokeInternalReadProxyForSubjects(tx, [existing.kilo_user_id], 'account_blocked');
      }
    } else if (
      input.status === 'active' &&
      existing.status === 'suspended' &&
      webAuthorityEnabled()
    ) {
      const [user] = await tx
        .select({
          blocked_at: kilocode_users.blocked_at,
          blocked_reason: kilocode_users.blocked_reason,
        })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, existing.kilo_user_id))
        .for('update')
        .limit(1);
      if (user && !isBlockedAccount(user)) {
        await enqueueUserAuthority(tx, existing.kilo_user_id, {
          kind: 'unblock',
          body: {
            actor: userAuthorityActor(input.actorUserId, 'access-unblock'),
            reason: 'access_unblock',
          },
        });
      }
    }

    // Keep organization suspension solely on `organization_service_accounts.status` so it stays
    // completely independent of staff and platform account blocks on `kilocode_users.blocked_at`
    // and `blocked_reason`.
    return updated ?? existing;
  });

  if (suspended) {
    for (const sessionId of revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
    await scheduleDeviceSessionRealtimeClose({ kiloUserId: result.kilo_user_id });
  }
  return result;
}

export async function deleteOrganizationServiceAccount(input: {
  organizationId: string;
  serviceAccountId: string;
  actorUserId?: string | null;
}): Promise<{ kiloUserId: string }> {
  let revokedDeviceSessionIds: string[] = [];
  const result = await withWebAuthorityWriter(async tx => {
    const existing = await lockServiceAccountForUpdate(
      tx,
      input.organizationId,
      input.serviceAccountId
    );

    if (!existing) throw new ServiceAccountNotFoundError();

    const nowIso = new Date().toISOString();
    await tx
      .update(organization_service_accounts)
      .set({ deleted_at: nowIso, status: 'suspended' })
      .where(eq(organization_service_accounts.id, existing.id));

    await tx
      .update(kilocode_users)
      .set({
        api_token_pepper: randomBytes(32).toString('hex'),
        web_session_pepper: randomBytes(32).toString('hex'),
      })
      .where(eq(kilocode_users.id, existing.kilo_user_id));

    await tx
      .update(kilocode_users)
      .set({
        blocked_at: nowIso,
        blocked_reason: SERVICE_ACCOUNT_DELETED_REASON,
      })
      .where(and(eq(kilocode_users.id, existing.kilo_user_id), isNull(kilocode_users.blocked_at)));

    await tx
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, input.organizationId),
          eq(organization_memberships.kilo_user_id, existing.kilo_user_id)
        )
      );

    revokedDeviceSessionIds = await revokeUserSessions(tx, existing.kilo_user_id, {
      stepUp: 'blocked',
      deviceSession: 'user_blocked',
    });
    if (webAuthorityEnabled()) {
      await enqueueUserAuthority(tx, existing.kilo_user_id, {
        kind: 'revoke',
        body: {
          actor: userAuthorityActor(input.actorUserId, 'access-block'),
          reason: 'access_block',
        },
      });
    } else {
      await revokeInternalReadProxyForSubjects(tx, [existing.kilo_user_id], 'account_blocked');
    }

    return { kiloUserId: existing.kilo_user_id };
  });

  for (const sessionId of revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
  await scheduleDeviceSessionRealtimeClose({ kiloUserId: result.kiloUserId });
  return result;
}
