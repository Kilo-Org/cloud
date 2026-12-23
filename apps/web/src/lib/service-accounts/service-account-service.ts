import 'server-only';

import { createHash, randomBytes, randomUUID } from 'node:crypto';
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
import { db } from '@kilocode/web-shared/lib/drizzle';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import {
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  SERVICE_ACCOUNT_USER_ID_PREFIX,
  isServiceAccountUserId,
  serviceAccountEmail,
  serviceAccountUserId,
} from '@kilocode/uts-contracts';
import { updateOrganizationUserLimit } from '@kilocode/web-shared/lib/organizations/organization-usage';
import {
  enqueueUserAuthority,
  membershipRemovedEvent,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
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

const SERVICE_ACCOUNT_ID_DOMAIN = 'kilocode:service-account:v1';

/** Deterministic RFC 9562 version-8 UUID for (canonicalOrgId, idempotencyKey). */
function serviceAccountIdFor(organizationId: string, idempotencyKey: string): string {
  const digest = createHash('sha256')
    .update(SERVICE_ACCOUNT_ID_DOMAIN, 'utf8')
    .update('\0', 'utf8')
    .update(organizationId, 'utf8')
    .update('\0', 'utf8')
    .update(idempotencyKey, 'utf8')
    .digest()
    .subarray(0, 16);
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x80;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = digest.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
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
  idempotencyKey?: string;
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

    const deterministicId =
      input.idempotencyKey === undefined
        ? null
        : serviceAccountIdFor(canonicalOrgId, input.idempotencyKey);
    if (deterministicId !== null) {
      const [existing] = await tx
        .select()
        .from(organization_service_accounts)
        .where(eq(organization_service_accounts.id, deterministicId))
        .limit(1);
      if (existing) {
        if (
          existing.deleted_at !== null ||
          existing.status !== 'active' ||
          existing.organization_id.toLowerCase() !== canonicalOrgId
        ) {
          throw new ServiceAccountNotFoundError();
        }
        return existing;
      }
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

    const id = deterministicId ?? randomUUID();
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
    const [existing] = await tx
      .select()
      .from(organization_service_accounts)
      .where(
        and(
          eq(organization_service_accounts.id, input.serviceAccountId),
          eq(organization_service_accounts.organization_id, input.organizationId),
          isNull(organization_service_accounts.deleted_at)
        )
      )
      .for('update')
      .limit(1);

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
}): Promise<OrganizationServiceAccount> {
  return db.transaction(async tx => {
    const [existing] = await tx
      .select()
      .from(organization_service_accounts)
      .where(
        and(
          eq(organization_service_accounts.id, input.serviceAccountId),
          eq(organization_service_accounts.organization_id, input.organizationId),
          isNull(organization_service_accounts.deleted_at)
        )
      )
      .for('update')
      .limit(1);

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

    // Keep organization suspension solely on `organization_service_accounts.status` so it stays
    // completely independent of staff/platform abuse blocks on `kilocode_users.blocked_at`.
    return updated ?? existing;
  });
}

export async function deleteOrganizationServiceAccount(input: {
  organizationId: string;
  serviceAccountId: string;
}): Promise<{ kiloUserId: string }> {
  return withWebAuthorityWriter(async tx => {
    const [existing] = await tx
      .select()
      .from(organization_service_accounts)
      .where(
        and(
          eq(organization_service_accounts.id, input.serviceAccountId),
          eq(organization_service_accounts.organization_id, input.organizationId),
          isNull(organization_service_accounts.deleted_at)
        )
      )
      .for('update')
      .limit(1);

    if (!existing) throw new ServiceAccountNotFoundError();

    const nowIso = new Date().toISOString();
    await tx
      .update(organization_service_accounts)
      .set({ deleted_at: nowIso, status: 'suspended' })
      .where(eq(organization_service_accounts.id, existing.id));

    await tx
      .update(kilocode_users)
      .set({ api_token_pepper: randomBytes(32).toString('hex') })
      .where(eq(kilocode_users.id, existing.kilo_user_id));

    await tx
      .update(kilocode_users)
      .set({
        blocked_at: sql`COALESCE(${kilocode_users.blocked_at}, ${nowIso})`,
        blocked_reason: SERVICE_ACCOUNT_DELETED_REASON,
      })
      .where(eq(kilocode_users.id, existing.kilo_user_id));

    await tx
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, input.organizationId),
          eq(organization_memberships.kilo_user_id, existing.kilo_user_id)
        )
      );

    const actor = 'system:service-account-deletion';
    await enqueueUserAuthority(
      tx,
      existing.kilo_user_id,
      { kind: 'revoke', body: { actor, reason: 'access_block' } },
      webAuthorityEnabled()
        ? await membershipRemovedEvent(tx, {
            subject: existing.kilo_user_id,
            organizationId: input.organizationId,
            change: 'removed',
            actor,
          })
        : undefined
    );

    return { kiloUserId: existing.kilo_user_id };
  });
}
