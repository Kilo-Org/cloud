#!/usr/bin/env tsx
/**
 * Idempotent Q10 backfill: binds any legacy `uts.org_bot_keys` rows with
 * `bot_user_id IS NULL` to a per-organization "Default Service Account".
 *
 * Defaults to dry-run. Pass `--apply` to mutate databases.
 *
 * Required env:
 *   POSTGRES_URL     — Main application PostgreSQL connection string
 *   UTS_POSTGRES_URL — UTS PostgreSQL connection string (admin/migration login holding SET on uts_owner)
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { logPoolError } from '../src/pool-error';
import { serviceAccountEmail, serviceAccountUserId } from '../../uts-contracts/src/bot-identities';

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

export async function main() {
  const apply = process.argv.includes('--apply');
  const appUrl = process.env.POSTGRES_URL;
  const utsUrl = process.env.UTS_POSTGRES_URL;

  if (!appUrl || !utsUrl) {
    console.error('Both POSTGRES_URL and UTS_POSTGRES_URL are required.');
    process.exit(1);
  }

  const appPool = new Pool({ connectionString: appUrl, max: 2 });
  const utsPool = new Pool({ connectionString: utsUrl, max: 2 });
  appPool.on('error', error => logPoolError('backfill app', error));
  utsPool.on('error', error => logPoolError('backfill uts', error));
  let failedOrgs = 0;

  try {
    const utsReadClient = await utsPool.connect();
    let unboundOrgs: UnboundOrgRow[];
    try {
      await utsReadClient.query('BEGIN');
      await utsReadClient.query('SET LOCAL ROLE uts_owner');
      const res = await utsReadClient.query<UnboundOrgRow>(
        `SELECT org_id::text AS org_id, count(*)::text AS key_count
         FROM uts.org_bot_keys
         WHERE bot_user_id IS NULL
         GROUP BY org_id
         ORDER BY org_id`
      );
      unboundOrgs = res.rows;
      await utsReadClient.query('COMMIT');
    } catch (err) {
      await utsReadClient.query('ROLLBACK');
      throw err;
    } finally {
      utsReadClient.release();
    }

    console.log(
      `Found ${unboundOrgs.length} organization(s) with unbound legacy org_bot_keys (mode=${apply ? 'APPLY' : 'DRY_RUN'}).`
    );

    for (const row of unboundOrgs) {
      const orgId = row.org_id;
      const keyCount = Number(row.key_count);

      try {
        if (!apply) {
          const liveOrg = await appPool.query<{ id: string }>(
            `SELECT id::text AS id
             FROM organizations
             WHERE id = $1::uuid
               AND deleted_at IS NULL
             LIMIT 1`,
            [orgId]
          );

          if (!liveOrg.rows[0]) {
            console.log(`[SKIP] org=${orgId} keys=${keyCount} (organization missing or deleted)`);
            continue;
          }

          const existing = await appPool.query<ExistingServiceAccountRow>(
            `SELECT id::text AS id, kilo_user_id
             FROM organization_service_accounts
             WHERE organization_id = $1::uuid
               AND name = $2
               AND status = 'active'
               AND deleted_at IS NULL
             ORDER BY created_at ASC
             LIMIT 1`,
            [orgId, DEFAULT_SERVICE_ACCOUNT_NAME]
          );

          console.log(
            `[DRY_RUN] org=${orgId} keys=${keyCount} -> ${
              existing.rows[0]
                ? `would reuse active Default Service Account (${existing.rows[0].kilo_user_id})`
                : 'would create Default Service Account and bind keys'
            }`
          );
          continue;
        }

        const appClient = await appPool.connect();
        let botUserId: string | null = null;
        try {
          await appClient.query('BEGIN');
          const lockKey = `org_service_accounts:${orgId.toLowerCase()}`;
          await appClient.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);

          const lockedOrg = await appClient.query<{ id: string }>(
            `SELECT id::text AS id
             FROM organizations
             WHERE id = $1::uuid
               AND deleted_at IS NULL
             FOR SHARE`,
            [orgId]
          );

          if (lockedOrg.rows[0]) {
            const lockedExisting = await appClient.query<ExistingServiceAccountRow>(
              `SELECT id::text AS id, kilo_user_id
               FROM organization_service_accounts
               WHERE organization_id = $1::uuid
                 AND name = $2
                 AND status = 'active'
                 AND deleted_at IS NULL
               ORDER BY created_at ASC
               LIMIT 1`,
              [orgId, DEFAULT_SERVICE_ACCOUNT_NAME]
            );

            if (lockedExisting.rows[0]) {
              botUserId = lockedExisting.rows[0].kilo_user_id;
            } else {
              const saId = randomUUID();
              const kiloUserId = serviceAccountUserId(saId);
              const email = serviceAccountEmail(saId);
              const pepper = randomBytes(32).toString('hex');

              await appClient.query(
                `INSERT INTO kilocode_users (
                  id,
                  google_user_email,
                  normalized_email,
                  email_domain,
                  google_user_name,
                  google_user_image_url,
                  stripe_customer_id,
                  api_token_pepper,
                  is_bot
                )
                VALUES ($1, $2, $2, split_part($2, '@', 2), $3, '', $4, $5, true)`,
                [
                  kiloUserId,
                  email,
                  DEFAULT_SERVICE_ACCOUNT_NAME,
                  `bot_stripe_${kiloUserId}`,
                  pepper,
                ]
              );

              await appClient.query(
                `INSERT INTO organization_memberships (
                  organization_id,
                  kilo_user_id,
                  role
                )
                VALUES ($1::uuid, $2, 'member')
                ON CONFLICT DO NOTHING`,
                [orgId, kiloUserId]
              );

              await appClient.query(
                `INSERT INTO organization_service_accounts (
                  id,
                  organization_id,
                  kilo_user_id,
                  name,
                  description,
                  status
                )
                VALUES ($1::uuid, $2::uuid, $3, $4, $5, 'active')`,
                [
                  saId,
                  orgId,
                  kiloUserId,
                  DEFAULT_SERVICE_ACCOUNT_NAME,
                  DEFAULT_SERVICE_ACCOUNT_DESCRIPTION,
                ]
              );

              botUserId = kiloUserId;
              console.log(`[APPLY] org=${orgId} created Default Service Account (${kiloUserId})`);
            }
          }

          await appClient.query('COMMIT');
        } catch (err) {
          await appClient.query('ROLLBACK');
          throw err;
        } finally {
          appClient.release();
        }

        if (!botUserId) {
          console.log(`[SKIP] org=${orgId} keys=${keyCount} (organization missing or deleted)`);
          continue;
        }

        const utsWriteClient = await utsPool.connect();
        let boundCount = 0;
        try {
          await utsWriteClient.query('BEGIN');
          await utsWriteClient.query('SET LOCAL ROLE uts_owner');
          const updated = await utsWriteClient.query(
            `UPDATE uts.org_bot_keys
             SET bot_user_id = $1
             WHERE org_id = $2::uuid
               AND bot_user_id IS NULL`,
            [botUserId, orgId]
          );
          boundCount = updated.rowCount ?? 0;
          await utsWriteClient.query('COMMIT');
        } catch (err) {
          await utsWriteClient.query('ROLLBACK');
          throw err;
        } finally {
          utsWriteClient.release();
        }

        console.log(
          `[APPLY] org=${orgId} bound ${boundCount} legacy org_bot_keys row(s) to ${botUserId}`
        );
      } catch (error) {
        failedOrgs += 1;
        console.error(`[ERROR] org=${orgId} failed:`, error);
      }
    }
  } finally {
    await Promise.all([appPool.end(), utsPool.end()]);
  }

  if (failedOrgs > 0) {
    console.error(`Backfill completed with ${failedOrgs} failed organization(s).`);
    process.exit(1);
  }
}

if (typeof require === 'undefined' || require.main === module) {
  main().catch(error => {
    console.error('Backfill failed:', error);
    process.exit(1);
  });
}
