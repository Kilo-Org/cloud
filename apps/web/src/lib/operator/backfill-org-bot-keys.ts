import 'server-only';

import { randomBytes, randomUUID } from 'node:crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organizations,
} from '@kilocode/db/schema';
import { UTS_AUTHORITY_SCOPE, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-token';
import type { OperatorBatchContext, OperatorBatchResult } from '@/lib/operator/operator-route';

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
            eq(organization_service_accounts.status, 'active'),
            isNull(organization_service_accounts.deleted_at)
          )
        )
        .limit(1);
      if (existing) {
        counts.service_accounts_reused += 1;
      } else {
        counts.service_accounts_created += 1;
      }
      continue;
    }

    const resolution = await db.transaction(async tx => {
      const lockKey = `org_service_accounts:${entry.orgId.toLowerCase()}`;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      const [org] = await tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.id, entry.orgId), isNull(organizations.deleted_at)))
        .for('share')
        .limit(1);
      if (!org) {
        return { kind: 'deleted_org' as const };
      }
      const [existing] = await tx
        .select({ kiloUserId: organization_service_accounts.kilo_user_id })
        .from(organization_service_accounts)
        .where(
          and(
            eq(organization_service_accounts.organization_id, entry.orgId),
            eq(organization_service_accounts.name, DEFAULT_SA_NAME),
            eq(organization_service_accounts.status, 'active'),
            isNull(organization_service_accounts.deleted_at)
          )
        )
        .orderBy(asc(organization_service_accounts.created_at))
        .limit(1);
      if (existing) {
        return { kind: 'reused' as const, botUserId: existing.kiloUserId };
      }
      const saId = randomUUID();
      const botUserId = `bot-sa-${saId}`;
      const pepper = randomBytes(32).toString('hex');
      await tx.insert(kilocode_users).values({
        id: botUserId,
        google_user_email: `sa-${saId}@kilocode.internal`,
        google_user_name: DEFAULT_SA_NAME,
        google_user_image_url: '',
        stripe_customer_id: `bot_stripe_${botUserId}`,
        api_token_pepper: pepper,
        is_bot: true,
      });
      await tx.insert(organization_memberships).values({
        organization_id: entry.orgId,
        kilo_user_id: botUserId,
        role: 'member',
      });
      await tx.insert(organization_service_accounts).values({
        id: saId,
        organization_id: entry.orgId,
        kilo_user_id: botUserId,
        name: DEFAULT_SA_NAME,
        description: DEFAULT_SA_DESCRIPTION,
        status: 'active',
        created_by_user_id: null,
      });
      return { kind: 'created' as const, botUserId };
    });

    if (resolution.kind === 'deleted_org') {
      counts.skipped_deleted_orgs += 1;
      continue;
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
