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

import { main } from '../src/backfill-org-bot-keys-to-service-account';

main().catch(error => {
  console.error('Backfill failed:', error);
  process.exit(1);
});
