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

import { randomBytes, randomUUID } from 'node:crypto';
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

      const existing = await appSql<ExistingServiceAccountRow[]>`
        SELECT id::text AS id, kilo_user_id
        FROM organization_service_accounts
        WHERE organization_id = ${orgId}::uuid
          AND name = ${DEFAULT_SERVICE_ACCOUNT_NAME}
          AND deleted_at IS NULL
        ORDER BY created_at ASC
        LIMIT 1
      `;

      if (!apply) {
        console.log(
          `[DRY_RUN] org=${orgId} keys=${keyCount} -> ${
            existing[0]
              ? `would reuse existing Default Service Account (${existing[0].kilo_user_id})`
              : 'would create Default Service Account and bind keys'
          }`
        );
        continue;
      }

      let botUserId = existing[0]?.kilo_user_id;

      if (!botUserId) {
        const saId = randomUUID();
        const kiloUserId = `bot-sa-${saId}`;
        const email = `sa-${saId}@kilocode.internal`;
        const pepper = randomBytes(32).toString('hex');

        await appSql.begin(async tx => {
          await tx`
            INSERT INTO kilocode_users (
              id,
              email,
              name,
              google_user_image_url,
              api_token_pepper,
              is_bot
            )
            VALUES (
              ${kiloUserId},
              ${email},
              ${DEFAULT_SERVICE_ACCOUNT_NAME},
              '',
              ${pepper},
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
        });

        botUserId = kiloUserId;
        console.log(`[APPLY] org=${orgId} created Default Service Account (${botUserId})`);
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
    }
  } finally {
    await Promise.all([appSql.end(), utsSql.end()]);
  }
}

main().catch(error => {
  console.error('Backfill failed:', error);
  process.exit(1);
});
