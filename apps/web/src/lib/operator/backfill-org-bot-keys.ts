import 'server-only';

import { and, asc, count, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { organization_service_accounts, organizations } from '@kilocode/db/schema';
import { UTS_AUTHORITY_SCOPE, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import type { OperatorBatchContext, OperatorBatchResult } from '@/lib/operator/operator-route';
import {
  createOrganizationServiceAccount,
  DEFAULT_MAX_SERVICE_ACCOUNTS_PER_ORG,
  ServiceAccountLimitReachedError,
  ServiceAccountNotFoundError,
} from '@/lib/service-accounts/service-account-service';

const DEFAULT_SA_NAME = 'Default Service Account';
const DEFAULT_SA_DESCRIPTION =
  'Auto-created during migration of legacy organization bot keys to Service Accounts.';
const UTS_BACKFILL_ORG_BOT_KEYS_PATH = '/internal/authority/backfill-org-bot-keys';

export const BackfillOrgBotKeysArgsSchema = z.strictObject({
  limit: z.number().int().min(1).max(50).default(20),
});

export type BackfillOrgBotKeysArgs = z.infer<typeof BackfillOrgBotKeysArgsSchema>;

const UtsListResponseSchema = z.strictObject({
  orgs: z.array(
    z.strictObject({
      orgId: z.string().uuid(),
      keyCount: z.number().int().min(1),
    })
  ),
});

const UtsBindResponseSchema = z.strictObject({
  updatedCount: z.number().int().min(0),
});

async function callUtsBackfill(payload: object): Promise<unknown> {
  const token = await stsServiceToken('production', {
    audience: 'uts',
    scope: UTS_AUTHORITY_SCOPE,
  });
  const response = await fetch(
    new URL(UTS_BACKFILL_ORG_BOT_KEYS_PATH, UTS_ENDPOINTS.production.issuer),
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!response.ok) {
    throw new Error(`UTS backfill call failed with status ${response.status}`);
  }
  return response.json();
}

export async function runBackfillOrgBotKeysBatch(
  context: OperatorBatchContext<BackfillOrgBotKeysArgs>
): Promise<OperatorBatchResult> {
  const afterOrgId =
    typeof context.cursor === 'string' && context.cursor.length > 0 ? context.cursor : undefined;
  if (afterOrgId !== undefined && !z.string().uuid().safeParse(afterOrgId).success) {
    throw new Error('Invalid cursor: expected organization UUID');
  }

  const rawList = await callUtsBackfill({
    mode: 'list',
    ...(afterOrgId === undefined ? {} : { afterOrgId }),
    limit: context.args.limit,
  });
  const listed = UtsListResponseSchema.parse(rawList);

  const counts = {
    orgs_scanned: 0,
    unbound_keys_found: 0,
    service_accounts_created: 0,
    service_accounts_reused: 0,
    bot_keys_bound: 0,
    skipped_deleted_orgs: 0,
    skipped_limit_reached: 0,
  };

  for (const entry of listed.orgs) {
    counts.orgs_scanned += 1;
    counts.unbound_keys_found += entry.keyCount;

    if (context.mode === 'dry-run') {
      const [org] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.id, entry.orgId), isNull(organizations.deleted_at)))
        .limit(1);
      if (!org) {
        counts.skipped_deleted_orgs += 1;
        continue;
      }
      const [existing] = await db
        .select({ id: organization_service_accounts.id })
        .from(organization_service_accounts)
        .where(
          and(
            eq(organization_service_accounts.organization_id, entry.orgId),
            eq(organization_service_accounts.name, DEFAULT_SA_NAME),
            eq(organization_service_accounts.description, DEFAULT_SA_DESCRIPTION),
            eq(organization_service_accounts.status, 'active'),
            isNull(organization_service_accounts.deleted_at)
          )
        )
        .limit(1);
      if (existing) {
        counts.service_accounts_reused += 1;
      } else {
        const [activeCount] = await db
          .select({ total: count() })
          .from(organization_service_accounts)
          .where(
            and(
              eq(organization_service_accounts.organization_id, entry.orgId),
              isNull(organization_service_accounts.deleted_at)
            )
          );
        if ((activeCount?.total ?? 0) >= DEFAULT_MAX_SERVICE_ACCOUNTS_PER_ORG) {
          counts.skipped_limit_reached += 1;
        } else {
          counts.service_accounts_created += 1;
        }
      }
      continue;
    }

    const [org] = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, entry.orgId), isNull(organizations.deleted_at)))
      .limit(1);
    if (!org) {
      counts.skipped_deleted_orgs += 1;
      continue;
    }

    const [existing] = await db
      .select({ kiloUserId: organization_service_accounts.kilo_user_id })
      .from(organization_service_accounts)
      .where(
        and(
          eq(organization_service_accounts.organization_id, entry.orgId),
          eq(organization_service_accounts.name, DEFAULT_SA_NAME),
          eq(organization_service_accounts.description, DEFAULT_SA_DESCRIPTION),
          eq(organization_service_accounts.status, 'active'),
          isNull(organization_service_accounts.deleted_at)
        )
      )
      .orderBy(asc(organization_service_accounts.created_at))
      .limit(1);

    let resolution: { kind: 'reused' | 'created'; botUserId: string };
    if (existing) {
      resolution = { kind: 'reused', botUserId: existing.kiloUserId };
    } else {
      try {
        const created = await createOrganizationServiceAccount({
          organizationId: entry.orgId,
          name: DEFAULT_SA_NAME,
          description: DEFAULT_SA_DESCRIPTION,
          createdByUserId: null,
        });
        resolution = { kind: 'created', botUserId: created.kilo_user_id };
      } catch (error) {
        if (error instanceof ServiceAccountLimitReachedError) {
          counts.skipped_limit_reached += 1;
          continue;
        }
        if (error instanceof ServiceAccountNotFoundError) {
          counts.skipped_deleted_orgs += 1;
          continue;
        }
        throw error;
      }
    }

    if (resolution.kind === 'created') {
      counts.service_accounts_created += 1;
    } else {
      counts.service_accounts_reused += 1;
    }

    const bound = UtsBindResponseSchema.parse(
      await callUtsBackfill({
        mode: 'bind',
        orgId: entry.orgId,
        botUserId: resolution.botUserId,
      })
    );
    counts.bot_keys_bound += bound.updatedCount;
  }

  const lastEntry = listed.orgs[listed.orgs.length - 1];
  const nextCursor =
    listed.orgs.length === context.args.limit && lastEntry !== undefined ? lastEntry.orgId : null;

  return { nextCursor, counts };
}
