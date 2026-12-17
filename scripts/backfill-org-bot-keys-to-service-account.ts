#!/usr/bin/env tsx
/**
 * Idempotent Q10 backfill: binds any legacy `uts.org_bot_keys` rows with
 * `bot_user_id IS NULL` to a per-organization "Default Service Account".
 *
 * Defaults to dry-run. Pass `--apply` to mutate databases.
 *
 * Required env:
 *   POSTGRES_URL     — Main application PostgreSQL connection string
 *   UTS_POSTGRES_URL — UTS PostgreSQL connection string (owner/backfill role)
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';

const DEFAULT_SERVICE_ACCOUNT_NAME = 'Default Service Account';
const DEFAULT_SERVICE_ACCOUNT_DESCRIPTION =
  'Auto-created during migration of legacy organization bot keys to Service Accounts.';

interface UnboundOrgRow {
  org_id: string;
  key_count: string;
}

interface ExistingServiceAccountRow {
  id: string;
  kilo_user_id: string;
}

function safetyIdentifier(prefix: string, userId: string): string {
  return `${prefix}_${createHash('sha256').update(`${prefix}:${userId}`).digest('hex').slice(0, 32)}`;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const appUrl = process.env.POSTGRES_URL;
  const utsUrl = process.env.UTS_POSTGRES_URL;

  if (!appUrl || !utsUrl) {
    console.error('Both POSTGRES_URL and UTS_POSTGRES_URL are required.');
    process.exit(1);
  }

  const appSql = postgres(appUrl, { max: 2 });
  const utsSql = postgres(utsUrl, { max: 2 });
  let failedOrgs = 0;

  try {
    const unboundOrgs = await utsSql<UnboundOrgRow[]>`
      SELECT org_id::text AS org_id, count(*)::text AS key_count
      FROM uts.org_bot_keys
      WHERE bot_user_id IS NULL
      GROUP BY org_id
      ORDER BY org_id
    `;

    console.log(
      `Found ${unboundOrgs.length} organization(s) with unbound legacy org_bot_keys (mode=${apply ? 'APPLY' : 'DRY_RUN'}).`
    );

    for (const row of unboundOrgs) {
      const orgId = row.org_id;
      const keyCount = Number(row.key_count);

      try {
        const liveOrg = await appSql<{ id: string }[]>`
          SELECT id::text AS id
          FROM organizations
          WHERE id = ${orgId}::uuid
            AND deleted_at IS NULL
          LIMIT 1
        `;

        if (!liveOrg[0]) {
          console.log(`[SKIP] org=${orgId} keys=${keyCount} (organization missing or deleted)`);
          continue;
        }

        const existing = await appSql<ExistingServiceAccountRow[]>`
          SELECT id::text AS id, kilo_user_id
          FROM organization_service_accounts
          WHERE organization_id = ${orgId}::uuid
            AND name = ${DEFAULT_SERVICE_ACCOUNT_NAME}
            AND status = 'active'
            AND deleted_at IS NULL
          ORDER BY created_at ASC
          LIMIT 1
        `;

        if (!apply) {
          console.log(
            `[DRY_RUN] org=${orgId} keys=${keyCount} -> ${
              existing[0]
                ? `would reuse active Default Service Account (${existing[0].kilo_user_id})`
                : 'would create Default Service Account and bind keys'
            }`
          );
          continue;
        }

        const botUserId = await appSql.begin(async tx => {
          const lockKey = `org_service_accounts:${orgId.toLowerCase()}`;
          await tx`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

          const lockedOrg = await tx<{ id: string }[]>`
            SELECT id::text AS id
            FROM organizations
            WHERE id = ${orgId}::uuid
              AND deleted_at IS NULL
            FOR SHARE
          `;
          if (!lockedOrg[0]) {
            return null;
          }

          const lockedExisting = await tx<ExistingServiceAccountRow[]>`
            SELECT id::text AS id, kilo_user_id
            FROM organization_service_accounts
            WHERE organization_id = ${orgId}::uuid
              AND name = ${DEFAULT_SERVICE_ACCOUNT_NAME}
              AND status = 'active'
              AND deleted_at IS NULL
            ORDER BY created_at ASC
            LIMIT 1
          `;
          if (lockedExisting[0]) {
            return lockedExisting[0].kilo_user_id;
          }

          const saId = randomUUID();
          const kiloUserId = `bot-sa-${saId}`;
          const email = `sa-${saId}@kilocode.internal`;
          const pepper = randomBytes(32).toString('hex');

          await tx`
            INSERT INTO kilocode_users (
              id,
              google_user_email,
              google_user_name,
              google_user_image_url,
              stripe_customer_id,
              api_token_pepper,
              openrouter_safety_identifier,
              vercel_safety_identifier,
              is_bot
            )
            VALUES (
              ${kiloUserId},
              ${email},
              ${DEFAULT_SERVICE_ACCOUNT_NAME},
              '',
              ${`bot_stripe_${kiloUserId}`},
              ${pepper},
              ${safetyIdentifier('or', kiloUserId)},
              ${safetyIdentifier('vc', kiloUserId)},
              true
            )
          `;

          await tx`
            INSERT INTO organization_memberships (
              organization_id,
              kilo_user_id,
              role
            )
            VALUES (
              ${orgId}::uuid,
              ${kiloUserId},
              'member'
            )
            ON CONFLICT DO NOTHING
          `;

          await tx`
            INSERT INTO organization_service_accounts (
              id,
              organization_id,
              kilo_user_id,
              name,
              description,
              status
            )
            VALUES (
              ${saId}::uuid,
              ${orgId}::uuid,
              ${kiloUserId},
              ${DEFAULT_SERVICE_ACCOUNT_NAME},
              ${DEFAULT_SERVICE_ACCOUNT_DESCRIPTION},
              'active'
            )
          `;

          console.log(`[APPLY] org=${orgId} created Default Service Account (${kiloUserId})`);
          return kiloUserId;
        });

        if (!botUserId) {
          console.log(`[SKIP] org=${orgId} deleted concurrently`);
          continue;
        }

        const updated = await utsSql`
          UPDATE uts.org_bot_keys
          SET bot_user_id = ${botUserId}
          WHERE org_id = ${orgId}::uuid
            AND bot_user_id IS NULL
        `;

        console.log(
          `[APPLY] org=${orgId} bound ${updated.count} legacy org_bot_keys row(s) to ${botUserId}`
        );
      } catch (error) {
        failedOrgs += 1;
        console.error(`[ERROR] org=${orgId} failed:`, error);
      }
    }
  } finally {
    await Promise.all([appSql.end(), utsSql.end()]);
  }

  if (failedOrgs > 0) {
    console.error(`Backfill completed with ${failedOrgs} failed organization(s).`);
    process.exit(1);
  }
}

main().catch(error => {
  console.error('Backfill failed:', error);
  process.exit(1);
});
